import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentSummary } from "@openbot/contracts/ipc";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { CodingWorkflowStore } from "../src/backend/project/coding-workflow-store";
import { summarizeCrossRepoTask } from "../src/backend/project/cross-repo-coordinator";
import { DevelopmentTaskError, DevelopmentTaskStore } from "../src/backend/project/development-task-store";
import { inspectGitReview, readGitDiff, resolveSafeRepoFilePath } from "../src/backend/project/git-review";
import { parseGitHubRemote } from "../src/backend/project/github-review";
import { ProjectChannelStore } from "../src/backend/project/project-channel-store";
import { searchProjectFiles } from "../src/backend/project/project-file-search";
import { ProjectError, ProjectStore } from "../src/backend/project/project-store";
import { resolveAgentExecutionContext } from "../src/backend/project/repository-context-resolver";
import { RepositoryError, RepositoryStore } from "../src/backend/project/repository-store";
import { ThreadRepositoryScopeStore } from "../src/backend/project/thread-repository-scope";
import { WorktreeError, WorktreeStore } from "../src/backend/project/worktree-store";

const REPORT_DIRECTORY = resolve(import.meta.dirname, "../.openbot-build/project-workspace-e2e");
const SHARED_ROOT = "/tmp/openbot-project-workspace-e2e-shared";
const steps: { name: string; passed: boolean; error?: string }[] = [];
const notCovered: { name: string; reason: string }[] = [
  {
    name: "GitHub overview and pull request creation",
    reason: "fetchGitHubOverview and createGitHubPullRequest call the authenticated GitHub CLI against a real remote",
  },
];

async function step(name: string, run: () => Promise<void> | void): Promise<void> {
  try {
    await run();
    steps.push({ name, passed: true });
  } catch (error) {
    steps.push({ name, passed: false, error: messageOf(error) });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function rejects(run: () => Promise<unknown>, expected: (error: unknown) => boolean): Promise<void> {
  let thrown: unknown = null;
  try {
    await run();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown !== null, "expected a rejection");
  assert.ok(expected(thrown), `unexpected error: ${messageOf(thrown)}`);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd }).toString();
}

function agent(id: string, threadId: string): AgentSummary & { threadId: string } {
  return {
    id,
    provider: "codex",
    name: id,
    title: "",
    description: "",
    notifications: true,
    model: "gpt-5.6-luna",
    reasoningEffort: "medium",
    threadId,
    workspacePath: `/tmp/openbot-project-workspace-e2e-${id}`,
    preview: "",
    updatedAt: "2026-12-01T10:00:00.000Z",
    avatarSeed: id,
    avatarHue: null,
    avatarUrl: null,
  };
}

const runRoot = await realpath(await mkdtemp(join(tmpdir(), "openbot-project-workspace-e2e-")));
const repoRoot = join(runRoot, "repos");
await mkdir(repoRoot, { recursive: true });
let folderCount = 0;

async function createFolder(name: string): Promise<string> {
  folderCount += 1;
  const path = join(repoRoot, `${String(folderCount).padStart(2, "0")}-${name}`);
  await mkdir(path, { recursive: true });
  return path;
}

async function createGitRepo(name: string): Promise<string> {
  const path = await createFolder(name);
  git(path, ["init", "--quiet", "--initial-branch=main"]);
  git(path, ["config", "user.email", "test@example.com"]);
  git(path, ["config", "user.name", "Test"]);
  await writeFile(join(path, "MARKER.txt"), `marker: ${name}\n`);
  git(path, ["add", "-A"]);
  git(path, ["commit", "--quiet", "-m", "Initial commit"]);
  return path;
}

