// @vitest-environment node
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { releasedDatabaseCases } from "./migration-harness";
import {
  DEVELOPMENT_TASKS_TABLES_AFTER_MIGRATION,
  migration as developmentTasksMigration,
} from "./migrations/0074-development-tasks";
import type * as Registry from "./migrations/registry";
import { LATEST_SCHEMA_VERSION, migrateOpenBotDatabase, NewerDatabaseError } from "./openbot-database-schema";

const VERSION = developmentTasksMigration.version;
const NEW_TABLES = Object.keys(DEVELOPMENT_TASKS_TABLES_AFTER_MIGRATION);

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.doUnmock("./migrations/registry");
  vi.resetModules();
});

function databaseAt(version: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  migrateOpenBotDatabase(db, { throughVersion: version });
  return db;
}

function newestReleasedVersion(): number {
  return Math.max(...releasedDatabaseCases().flatMap((release) => release.migrations));
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
}

function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO projection_agents (agent_id, thread_id, model, updated_at, sort_order, agent_json, last_event_sequence)
      VALUES ('chief', 'thread-chief', 'gpt-5', NULL, 0, '{"id":"chief","workspacePath":"/Users/user/OpenBot/Agents/chief"}', 1);
    INSERT INTO projection_threads (thread_id, agent_id, title, active_turn_id, created_at, updated_at, last_event_sequence)
      VALUES ('thread-chief', 'chief', 'Chief 界"\\', NULL, '2026-03-01T09:00:00.000Z', '2026-03-01T09:00:00.000Z', 1);
  `);
  if (!hasTable(db, "projection_projects")) return;
  db.exec(`
    INSERT INTO projection_workspaces (workspace_id, name, created_at, updated_at) VALUES ('ws', 'Work', 'now', 'now');
    INSERT INTO projection_projects (project_id, workspace_id, name, created_at, updated_at)
      VALUES ('project', 'ws', 'Mabar', 'now', 'now');
    INSERT INTO projection_repositories (repository_id, host_id, name, canonical_path, last_refreshed_at, created_at, updated_at)
      VALUES ('repo', 'local', 'mabar', '/dev/mabar', 'now', 'now', 'now');
    INSERT INTO project_repositories (project_id, repository_id, created_at) VALUES ('project', 'repo', 'now');
    INSERT INTO thread_repository_scope (thread_id, project_id, repository_id, created_at, updated_at)
      VALUES ('thread-chief', 'project', 'repo', 'now', 'now');
    INSERT INTO projection_worktrees (worktree_id, repository_id, host_id, branch_name, canonical_path, created_at, updated_at)
      VALUES ('wt-1', 'repo', 'local', 'feat/x', '/dev/.worktrees/mabar/feat-x', 'now', 'now');
  `);
}

type Contents = Record<string, Record<string, SQLOutputValue>[]>;

function contents(db: DatabaseSync): Contents {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'
       AND name <> 'schema_migrations' AND name NOT LIKE 'agent_memory_search%' ORDER BY name`,
    )
    .all()
    .map((row) => String(row.name));
  return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]));
}

function newTablesIn(db: DatabaseSync): string[] {
  return NEW_TABLES.filter((table) => hasTable(db, table));
}

function expectHealthy(db: DatabaseSync, version = VERSION): void {
  expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version });
  expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
}

function insertTask(db: DatabaseSync, id: string, parent: string | null = null): void {
  db.prepare(
    `INSERT INTO projection_development_tasks (task_id, project_id, repository_id, parent_task_id, title, worktree_id, created_at, updated_at)
     VALUES (?, 'project', 'repo', ?, 'Timeline editor', 'wt-1', 'now', 'now')`,
  ).run(id, parent);
}

