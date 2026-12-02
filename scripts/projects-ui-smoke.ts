import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createOpenBotLogger } from "@openbot/logging";
import type { Page } from "playwright-core";
import { assertMutationAllowed, connectToDevApp } from "./dev-automation/cdp-client";
import { readDevInstanceRecords } from "./dev-automation/instance-registry";

const OUT = resolve(import.meta.dirname, "../.openbot-build/projects-ui-smoke");
const instances = readDevInstanceRecords().filter(
  (record) => record.service === "app" && resolve(record.projectRoot) === resolve(process.cwd()),
);
assert.equal(instances.length, 1, "Start one dev app for this worktree first.");
const instance = instances[0];
assert.ok(instance);
assertMutationAllowed({
  command: "projects-ui-smoke",
  allowMutations: process.argv.includes("--allow-mutations"),
  instanceNamed: true,
  target: instance.instanceId,
});

interface Scenario {
  name: string;
  passed: boolean;
  error?: string;
}

const suffix = Date.now().toString(36);
const projectName = `Smoke project ${suffix}`;
const agentName = `Smoke agent ${suffix}`;
const repoRoot = mkdtempSync(join(tmpdir(), "openbot-projects-ui-smoke-"));
const repoPath = join(repoRoot, `smoke-repo-${suffix}`);
const missingPath = join(repoRoot, "does-not-exist");
const scenarios: Scenario[] = [];
let failed = false;

function git(args: string[]) {
  execFileSync("git", args, { cwd: repoPath, stdio: "ignore" });
}

mkdirSync(repoPath);
git(["init", "--quiet", "--initial-branch=main"]);
git(["config", "user.email", "smoke@example.com"]);
git(["config", "user.name", "Smoke"]);
writeFileSync(join(repoPath, "MARKER.txt"), `marker ${suffix}\n`);
git(["add", "-A"]);
git(["commit", "--quiet", "-m", "Initial commit"]);

const logger = createOpenBotLogger("projects-ui-smoke");
const session = await connectToDevApp(instance.remoteDebuggingPort, logger, {
  expectedRendererPort: instance.rendererPort,
  ownerPid: instance.pid,
});

async function scenario(name: string, run: () => Promise<void>) {
  if (failed) {
    scenarios.push({ name, passed: false, error: "skipped after an earlier failure" });
    return;
  }
  try {
    await run();
    scenarios.push({ name, passed: true });
  } catch (error) {
    failed = true;
    scenarios.push({ name, passed: false, error: error instanceof Error ? error.message : String(error) });
  }
}

async function dismissToasts(page: Page) {
  const close = page.getByRole("button", { name: "Close notification", exact: true });
  while ((await close.count()) > 0) {
    await close.first().click({ force: true });
    await page.waitForFunction(
      (before) =>
        document.querySelectorAll('[aria-label="Close notification"]').length < before ||
        document.querySelectorAll('[aria-label="Close notification"]').length === 0,
      await close.count(),
    );
  }
}

const page = session.page;
const rail = page.getByRole("navigation", { name: "Pages", exact: true });
const railButton = (name: string) => rail.getByRole("button", { name, exact: true });
const projectNav = page.getByRole("navigation", { name: "Projects", exact: true });
const dashboard = page.getByRole("region", { name: "Project dashboard", exact: true });
const conversation = page.getByRole("main", { name: "Conversation", exact: true });
const repositoryRow = () => dashboard.locator(".project-repository-item").filter({ hasText: repoPath });
let projectCreated = false;
let repositoryImported = false;

async function openProjects() {
  await railButton("Projects").click();
  await projectNav.waitFor();
  await dismissToasts(page);
}

