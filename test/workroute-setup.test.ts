import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clearSessionCache } from "../src/codexBridge/sessions.js";
import { aggregateWorkRoute } from "../src/workroute/index.js";
import {
  applySetupWrites,
  clearSetupPlansForTests,
  createSetupWizard,
  previewSetupWrites,
  setupProgress,
  transitionSetup,
  type SetupEvent
} from "../src/setup/index.js";
import { SettingsStore } from "../src/settings/index.js";

function line(record: unknown): string {
  return JSON.stringify(record);
}

test("WorkRoute groups sessions by workspace and distinguishes running, idle, completed and unknown", async () => {
  clearSessionCache();
  const dir = await mkdtemp(path.join(os.tmpdir(), "mattskills-wr-"));
  const now = Date.parse("2026-12-17T12:00:00.000Z");
  await writeFile(
    path.join(dir, "s1.jsonl"),
    [
      line({ timestamp: "2026-12-17T11:50:00.000Z", type: "session_meta", payload: { id: "s1", cwd: "C:\\Repo A" } }),
      line({ timestamp: "2026-12-17T11:51:00.000Z", type: "event_msg", payload: { type: "task_started" } })
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(dir, "s2.jsonl"),
    [
      line({ timestamp: "2026-12-17T11:40:00.000Z", type: "session_meta", payload: { id: "s2", cwd: "c:\\repo a\\" } }),
      line({ timestamp: "2026-12-17T11:41:00.000Z", type: "event_msg", payload: { type: "task_complete" } })
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(dir, "s3.jsonl"),
    line({ timestamp: "2026-12-17T11:30:00.000Z", type: "session_meta", payload: { id: "s3", cwd: "C:\\Repo B" } }),
    "utf8"
  );
  await writeFile(path.join(dir, "s4.jsonl"), "{bad json\n", "utf8");
  await writeFile(
    path.join(dir, "old.jsonl"),
    line({ timestamp: "2026-12-10T10:00:00.000Z", type: "session_meta", payload: { id: "old", cwd: "C:\\Repo A" } }),
    "utf8"
  );
  const result = await aggregateWorkRoute({ sessionsDir: dir, windowMinutes: 120, now, cacheTtlMs: 0 });
  assert.equal(result.totalSessions, 4, "old session excluded, malformed counted as unknown");
  assert.equal(result.degraded, false);
  const repoA = result.groups.find((group) => group.workspaceKey.endsWith("repo a"));
  assert.ok(repoA);
  assert.equal(repoA.running, 1);
  assert.equal(repoA.completed, 1);
  assert.equal(repoA.sessionCount, 2);
  assert.equal(repoA.sessions.some((session) => "preview" in (session as unknown as Record<string, unknown>)), false);
  assert.equal(result.groups.find((group) => group.workspaceKey.endsWith("repo b"))?.idle, 1);
  assert.equal(result.groups.find((group) => group.cwd === null)?.unknown, 1);

  const filtered = await aggregateWorkRoute({ sessionsDir: dir, windowMinutes: 120, now, cwd: "C:\\repo a", cacheTtlMs: 0 });
  assert.equal(filtered.totalSessions, 2);
  const limited = await aggregateWorkRoute({ sessionsDir: dir, windowMinutes: 120, now, limit: 1, cacheTtlMs: 0 });
  assert.equal(limited.totalSessions, 1);
  const missing = await aggregateWorkRoute({ sessionsDir: path.join(dir, "missing"), now });
  assert.equal(missing.degraded, true);
  assert.ok(missing.warnings.length > 0);
});

test("setup wizard state machine covers validation, failure, retry, back and explicit completion", () => {
  let state = createSetupWizard("zh-CN");
  assert.equal(state.step, "check_env");
  assert.equal(setupProgress(state).percent, 0);
  const badOrder = transitionSetup(state, { type: "choose_backend", backend: "markdown" });
  assert.equal(badOrder.step, "failed");
  state = transitionSetup(badOrder, { type: "retry" });
  assert.equal(state.step, "check_env");
  state = transitionSetup(state, { type: "env_checked", ok: false, error: "git missing" });
  assert.equal(state.step, "failed");
  assert.equal(state.error, "git missing");
  state = transitionSetup(state, { type: "retry" });
  state = transitionSetup(state, { type: "env_checked", ok: true });
  assert.equal(state.step, "choose_backend");
  state = transitionSetup(state, { type: "choose_backend", backend: "gitlab" });
  assert.equal(state.backend, "gitlab");
  const noConfirm = transitionSetup(state, { type: "confirm_layout", workspacePath: "C:\\repo", labels: ["a"], confirmWrite: false });
  assert.equal(noConfirm.step, "failed");
  state = transitionSetup(noConfirm, { type: "retry" });
  state = transitionSetup(state, { type: "confirm_layout", workspacePath: "C:\\repo", labels: [" a ", "b", "bad label", "a"], confirmWrite: true });
  assert.equal(state.step, "preview_prompt");
  assert.deepEqual(state.labels, ["a", "b"]);
  const back = transitionSetup(state, { type: "back" });
  assert.equal(back.step, "confirm_layout");
  const backAgain = transitionSetup(back, { type: "back" });
  assert.equal(backAgain.step, "choose_backend");
  state = transitionSetup(transitionSetup(backAgain, { type: "choose_backend", backend: "markdown" }), { type: "confirm_layout", workspacePath: "C:\\repo", labels: [], confirmWrite: true });
  state = transitionSetup(state, { type: "preview_prompt" });
  assert.equal(state.step, "await_draft");
  assert.ok(state.prompt?.includes("数据边界"));
  const incomplete = transitionSetup(state, { type: "complete" });
  assert.equal(incomplete.step, "failed");
  state = transitionSetup(incomplete, { type: "retry" });
  state = transitionSetup(state, { type: "deliver", channel: "message.send", target: "new" });
  assert.equal(state.deliveries.length, 1);
  assert.equal(state.step, "await_draft");
  state = transitionSetup(state, { type: "complete" });
  assert.equal(state.step, "completed");
  assert.equal(setupProgress(state).percent, 100);
  assert.equal(JSON.parse(JSON.stringify(state)).step, "completed");
});

test("setup write plan requires confirmation, expiry and never overwrites existing templates", async () => {
  clearSetupPlansForTests();
  const base = await mkdtemp(path.join(os.tmpdir(), "mattskills-setup-"));
  const workspace = path.join(base, "workspace");
  await mkdir(workspace, { recursive: true });
  const store = new SettingsStore({ dir: path.join(base, "data") });
  const plan = await previewSetupWrites({ workspacePath: workspace, backend: "markdown", labels: ["bug"], settingsStore: store });
  assert.equal(plan.requiresConfirmation, true);
  assert.ok(plan.changes.some((change) => change.action === "create"));
  await assert.rejects(() => applySetupWrites(plan, { confirmed: false, token: plan.confirmationToken }, store), /confirmation/);
  await assert.rejects(() => applySetupWrites(plan, { confirmed: true, token: "bad" }, store), /token/);
  const applied = await applySetupWrites(plan, { confirmed: true, token: plan.confirmationToken }, store);
  assert.equal(applied.ok, true);
  assert.ok(applied.written.length > 0);
  assert.equal((await store.load()).settings.backend, "markdown");
  await assert.rejects(() => applySetupWrites(plan, { confirmed: true, token: plan.confirmationToken }, store), /token/);

  const second = await previewSetupWrites({ workspacePath: workspace, backend: "markdown", settingsStore: store });
  assert.ok(second.changes.filter((change) => change.path !== "插件设置 settings.json").every((change) => change.action === "update"));
  const expiredPlan = await previewSetupWrites({ workspacePath: workspace, backend: "github", settingsStore: store });
  await assert.rejects(
    () => applySetupWrites(expiredPlan, { confirmed: true, token: expiredPlan.confirmationToken, now: new Date(Date.parse(expiredPlan.expiresAt) + 1) }, store),
    /expired/
  );
});
