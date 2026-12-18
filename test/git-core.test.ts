import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearGitPlansForTests,
  executeGitPlan,
  gitBranches,
  gitDiff,
  gitLog,
  gitStatus,
  gitWorktrees,
  planGitAction
} from "../src/git/core/index.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function initRepo(prefix = "mattskills-git-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "core.autocrlf", "false");
  await writeFile(path.join(dir, "文件 一.txt"), "line1\nline2\n", "utf8");
  return dir;
}

test("git read views cover status, diff, log, branches and worktrees in a real temp repo", async () => {
  const dir = await initRepo();
  const initial = await gitStatus(dir);
  assert.equal(initial.branch, "main");
  assert.equal(initial.detached, false);
  assert.equal(initial.clean, false);
  assert.equal(initial.files[0]?.kind, "untracked");
  assert.equal(initial.files[0]?.path, "文件 一.txt");
  assert.equal(initial.fingerprint.length, 64);

  const stagePlan = await planGitAction({ workspacePath: dir, action: "stage", paths: ["文件 一.txt"] });
  assert.equal(stagePlan.danger, "low");
  assert.deepEqual(stagePlan.args, ["add", "--", "文件 一.txt"]);
  const staged = await executeGitPlan(stagePlan.confirmationToken);
  assert.equal(staged.ok, true, staged.error?.message);
  const afterStage = await gitStatus(dir);
  assert.equal(afterStage.files[0]?.index, "A");

  const commitPlan = await planGitAction({ workspacePath: dir, action: "commit", message: "初始 提交" });
  const commit = await executeGitPlan(commitPlan.confirmationToken);
  assert.equal(commit.ok, true, commit.error?.message);
  const clean = await gitStatus(dir);
  assert.equal(clean.clean, true);
  const log = await gitLog(dir, { limit: 5 });
  assert.equal(log[0]?.subject, "初始 提交");
  assert.equal(log[0]?.author, "Test User");

  await writeFile(path.join(dir, "文件 一.txt"), "line1\nchanged\n", "utf8");
  const diff = await gitDiff(dir, { scope: "working" });
  assert.ok(diff.patch.includes("+changed"));
  assert.equal(diff.truncated, false);
  assert.equal(diff.filesChanged, 1);
  const small = await gitDiff(dir, { maxBytes: 1024 });
  assert.equal(small.truncated, false);

  git(dir, "branch", "feature/中文");
  git(dir, "checkout", "-q", "feature/中文");
  const branches = await gitBranches(dir);
  const feature = branches.find((branch) => branch.name === "feature/中文");
  assert.ok(feature);
  assert.equal(feature.current, true);
  assert.equal(feature.remote, false);
  git(dir, "checkout", "-q", "main");

  const worktreeDir = path.join(path.dirname(dir), `wt-${Date.now()}`);
  git(dir, "worktree", "add", "-q", "-b", "wt-branch", worktreeDir);
  const worktrees = await gitWorktrees(dir);
  assert.ok(worktrees.length >= 2);
  assert.ok(worktrees.some((entry) => entry.path === path.resolve(dir)));
  assert.ok(worktrees.some((entry) => entry.branch === "wt-branch"));
});