try {
  await scenario("create a project", async () => {
    await openProjects();
    await projectNav.getByRole("button", { name: "New project", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New project", exact: true });
    await dialog.waitFor();
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(projectName);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    projectCreated = true;
    await dashboard.getByRole("heading", { name: projectName, exact: true }).waitFor();
    assert.equal(
      await projectNav.getByRole("button", { name: projectName }).getAttribute("aria-current"),
      "true",
      "The new project is not the active project.",
    );
  });

  await scenario("import a Git repository and show its branch and health", async () => {
    await dismissToasts(page);
    await dashboard.getByRole("button", { name: "Import repository", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Import repository", exact: true });
    await dialog.waitFor();
    await dialog.getByRole("textbox", { name: "Folder", exact: true }).fill(repoPath);
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    repositoryImported = true;
    await repositoryRow().waitFor();
    const text = await repositoryRow().innerText();
    assert.ok(text.includes("main"), `The repository row does not show the branch: ${text}`);
    assert.ok(text.includes("Available"), `The repository row does not show the health: ${text}`);
  });

  await scenario("import a missing folder and show a clean error", async () => {
    await dismissToasts(page);
    await dashboard.getByRole("button", { name: "Import repository", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Import repository", exact: true });
    await dialog.waitFor();
    await dialog.getByRole("textbox", { name: "Folder", exact: true }).fill(missingPath);
    await dialog.getByRole("button", { name: "Import", exact: true }).click();
    const alert = dialog.getByRole("alert");
    await alert.waitFor();
    const message = (await alert.innerText()).trim();
    assert.equal(message, "This folder does not exist.");
    assert.ok(!message.includes("Error invoking remote method"), `The error shows IPC framing: ${message}`);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
  });

  await scenario("keep the active project after a renderer reload", async () => {
    await page.reload();
    await rail.waitFor();
    await openProjects();
    const item = projectNav.getByRole("button", { name: projectName });
    await item.waitFor();
    assert.equal(await item.getAttribute("aria-current"), "true", "The active project was not restored.");
    await dashboard.getByRole("heading", { name: projectName, exact: true }).waitFor();
    await repositoryRow().waitFor();
  });

  await scenario("start a repository-scoped session and show the context badge", async () => {
    await dismissToasts(page);
    await repositoryRow().getByRole("button", { name: "New coding session", exact: true }).click();
    const setup = page.getByRole("main", { name: "Create a new agent", exact: true });
    await setup.waitFor();
    await setup.getByRole("textbox", { name: "Name", exact: true }).fill(agentName);
    await setup.getByRole("button", { name: "Create agent", exact: true }).click();
    await conversation.getByRole("heading", { name: agentName }).waitFor();
    const badge = conversation.getByRole("region", { name: "Repository context", exact: true });
    await badge.waitFor();
    const text = await badge.innerText();
    assert.ok(text.includes(projectName), `The badge does not show the project: ${text}`);
    assert.ok(text.includes(`smoke-repo-${suffix}`), `The badge does not show the repository: ${text}`);
    assert.ok(text.includes("main"), `The badge does not show the branch: ${text}`);
    const stop = conversation.getByRole("button", { name: "Stop agent", exact: true });
    if ((await stop.count()) > 0) await stop.click();
  });

  await scenario("show no badge in an unscoped conversation", async () => {
    const chats = page.getByRole("navigation", { name: "Chat list", exact: true });
    const unscoped = chats
      .getByRole("button")
      .filter({ hasNotText: agentName })
      .filter({ has: page.locator("strong") })
      .first();
    const unscopedName = (await unscoped.locator("strong").first().innerText()).trim();
    await unscoped.click();
    await conversation.getByRole("heading", { name: unscopedName }).first().waitFor();
    await conversation.getByRole("region", { name: "Repository context", exact: true }).waitFor({ state: "detached" });
    assert.equal(await conversation.getByText(projectName).count(), 0, "An unscoped conversation shows the badge.");
  });

  await scenario("remove the repository and archive the project", async () => {
    await openProjects();
    await projectNav.getByRole("button", { name: projectName }).click();
    await dashboard.getByRole("heading", { name: projectName, exact: true }).waitFor();
    await repositoryRow().getByRole("button", { name: "Remove from project", exact: true }).click();
    await repositoryRow().waitFor({ state: "detached" });
    repositoryImported = false;
    await dashboard.getByRole("button", { name: "Rename & edit", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Edit project", exact: true });
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Archive project", exact: true }).click();
    await projectNav.getByRole("button", { name: projectName }).waitFor({ state: "detached" });
    projectCreated = false;
  });
} finally {
  await session.close();
  rmSync(repoRoot, { recursive: true, force: true });
  const report = {
    passed: !failed,
    instanceId: instance.instanceId,
    projectName,
    agentName,
    leftovers: { project: projectCreated, repository: repositoryImported, agent: agentName },
    scenarios,
  };
  mkdirSync(OUT, { recursive: true });
  writeFileSync(resolve(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (failed) process.exitCode = 1;
}
