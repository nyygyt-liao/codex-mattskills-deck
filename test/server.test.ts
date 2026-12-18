import assert from "node:assert/strict";
import { cp, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeSkillFixture } from "../src/skills/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixture = path.join(root, "test", "fixtures", "markdown");
const UI_URI = "ui://mattskills-deck/panel.html";

let client: Client;
let transport: StdioClientTransport;
let workspace: string;
let dataDir: string;
let skillsDir: string;
let sessionsDir: string;

function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

function structured(result: unknown): Record<string, any> {
  return ((result as { structuredContent?: unknown }).structuredContent ?? {}) as Record<string, any>;
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  return content.map((item) => (item.type === "text" ? item.text ?? "" : "")).join("\n");
}

before(async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "mattskills-server-"));
  workspace = path.join(base, "workspace");
  dataDir = path.join(base, "data");
  skillsDir = path.join(base, "skills");
  sessionsDir = path.join(base, "sessions");
  await cp(fixture, workspace, { recursive: true });
  await writeSkillFixture(skillsDir, ["worktree"]);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(sessionsDir, { recursive: true });
  await writeFile(
    path.join(sessionsDir, "s1.jsonl"),
    [
      JSON.stringify({ timestamp: "2026-12-17T11:50:00.000Z", type: "session_meta", payload: { id: "server-session-1", cwd: workspace } }),
      JSON.stringify({ timestamp: "2026-12-17T11:51:00.000Z", type: "event_msg", payload: { type: "task_started" } })
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(sessionsDir, "s2.jsonl"),
    JSON.stringify({ timestamp: "2026-12-17T10:00:00.000Z", type: "session_meta", payload: { id: "server-session-2", cwd: "C:\\other" } }),
    "utf8"
  );
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist", "server.mjs")],
    cwd: root,
    stderr: "pipe",
    env: cleanEnv({
      MATTSKILLS_WORKSPACE: workspace,
      MATTSKILLS_DATA_DIR: dataDir,
      MATTSKILLS_SKILLS_DIR: skillsDir,
      MATTSKILLS_SESSIONS_DIR: sessionsDir,
      MATTSKILLS_DSH_DIR: path.join(path.dirname(dataDir), "dsh-missing")
    })
  });
  client = new Client({ name: "mattskills-deck-test-client", version: "0.3.0" });
  await client.connect(transport);
});

after(async () => {
  await client.close();
});

