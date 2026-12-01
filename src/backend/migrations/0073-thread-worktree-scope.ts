import type { DatabaseSync } from "node:sqlite";
import type { OpenBotMigration } from "./migration";
import { isDynamicRecord } from "./runtime-values";

function addThreadWorktreeScope(db: DatabaseSync): void {
  const columns = db.prepare("PRAGMA table_info(thread_repository_scope)").all();
  const hasWorktreeId = columns.some((column) => isDynamicRecord(column) && column.name === "worktree_id");
  if (!hasWorktreeId) {
    db.exec(
      "ALTER TABLE thread_repository_scope ADD COLUMN worktree_id TEXT REFERENCES projection_worktrees(worktree_id) ON DELETE SET NULL",
    );
  }
  db.exec("CREATE INDEX IF NOT EXISTS thread_repository_scope_worktree ON thread_repository_scope(worktree_id)");
}

export const migration: OpenBotMigration = {
  version: 73,
  name: "thread-worktree-scope",
  up: addThreadWorktreeScope,
};
