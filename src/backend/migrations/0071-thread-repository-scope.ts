import type { OpenBotMigration } from "./migration";

const THREAD_REPOSITORY_SCOPE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS thread_repository_scope (
    thread_id TEXT PRIMARY KEY REFERENCES projection_threads(thread_id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projection_projects(project_id) ON DELETE SET NULL,
    repository_id TEXT REFERENCES projection_repositories(repository_id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS thread_repository_scope_repository ON thread_repository_scope(repository_id);
`;

export const THREAD_REPOSITORY_SCOPE_TABLES_AFTER_MIGRATION: Record<string, never[]> = {
  thread_repository_scope: [],
};

export const migration: OpenBotMigration = {
  version: 71,
  name: "thread-repository-scope",
  up: (db) => db.exec(THREAD_REPOSITORY_SCOPE_SCHEMA_SQL),
};
