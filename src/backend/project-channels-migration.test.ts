// @vitest-environment node
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { releasedDatabaseCases } from "./migration-harness";
import {
  PROJECT_CHANNELS_TABLES_AFTER_MIGRATION,
  migration as projectChannelsMigration,
} from "./migrations/0075-project-channels";
import type * as Registry from "./migrations/registry";
import { LATEST_SCHEMA_VERSION, migrateOpenBotDatabase, NewerDatabaseError } from "./openbot-database-schema";

const VERSION = projectChannelsMigration.version;
const NEW_TABLES = Object.keys(PROJECT_CHANNELS_TABLES_AFTER_MIGRATION);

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
    INSERT INTO projection_channels (channel_id, channel_json)
      VALUES ('channel-dev', '{"id":"channel-dev","name":"dev"}'), ('channel-qa', '{"id":"channel-qa","name":"qa"}');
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
    INSERT INTO projection_development_tasks (task_id, project_id, title, created_at, updated_at)
      VALUES ('task-1', 'project', 'Timeline editor', 'now', 'now');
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

describe("project channels migration", () => {
  it.each([...new Set([newestReleasedVersion(), VERSION - 1])])(
    "keeps every row from schema %i and adds an empty project channel table",
    (version) => {
      const db = databaseAt(version);
      seed(db);
      if (version < VERSION - 1) migrateOpenBotDatabase(db, { throughVersion: VERSION - 1 });
      const before = contents(db);
      migrateOpenBotDatabase(db, { throughVersion: VERSION });
      expect(contents(db)).toEqual({ ...before, ...PROJECT_CHANNELS_TABLES_AFTER_MIGRATION });
      expectHealthy(db);
    },
  );

  it("enforces the CHECK, primary key and foreign-key rules of the project channel table", () => {
    const db = databaseAt(VERSION - 1);
    seed(db);
    migrateOpenBotDatabase(db, { throughVersion: VERSION });
    db.exec(`INSERT INTO project_channels (project_id, channel_id, is_default, created_at)
      VALUES ('project', 'channel-dev', 1, 'now'), ('project', 'channel-qa', 0, 'now')`);
    expect(() => db.exec("UPDATE project_channels SET is_default = 2")).toThrow(/CHECK constraint failed/u);
    expect(() =>
      db.exec(
        "INSERT INTO project_channels (project_id, channel_id, created_at) VALUES ('project', 'channel-dev', 'now')",
      ),
    ).toThrow(/UNIQUE constraint failed/u);
    expect(() =>
      db.exec("INSERT INTO project_channels (project_id, channel_id, created_at) VALUES ('project', 'missing', 'now')"),
    ).toThrow(/FOREIGN KEY constraint failed/u);
    expect(() =>
      db.exec(
        "INSERT INTO project_channels (project_id, channel_id, created_at) VALUES ('missing', 'channel-dev', 'now')",
      ),
    ).toThrow(/FOREIGN KEY constraint failed/u);
    db.exec("DELETE FROM projection_channels WHERE channel_id = 'channel-qa'");
    expect(db.prepare("SELECT channel_id, is_default FROM project_channels").all()).toEqual([
      { channel_id: "channel-dev", is_default: 1 },
    ]);
    db.exec("DELETE FROM projection_projects WHERE project_id = 'project'");
    expect(db.prepare("SELECT COUNT(*) AS count FROM project_channels").get()).toEqual({ count: 0 });
    expect(db.prepare("SELECT COUNT(*) AS count FROM projection_channels").get()).toEqual({ count: 1 });
    expectHealthy(db);
  });

  it("rolls back the table and the marker after a late failure, then retries", () => {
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
    expect(contents(db)).toEqual({ ...before, ...PROJECT_CHANNELS_TABLES_AFTER_MIGRATION });
    expectHealthy(db);
  });

  it("rejects newer and incomplete migration histories before it adds the table", () => {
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

  it("makes a build before the project channels migration refuse the upgraded database", async () => {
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
