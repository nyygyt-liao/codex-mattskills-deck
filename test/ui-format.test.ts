import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { IssueSummary } from "../src/contracts/index.js";
import {
  filterIssues,
  groupIssuesByStatus,
  installedSkillCount,
  labelColor,
  parsePathList,
  paletteEntries,
  promptModeForIssue,
  statusLabel,
  truncateText
} from "../src/app/format.js";
import { translate } from "../src/i18n/index.js";
import { defaultSettings } from "../src/settings/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const issues: IssueSummary[] = [
  { id: "A-1", title: "修复 路径", summary: "windows", kind: "issue", state: "open", status: "in_progress", labels: ["bug"], parentId: null, blockedBy: [], createdAt: null, updatedAt: null, url: null, dataTrust: "external-untrusted" },
  { id: "A-2", title: "新增技能", summary: "skills", kind: "explore-map", state: "open", status: "ready", labels: ["feature"], parentId: null, blockedBy: [], createdAt: null, updatedAt: null, url: null, dataTrust: "external-untrusted" },
  { id: "A-3", title: "等待依赖", summary: "blocked", kind: "issue", state: "open", status: "blocked", labels: ["bug", "blocked"], parentId: null, blockedBy: ["A-1"], createdAt: null, updatedAt: null, url: null, dataTrust: "external-untrusted" }
];

test("UI pure formatters filter, group and label issue data", () => {
  assert.deepEqual(filterIssues(issues, { status: "blocked", label: "all", search: "" }).map((issue) => issue.id), ["A-3"]);
  assert.deepEqual(filterIssues(issues, { status: "all", label: "bug", search: "" }).map((issue) => issue.id), ["A-1", "A-3"]);
  assert.deepEqual(filterIssues(issues, { status: "all", label: "all", search: "技能" }).map((issue) => issue.id), ["A-2"]);
  const grouped = groupIssuesByStatus(issues);
  assert.equal(grouped.in_progress?.length, 1);
  assert.equal(grouped.ready?.length, 1);
  assert.equal(statusLabel("in_progress", (key) => translate("zh-CN", key)), "进行中");
  assert.equal(statusLabel("blocked", (key) => translate("en-US", key)), "Blocked");
  assert.equal(statusLabel("future", (key) => translate("en-US", key)), "future");
  assert.equal(promptModeForIssue({ kind: "explore-map" }), "explore");
  assert.equal(promptModeForIssue({ kind: "implement-map" }), "implement");
  assert.equal(promptModeForIssue({ kind: "issue" }), "execute");
  assert.equal(truncateText("abcdef", 4), "abc…");
  assert.deepEqual(parsePathList("a.txt, b.txt\nc.txt"), ["a.txt", "b.txt", "c.txt"]);
  assert.equal(labelColor("bug", defaultSettings().labelPalette), "#dc2626");
  assert.equal(labelColor("unknown", defaultSettings().labelPalette), null);
  assert.ok(paletteEntries(defaultSettings()).some((entry) => entry.label === "bug"));
  assert.equal(installedSkillCount([{ installed: true }, { installed: false }, { installed: true }]), 2);
});

test("UI source avoids innerHTML, external scripts and send:true; uses MCP bridge only", async () => {
  const appDir = path.join(root, "src", "app");
  const files: string[] = [];
  async function collect(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await collect(full);
      else if (entry.name.endsWith(".ts")) files.push(full);
    }
  }
  await collect(appDir);
  assert.ok(files.length >= 8, "UI is split into modules/views");
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.ok(!/\.innerHTML\s*=/.test(text), `innerHTML found in ${file}`);
    assert.ok(!/send\s*:\s*true/.test(text), `send:true found in ${file}`);
    assert.ok(!/fetch\s*\(/.test(text), `direct fetch found in ${file}`);
    assert.ok(!/localhost|127\.0\.0\.1/.test(text), `localhost reference found in ${file}`);
  }
  const main = await readFile(path.join(appDir, "main.ts"), "utf8");
  assert.ok(main.includes("createBridge"));
  assert.ok(!main.includes("DEMO_TASKS"));
  const bridge = await readFile(path.join(appDir, "bridge.ts"), "utf8");
  assert.ok(bridge.includes("send: false"));
  assert.ok(!bridge.includes("send: true"));
  assert.ok(bridge.includes("createPreviewBridge"));
});