const database = new OpenBotDatabase(join(runRoot, "database"));
await runCauseEffect(database.initialize());
try {
  const projects = new ProjectStore(database);
  const repositories = new RepositoryStore(database);
  const worktrees = new WorktreeStore(database, repositories);
  const scopes = new ThreadRepositoryScopeStore(database);
  const tasks = new DevelopmentTaskStore(database);
  const workflows = new CodingWorkflowStore(tasks);
  const projectChannels = new ProjectChannelStore(database);
  const agents = {
    isolationA: agent("isolation-a", "thread-isolation-a"),
    isolationB: agent("isolation-b", "thread-isolation-b"),
    unscoped: agent("unscoped", "thread-unscoped"),
    missing: agent("missing", "thread-missing"),
    worktree: agent("worktree", "thread-worktree"),
    multi: agent("multi", "thread-multi"),
    remote: agent("remote", "thread-remote"),
    search: agent("search", "thread-search"),
  };
  database.replaceAgents("project-workspace-e2e", Object.values(agents), "agents.imported");
  const workspace = projects.ensureDefaultWorkspace();

  await step("the default workspace is created once and reused", () => {
    assert.equal(projects.ensureDefaultWorkspace().id, workspace.id);
    assert.equal(projects.listWorkspaces().length, 1);
  });

  await step("projects are created with increasing sort order", () => {
    const first = projects.createProject({ workspaceId: workspace.id, name: "Sort A" });
    const second = projects.createProject({ workspaceId: workspace.id, name: "Sort B" });
    assert.equal(second.sortOrder, first.sortOrder + 1);
  });

  await step("a project for a missing workspace is refused", () => {
    assert.throws(() => projects.createProject({ workspaceId: "workspace-missing", name: "Orphan" }), ProjectError);
  });

  await step("an update changes only the given fields", () => {
    const project = projects.createProject({ workspaceId: workspace.id, name: "Update", description: "Original" });
    const updated = projects.updateProject({ projectId: project.id, pinned: true });
    assert.equal(updated.name, "Update");
    assert.equal(updated.description, "Original");
    assert.equal(updated.pinned, true);
  });

  await step("a project is archived and restored without loss", () => {
    const project = projects.createProject({ workspaceId: workspace.id, name: "Archive" });
    projects.archiveProject(project.id);
    assert.equal(
      projects.listProjects(workspace.id).some((entry) => entry.id === project.id),
      false,
    );
    assert.equal(
      projects.listProjects(workspace.id, { includeArchived: true }).some((entry) => entry.id === project.id),
      true,
    );
    assert.notEqual(projects.getProject(project.id)?.archivedAt ?? null, null);
    projects.restoreProject(project.id);
    assert.equal(projects.getProject(project.id)?.archivedAt ?? null, null);
  });

  await step("projects are reordered", () => {
    const reorderWorkspace = projects.listProjects(workspace.id).map((project) => project.id);
    const reversed = [...reorderWorkspace].reverse();
    projects.reorderProjects(workspace.id, reversed);
    assert.deepEqual(
      projects.listProjects(workspace.id).map((project) => project.id),
      reversed,
    );
  });

  await step("update, archive and restore of a missing project are refused", () => {
    assert.throws(() => projects.updateProject({ projectId: "project-missing", name: "Any" }), ProjectError);
    assert.throws(() => projects.archiveProject("project-missing"), ProjectError);
    assert.throws(() => projects.restoreProject("project-missing"), ProjectError);
  });

  const importProject = projects.createProject({ workspaceId: workspace.id, name: "Import" });

  await step("a real Git repository is imported with its metadata", async () => {
    const path = await createGitRepo("import");
    const repository = await repositories.importRepository(importProject.id, path);
    assert.equal(repository.currentBranch, "main");
    assert.equal(repository.health, "available");
    assert.equal(repository.dirty, false);
    assert.equal(repository.canonicalPath, path);
  });

  await step("a non-Git folder is imported as an available project folder", async () => {
    const path = await createFolder("plain-folder");
    const repository = await repositories.importRepository(importProject.id, path);
    assert.equal(repository.currentBranch, null);
    assert.equal(repository.dirty, null);
    assert.equal(repository.health, "available");
  });

  await step("a path that does not exist is refused", async () => {
    await rejects(
      () => repositories.importRepository(importProject.id, join(runRoot, "no-such-folder")),
      (error) => error instanceof RepositoryError,
    );
  });

  await step("the same repository in a second project reuses one registration", async () => {
    const path = await createGitRepo("shared");
    const projectA = projects.createProject({ workspaceId: workspace.id, name: "Shared A" });
    const projectB = projects.createProject({ workspaceId: workspace.id, name: "Shared B" });
    const fromA = await repositories.importRepository(projectA.id, path);
    const fromB = await repositories.importRepository(projectB.id, path);
    assert.equal(fromB.id, fromA.id);
    assert.equal(repositories.listRepositoriesForProject(projectA.id).length, 1);
    assert.equal(repositories.listRepositoriesForProject(projectB.id).length, 1);
  });

  await step("the same repository in the same project twice is refused", async () => {
    const path = await createGitRepo("twice");
    const project = projects.createProject({ workspaceId: workspace.id, name: "Twice" });
    await repositories.importRepository(project.id, path);
    await rejects(
      () => repositories.importRepository(project.id, path),
      (error) => error instanceof RepositoryError,
    );
  });

  await step("a refresh detects a dirty working tree and keeps the files", async () => {
    const path = await createGitRepo("dirty");
    const project = projects.createProject({ workspaceId: workspace.id, name: "Dirty" });
    const repository = await repositories.importRepository(project.id, path);
    await writeFile(join(path, "untracked.txt"), "work in progress");
    const refreshed = await repositories.refreshRepository(repository.id);
    assert.equal(refreshed.dirty, true);
    assert.equal(refreshed.health, "dirty");
    assert.equal(await readFile(join(path, "untracked.txt"), "utf8"), "work in progress");
  });

  await step("a refresh marks a removed folder missing and keeps the registration", async () => {
    const path = await createGitRepo("vanishing");
    const project = projects.createProject({ workspaceId: workspace.id, name: "Vanishing" });
    const repository = await repositories.importRepository(project.id, path);
    await rm(path, { recursive: true, force: true });
    const refreshed = await repositories.refreshRepository(repository.id);
    assert.equal(refreshed.health, "missing");
    assert.notEqual(repositories.getRepository(repository.id), null);
  });

  await step("a detach removes only the project link", async () => {
    const path = await createGitRepo("detach");
    const project = projects.createProject({ workspaceId: workspace.id, name: "Detach" });
    const repository = await repositories.importRepository(project.id, path);
    repositories.detachRepository(project.id, repository.id);
    assert.equal(repositories.listRepositoriesForProject(project.id).length, 0);
    assert.notEqual(repositories.getRepository(repository.id), null);
    assert.equal(await exists(join(path, "MARKER.txt")), true);
  });

  const contextProject = projects.createProject({ workspaceId: workspace.id, name: "Context" });

  await step("two scoped threads resolve to their own repositories with no cross-repository cwd", async () => {
    const repoA = await repositories.importRepository(contextProject.id, await createGitRepo("context-a"));
    const repoB = await repositories.importRepository(contextProject.id, await createGitRepo("context-b"));
    scopes.setScope(agents.isolationA.threadId, contextProject.id, repoA.id);
    scopes.setScope(agents.isolationB.threadId, contextProject.id, repoB.id);
    const contextA = await runCauseEffect(
      resolveAgentExecutionContext(database, agents.isolationA, agents.isolationA.threadId, SHARED_ROOT),
    );
    const contextB = await runCauseEffect(
      resolveAgentExecutionContext(database, agents.isolationB, agents.isolationB.threadId, SHARED_ROOT),
    );
    assert.equal(contextA.cwd, repoA.canonicalPath);
    assert.equal(contextB.cwd, repoB.canonicalPath);
    assert.equal(contextA.repositoryId, repoA.id);
    assert.equal(contextB.repositoryId, repoB.id);
    assert.ok(contextA.writableRoots.includes(repoA.canonicalPath));
    assert.ok(!contextA.writableRoots.includes(repoB.canonicalPath));
    assert.ok(!contextB.writableRoots.includes(repoA.canonicalPath));
  });

  await step("an unscoped thread resolves to the agent workspace", async () => {
    for (const threadId of [agents.unscoped.threadId, undefined]) {
      const context = await runCauseEffect(
        resolveAgentExecutionContext(database, agents.unscoped, threadId, SHARED_ROOT),
      );
      assert.equal(context.cwd, agents.unscoped.workspacePath);
      assert.equal(context.repositoryId, null);
      assert.ok(context.writableRoots.includes(agents.unscoped.workspacePath));
      assert.ok(context.writableRoots.includes(SHARED_ROOT));
    }
  });

  await step("a scoped thread whose repository folder is removed fails explicitly", async () => {
    const path = await createGitRepo("context-missing");
    const repository = await repositories.importRepository(contextProject.id, path);
    scopes.setScope(agents.missing.threadId, contextProject.id, repository.id);
    await rm(path, { recursive: true, force: true });
    await rejects(
      () =>
        runCauseEffect(resolveAgentExecutionContext(database, agents.missing, agents.missing.threadId, SHARED_ROOT)),
      (error) => messageOf(error).includes("This folder does not exist."),
    );
  });

  await step("a non-Git scoped folder lists sibling folders without widening writable roots", async () => {
    const project = projects.createProject({ workspaceId: workspace.id, name: "Multi folder" });
    const gitRepo = await repositories.importRepository(project.id, await createGitRepo("multi-git"));
    const plain = await repositories.importRepository(project.id, await createFolder("multi-plain"));
    scopes.setScope(agents.multi.threadId, project.id, plain.id);
    const context = await runCauseEffect(
      resolveAgentExecutionContext(database, agents.multi, agents.multi.threadId, SHARED_ROOT),
    );
    assert.equal(context.cwd, plain.canonicalPath);
    assert.ok(context.writableRoots.includes(plain.canonicalPath));
    assert.ok(!context.writableRoots.includes(gitRepo.canonicalPath));
    const projectFolders = context.projectFolders ?? [];
    assert.ok(projectFolders.includes(plain.canonicalPath));
    assert.ok(projectFolders.includes(gitRepo.canonicalPath));
  });

  await step("a repository on a remote host is refused on the local computer", async () => {
    const repository = await repositories.importRepository(contextProject.id, await createGitRepo("remote-host"));
    database.connection
      .prepare("UPDATE projection_repositories SET host_id = ? WHERE repository_id = ?")
      .run("remote-vps-1", repository.id);
    scopes.setScope(agents.remote.threadId, contextProject.id, repository.id);
    await rejects(
      () => runCauseEffect(resolveAgentExecutionContext(database, agents.remote, agents.remote.threadId, SHARED_ROOT)),
      (error) =>
        messageOf(error).includes(
          "This repository belongs to a remote execution host and cannot run on the local computer.",
        ),
    );
  });

  const worktreeProject = projects.createProject({ workspaceId: workspace.id, name: "Worktrees" });
  const worktreeRepoPath = await createGitRepo("worktree-primary");
  const worktreeRepo = await repositories.importRepository(worktreeProject.id, worktreeRepoPath);

  await step("two worktrees on two branches are isolated and the primary tree is unchanged", async () => {
    const worktreeA = await worktrees.createWorktree(worktreeRepo.id, "feat/timeline-editor", null);
    const worktreeB = await worktrees.createWorktree(worktreeRepo.id, "feature-b", null);
    assert.equal(worktreeA.branchName, "feat/timeline-editor");
    assert.equal(worktreeA.lifecycleStatus, "active");
    assert.notEqual(worktreeA.canonicalPath, worktreeRepo.canonicalPath);
    assert.notEqual(worktreeA.canonicalPath, worktreeB.canonicalPath);
    await writeFile(join(worktreeA.canonicalPath, "only-in-a.txt"), "a");
    await writeFile(join(worktreeB.canonicalPath, "only-in-b.txt"), "b");
    assert.equal(await exists(join(worktreeB.canonicalPath, "only-in-a.txt")), false);
    assert.equal(await exists(join(worktreeA.canonicalPath, "only-in-b.txt")), false);
    assert.equal(await exists(join(worktreeRepoPath, "only-in-a.txt")), false);
    assert.equal(git(worktreeRepoPath, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(), "main");
    assert.equal(git(worktreeRepoPath, ["status", "--porcelain"]).trim(), "");
    assert.equal(worktrees.listWorktreesForRepository(worktreeRepo.id).length, 2);
  });

  await step("a branch name with directory traversal is refused", async () => {
    const before = worktrees.listWorktreesForRepository(worktreeRepo.id).length;
    await rejects(
      () => worktrees.createWorktree(worktreeRepo.id, "../../etc/evil", null),
      (error) => error instanceof WorktreeError,
    );
    assert.equal(worktrees.listWorktreesForRepository(worktreeRepo.id).length, before);
  });

  await step("a worktree on an existing branch name is refused", async () => {
    await worktrees.createWorktree(worktreeRepo.id, "feature-x", null);
    await rejects(
      () => worktrees.createWorktree(worktreeRepo.id, "feature-x", null),
      (error) => error instanceof WorktreeError,
    );
  });

  await step("a dirty worktree is not removed without force and keeps its files", async () => {
    const worktree = await worktrees.createWorktree(worktreeRepo.id, "feature-dirty", null);
    await writeFile(join(worktree.canonicalPath, "uncommitted.txt"), "work in progress");
    await rejects(
      () => worktrees.removeWorktree(worktree.id, false),
      (error) => error instanceof WorktreeError,
    );
    assert.notEqual(worktrees.getWorktree(worktree.id), null);
    assert.equal(await readFile(join(worktree.canonicalPath, "uncommitted.txt"), "utf8"), "work in progress");
    await worktrees.removeWorktree(worktree.id, true);
    assert.equal(worktrees.getWorktree(worktree.id), null);
    assert.equal(await exists(worktree.canonicalPath), false);
  });

  await step("a clean worktree is removed without force", async () => {
    const worktree = await worktrees.createWorktree(worktreeRepo.id, "feature-clean", null);
    await worktrees.removeWorktree(worktree.id, false);
    assert.equal(worktrees.getWorktree(worktree.id), null);
    assert.equal(await exists(worktree.canonicalPath), false);
  });

  await step("a worktree removed outside the application is marked stale and kept", async () => {
    const worktree = await worktrees.createWorktree(worktreeRepo.id, "feature-stale", null);
    await rm(worktree.canonicalPath, { recursive: true, force: true });
    const refreshed = await worktrees.refreshWorktree(worktree.id);
    assert.equal(refreshed.lifecycleStatus, "stale");
    assert.notEqual(worktrees.getWorktree(worktree.id), null);
  });

  await step("a worktree created outside the application is detected", async () => {
    const outside = join(runRoot, "outside-worktree");
    git(worktreeRepoPath, ["worktree", "add", "--quiet", "-b", "outside-branch", outside]);
    const untracked = await worktrees.listUntrackedWorktreePaths(worktreeRepo.id);
    assert.ok(untracked.includes(await realpath(outside)));
  });

  await step("a worktree-scoped thread resolves to the worktree and a repository scope to the root", async () => {
    const worktree = await worktrees.createWorktree(worktreeRepo.id, "feature-scope", null);
    scopes.setScope(agents.worktree.threadId, worktreeProject.id, worktreeRepo.id, worktree.id);
    const scoped = await runCauseEffect(
      resolveAgentExecutionContext(database, agents.worktree, agents.worktree.threadId, SHARED_ROOT),
    );
    assert.equal(scoped.cwd, worktree.canonicalPath);
    assert.equal(scoped.repositoryId, worktreeRepo.id);
    assert.ok(scoped.writableRoots.includes(worktree.canonicalPath));
    scopes.setScope(agents.worktree.threadId, worktreeProject.id, worktreeRepo.id);
    const rootScoped = await runCauseEffect(
      resolveAgentExecutionContext(database, agents.worktree, agents.worktree.threadId, SHARED_ROOT),
    );
    assert.equal(rootScoped.cwd, worktreeRepo.canonicalPath);
  });

  const taskProject = projects.createProject({ workspaceId: workspace.id, name: "Tasks" });

  await step("a development task is created, updated and archived", () => {
    const created = tasks.createTask({
      projectId: taskProject.id,
      title: "Add Kanban board",
      taskType: "feature",
      priority: "p1",
    });
    assert.equal(created.status, "backlog");
    assert.equal(created.priority, "p1");
    const updated = tasks.updateTask({
      taskId: created.id,
      status: "in-progress",
      acceptanceCriteria: "Board renders all columns.",
    });
    assert.equal(updated.status, "in-progress");
    assert.equal(updated.acceptanceCriteria, "Board renders all columns.");
    tasks.archiveTask(created.id);
    assert.equal(
      tasks.listTasksForProject(taskProject.id).some((task) => task.id === created.id),
      false,
    );
    assert.equal(
      tasks.listTasksForProject(taskProject.id, true).some((task) => task.id === created.id),
      true,
    );
  });

  await step("a coding task needs test evidence to be done and a research task does not", () => {
    const coding = tasks.createTask({ projectId: taskProject.id, title: "Fix crash", taskType: "bug" });
    assert.throws(() => tasks.updateTask({ taskId: coding.id, status: "done" }), DevelopmentTaskError);
    const done = tasks.updateTask({ taskId: coding.id, status: "done", testEvidence: "5 passed" });
    assert.equal(done.status, "done");
    assert.notEqual(done.completedAt, null);
    assert.equal(tasks.updateTask({ taskId: coding.id, status: "in-progress" }).completedAt, null);
    const research = tasks.createTask({ projectId: taskProject.id, title: "Audit API", taskType: "research" });
    assert.equal(tasks.updateTask({ taskId: research.id, status: "done" }).status, "done");
  });

  await step("task dependencies are added and removed and cycles are refused", () => {
    const taskA = tasks.createTask({ projectId: taskProject.id, title: "Task A" });
    const taskB = tasks.createTask({ projectId: taskProject.id, title: "Task B" });
    const taskC = tasks.createTask({ projectId: taskProject.id, title: "Task C" });
    tasks.addDependency(taskB.id, taskA.id);
    tasks.addDependency(taskC.id, taskB.id);
    assert.deepEqual(tasks.listDependencies(taskC.id), [taskB.id]);
    assert.throws(() => tasks.addDependency(taskA.id, taskA.id), DevelopmentTaskError);
    assert.throws(() => tasks.addDependency(taskA.id, taskC.id), DevelopmentTaskError);
    tasks.removeDependency(taskC.id, taskB.id);
    assert.deepEqual(tasks.listDependencies(taskC.id), []);
  });

  await step("a coding workflow runs from plan to human approval", async () => {
    const repository = await repositories.importRepository(taskProject.id, await createGitRepo("workflow"));
    const task = tasks.createTask({ projectId: taskProject.id, repositoryId: repository.id, title: "Add feature" });
    let run = workflows.startRun({ taskId: task.id });
    assert.equal(run.currentStep, "plan");
    assert.equal(run.repositoryId, repository.id);
    run = workflows.advanceRun({ runId: run.id });
    assert.equal(run.currentStep, "worktree");
    run = workflows.advanceRun({ runId: run.id });
    assert.equal(run.currentStep, "implement");
    run = workflows.advanceRun({ runId: run.id });
    assert.equal(run.currentStep, "test");
    run = workflows.advanceRun({ runId: run.id, testsPassed: true });
    assert.equal(run.currentStep, "review");
    run = workflows.advanceRun({ runId: run.id, reviewPassed: true });
    assert.equal(run.currentStep, "approval");
    assert.equal(run.status, "awaiting-approval");
    run = workflows.advanceRun({ runId: run.id, approved: true });
    assert.equal(run.status, "completed");
    assert.equal(tasks.requireTask(task.id).status, "ready-to-merge");
  });

  await step("a failed test blocks the task and review loops are bounded", async () => {
    const repository = await repositories.importRepository(taskProject.id, await createGitRepo("workflow-fail"));
    const task = tasks.createTask({ projectId: taskProject.id, repositoryId: repository.id, title: "Fix bug" });
    let run = workflows.startRun({ taskId: task.id, maxReviewIterations: 2 });
    run = workflows.advanceRun({ runId: run.id });
    run = workflows.advanceRun({ runId: run.id });
    run = workflows.advanceRun({ runId: run.id });
    const failed = workflows.advanceRun({ runId: run.id, testsPassed: false, note: "tests failed" });
    assert.equal(failed.status, "failed");
    assert.equal(tasks.requireTask(task.id).status, "blocked");
    let review = workflows.startRun({ taskId: task.id, maxReviewIterations: 2 });
    review = workflows.advanceRun({ runId: review.id });
    review = workflows.advanceRun({ runId: review.id });
    review = workflows.advanceRun({ runId: review.id });
    review = workflows.advanceRun({ runId: review.id, testsPassed: true });
    review = workflows.advanceRun({ runId: review.id, reviewPassed: false });
    assert.equal(review.currentStep, "implement");
    assert.equal(review.reviewIteration, 1);
    review = workflows.advanceRun({ runId: review.id });
    review = workflows.advanceRun({ runId: review.id, testsPassed: true });
    review = workflows.advanceRun({ runId: review.id, reviewPassed: false });
    assert.equal(review.status, "failed");
    assert.equal(review.failureReason, "Maximum review iterations reached.");
  });

  await step("a cross-repository parent task gives the merge order and progress", async () => {
    const backend = await repositories.importRepository(taskProject.id, await createGitRepo("cross-backend"));
    const desktop = await repositories.importRepository(taskProject.id, await createGitRepo("cross-desktop"));
    const parent = tasks.createTask({ projectId: taskProject.id, title: "Implement new media API" });
    const backendTask = tasks.createTask({
      projectId: taskProject.id,
      repositoryId: backend.id,
      parentTaskId: parent.id,
      title: "Backend endpoint",
    });
    const desktopTask = tasks.createTask({
      projectId: taskProject.id,
      repositoryId: desktop.id,
      parentTaskId: parent.id,
      title: "Desktop client",
    });
    tasks.addDependency(desktopTask.id, backendTask.id);
    const partial = summarizeCrossRepoTask(tasks, parent.id);
    assert.equal(partial.subtasks.length, 2);
    assert.deepEqual(partial.mergeOrder, [backendTask.id, desktopTask.id]);
    assert.equal(partial.completedCount, 0);
    assert.equal(partial.allSubtasksDone, false);
    tasks.updateTask({ taskId: backendTask.id, status: "done", testEvidence: "passed" });
    tasks.updateTask({ taskId: desktopTask.id, status: "ready-to-merge" });
    const finished = summarizeCrossRepoTask(tasks, parent.id);
    assert.equal(finished.completedCount, 2);
    assert.equal(finished.allSubtasksDone, true);
  });

  await step("git review shows modified, staged and untracked files and the commit history", async () => {
    const path = await createGitRepo("review");
    await writeFile(join(path, "MARKER.txt"), "changed\n");
    await writeFile(join(path, "staged.txt"), "staged\n");
    git(path, ["add", "staged.txt"]);
    await writeFile(join(path, "untracked.txt"), "untracked\n");
    const snapshot = await inspectGitReview(path);
    assert.equal(snapshot.currentBranch, "main");
    assert.equal(snapshot.hasConflicts, false);
    assert.equal(snapshot.commits.length, 1);
    assert.equal(snapshot.commits[0]?.subject, "Initial commit");
    for (const expected of [
      { path: "MARKER.txt", status: "modified", staged: false },
      { path: "staged.txt", status: "added", staged: true },
      { path: "untracked.txt", status: "untracked", staged: false },
    ]) {
      assert.ok(
        snapshot.files.some(
          (file) => file.path === expected.path && file.status === expected.status && file.staged === expected.staged,
        ),
        `missing ${expected.path}`,
      );
    }
    const unstaged = await readGitDiff(path, { filePath: "MARKER.txt", staged: false });
    assert.ok(unstaged.diff.includes("+changed"));
    assert.equal(unstaged.truncated, false);
    const staged = await readGitDiff(path, { filePath: "staged.txt", staged: true });
    assert.ok(staged.diff.includes("+staged"));
  });

  await step("git review refuses a diff path outside the repository", async () => {
    const path = await createGitRepo("review-traversal");
    assert.equal(resolveSafeRepoFilePath(path, "../../etc/passwd"), null);
    const blocked = await readGitDiff(path, { filePath: "../../etc/passwd", staged: false });
    assert.equal(blocked.diff, "");
  });

  await step("the GitHub owner and name come from the repository remote", async () => {
    const path = await createGitRepo("remote-url");
    git(path, ["remote", "add", "origin", "git@github.com:yadenmustopa/ManageBot.git"]);
    assert.deepEqual(parseGitHubRemote(git(path, ["remote", "get-url", "origin"]).trim()), {
      owner: "yadenmustopa",
      repo: "ManageBot",
    });
    git(path, ["remote", "set-url", "origin", "https://github.com/nightly-labs/openbot.git"]);
    assert.deepEqual(parseGitHubRemote(git(path, ["remote", "get-url", "origin"]).trim()), {
      owner: "nightly-labs",
      repo: "openbot",
    });
    git(path, ["remote", "set-url", "origin", "https://gitlab.com/org/repo.git"]);
    assert.equal(parseGitHubRemote(git(path, ["remote", "get-url", "origin"]).trim()), null);
  });

  await step("project channels are attached, made default and detached", () => {
    const project = projects.createProject({ workspaceId: workspace.id, name: "Channels" });
    const insert = database.connection.prepare(
      "INSERT INTO projection_channels (channel_id, channel_json) VALUES (?, ?)",
    );
    insert.run("project-workspace-e2e-ch-1", JSON.stringify({ id: "project-workspace-e2e-ch-1", name: "general" }));
    insert.run("project-workspace-e2e-ch-2", JSON.stringify({ id: "project-workspace-e2e-ch-2", name: "dev" }));
    const afterFirst = projectChannels.attachChannel(project.id, "project-workspace-e2e-ch-1");
    assert.equal(afterFirst.length, 1);
    assert.equal(afterFirst[0]?.isDefault, true);
    const afterSecond = projectChannels.attachChannel(project.id, "project-workspace-e2e-ch-2");
    assert.equal(afterSecond.length, 2);
    assert.equal(afterSecond.find((entry) => entry.channelId === "project-workspace-e2e-ch-2")?.isDefault, false);
    const afterDefault = projectChannels.setDefaultChannel(project.id, "project-workspace-e2e-ch-2");
    assert.equal(afterDefault.find((entry) => entry.channelId === "project-workspace-e2e-ch-2")?.isDefault, true);
    assert.equal(afterDefault.find((entry) => entry.channelId === "project-workspace-e2e-ch-1")?.isDefault, false);
    const afterDetach = projectChannels.detachChannel(project.id, "project-workspace-e2e-ch-2");
    assert.equal(afterDetach.length, 1);
    assert.equal(afterDetach[0]?.channelId, "project-workspace-e2e-ch-1");
    assert.equal(afterDetach[0]?.isDefault, true);
  });

  await step("file search covers all project folders and skips ignored directories", async () => {
    const project = projects.createProject({ workspaceId: workspace.id, name: "Search" });
    const folderA = await createFolder("search-a");
    const folderB = await createFolder("search-b");
    await mkdir(join(folderA, "src"), { recursive: true });
    await mkdir(join(folderA, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(folderA, "src", "app-config.ts"), "export const x = 1;\n");
    await writeFile(join(folderA, "node_modules", "pkg", "ignored-config.ts"), "export const y = 2;\n");
    await mkdir(join(folderB, "docs"), { recursive: true });
    await writeFile(join(folderB, "docs", "api-config.md"), "# API Config\n");
    const repoA = await repositories.importRepository(project.id, folderA);
    await repositories.importRepository(project.id, folderB);
    scopes.setScope(agents.search.threadId, project.id, repoA.id);
    const results = await searchProjectFiles(scopes, repositories, {
      threadId: agents.search.threadId,
      query: "config",
    });
    assert.deepEqual(
      results.map((item) => item.relativePath),
      ["src/app-config.ts", "docs/api-config.md"],
    );
  });
} finally {
  database.close();
  await rm(runRoot, { recursive: true, force: true });
}

const failed = steps.filter((entry) => !entry.passed);
await mkdir(REPORT_DIRECTORY, { recursive: true });
await writeFile(
  resolve(REPORT_DIRECTORY, "report.json"),
  `${JSON.stringify({ passed: failed.length === 0, steps, notCovered }, null, 2)}\n`,
);
for (const entry of failed) process.stderr.write(`FAIL ${entry.name}: ${entry.error}\n`);
process.stdout.write(`${steps.length - failed.length}/${steps.length} steps passed\n`);
if (failed.length > 0) process.exitCode = 1;