test("git write plans enforce confirmation tokens, expiry, stale state and dangerous option rejection", async () => {
  clearGitPlansForTests();
  const dir = await initRepo();
  await planGitAction({ workspacePath: dir, action: "stage", paths: ["文件 一.txt"] }).then((plan) => executeGitPlan(plan.confirmationToken));
  const commitPlan = await planGitAction({ workspacePath: dir, action: "commit", message: "c1" });
  const expired = await executeGitPlan(commitPlan.confirmationToken, { now: new Date(Date.parse(commitPlan.expiresAt) + 1000) });
  assert.equal(expired.ok, false);
  assert.equal(expired.error?.code, "TIMEOUT");

  const reused = await executeGitPlan(commitPlan.confirmationToken);
  assert.equal(reused.ok, false);
  assert.equal(reused.error?.code, "FORBIDDEN");

  await writeFile(path.join(dir, "second.txt"), "x", "utf8");
  const stagePlan = await planGitAction({ workspacePath: dir, action: "stage", paths: ["文件 一.txt"] });
  await writeFile(path.join(dir, "another.txt"), "changed state", "utf8");
  const stale = await executeGitPlan(stagePlan.confirmationToken);
  assert.equal(stale.ok, false);
  assert.equal(stale.error?.code, "CONFLICT");

  await assert.rejects(() => planGitAction({ workspacePath: dir, action: "stage", paths: ["../outside"] }), /outside|escapes/i);
  await assert.rejects(() => planGitAction({ workspacePath: dir, action: "commit", message: "  " }), /message/i);
  await assert.rejects(() => planGitAction({ workspacePath: dir, action: "push", remote: "--force" }), /remote/i);
  const bad = await executeGitPlan("not-a-token");
  assert.equal(bad.error?.code, "FORBIDDEN");

  // Executing a valid plan twice fails; staging then unstage works.
  const current = await gitStatus(dir);
  assert.ok(current.files.length > 0);
  const stage = await planGitAction({ workspacePath: dir, action: "stage", paths: ["文件 一.txt"] });
  assert.equal((await executeGitPlan(stage.confirmationToken)).ok, true);
  const unstage = await planGitAction({ workspacePath: dir, action: "unstage", paths: ["文件 一.txt"] });
  assert.equal((await executeGitPlan(unstage.confirmationToken)).ok, true);
});

test("git fetch/push work against a local bare remote and pull reports conflicts without auto-resolving", async () => {
  const dir = await initRepo("mattskills-git-origin-");
  const bare = await mkdtemp(path.join(os.tmpdir(), "mattskills-bare-"));
  git(bare, "init", "--bare");
  git(dir, "remote", "add", "origin", bare);
  await writeFile(path.join(dir, "a.txt"), "base\n", "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  const pushPlan = await planGitAction({ workspacePath: dir, action: "push", remote: "origin", branch: "main" });
  const pushed = await executeGitPlan(pushPlan.confirmationToken);
  assert.equal(pushed.ok, true, pushed.error?.message);
  assert.match(git(bare, "log", "--oneline", "main"), /base/);

  const other = await mkdtemp(path.join(os.tmpdir(), "mattskills-clone-"));
  execFileSync("git", ["clone", bare, other], { encoding: "utf8", windowsHide: true });
  git(other, "config", "user.name", "Other");
  git(other, "config", "user.email", "other@example.invalid");
  await writeFile(path.join(other, "a.txt"), "remote change\n", "utf8");
  git(other, "add", ".");
  git(other, "commit", "-m", "remote change");
  git(other, "push", "origin", "main");

  await writeFile(path.join(dir, "a.txt"), "local change\n", "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "local change");
  const pullPlan = await planGitAction({ workspacePath: dir, action: "pull", remote: "origin", branch: "main" });
  assert.equal(pullPlan.danger, "medium");
  const pulled = await executeGitPlan(pullPlan.confirmationToken);
  assert.equal(pulled.ok, false);
  assert.ok(pulled.conflicts.includes("a.txt"));
  assert.equal(pulled.error?.code, "CONFLICT");
});

test("git rejections for non-repository paths and empty commits are explicit", async () => {
  const plain = await mkdtemp(path.join(os.tmpdir(), "mattskills-notgit-"));
  await assert.rejects(() => gitStatus(plain), /not a git repository/i);
  await assert.rejects(() => planGitAction({ workspacePath: plain, action: "fetch" }), /not a git repository/i);
  const dir = await initRepo();
  await assert.rejects(() => planGitAction({ workspacePath: dir, action: "commit", message: "nothing staged" }), /nothing is staged/i);
  await writeFile(path.join(dir, "untracked.txt"), "u", "utf8");
  await assert.rejects(() => planGitAction({ workspacePath: dir, action: "commit", message: "still nothing staged" }), /nothing is staged/i);
  assert.deepEqual(await gitLog(await mkdtemp(path.join(os.tmpdir(), "mattskills-norepo-"))).catch(() => []), []);
});
