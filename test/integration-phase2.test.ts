import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, cp, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeSkillFixture } from "../src/skills/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "test", "fixtures", "markdown");

let client: Client;
let workspace: string;
let sessionsDir: string;

function structured(result: unknown): Record<string, any> {
  return ((result as { structuredContent?: unknown }).structuredContent ?? {}) as Record<string, any>;
}

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  return { ...env, ...extra };
}

before(async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mattskills-phase2-"));
  workspace = path.join(base, "workspace 项目");
  sessionsDir = path.join(base, "sessions");
  const dataDir = path.join(base, "data");
  const skillsDir = path.join(base, "skills");
  await cp(fixture, workspace, { recursive: true });
  await writeSkillFixture(skillsDir);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    path.join(sessionsDir, "phase2.jsonl"),
    [
      JSON.stringify({ timestamp: new Date(Date.now() - 60_000).toISOString(), type: "session_meta", payload: { id: "phase2-session", cwd: workspace } }),
      JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started" } })
    ].join("\n"),
    "utf8"
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Phase Two"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "user.email", "phase2@example.invalid"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["add", "."], { cwd: workspace, windowsHide: true });
  execFileSync("git", ["commit", "-m", "fixture base"], { cwd: workspace, windowsHide: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist", "server.mjs")],
    cwd: root,
    stderr: "pipe",
    env: cleanEnv({
      MATTSKILLS_WORKSPACE: workspace,
      MATTSKILLS_DATA_DIR: dataDir,
      MATTSKILLS_SKILLS_DIR: skillsDir,
      MATTSKILLS_SESSIONS_DIR: sessionsDir,
      MATTSKILLS_DSH_DIR: path.join(base, "dsh-missing")
    })
  });
  client = new Client({ name: "mattskills-phase2-test", version: "0.3.0" });
  await client.connect(transport);
});

after(async () => {
  await client.close();
});

test("Phase 2: Git read views and plan/confirm write flow work through MCP against a temp repo", async () => {
  const issueFile = path.join(workspace, "docs", "agents", "issue-tracker", "issues", "ISS-1.md");
  await appendFile(issueFile, "\n\n额外改动\n", "utf8");
  await writeFile(path.join(workspace, "新 文件.txt"), "untracked\n", "utf8");

  const status = await client.callTool({ name: "mattskills_git_status", arguments: {} });
  assert.notEqual(status.isError, true, JSON.stringify(structured(status)));
  const s = structured(status);
  assert.equal(s.branch, "main");
  assert.equal(s.clean, false);
  assert.ok(s.files.some((file: any) => file.path.includes("ISS-1.md") && file.kind === "modified"));
  assert.ok(s.files.some((file: any) => file.kind === "untracked"));
  assert.equal(s.fingerprint.length, 64);

  const diff = await client.callTool({ name: "mattskills_git_diff", arguments: { scope: "working" } });
  assert.notEqual(diff.isError, true);
  assert.ok(structured(diff).patch.includes("额外改动"));
  assert.equal(structured(diff).truncated, false);

  const log = await client.callTool({ name: "mattskills_git_log", arguments: { limit: 5 } });
  assert.equal(structured(log).entries[0].subject, "fixture base");
  const branches = await client.callTool({ name: "mattskills_git_branches", arguments: {} });
  assert.ok(structured(branches).branches.some((branch: any) => branch.name === "main" && branch.current));
  const worktrees = await client.callTool({ name: "mattskills_git_worktrees", arguments: {} });
  assert.ok(structured(worktrees).worktrees.length >= 1);

  const stagePlan = await client.callTool({ name: "mattskills_git_action", arguments: { action: "stage", mode: "plan", paths: ["docs/agents/issue-tracker/issues/ISS-1.md"] } });
  assert.notEqual(stagePlan.isError, true, JSON.stringify(structured(stagePlan)));
  const plan = structured(stagePlan);
  assert.ok(plan.confirmationToken);
  assert.ok(plan.expiresAt);
  assert.ok(Array.isArray(plan.impact));
  const staged = await client.callTool({ name: "mattskills_git_action", arguments: { action: "stage", mode: "execute", confirmationToken: plan.confirmationToken } });
  assert.notEqual(staged.isError, true);
  assert.equal(structured(staged).ok, true);
  const reuse = await client.callTool({ name: "mattskills_git_action", arguments: { action: "stage", mode: "execute", confirmationToken: plan.confirmationToken } });
  assert.equal(structured(reuse).ok, false);
  assert.equal(structured(reuse).error.code, "FORBIDDEN");

  const commitPlan = await client.callTool({ name: "mattskills_git_action", arguments: { action: "commit", mode: "plan", message: "测试 提交" } });
  const commit = await client.callTool({ name: "mattskills_git_action", arguments: { action: "commit", mode: "execute", confirmationToken: structured(commitPlan).confirmationToken } });
  assert.equal(structured(commit).ok, true, JSON.stringify(structured(commit)));
  const afterLog = await client.callTool({ name: "mattskills_git_log", arguments: { limit: 2 } });
  assert.equal(structured(afterLog).entries[0].subject, "测试 提交");

  const escape = await client.callTool({ name: "mattskills_git_action", arguments: { action: "stage", mode: "plan", paths: ["../outside.txt"] } });
  assert.equal(escape.isError, true);
  assert.equal(structured(escape).error.code, "PATH_OUTSIDE_ROOT");
});

