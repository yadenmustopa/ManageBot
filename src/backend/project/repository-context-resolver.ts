import { stat } from "node:fs/promises";
import type { AgentSummary } from "@openbot/contracts/ipc";
import { LOCAL_HOST_ID } from "@openbot/contracts/project";
import { sourceText } from "@openbot/i18n/source";
import { Effect, Schema } from "effect";
import { existingAgentFolders, workspaceWritableRoots } from "../agent/workspace-sandbox";
import { databaseRow, requiredStringColumn } from "../database/database-rows";
import type { OpenBotDatabase } from "../openbot-database";
import { inspectGitRepository } from "./git-inspect";
import { ThreadRepositoryScopeStore } from "./thread-repository-scope";

export class RepositoryContextError extends Schema.TaggedError<RepositoryContextError>()("RepositoryContextError", {
  cause: Schema.Defect(),
}) {}

function repositoryContextFailure(message: string) {
  return Effect.fail(new RepositoryContextError({ cause: message }));
}

export interface AgentExecutionContext {
  readonly cwd: string;
  readonly writableRoots: readonly string[];
  readonly repositoryId: string | null;
  readonly projectFolders?: readonly string[];
  readonly projectInstructions?: { name: string; description: string } | null;
}

type ScopableAgent = Pick<AgentSummary, "id" | "additionalFolders" | "workspacePath">;

export const resolveAgentExecutionContext = Effect.fn("resolveAgentExecutionContext")(function* (
  database: OpenBotDatabase,
  agent: ScopableAgent,
  threadId: string | null | undefined,
  sharedRoot: string,
) {
  const fallback: AgentExecutionContext = {
    cwd: agent.workspacePath,
    writableRoots: workspaceWritableRoots(agent, sharedRoot),
    repositoryId: null,
  };
  if (!threadId) return fallback;

  const scope = new ThreadRepositoryScopeStore(database).getScope(threadId);
  if (!scope.repositoryId) return fallback;

  const repository = databaseRepository(database, scope.repositoryId);
  if (!repository) return yield* repositoryContextFailure(sourceText("error.backend.repositoryGone"));
  if (repository.hostId !== LOCAL_HOST_ID) {
    return yield* repositoryContextFailure(sourceText("error.backend.repositoryRemoteHostUnavailable"));
  }

  if (scope.worktreeId) {
    const worktree = databaseWorktree(database, scope.worktreeId);
    if (!worktree || worktree.repositoryId !== repository.id)
      return yield* repositoryContextFailure(sourceText("error.backend.worktreeGone"));

    const worktreeIsDirectory = yield* Effect.promise(() =>
      stat(worktree.canonicalPath).then(
        (info) => info.isDirectory(),
        () => false,
      ),
    );
    if (!worktreeIsDirectory) return yield* repositoryContextFailure(sourceText("error.backend.worktreePathMissing"));

    const worktreeInspection = yield* Effect.promise(() => inspectGitRepository(worktree.canonicalPath));
    if (!worktreeInspection.isWorkingTree)
      return yield* repositoryContextFailure(sourceText("error.backend.repositoryNotGitWorkingTree"));

    return {
      cwd: worktree.canonicalPath,
      writableRoots: [worktree.canonicalPath, sharedRoot, ...existingAgentFolders(agent)],
      repositoryId: repository.id,
      projectFolders: yield* projectFolderPaths(database, repository.id, worktree.canonicalPath),
      projectInstructions: scope.projectId ? databaseProjectInstructions(database, scope.projectId) : null,
    } satisfies AgentExecutionContext;
  }

  const isDirectory = yield* Effect.promise(() =>
    stat(repository.canonicalPath).then(
      (info) => info.isDirectory(),
      () => false,
    ),
  );
  if (!isDirectory) return yield* repositoryContextFailure(sourceText("error.backend.repositoryPathMissing"));

  return {
    cwd: repository.canonicalPath,
    writableRoots: [repository.canonicalPath, sharedRoot, ...existingAgentFolders(agent)],
    repositoryId: repository.id,
    projectFolders: yield* projectFolderPaths(database, repository.id, repository.canonicalPath),
    projectInstructions: scope.projectId ? databaseProjectInstructions(database, scope.projectId) : null,
  } satisfies AgentExecutionContext;
});

function databaseProjectInstructions(
  database: OpenBotDatabase,
  projectId: string,
): { name: string; description: string } | null {
  const row = databaseRow(
    database.connection
      .prepare("SELECT name, description FROM projection_projects WHERE project_id = ?")
      .get(projectId),
  );
  if (!row) return null;
  return {
    name: requiredStringColumn(row, "name"),
    description: requiredStringColumn(row, "description"),
  };
}

const projectFolderPaths = Effect.fn("projectFolderPaths")(function* (
  database: OpenBotDatabase,
  repositoryId: string,
  primaryPath: string,
) {
  const siblingPaths = databaseProjectSiblingFolders(database, repositoryId, primaryPath);
  const existingSiblings = yield* Effect.promise(() =>
    Promise.all(
      siblingPaths.map((folder) =>
        stat(folder).then(
          (info) => (info.isDirectory() ? folder : null),
          () => null,
        ),
      ),
    ),
  );
  return [...new Set([primaryPath, ...existingSiblings.filter((folder): folder is string => folder !== null)])];
});

function databaseProjectSiblingFolders(database: OpenBotDatabase, repositoryId: string, primaryPath: string): string[] {
  const rows = database.connection
    .prepare(
      `SELECT DISTINCT r.canonical_path
       FROM projection_repositories r
       JOIN project_repositories pr1 ON pr1.repository_id = r.repository_id
       JOIN project_repositories pr2 ON pr2.project_id = pr1.project_id
       WHERE pr2.repository_id = ?
         AND r.host_id = ?
         AND r.canonical_path != ?`,
    )
    .all(repositoryId, LOCAL_HOST_ID, primaryPath);
  const paths: string[] = [];
  for (const row of rows) {
    const parsed = databaseRow(row);
    if (parsed) paths.push(requiredStringColumn(parsed, "canonical_path"));
  }
  return paths;
}

function databaseRepository(
  database: OpenBotDatabase,
  repositoryId: string,
): { id: string; hostId: string; canonicalPath: string } | null {
  const row = databaseRow(
    database.connection
      .prepare("SELECT repository_id, host_id, canonical_path FROM projection_repositories WHERE repository_id = ?")
      .get(repositoryId),
  );
  if (!row) return null;
  return {
    id: requiredStringColumn(row, "repository_id"),
    hostId: requiredStringColumn(row, "host_id"),
    canonicalPath: requiredStringColumn(row, "canonical_path"),
  };
}

function databaseWorktree(
  database: OpenBotDatabase,
  worktreeId: string,
): { repositoryId: string; canonicalPath: string } | null {
  const row = databaseRow(
    database.connection
      .prepare("SELECT repository_id, canonical_path FROM projection_worktrees WHERE worktree_id = ?")
      .get(worktreeId),
  );
  if (!row) return null;
  return {
    repositoryId: requiredStringColumn(row, "repository_id"),
    canonicalPath: requiredStringColumn(row, "canonical_path"),
  };
}
