import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyLineEnding,
  atomicWriteFile,
  detectLineEnding,
  isWithinRoot,
  normalizeDriveLetter,
  normalizePath,
  readTextInsideRoot,
  resolveInsideRoot,
  resolveRealInsideRoot,
  resolveWorkspaceContext,
  writeTextInsideRoot
} from "../src/workspace/index.js";

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

test("resolveInsideRoot accepts spaces, unicode and nested paths", async () => {
  const root = await tempDir("mattskills-ws-中文 ");
  const target = resolveInsideRoot(root, "docs/项目 说明/a.md");
  assert.ok(isWithinRoot(root, target));
  assert.ok(target.startsWith(normalizePath(root)));
});

test("resolveInsideRoot rejects traversal, outside absolute paths and NUL bytes", async () => {
  const root = await tempDir("mattskills-ws-reject-");
  assert.throws(() => resolveInsideRoot(root, "../outside.txt"), /escapes|outside/i);
  assert.throws(() => resolveInsideRoot(root, path.join(os.tmpdir(), "other.txt")), /outside/i);
  assert.throws(() => resolveInsideRoot(root, "C:\\Windows\\System32\\x"), /outside/i);
  assert.throws(() => resolveInsideRoot(root, "a\0b"), /NUL/);
  assert.ok(isWithinRoot(root, root));
  assert.equal(isWithinRoot(root, `${root}-sibling`), false);
});

test("resolveRealInsideRoot blocks symlink/junction escapes and allows in-root links", async (t) => {
  const root = await tempDir("mattskills-ws-link-");
  const outside = await tempDir("mattskills-ws-outside-");
  await writeFile(path.join(root, "inside.txt"), "ok", "utf8");
  await writeFile(path.join(outside, "secret.txt"), "secret", "utf8");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    await symlink(outside, path.join(root, "escape"), linkType);
  } catch (error) {
    t.skip?.(`cannot create symlink/junction: ${String(error)}`);
    return;
  }
  await assert.rejects(() => resolveRealInsideRoot(root, "escape/secret.txt"), /outside|link/i);
  await assert.rejects(() => readTextInsideRoot(root, "escape/secret.txt"), /outside|link/i);
  const inside = await resolveRealInsideRoot(root, "inside.txt");
  assert.equal(inside, path.join(normalizePath(root), "inside.txt"));
});

test("readTextInsideRoot enforces size cap and writeTextInsideRoot writes atomically", async () => {
  const root = await tempDir("mattskills-ws-io-");
  await mkdir(path.join(root, "sub"), { recursive: true });
  await writeFile(path.join(root, "sub", "big.txt"), "x".repeat(100), "utf8");
  await assert.rejects(() => readTextInsideRoot(root, "sub/big.txt", 10), /limit/i);
  assert.equal((await readTextInsideRoot(root, "sub/big.txt", 200)).length, 100);
  await writeTextInsideRoot(root, "sub/new.txt", "hello\r\nworld");
  assert.equal(await readTextInsideRoot(root, "sub/new.txt"), "hello\r\nworld");
  await assert.rejects(() => writeTextInsideRoot(root, "../escape.txt", "nope"), /escapes|outside/i);
  await atomicWriteFile(path.join(root, "a.tmp-target"), "atomic", );
  assert.equal(await readTextInsideRoot(root, "a.tmp-target"), "atomic");
});

test("line ending helpers preserve CRLF and workspace context detects git", async () => {
  assert.equal(detectLineEnding("a\r\nb\n"), "\r\n");
  assert.equal(detectLineEnding("a\nb"), "\n");
  assert.equal(applyLineEnding("a\nb\n", "\r\n"), "a\r\nb\r\n");
  const root = await tempDir("mattskills-ws-ctx-");
  await mkdir(path.join(root, ".git"));
  const ctx = await resolveWorkspaceContext(root);
  assert.equal(ctx.isGitRepository, true);
  assert.equal(ctx.name, path.basename(root));
  await assert.rejects(() => resolveWorkspaceContext(path.join(root, "missing")), /does not exist/i);
  assert.equal(normalizeDriveLetter("c:\\repo"), "C:\\repo");
});