test("Phase 2: WorkRoute aggregates sessions and advanced Git plan/execute is confirmation-gated", async () => {
  const workRoute = await client.callTool({ name: "mattskills_work_route", arguments: { windowMinutes: 60, limit: 20 } });
  assert.notEqual(workRoute.isError, true, JSON.stringify(structured(workRoute)));
  const wr = structured(workRoute);
  assert.equal(wr.totalSessions, 1);
  assert.equal(wr.groups[0].running, 1);
  assert.equal("preview" in wr.groups[0].sessions[0], false);
  assert.equal(wr.dataBoundary.trusted, false);

  const issueFile = path.join(workspace, "docs", "agents", "issue-tracker", "issues", "ISS-2.md");
  await appendFile(issueFile, "\n\nstash test\n", "utf8");
  const stashPlan = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "plan", action: "stash_push", message: "phase2 wip" } });
  assert.notEqual(stashPlan.isError, true, JSON.stringify(structured(stashPlan)));
  const plan = structured(stashPlan);
  assert.ok(plan.confirmationToken);
  const stashed = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "execute", action: "stash_push", confirmationToken: plan.confirmationToken } });
  assert.equal(structured(stashed).ok, true, JSON.stringify(structured(stashed)));

  const stashList = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "run", action: "stash_list" } });
  assert.equal(structured(stashList).entries.length, 1);
  const popPlan = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "plan", action: "stash_pop", index: 0 } });
  const popped = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "execute", action: "stash_pop", confirmationToken: structured(popPlan).confirmationToken } });
  assert.equal(structured(popped).ok, true, JSON.stringify(structured(popped)));

  const diagnose = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "run", action: "diagnose" } });
  assert.notEqual(diagnose.isError, true);
  assert.equal(structured(diagnose).ok, true);
  assert.equal(structured(diagnose).head.length, 40);
  const conflictStatus = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "run", action: "conflict_status" } });
  assert.equal(structured(conflictStatus).operation, "none");
  const submodules = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "run", action: "submodule_status" } });
  assert.deepEqual(structured(submodules).submodules, []);
  const rejectDrop = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "plan", action: "stash_drop", index: 0 } });
  assert.equal(rejectDrop.isError, true);
  assert.equal(structured(rejectDrop).error.code, "FORBIDDEN");
  const rejectDanger = await client.callTool({ name: "mattskills_git_advanced", arguments: { mode: "plan", action: "undo_restore", ref: "HEAD" } });
  assert.equal(rejectDanger.isError, true);
  assert.equal(structured(rejectDanger).error.code, "FORBIDDEN");
});

test("Phase 2: settings persist label palette and panel preferences across new server connections", async () => {
  const saved = await client.callTool({ name: "mattskills_settings_set", arguments: { labelPalette: { bug: "#010203" }, panel: { showSessions: false, compact: true }, refreshIntervalSec: 20 } });
  assert.notEqual(saved.isError, true);
  const settings = structured(saved).settings;
  assert.equal(settings.labelPalette.bug, "#010203");
  assert.equal(settings.panel.showSessions, false);
  assert.equal(settings.panel.compact, true);
  const again = await client.callTool({ name: "mattskills_settings_get", arguments: {} });
  assert.equal(structured(again).settings.labelPalette.bug, "#010203");
  assert.equal(structured(again).settings.refreshIntervalSec, 20);
});
