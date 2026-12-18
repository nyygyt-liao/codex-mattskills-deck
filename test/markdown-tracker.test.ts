import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMarkdownTracker, initMarkdownTracker } from "../src/tracker/markdown/index.js";

const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "markdown");

async function copyFixture(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mattskills-md-"));
  await cp(fixture, dir, { recursive: true });
  return dir;
}

test("markdown tracker scans maps, issues, comments and relations from fixture", async () => {
  const root = await copyFixture();
  const tracker = createMarkdownTracker({ workspaceRoot: root });
  const snapshot = await tracker.snapshot();
  assert.equal(snapshot.backend, "markdown");
  assert.equal(snapshot.maps.length, 2);
  assert.equal(snapshot.capabilities.write, true);
  assert.ok(snapshot.issues.some((issue) => issue.id === "ISS-1"));
  assert.ok(!snapshot.issues.some((issue) => issue.id === "ISS-3"), "closed issues are hidden by default");
  assert.ok(snapshot.degraded, "corrupt file is reported as warning");
  assert.ok(snapshot.warnings.some((warning) => warning.includes("ISS-4")));

  const detail = await tracker.getIssue("ISS-1");
  assert.equal(detail.parentId, "MAP-1");
  assert.deepEqual(detail.acceptance, ["复现问题", "修复并测试"]);
  assert.equal(detail.comments.length, 1);
  assert.equal(detail.comments[0]?.author, "reviewer");
  assert.equal(detail.comments[0]?.dataTrust, "external-untrusted");
  assert.ok(detail.relations.some((relation) => relation.type === "parent" && relation.id === "MAP-1"));
  assert.ok(detail.fingerprint.length === 64);

  const blocked = await tracker.listIssues({ status: "blocked" });
  assert.deepEqual(blocked.map((issue) => issue.id), ["ISS-2"]);
  assert.deepEqual(blocked[0]?.blockedBy, ["ISS-1"]);
  assert.equal((await tracker.listIssues({ state: "closed" }))[0]?.id, "ISS-3");
});

test("markdown tracker creates issues, updates with fingerprint and preserves custom notes and CRLF", async () => {
  const root = await copyFixture();
  const tracker = createMarkdownTracker({ workspaceRoot: root });
  const created = await tracker.createIssue({
    title: "新增 票据",
    description: "测试创建",
    acceptance: ["可读取"],
    labels: ["test"]
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;
  assert.equal(created.id, "ISS-5");
  const detail = await tracker.getIssue(created.id);
  assert.equal(detail.title, "新增 票据");
  assert.deepEqual(detail.acceptance, ["可读取"]);

  const file = path.join(root, detail.path ?? "");
  const current = await readFile(file, "utf8");
  await writeFile(file, current.replace(/\n/g, "\r\n"), "utf8");
  const fresh = await tracker.getIssue(created.id);
  const updated = await tracker.updateIssue({
    id: created.id,
    title: "更新后的标题",
    status: "in_progress",
    expectedFingerprint: fresh.fingerprint
  });
  assert.equal(updated.ok, true);
  const raw = await readFile(file, "utf8");
  assert.ok(raw.includes("\r\n"));
  assert.ok(!raw.replace(/\r\n/g, "").includes("\n"));
  assert.ok(raw.includes("更新后的标题"));

  const stale = await tracker.updateIssue({ id: created.id, title: "stale", expectedFingerprint: fresh.fingerprint });
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.error.code, "CONFLICT");

  const commented = await tracker.addComment({ issueId: created.id, body: "一条评论", author: "tester" });
  assert.equal(commented.ok, true);
  const withComment = await tracker.getIssue(created.id);
  assert.equal(withComment.comments.at(-1)?.body, "一条评论");

  const iss1 = await tracker.getIssue("ISS-1");
  const noteBefore = iss1.fingerprint;
  const update1 = await tracker.updateIssue({ id: "ISS-1", title: "改标题", expectedFingerprint: noteBefore });
  assert.equal(update1.ok, true);
  const raw1 = await readFile(path.join(root, iss1.path ?? ""), "utf8");
  assert.ok(raw1.includes("## Custom Notes"));
  assert.ok(raw1.includes("用户自定义备注必须保留。"));
});

test("markdown tracker reports missing binding, missing templates and rejects path escapes", async () => {
  const empty = await mkdtemp(path.join(os.tmpdir(), "mattskills-empty-"));
  const unbound = createMarkdownTracker({ workspaceRoot: empty });
  const snapshot = await unbound.snapshot();
  assert.equal(snapshot.capabilities.read, false);
  const create = await unbound.createIssue({ title: "x", description: "y" });
  assert.equal(create.ok, false);
  if (!create.ok) assert.equal(create.error.code, "NOT_BOUND");

  const root = await copyFixture();
  const noTemplate = createMarkdownTracker({ workspaceRoot: root, trackerDir: "docs/agents/issue-tracker/issues" });
  const missingTemplate = await noTemplate.createIssue({ title: "x", description: "y" });
  assert.equal(missingTemplate.ok, false);
  if (!missingTemplate.ok) assert.equal(missingTemplate.error.code, "TEMPLATE_MISSING");

  const escape = createMarkdownTracker({ workspaceRoot: root, trackerDir: "../outside" });
  assert.equal((await escape.createIssue({ title: "x", description: "y" })).ok, false);

  const initRoot = await mkdtemp(path.join(os.tmpdir(), "mattskills-init-"));
  const written = await initMarkdownTracker(initRoot);
  assert.ok(written.length >= 4);
  assert.equal((await initMarkdownTracker(initRoot)).length, 0, "init is idempotent");
  const ready = createMarkdownTracker({ workspaceRoot: initRoot });
  const created = await ready.createIssue({ title: "First", description: "desc", kind: "explore-map" });
  assert.equal(created.ok, true);
});
