import assert from "node:assert/strict";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const UI_URI = "ui://mattskills-deck/panel.html";

let client: Client;
let transport: StdioClientTransport;

before(async () => {
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "dist", "server.mjs")],
    cwd: root,
    stderr: "pipe"
  });
  client = new Client({ name: "mattskills-deck-test-client", version: "0.1.0" });
  await client.connect(transport);
});

after(async () => {
  await client.close();
});

test("stdio MCP server registers the expected Phase 0 tools with Codex UI entrypoints", async () => {
  const { tools } = await client.listTools();
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const name of [
    "mattskills_open_global",
    "mattskills_open_thread",
    "mattskills_snapshot",
    "mattskills_prompt_build",
    "mattskills_deep_link",
    "mattskills_app_server_probe"
  ]) {
    assert.ok(byName.has(name), `missing tool ${name}`);
  }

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
  const threadMeta = threadTool._meta as Record<string, any>;
  assert.equal(threadMeta.ui.resourceUri, UI_URI);
  assert.deepEqual(threadMeta["openai/ui"].entrypoints, [{ type: "thread" }]);
});

test("UI resource is a self-contained inline MCP App HTML document with restrictive CSP", async () => {
  const listed = await client.listResources();
  assert.ok(listed.resources.some((resource) => resource.uri === UI_URI));

  const result = await client.readResource({ uri: UI_URI });
  assert.equal(result.contents.length, 1);
  const content = result.contents[0] as { uri: string; mimeType?: string; text?: string; _meta?: Record<string, any> };
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  assert.ok(typeof content.text === "string");
  const html = content.text ?? "";
  assert.ok(html.includes("<style"));
  assert.ok(html.includes("<script"));
  assert.ok(html.includes("MattSkills Deck"));
  assert.ok(html.includes("注入新会话草稿"));
  assert.ok(!/<script[^>]+\bsrc=/i.test(html), "UI must not reference external script files");
  assert.ok(!/<link[^>]+\bhref=/i.test(html), "UI must not reference external stylesheets");
  assert.ok(!/@import\s+url\(\s*["']?https?:\/\//i.test(html), "UI must not import remote CSS");
  assert.ok(!/url\(\s*["']?https?:\/\//i.test(html), "UI CSS must not load remote URLs");
  assert.ok(!/\bfetch\(\s*["']https?:\/\//i.test(html), "UI must not fetch remote URLs directly");
  const meta = content._meta;
  assert.ok(meta);
  assert.deepEqual(meta.ui.csp.connectDomains, []);
  assert.deepEqual(meta.ui.csp.resourceDomains, []);
  assert.equal(meta.ui.prefersBorder, true);
  // Record the observed inline bundle size for the Phase 0 report.
  assert.ok(Buffer.byteLength(html, "utf8") < 2 * 1024 * 1024);
  console.log(`UI resource size: ${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KiB`);
});

test("mattskills_snapshot returns 3 demo tasks and real read-only session summaries", async () => {
  const result = await client.callTool({ name: "mattskills_snapshot", arguments: { view: "global", sessionsLimit: 2 } });
  assert.notEqual(result.isError, true);
  const structured = result.structuredContent as Record<string, any>;
  assert.equal(structured.taskCount, 3);
  assert.equal(structured.tasks.length, 3);
  assert.equal(structured.view, "global");
  assert.ok(Array.isArray(structured.sessions));
  assert.ok(structured.sessions.length <= 2);
  assert.equal(structured.dataBoundary.trusted, false);
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  assert.ok(text.includes("Demo tasks: 3"));
  assert.ok(text.includes("Data boundary:"));
});

test("mattskills_prompt_build returns prompt text and rejects unknown tasks", async () => {
  const ok = await client.callTool({
    name: "mattskills_prompt_build",
    arguments: { taskId: "MST-101", mode: "explore" }
  });
  assert.notEqual(ok.isError, true);
  const structured = ok.structuredContent as Record<string, any>;
  assert.equal(structured.taskId, "MST-101");
  assert.equal(structured.mode, "explore");
  assert.ok(structured.prompt.includes("MST-101"));
  assert.ok(structured.prompt.includes("只读检查"));

  const bad = await client.callTool({
    name: "mattskills_prompt_build",
    arguments: { taskId: "DOES-NOT-EXIST" }
  });
  assert.equal(bad.isError, true);
  const badText = (bad.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  assert.ok(badText.includes("Unknown demo task"));
});

test("mattskills_deep_link builds the experimental codex://threads/new URL", async () => {
  const result = await client.callTool({
    name: "mattskills_deep_link",
    arguments: { path: "C:\\Users\\demo\\Desktop\\项目 A", prompt: "测试 提示词" }
  });
  assert.notEqual(result.isError, true);
  const structured = result.structuredContent as Record<string, any>;
  assert.ok(structured.url.startsWith("codex://threads/new?path="));
  assert.ok(structured.url.includes("prompt="));
  assert.equal(structured.experimental, true);
});

test("mattskills_app_server_probe returns structured capability evidence", async () => {
  const result = await client.callTool({
    name: "mattskills_app_server_probe",
    arguments: { limit: 2 }
  });
  assert.notEqual(result.isError, true);
  const structured = result.structuredContent as Record<string, any>;
  assert.equal(typeof structured.available, "boolean");
  assert.equal(structured.dataTrust, "local-codex-app-server");
  if (structured.available) {
    assert.equal(structured.initialized, true);
    assert.ok(Array.isArray(structured.threads));
    assert.ok(structured.threads.length <= 2);
  } else {
    assert.equal(typeof structured.error, "string");
  }
  const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  assert.match(text, /codex app-server (available|unavailable)/);
});
