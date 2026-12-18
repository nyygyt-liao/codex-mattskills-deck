import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearAdvancedGitStateForTests,
  executeAdvancedGitPlan,
  gitConflictStatus,
  gitDiagnose,
  gitStashList,
  gitSubmoduleStatus,
  listUndoPoints,
  planAdvancedGit,
  recordUndoPoint
} from "../src/git/advanced/index.js";
import { gitLog, gitStatus } from "../src/git/core/index.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mattskills-adv-"));
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.invalid");
  git(dir, "config", "core.autocrlf", "false");
  await writeFile(path.join(dir, "a.txt"), "base\n", "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  return dir;
}

test("advanced git stash plans apply, pop, drop and reject missing acknowledgement", async () => {
  clearAdvancedGitStateForTests();
  const dir = await initRepo();
  await writeFile(path.join(dir, "a.txt"), "change one\n", "utf8");
  const push = await planAdvancedGit({ workspacePath: dir, action: "stash_push", message: "wip 一" });
  assert.equal((await executeAdvancedGitPlan(push.confirmationToken)).ok, true);
  assert.equal((await gitStatus(dir)).clean, true);
  const list = await gitStashList(dir);
  assert.equal(list.length, 1);
  assert.ok(list[0]?.message.includes("wip 一"));

  const pop = await planAdvancedGit({ workspacePath: dir, action: "stash_pop", index: 0 });
  assert.equal((await executeAdvancedGitPlan(pop.confirmationToken)).ok, true);
  assert.equal((await gitStatus(dir)).clean, false);
  assert.equal((await gitStashList(dir)).length, 0);

  await planAdvancedGit({ workspacePath: dir, action: "stash_push", message: "one" }).then((plan) => executeAdvancedGitPlan(plan.confirmationToken));
  await writeFile(path.join(dir, "a.txt"), "change two\n", "utf8");
  await planAdvancedGit({ workspacePath: dir, action: "stash_push", message: "two" }).then((plan) => executeAdvancedGitPlan(plan.confirmationToken));
  assert.equal((await gitStashList(dir)).length, 2);
  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "stash_drop", index: 0 }), /explicitAck/);
  const drop = await planAdvancedGit({ workspacePath: dir, action: "stash_drop", index: 0, explicitAck: "stash_drop" });
  assert.equal(drop.danger, "high");
  assert.equal((await executeAdvancedGitPlan(drop.confirmationToken)).ok, true);
  assert.equal((await gitStashList(dir)).length, 1);

  const expired = await planAdvancedGit({ workspacePath: dir, action: "stash_apply", index: 0 });
  const result = await executeAdvancedGitPlan(expired.confirmationToken, { now: new Date(Date.parse(expired.expiresAt) + 1) });
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "TIMEOUT");
  const unknown = await executeAdvancedGitPlan("nope");
  assert.equal(unknown.error?.code, "FORBIDDEN");
});

test("advanced git rebase conflict can be resolved, continued or aborted", async () => {
  clearAdvancedGitStateForTests();
  const dir = await initRepo();
  git(dir, "checkout", "-q", "-b", "feature");
  await writeFile(path.join(dir, "a.txt"), "feature\n", "utf8");
  git(dir, "commit", "-am", "feature change");
  git(dir, "checkout", "-q", "main");
  await writeFile(path.join(dir, "a.txt"), "main\n", "utf8");
  git(dir, "commit", "-am", "main change");
  git(dir, "checkout", "-q", "feature");

  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "rebase_start", ref: "main" }), /explicitAck/);
  const start = await planAdvancedGit({ workspacePath: dir, action: "rebase_start", ref: "main", explicitAck: "rebase_start" });
  const started = await executeAdvancedGitPlan(start.confirmationToken);
  assert.equal(started.ok, false);
  assert.equal(started.error?.code, "CONFLICT");
  assert.deepEqual(started.conflicts, ["a.txt"]);
  const conflictState = await gitConflictStatus(dir);
  assert.equal(conflictState.operation, "rebase");
  assert.equal(conflictState.rebaseInProgress, true);
  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "conflict_continue" }), /conflicts remain/i);

  const abort = await planAdvancedGit({ workspacePath: dir, action: "rebase_abort" });
  const aborted = await executeAdvancedGitPlan(abort.confirmationToken);
  assert.equal(aborted.ok, true, aborted.error?.message);
  assert.equal((await gitConflictStatus(dir)).operation, "none");
  assert.equal(git(dir, "rev-parse", "--abbrev-ref", "HEAD"), "feature");

  const retry = await planAdvancedGit({ workspacePath: dir, action: "rebase_start", ref: "main", explicitAck: "rebase_start" });
  await executeAdvancedGitPlan(retry.confirmationToken);
  await writeFile(path.join(dir, "a.txt"), "resolved\n", "utf8");
  const resolve = await planAdvancedGit({ workspacePath: dir, action: "resolve_conflict", paths: ["a.txt"] });
  assert.equal((await executeAdvancedGitPlan(resolve.confirmationToken)).ok, true);
  const cont = await planAdvancedGit({ workspacePath: dir, action: "conflict_continue" });
  const continued = await executeAdvancedGitPlan(cont.confirmationToken);
  assert.equal(continued.ok, true, continued.error?.message);
  assert.equal((await gitConflictStatus(dir)).operation, "none");
  assert.equal((await gitLog(dir, { limit: 3 })).some((entry) => entry.subject === "feature change"), true);
  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "rebase_start", ref: "--force" }), /invalid/i);
});

test("advanced git diagnose, submodule status, undo points and migration export are guarded", async () => {
  clearAdvancedGitStateForTests();
  const dir = await initRepo();
  const diagnose = await gitDiagnose(dir);
  assert.equal(diagnose.ok, true);
  assert.equal(diagnose.head?.length, 40);
  assert.deepEqual(await gitSubmoduleStatus(dir), []);

  const point = await recordUndoPoint(dir, "before change");
  assert.ok(point.head);
  assert.equal(listUndoPoints().length, 1);
  await writeFile(path.join(dir, "b.txt"), "b\n", "utf8");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "second");
  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "undo_restore", ref: point.id }), /explicitAck|invalid/i);
  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "undo_restore", ref: "--bad", explicitAck: "undo_restore" }), /invalid/i);
  const undo = await planAdvancedGit({ workspacePath: dir, action: "undo_restore", ref: point.head ?? "HEAD", explicitAck: "undo_restore" });
  assert.equal(undo.danger, "high");
  const undone = await executeAdvancedGitPlan(undo.confirmationToken);
  assert.equal(undone.ok, true, undone.error?.message);
  assert.equal(git(dir, "rev-parse", "HEAD"), point.head);
  assert.equal((await gitStatus(dir)).files.some((file) => file.path === "b.txt"), true, "mixed reset keeps working tree file");

  await assert.rejects(() => planAdvancedGit({ workspacePath: dir, action: "migrate_export", index: 2 }), /explicitAck/);
  const exp = await planAdvancedGit({ workspacePath: dir, action: "migrate_export", index: 2, explicitAck: "migrate_export" });
  const exported = await executeAdvancedGitPlan(exp.confirmationToken);
  assert.equal(exported.ok, true, exported.error?.message);
  assert.ok(exported.output.includes("Subject:"));
});