describe("development tasks migration", () => {
  it.each([...new Set([newestReleasedVersion(), VERSION - 1])])(
    "keeps every row from schema %i and adds empty task tables",
    (version) => {
      const db = databaseAt(version);
      seed(db);
      if (version < VERSION - 1) migrateOpenBotDatabase(db, { throughVersion: VERSION - 1 });
      const before = contents(db);
      migrateOpenBotDatabase(db, { throughVersion: VERSION });
      expect(contents(db)).toEqual({ ...before, ...DEVELOPMENT_TASKS_TABLES_AFTER_MIGRATION });
      expectHealthy(db);
    },
  );

  it("enforces the CHECK rules and defaults of the task table", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    insertTask(db, "task-1");
    expect(db.prepare("SELECT task_type, priority, status FROM projection_development_tasks").get()).toEqual({
      task_type: "feature",
      priority: "p2",
      status: "backlog",
    });
    expect(() => db.exec("UPDATE projection_development_tasks SET task_type = 'chore'")).toThrow(
      /CHECK constraint failed/u,
    );
    expect(() => db.exec("UPDATE projection_development_tasks SET priority = 'p4'")).toThrow(
      /CHECK constraint failed/u,
    );
    expect(() => db.exec("UPDATE projection_development_tasks SET status = 'doing'")).toThrow(
      /CHECK constraint failed/u,
    );
    expect(() =>
      db.exec("INSERT INTO development_task_dependencies (task_id, depends_on_task_id) VALUES ('task-1', 'task-1')"),
    ).toThrow(/CHECK constraint failed/u);
    expectHealthy(db);
  });

  it("enforces the foreign keys and their cascade and set-null rules", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    insertTask(db, "task-1");
    insertTask(db, "task-2", "task-1");
    db.exec("INSERT INTO development_task_dependencies (task_id, depends_on_task_id) VALUES ('task-2', 'task-1')");
    expect(() =>
      db.exec(`INSERT INTO projection_development_tasks (task_id, project_id, title, created_at, updated_at)
        VALUES ('orphan', 'missing', 'Orphan', 'now', 'now')`),
    ).toThrow(/FOREIGN KEY constraint failed/u);
    db.exec("DELETE FROM projection_worktrees WHERE worktree_id = 'wt-1'");
    db.exec("DELETE FROM projection_repositories WHERE repository_id = 'repo'");
    expect(
      db.prepare("SELECT task_id, repository_id, worktree_id FROM projection_development_tasks ORDER BY task_id").all(),
    ).toEqual([
      { task_id: "task-1", repository_id: null, worktree_id: null },
      { task_id: "task-2", repository_id: null, worktree_id: null },
    ]);
    db.exec("DELETE FROM projection_development_tasks WHERE task_id = 'task-1'");
    expect(db.prepare("SELECT task_id, parent_task_id FROM projection_development_tasks").all()).toEqual([
      { task_id: "task-2", parent_task_id: null },
    ]);
    expect(db.prepare("SELECT COUNT(*) AS count FROM development_task_dependencies").get()).toEqual({ count: 0 });
    db.exec("DELETE FROM projection_projects WHERE project_id = 'project'");
    expect(db.prepare("SELECT COUNT(*) AS count FROM projection_development_tasks").get()).toEqual({ count: 0 });
    expectHealthy(db);
  });

  it("rolls back the tables and the marker after a late failure, then retries", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    const before = contents(db);
    db.exec(`CREATE TEMP TRIGGER fail_marker BEFORE INSERT ON schema_migrations WHEN new.version = ${VERSION}
      BEGIN SELECT RAISE(ABORT, 'late failure'); END;`);
    expect(() => migrateOpenBotDatabase(db, { throughVersion: VERSION })).toThrow(
      `migration to version ${VERSION} failed`,
    );
    expect(contents(db)).toEqual(before);
    expect(newTablesIn(db)).toEqual([]);
    expect(db.prepare("SELECT version FROM schema_migrations WHERE version = ?").all(VERSION)).toEqual([]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.exec("DROP TRIGGER fail_marker");
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    expect(contents(db)).toEqual({ ...before, ...DEVELOPMENT_TASKS_TABLES_AFTER_MIGRATION });
    expectHealthy(db);
  });

  it("rejects newer and incomplete migration histories before it adds the tables", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    const before = contents(db);
    db.prepare("INSERT INTO schema_migrations VALUES(?, 'now')").run(LATEST_SCHEMA_VERSION + 1);
    expect(() => migrateOpenBotDatabase(db)).toThrow(NewerDatabaseError);
    db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(LATEST_SCHEMA_VERSION + 1);
    db.exec("DELETE FROM schema_migrations WHERE version = 60");
    expect(() => migrateOpenBotDatabase(db)).toThrow("missing version 60");
    expect(contents(db)).toEqual(before);
    expect(newTablesIn(db)).toEqual([]);
  });

  it("makes a build before the development tasks migration refuse the upgraded database", async () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    const after = contents(db);
    vi.resetModules();
    vi.doMock("./migrations/registry", async (importOriginal) => {
      const registry = await importOriginal<typeof Registry>();
      return { ...registry, MIGRATIONS: registry.MIGRATIONS.filter((entry) => entry.version < VERSION) };
    });
    const older = await import("./openbot-database-schema");
    expect(older.LATEST_SCHEMA_VERSION).toBe(VERSION - 1);
    expect(() => older.migrateOpenBotDatabase(db)).toThrow(older.NewerDatabaseError);
    expect(contents(db)).toEqual(after);
  });
});
