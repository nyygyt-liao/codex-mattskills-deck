import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PLUGIN_VERSION } from "../src/update/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function sourceFiles(relative: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (/\.(ts|mjs|json)$/.test(entry.name)) out.push(full);
    }
  }
  await walk(path.join(root, relative));
  return out;
}

test("acceptance: version metadata and manifest entrypoints stay consistent", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const plugin = JSON.parse(await readFile(path.join(root, ".codex-plugin", "plugin.json"), "utf8"));
  const lock = JSON.parse(await readFile(path.join(root, "package-lock.json"), "utf8"));
  assert.equal(pkg.version, PLUGIN_VERSION);
  assert.equal(plugin.version, PLUGIN_VERSION);
  assert.equal(lock.version, PLUGIN_VERSION);
  assert.equal(lock.packages[""].version, PLUGIN_VERSION);
  const pinned = {
    "@openai/mcp-extensions": "0.2.1",
    "@modelcontextprotocol/ext-apps": "1.7.5",
    "@modelcontextprotocol/server": "2.0.0",
    "@modelcontextprotocol/sdk": "1.32.2",
    "@modelcontextprotocol/core": "2.0.0",
    zod: "4.4.3"
  };
  for (const [name, version] of Object.entries(pinned)) {
    assert.equal(pkg.dependencies[name], version, `${name} must stay pinned`);
  }
  const mcp = JSON.parse(await readFile(path.join(root, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.mattskills_deck.args, ["dist/server.mjs"]);
});

test("acceptance: no auto-send, no shell string interpolation, no demo data in production server", async () => {
  const serverFiles = await sourceFiles("src/server");
  const appFiles = await sourceFiles("src/app");
  const allFiles = [...serverFiles, ...appFiles];
  for (const file of allFiles) {
    const text = await readFile(file, "utf8");
    assert.ok(!/send\s*:\s*true/.test(text), `send:true in ${file}`);
  }
  for (const file of serverFiles) {
    const text = await readFile(file, "utf8");
    assert.ok(!/domain\/tasks/.test(text), `DEMO tasks imported by server: ${file}`);
    assert.ok(!/send\s*:\s*true/.test(text));
  }
  for (const relative of ["src/git", "src/env", "src/tracker", "src/"]) {
    if (!(await readFile(path.join(root, relative)).catch(() => null))) {
      const files = await sourceFiles(relative === "src/" ? "src" : relative).catch(() => []);
      for (const file of files) {
        if (file.includes("codexBridge")) continue;
        const text = await readFile(file, "utf8");
        assert.ok(!/shell\s*:\s*true/.test(text), `shell:true found in ${file}`);
        assert.ok(!/execSync\s*\(/.test(text) || file.endsWith("git-core.test.ts"), `execSync found in ${file}`);
      }
    }
  }
  const appMain = await readFile(path.join(root, "src", "app", "main.ts"), "utf8");
  assert.ok(!appMain.includes("DEMO_TASKS"));
  const bridge = await readFile(path.join(root, "src", "app", "bridge.ts"), "utf8");
  assert.ok(bridge.includes("send: false"));
  assert.ok(bridge.includes("preview"));
});

test("acceptance: documentation, privacy notes and known limitations are present", async () => {
  const readme = await readFile(path.join(root, "README.md"), "utf8");
  const changelog = await readFile(path.join(root, "CHANGELOG.md"), "utf8");
  for (const phrase of ["Markdown", "GitHub", "GitLab", "WorkRoute", "message.send", "send: false", "许可证"]) {
    assert.ok(readme.includes(phrase), `README missing ${phrase}`);
  }
  assert.ok(readme.includes("自动化") && readme.includes("手工"));
  assert.ok(changelog.includes("0.3.0"));
  assert.ok(!/LICENSE/.test((await readdir(root)).join(",")), "license decision is left to the maintainer");
});