test("stdio MCP server registers the full tool surface and Codex UI entrypoints", async () => {
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  for (const name of [
    "mattskills_open_global", "mattskills_open_thread", "mattskills_snapshot",
    "mattskills_issue_list", "mattskills_issue_get", "mattskills_issue_comments", "mattskills_issue_create", "mattskills_issue_update", "mattskills_comment",
    "mattskills_prompt_build", "mattskills_skill_list", "mattskills_skill_get",
    "mattskills_env_check", "mattskills_settings_get", "mattskills_settings_set", "mattskills_settings_migrate",
    "mattskills_deep_link", "mattskills_app_server_probe", "mattskills_session_list",
    "mattskills_git_status", "mattskills_git_diff", "mattskills_git_log", "mattskills_git_worktrees", "mattskills_git_branches", "mattskills_git_action", "mattskills_git_advanced",
    "mattskills_work_route", "mattskills_setup", "mattskills_setup_write", "mattskills_update_check", "mattskills_i18n_get"
  ]) {
    assert.ok(names.has(name), `missing tool ${name}`);
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const globalTool = byName.get("mattskills_open_global");
  assert.ok(globalTool);
  const globalMeta = globalTool._meta as Record<string, any>;
  assert.equal(globalMeta.ui.resourceUri, UI_URI);
  assert.equal(globalMeta["ui/resourceUri"], UI_URI);
  const globalEntrypoints = globalMeta["openai/ui"].entrypoints;
  assert.equal(globalEntrypoints[0].type, "global");
  assert.equal(globalEntrypoints[0].quickAction.target.type, "tool");
  assert.equal(globalEntrypoints[0].quickAction.target.name, "mattskills_open_global");
  const threadTool = byName.get("mattskills_open_thread");
  assert.ok(threadTool);
  assert.deepEqual((threadTool._meta as Record<string, any>)["openai/ui"].entrypoints, [{ type: "thread" }]);
});

test("UI resource is a single inline MCP App page with restrictive CSP and no localhost fetch", async () => {
  const listed = await client.listResources();
  assert.ok(listed.resources.some((resource) => resource.uri === UI_URI));
  const result = await client.readResource({ uri: UI_URI });
  assert.equal(result.contents.length, 1);
  const content = result.contents[0] as { uri: string; mimeType?: string; text?: string; _meta?: Record<string, any> };
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  const html = content.text ?? "";
  assert.ok(html.includes("<style"));
  assert.ok(html.includes("<script"));
  assert.ok(html.includes("MattSkills Deck"));
  assert.ok(html.includes("注入新会话草稿"));
  assert.ok(html.includes("添加评论"));
  assert.ok(html.includes("初始化向导"));
  assert.ok(!/<script[^>]+\bsrc=/i.test(html), "UI must not reference external scripts");
  assert.ok(!/<link[^>]+\bhref=/i.test(html), "UI must not reference external stylesheets");
  assert.ok(!/@import\s+url\(\s*["']?https?:\/\//i.test(html), "UI must not import remote CSS");
  assert.ok(!/url\(\s*["']?https?:\/\//i.test(html), "UI CSS must not load remote URLs");
  assert.ok(!/fetch\(\s*["']https?:\/\//i.test(html), "UI must not fetch remote URLs");
  assert.ok(!/fetch\(\s*["']\/|localhost|127\.0\.0\.1/i.test(html), "UI must not fetch local HTTP services");
  const meta = content._meta;
  assert.ok(meta);
  assert.deepEqual(meta.ui.csp.connectDomains, []);
  assert.deepEqual(meta.ui.csp.resourceDomains, []);
  assert.deepEqual(meta.ui.permissions.clipboardWrite, {});
  assert.equal(meta.ui.prefersBorder, true);
  assert.ok(Buffer.byteLength(html, "utf8") < 2 * 1024 * 1024);
  console.log(`UI resource size: ${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KiB`);
});

test("snapshot serves real Markdown fixture data, not Phase 0 demo tasks, and read-only session metadata", async () => {
  const result = await client.callTool({ name: "mattskills_snapshot", arguments: { view: "global", sessionsLimit: 2 } });
  assert.notEqual(result.isError, true);
  const data = structured(result);
  assert.equal(data.backend, "markdown");
  assert.equal(data.view, "global");
  assert.ok(data.workspace.root.toLowerCase().includes("mattskills-server-"));
  assert.ok(data.issues.some((issue: any) => issue.id === "ISS-1"));
  assert.ok(!data.issues.some((issue: any) => issue.id === "MST-101"), "demo tasks must not appear in production snapshot");
  assert.equal(data.maps.length, 2);
  assert.equal(data.capabilities.write, true);
  assert.ok(data.degraded, "corrupt fixture file surfaces as warning");
  assert.equal(data.sessions.length, 2);
  assert.ok(Array.isArray(data.sessionErrors));
  assert.equal(data.dataBoundary.trusted, false);
  assert.ok(textOf(result).includes("backend=markdown"));
  for (const session of data.sessions) {
    assert.equal("preview" in session, false);
    assert.equal("body" in session, false);
  }
  const globalOpen = await client.callTool({ name: "mattskills_open_global", arguments: {} });
  assert.equal(structured(globalOpen).openView, "global");
  const threadOpen = await client.callTool({ name: "mattskills_open_thread", arguments: {} });
  assert.equal(structured(threadOpen).openView, "thread");
});

test("issue tools list, filter, read detail/comments and error clearly", async () => {
  const list = await client.callTool({ name: "mattskills_issue_list", arguments: { status: "blocked" } });
  assert.notEqual(list.isError, true);
  assert.deepEqual(structured(list).issues.map((issue: any) => issue.id), ["ISS-2"]);
  const get = await client.callTool({ name: "mattskills_issue_get", arguments: { id: "ISS-1" } });
  const issue = structured(get).issue;
  assert.equal(issue.parentId, "MAP-1");
  assert.deepEqual(issue.acceptance, ["复现问题", "修复并测试"]);
  assert.equal(issue.comments[0].author, "reviewer");
  assert.equal(issue.dataTrust, "external-untrusted");
  const comments = await client.callTool({ name: "mattskills_issue_comments", arguments: { id: "ISS-1" } });
  assert.equal(structured(comments).comments.length, 1);
  const missing = await client.callTool({ name: "mattskills_issue_get", arguments: { id: "NOPE-9" } });
  assert.equal(missing.isError, true);
  assert.equal(structured(missing).error.code, "NOT_FOUND");
});

test("issue write tools require a preview plan and confirmation token", async () => {
  const preview = await client.callTool({ name: "mattskills_issue_create", arguments: { title: "集成测试票据", description: "通过 stdio 创建", labels: ["test"], acceptance: ["可读"] } });
  assert.notEqual(preview.isError, true);
  const p = structured(preview);
  assert.equal(p.preview, true);
  assert.equal(p.requiresConfirmation, true);
  assert.ok(p.confirmationToken.length > 10);
  const before = await client.callTool({ name: "mattskills_issue_get", arguments: { id: "ISS-5" } });
  assert.equal(before.isError, true, "preview must not write");
  const confirm = await client.callTool({ name: "mattskills_issue_create", arguments: { title: "集成测试票据", description: "通过 stdio 创建", labels: ["test"], acceptance: ["可读"], confirmationToken: p.confirmationToken } });
  assert.notEqual(confirm.isError, true, textOf(confirm));
  const created = structured(confirm);
  assert.equal(created.ok, true);
  assert.equal(created.id, "ISS-5");
  const reuse = await client.callTool({ name: "mattskills_issue_create", arguments: { title: "复用", description: "x", confirmationToken: p.confirmationToken } });
  assert.equal(reuse.isError, true);
  assert.equal(structured(reuse).error.code, "FORBIDDEN");

  const detail = structured(await client.callTool({ name: "mattskills_issue_get", arguments: { id: "ISS-5" } })).issue;
  const updatePreview = await client.callTool({ name: "mattskills_issue_update", arguments: { id: "ISS-5", status: "in_progress", expectedFingerprint: detail.fingerprint } });
  const token = structured(updatePreview).confirmationToken;
  assert.ok(token);
  const updated = await client.callTool({ name: "mattskills_issue_update", arguments: { id: "ISS-5", status: "in_progress", expectedFingerprint: detail.fingerprint, confirmationToken: token } });
  assert.notEqual(updated.isError, true, textOf(updated));
  const afterUpdate = structured(await client.callTool({ name: "mattskills_issue_get", arguments: { id: "ISS-5" } })).issue;
  assert.equal(afterUpdate.status, "in_progress");
  assert.notEqual(afterUpdate.fingerprint, detail.fingerprint);

  const stalePreview = await client.callTool({ name: "mattskills_issue_update", arguments: { id: "ISS-5", title: "陈旧写入", expectedFingerprint: detail.fingerprint } });
  const stale = await client.callTool({ name: "mattskills_issue_update", arguments: { id: "ISS-5", title: "陈旧写入", expectedFingerprint: detail.fingerprint, confirmationToken: structured(stalePreview).confirmationToken } });
  assert.equal(stale.isError, true);
  assert.equal(structured(stale).error.code, "CONFLICT");

  const commentPreview = await client.callTool({ name: "mattskills_comment", arguments: { issueId: "ISS-5", body: "评论正文", author: "stdio-test" } });
  const commentToken = structured(commentPreview).confirmationToken;
  const commented = await client.callTool({ name: "mattskills_comment", arguments: { issueId: "ISS-5", body: "评论正文", author: "stdio-test", confirmationToken: commentToken } });
  assert.notEqual(commented.isError, true, textOf(commented));
  const comments = structured(await client.callTool({ name: "mattskills_issue_comments", arguments: { id: "ISS-5" } })).comments;
  assert.equal(comments.at(-1).body, "评论正文");
});

test("prompt, skill and environment tools work over stdio and keep data boundaries", async () => {
  const prompt = await client.callTool({ name: "mattskills_prompt_build", arguments: { taskId: "ISS-1", mode: "implement" } });
  assert.notEqual(prompt.isError, true);
  const p = structured(prompt);
  assert.equal(p.mode, "implement");
  assert.ok(p.prompt.includes("ISS-1"));
  assert.ok(p.prompt.includes("数据边界"));
  assert.equal(p.dataBoundary.trusted, false);
  const bad = await client.callTool({ name: "mattskills_prompt_build", arguments: { taskId: "MISSING" } });
  assert.equal(bad.isError, true);
  assert.equal(structured(bad).error.code, "NOT_FOUND");

  const skills = await client.callTool({ name: "mattskills_skill_list", arguments: {} });
  assert.equal(structured(skills).total, 27);
  assert.equal(structured(skills).installed, 26);
  const skill = await client.callTool({ name: "mattskills_skill_get", arguments: { id: "tdd" } });
  assert.ok(structured(skill).skill.content.includes("tdd"));
  const skillPrompt = await client.callTool({ name: "mattskills_prompt_build", arguments: { skillId: "tdd" } });
  assert.equal(structured(skillPrompt).mode, "skill");
  assert.ok(structured(skillPrompt).prompt.includes("数据边界"));

  const env = await client.callTool({ name: "mattskills_env_check", arguments: {} });
  assert.notEqual(env.isError, true);
  const e = structured(env);
  assert.ok(Array.isArray(e.items));
  assert.ok(e.items.some((item: any) => item.id === "workspace" && item.status === "ok"));
  assert.ok(e.items.some((item: any) => item.id === "skills"));
  assert.ok(!JSON.stringify(e).includes("ghp_"));
});

test("settings persist across calls and DSH migration is confirmation-gated", async () => {
  const initial = await client.callTool({ name: "mattskills_settings_get", arguments: {} });
  assert.equal(structured(initial).settings.backend, "markdown");
  const saved = await client.callTool({ name: "mattskills_settings_set", arguments: { language: "en-US", refreshIntervalSec: 999, backend: "gitlab", labelPalette: { bug: "#112233" } } });
  assert.notEqual(saved.isError, true);
  const s = structured(saved).settings;
  assert.equal(s.language, "en-US");
  assert.equal(s.refreshIntervalSec, 300);
  assert.equal(s.backend, "gitlab");
  assert.equal(s.labelPalette.bug, "#112233");
  const reloaded = structured(await client.callTool({ name: "mattskills_settings_get", arguments: {} })).settings;
  assert.equal(reloaded.language, "en-US");
  assert.equal(reloaded.refreshIntervalSec, 300);
  const restored = await client.callTool({ name: "mattskills_settings_set", arguments: { language: "zh-CN", refreshIntervalSec: 15, backend: "markdown" } });
  assert.equal(structured(restored).settings.backend, "markdown");
  const migration = await client.callTool({ name: "mattskills_settings_migrate", arguments: { mode: "preview" } });
  assert.notEqual(migration.isError, true);
  assert.equal(structured(migration).available, false);
});

test("setup wizard transitions through the state machine and write plans need confirmation", async () => {
  let state: unknown = undefined;
  const step = async (event: Record<string, unknown>) => {
    const result = await client.callTool({ name: "mattskills_setup", arguments: { ...(state === undefined ? {} : { state }), event } });
    assert.notEqual(result.isError, true, textOf(result));
    state = structured(result).state;
    return state as Record<string, any>;
  };
  assert.equal((await step({ type: "env_checked", ok: true })).step, "choose_backend");
  assert.equal((await step({ type: "choose_backend", backend: "markdown" })).step, "confirm_layout");
  const layout = await step({ type: "confirm_layout", workspacePath: workspace, labels: ["bug", "ui"], confirmWrite: true });
  assert.equal(layout.step, "preview_prompt");
  const preview = await step({ type: "preview_prompt" });
  assert.equal(preview.step, "await_draft");
  assert.ok(preview.prompt.includes("数据边界"));
  assert.equal((await step({ type: "deliver", channel: "message.send", target: "new" })).deliveries.length, 1);
  assert.equal((await step({ type: "complete" })).step, "completed");

  const plan = await client.callTool({ name: "mattskills_setup_write", arguments: { workspacePath: workspace, backend: "markdown", labels: ["bug"] } });
  assert.notEqual(plan.isError, true, textOf(plan));
  const p = structured(plan);
  assert.equal(p.requiresConfirmation, true);
  assert.ok(p.changes.some((change: any) => change.action === "update"), "existing templates are not overwritten");
  const applied = await client.callTool({ name: "mattskills_setup_write", arguments: { workspacePath: workspace, backend: "markdown", confirmationToken: p.confirmationToken, confirmed: true } });
  assert.notEqual(applied.isError, true, textOf(applied));
  assert.equal(structured(applied).ok, true);
  assert.ok(structured(applied).written.length >= 1);
  const reused = await client.callTool({ name: "mattskills_setup_write", arguments: { workspacePath: workspace, backend: "markdown", confirmationToken: p.confirmationToken, confirmed: true } });
  assert.equal(reused.isError, true);
  assert.equal(structured(reused).error.code, "FORBIDDEN");
});

test("deep link, session list, update compatibility and i18n tools expose structured results", async () => {
  const link = await client.callTool({ name: "mattskills_deep_link", arguments: { path: "C:\\Users\\demo\\项目 A", prompt: "测试 提示词" } });
  assert.notEqual(link.isError, true);
  assert.ok(structured(link).url.startsWith("codex://threads/new?path="));
  assert.equal(structured(link).experimental, true);

  const sessions = await client.callTool({ name: "mattskills_session_list", arguments: { limit: 5 } });
  assert.notEqual(sessions.isError, true);
  assert.equal(structured(sessions).sessions.length, 2);
  assert.ok(structured(sessions).sessions.every((session: any) => typeof session.sessionId === "string" && !("preview" in session)));

  const compat = await client.callTool({ name: "mattskills_update_check", arguments: { codexVersion: "0.178.0-alpha.5", capabilities: { messageSend: false } } });
  assert.notEqual(compat.isError, true);
  const c = structured(compat);
  assert.equal(c.compatibility.status, "degraded");
  assert.equal(c.update.autoInstall, false);
  assert.equal(c.update.checked, false);
  const incompatible = await client.callTool({ name: "mattskills_update_check", arguments: { codexVersion: "0.100.0" } });
  assert.equal(structured(incompatible).compatibility.status, "incompatible");

  const zh = await client.callTool({ name: "mattskills_i18n_get", arguments: { language: "zh-CN" } });
  assert.equal(structured(zh).language, "zh-CN");
  assert.ok(structured(zh).dictionary["nav.tasks"].length > 0);
  const en = await client.callTool({ name: "mattskills_i18n_get", arguments: { language: "en-US" } });
  assert.equal(structured(en).language, "en-US");

  const probe = await client.callTool({ name: "mattskills_app_server_probe", arguments: { limit: 2 } });
  assert.notEqual(probe.isError, true);
  assert.equal(typeof structured(probe).available, "boolean");
  assert.equal(structured(probe).dataTrust, "local-codex-app-server");
});
