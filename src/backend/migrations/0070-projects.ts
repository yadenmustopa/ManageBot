import type { OpenBotMigration } from "./migration";

const PROJECTS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS projection_workspaces (
    workspace_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );

  CREATE TABLE IF NOT EXISTS projection_projects (
    project_id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES projection_workspaces(workspace_id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon TEXT,
    color TEXT,
    pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE INDEX IF NOT EXISTS projects_workspace ON projection_projects(workspace_id, sort_order);

  CREATE TABLE IF NOT EXISTS projection_repositories (
    repository_id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL,
    name TEXT NOT NULL,
    canonical_path TEXT NOT NULL,
    remote_url TEXT,
    current_branch TEXT,
    default_branch TEXT,
    dirty INTEGER CHECK(dirty IN (0, 1) OR dirty IS NULL),
    health TEXT NOT NULL DEFAULT 'available'
      CHECK(health IN ('available', 'missing', 'dirty', 'detached-head', 'invalid')),
    last_refreshed_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS repositories_host_path ON projection_repositories(host_id, canonical_path);

  CREATE TABLE IF NOT EXISTS project_repositories (
    project_id TEXT NOT NULL REFERENCES projection_projects(project_id) ON DELETE CASCADE,
    repository_id TEXT NOT NULL REFERENCES projection_repositories(repository_id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    PRIMARY KEY (project_id, repository_id)
  );
  CREATE INDEX IF NOT EXISTS project_repositories_repository ON project_repositories(repository_id);
`;

export const PROJECTS_TABLES_AFTER_MIGRATION: Record<string, never[]> = {
  projection_workspaces: [],
  projection_projects: [],
  projection_repositories: [],
  project_repositories: [],
};

export const migration: OpenBotMigration = {
  version: 70,
  name: "projects",
  up: (db) => db.exec(PROJECTS_SCHEMA_SQL),
};
