// @vitest-environment node
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { releasedDatabaseCases } from "./migration-harness";
import { migration as worktreeScopeMigration } from "./migrations/0073-thread-worktree-scope";
import type * as Registry from "./migrations/registry";
import { LATEST_SCHEMA_VERSION, migrateOpenBotDatabase, NewerDatabaseError } from "./openbot-database-schema";

const VERSION = worktreeScopeMigration.version;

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
      VALUES ('thread-chief', 'chief', 'Chief 界"\\', NULL, '2026-03-01T09:00:00.000Z', '2026-03-01T09:00:00.000Z', 1),
             ('thread-root', 'chief', 'Root', NULL, '2026-03-01T09:00:00.000Z', '2026-03-01T09:00:00.000Z', 1);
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
      VALUES ('thread-chief', 'project', 'repo', '2026-03-02', '2026-03-03'),
             ('thread-root', 'project', NULL, '2026-03-04', '2026-03-05');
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

function withUnscopedWorktrees(before: Contents): Contents {
  return {
    ...before,
    thread_repository_scope: (before.thread_repository_scope ?? []).map((row) => ({ ...row, worktree_id: null })),
  };
}

function columns(db: DatabaseSync): string[] {
  return db
    .prepare("PRAGMA table_info(thread_repository_scope)")
    .all()
    .map((column) => String(column.name));
}

function hasWorktreeIndex(db: DatabaseSync): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='thread_repository_scope_worktree'").get() !==
    undefined
  );
}

function expectHealthy(db: DatabaseSync, version = VERSION): void {
  expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version });
  expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
}

describe("thread worktree scope migration", () => {
  it.each([...new Set([newestReleasedVersion(), VERSION - 1])])(
    "keeps every row from schema %i, and each existing scope stays on its repository root",
    (version) => {
      const db = databaseAt(version);
      seed(db);
      if (version < VERSION - 1) migrateOpenBotDatabase(db, { throughVersion: VERSION - 1 });
      const before = contents(db);
      migrateOpenBotDatabase(db, { throughVersion: VERSION });
      expect(contents(db)).toEqual(withUnscopedWorktrees(before));
      expect(columns(db).at(-1)).toBe("worktree_id");
      expect(hasWorktreeIndex(db)).toBe(true);
      expectHealthy(db);
    },
  );

  it("keeps the values of existing scope rows", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    expect(db.prepare("SELECT * FROM thread_repository_scope ORDER BY thread_id").all()).toEqual([
      {
        thread_id: "thread-chief",
        project_id: "project",
        repository_id: "repo",
        created_at: "2026-03-02",
        updated_at: "2026-03-03",
        worktree_id: null,
      },
      {
        thread_id: "thread-root",
        project_id: "project",
        repository_id: null,
        created_at: "2026-03-04",
        updated_at: "2026-03-05",
        worktree_id: null,
      },
    ]);
  });

  it("enforces the worktree foreign key and clears the scope when its worktree goes away", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    db.exec("UPDATE thread_repository_scope SET worktree_id = 'wt-1' WHERE thread_id = 'thread-chief'");
    expect(() =>
      db.exec("UPDATE thread_repository_scope SET worktree_id = 'missing' WHERE thread_id = 'thread-root'"),
    ).toThrow(/FOREIGN KEY constraint failed/u);
    db.exec("DELETE FROM projection_worktrees WHERE worktree_id = 'wt-1'");
    expect(
      db
        .prepare("SELECT repository_id, worktree_id FROM thread_repository_scope WHERE thread_id = 'thread-chief'")
        .get(),
    ).toEqual({ repository_id: "repo", worktree_id: null });
    expectHealthy(db);
  });

  it("rolls back the column and the marker after a late failure, then retries", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    const before = contents(db);
    const columnsBefore = columns(db);
    db.exec(`CREATE TEMP TRIGGER fail_marker BEFORE INSERT ON schema_migrations WHEN new.version = ${VERSION}
      BEGIN SELECT RAISE(ABORT, 'late failure'); END;`);
    expect(() => migrateOpenBotDatabase(db, { throughVersion: VERSION })).toThrow(
      `migration to version ${VERSION} failed`,
    );
    expect(contents(db)).toEqual(before);
    expect(columns(db)).toEqual(columnsBefore);
    expect(hasWorktreeIndex(db)).toBe(false);
    expect(db.prepare("SELECT version FROM schema_migrations WHERE version = ?").all(VERSION)).toEqual([]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.exec("DROP TRIGGER fail_marker");
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    expect(contents(db)).toEqual(withUnscopedWorktrees(before));
    expectHealthy(db);
  });

  it("keeps a column and its value that a development build added before the marker", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    db.exec(
      "ALTER TABLE thread_repository_scope ADD COLUMN worktree_id TEXT REFERENCES projection_worktrees(worktree_id) ON DELETE SET NULL",
    );
    db.exec("UPDATE thread_repository_scope SET worktree_id = 'wt-1' WHERE thread_id = 'thread-chief'");
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    expect(columns(db).filter((name) => name === "worktree_id")).toEqual(["worktree_id"]);
    expect(db.prepare("SELECT thread_id, worktree_id FROM thread_repository_scope ORDER BY thread_id").all()).toEqual([
      { thread_id: "thread-chief", worktree_id: "wt-1" },
      { thread_id: "thread-root", worktree_id: null },
    ]);
    expect(hasWorktreeIndex(db)).toBe(true);
    expectHealthy(db);
  });

  it("rejects newer and incomplete migration histories before it adds the column", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    const before = contents(db);
    const columnsBefore = columns(db);
    db.prepare("INSERT INTO schema_migrations VALUES(?, 'now')").run(LATEST_SCHEMA_VERSION + 1);
    expect(() => migrateOpenBotDatabase(db)).toThrow(NewerDatabaseError);
    db.prepare("DELETE FROM schema_migrations WHERE version = ?").run(LATEST_SCHEMA_VERSION + 1);
    db.exec("DELETE FROM schema_migrations WHERE version = 60");
    expect(() => migrateOpenBotDatabase(db)).toThrow("missing version 60");
    expect(contents(db)).toEqual(before);
    expect(columns(db)).toEqual(columnsBefore);
  });

  it("makes a build before the worktree scope refuse the upgraded database", async () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    db.exec("UPDATE thread_repository_scope SET worktree_id = 'wt-1' WHERE thread_id = 'thread-chief'");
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
