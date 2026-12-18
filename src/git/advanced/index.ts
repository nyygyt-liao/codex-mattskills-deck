import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { DomainError, type ErrorCode } from "../../contracts/index.js";
import { resolveInsideRoot } from "../../workspace/index.js";
import { gitConflictPaths, gitHead, gitStatus, runGit } from "../core/index.js";

export type AdvancedGitAction =
  | "stash_push"
  | "stash_apply"
  | "stash_pop"
  | "stash_drop"
  | "rebase_start"
  | "rebase_continue"
  | "rebase_skip"
  | "rebase_abort"
  | "resolve_conflict"
  | "conflict_continue"
  | "conflict_abort"
  | "submodule_update"
  | "undo_restore"
  | "migrate_export";

export interface AdvancedGitPlan {
  id: string;
  action: AdvancedGitAction;
  workspacePath: string;
  summary: string;
  impact: string[];
  args: string[];
  danger: "low" | "medium" | "high";
  stateFingerprint: string;
  createdAt: string;
  expiresAt: string;
  confirmationToken: string;
  dataTrust: "local-git";
}

export interface AdvancedGitPlanRequest {
  workspacePath: string;
  action: AdvancedGitAction;
  message?: string;
  index?: number;
  ref?: string;
  paths?: string[];
  explicitAck?: string;
}

export interface AdvancedGitExecution {
  ok: boolean;
  action: AdvancedGitAction;
  summary: string;
  output: string;
  conflicts: string[];
  error?: { code: ErrorCode; message: string };
  dataTrust: "local-git";
}

export interface GitStashEntry {
  index: number;
  ref: string;
  message: string;
}

export interface GitConflictStatus {
  conflictedPaths: string[];
  rebaseInProgress: boolean;
  mergeInProgress: boolean;
  cherryPickInProgress: boolean;
  operation: "rebase" | "merge" | "cherry-pick" | "none";
  dataTrust: "local-git";
}

export interface GitUndoPoint {
  id: string;
  head: string | null;
  branch: string | null;
  createdAt: string;
  summary: string;
}

const ADVANCED_TTL_MS = 10 * 60 * 1000;
const HIGH_DANGER = new Set<AdvancedGitAction>(["stash_drop", "undo_restore", "migrate_export"]);
const plans = new Map<string, AdvancedGitPlan>();
const undoPoints = new Map<string, GitUndoPoint>();

function safeMessage(value: string | undefined): string {
  const message = (value ?? "").trim();
  if (message.length > 1000 || /[\0\r\n]/.test(message)) {
    throw new DomainError("VALIDATION", "Stash message is invalid.");
  }
  return message.length === 0 ? "mattskills stash" : message;
}

function safeStashIndex(value: number | undefined): number {
  const index = value ?? 0;
  if (!Number.isInteger(index) || index < 0) throw new DomainError("VALIDATION", "Stash index must be a non-negative integer.");
  return index;
}

function safeRef(value: string | undefined): string {
  const ref = (value ?? "").trim();
  if (ref.length === 0 || !/^[A-Za-z0-9._/~^@{}-]+$/.test(ref) || ref.startsWith("-")) {
    throw new DomainError("VALIDATION", "Invalid Git ref.");
  }
  return ref;
}

async function ensureRepo(workspacePath: string): Promise<string> {
  await gitStatus(workspacePath);
  return path.resolve(workspacePath);
}

async function operationMarker(root: string): Promise<GitConflictStatus> {
  const gitDirResult = await runGit(["rev-parse", "--git-dir"], { cwd: root });
  const gitDir = path.resolve(root, gitDirResult.stdout.trim());
  const exists = async (name: string): Promise<boolean> => stat(path.join(gitDir, name)).then(() => true, () => false);
  const rebaseInProgress = (await exists("rebase-merge")) || (await exists("rebase-apply"));
  const mergeInProgress = await exists("MERGE_HEAD");
  const cherryPickInProgress = await exists("CHERRY_PICK_HEAD");
  return {
    conflictedPaths: await gitConflictPaths(root),
    rebaseInProgress,
    mergeInProgress,
    cherryPickInProgress,
    operation: rebaseInProgress ? "rebase" : mergeInProgress ? "merge" : cherryPickInProgress ? "cherry-pick" : "none",
    dataTrust: "local-git"
  };
}

export async function gitConflictStatus(workspacePath: string): Promise<GitConflictStatus> {
  return operationMarker(await ensureRepo(workspacePath));
}

export async function gitStashList(workspacePath: string): Promise<GitStashEntry[]> {
  const root = await ensureRepo(workspacePath);
  const result = await runGit(["stash", "list", "--format=%gd%x1f%gs"], { cwd: root });
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      const [ref = `stash@{${index}}`, message = ""] = line.split("\x1f");
      return { index, ref, message };
    });
}

export interface GitDiagnoseResult {
  ok: boolean;
  head: string | null;
  statusFingerprint: string;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicts: number;
  fsckSummary: string;
  warnings: string[];
  dataTrust: "local-git";
}

export async function gitDiagnose(workspacePath: string): Promise<GitDiagnoseResult> {
  const root = await ensureRepo(workspacePath);
  const status = await gitStatus(root);
  const fsck = await runGit(["fsck", "--no-progress", "--connectivity-only"], { cwd: root, allowFailure: true, timeoutMs: 30000 });
  return {
    ok: fsck.status === 0,
    head: await gitHead(root),
    statusFingerprint: status.fingerprint,
    staged: status.files.filter((file) => file.index !== " " && file.index !== "?").length,
    unstaged: status.files.filter((file) => file.worktree !== " " && file.kind !== "untracked").length,
    untracked: status.files.filter((file) => file.kind === "untracked").length,
    conflicts: status.files.filter((file) => file.kind === "conflict").length,
    fsckSummary: `${fsck.stdout}${fsck.stderr}`.trim().slice(0, 2000) || "fsck clean",
    warnings: fsck.status === 0 ? [] : ["git fsck reported issues; review the summary manually."],
    dataTrust: "local-git"
  };
}

export interface GitSubmoduleEntry {
  path: string;
  sha: string;
  state: "initialized" | "uninitialized" | "modified" | "conflict";
  describe: string;
}

export async function gitSubmoduleStatus(workspacePath: string): Promise<GitSubmoduleEntry[]> {
  const root = await ensureRepo(workspacePath);
  const result = await runGit(["submodule", "status", "--recursive"], { cwd: root, allowFailure: true });
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const marker = line[0] ?? " ";
      const rest = line.slice(1).trim();
      const space = rest.indexOf(" ");
      const sha = space === -1 ? rest : rest.slice(0, space);
      const remainder = space === -1 ? "" : rest.slice(space + 1).trim();
      const paren = remainder.lastIndexOf(" (");
      const subPath = paren === -1 ? remainder : remainder.slice(0, paren);
      const describe = paren === -1 ? "" : remainder.slice(paren + 2).replace(/\)$/, "");
      const state = marker === "-" ? "uninitialized" : marker === "+" ? "modified" : marker === "U" ? "conflict" : "initialized";
      return { path: subPath, sha, state, describe };
    });
}

export function createUndoPoint(workspacePath: string, summary = ""): GitUndoPoint {
  const id = `undo-${randomBytes(4).toString("hex")}`;
  const point: GitUndoPoint = {
    id,
    head: null,
    branch: null,
    createdAt: new Date().toISOString(),
    summary
  };
  undoPoints.set(id, point);
  if (undoPoints.size > 100) {
    const oldest = undoPoints.keys().next().value;
    if (oldest !== undefined) undoPoints.delete(oldest);
  }
  return point;
}

export async function recordUndoPoint(workspacePath: string, summary = ""): Promise<GitUndoPoint> {
  const root = await ensureRepo(workspacePath);
  const status = await gitStatus(root);
  const point = createUndoPoint(root, summary);
  point.head = await gitHead(root);
  point.branch = status.branch;
  return point;
}

export function listUndoPoints(): GitUndoPoint[] {
  return [...undoPoints.values()];
}

export async function planAdvancedGit(request: AdvancedGitPlanRequest, now = new Date()): Promise<AdvancedGitPlan> {
  const root = await ensureRepo(request.workspacePath);
  const status = await gitStatus(root);
  const special = await operationMarker(root);
  let args: string[];
  let summary: string;
  let impact: string[];
  let danger: AdvancedGitPlan["danger"] = "medium";
  switch (request.action) {
    case "stash_push":
      args = ["stash", "push", "--include-untracked", "-m", safeMessage(request.message)];
      summary = "暂存当前改动（包含未跟踪文件）";
      impact = ["工作区与暂存区改动保存到 stash 列表"];
      break;
    case "stash_apply":
    case "stash_pop": {
      const index = safeStashIndex(request.index);
      args = ["stash", request.action === "stash_pop" ? "pop" : "apply", `stash@{${index}}`];
      summary = `${request.action === "stash_pop" ? "弹出并应用" : "应用"} stash@{${index}}`;
      impact = request.action === "stash_pop" ? ["应用改动并从 stash 列表移除该项"] : ["应用改动但保留 stash 项"];
      break;
    }
    case "stash_drop": {
      if (request.explicitAck !== "stash_drop") {
        throw new DomainError("FORBIDDEN", "Dropping a stash is destructive and requires explicitAck: 'stash_drop'.");
      }
      const index = safeStashIndex(request.index);
      args = ["stash", "drop", `stash@{${index}}`];
      summary = `永久删除 stash@{${index}}`;
      impact = ["无法通过 Git 常规方式恢复被删除的 stash"];
      danger = "high";
      break;
    }
    case "rebase_start": {
      const ref = safeRef(request.ref);
      args = ["-c", "core.editor=true", "rebase", ref];
      summary = `将当前分支变基到 ${ref}`;
      impact = ["重写当前分支尚未推送的提交；冲突时停止并等待手工处理"];
      danger = "high";
      if (status.clean === false) {
        throw new DomainError("VALIDATION", "Rebase requires a clean working tree.");
      }
      if (request.explicitAck !== "rebase_start") {
        throw new DomainError("FORBIDDEN", "Rebase rewrites history and requires explicitAck: 'rebase_start'.");
      }
      break;
    }
    case "rebase_continue": {
      if (!special.rebaseInProgress) throw new DomainError("VALIDATION", "No rebase is in progress.");
      args = ["-c", "core.editor=true", "rebase", "--continue"];
      summary = "继续 rebase";
      impact = ["使用当前暂存内容继续变基"];
      break;
    }
    case "rebase_skip":
      if (!special.rebaseInProgress) throw new DomainError("VALIDATION", "No rebase is in progress.");
      args = ["rebase", "--skip"];
      summary = "跳过当前 rebase 提交";
      impact = ["丢弃当前提交在 rebase 中的改动，但不会恢复被丢弃的已修改文件"];
      danger = "high";
      break;
    case "rebase_abort":
    case "conflict_abort": {
      if (special.rebaseInProgress) args = ["rebase", "--abort"];
      else if (special.mergeInProgress) args = ["merge", "--abort"];
      else if (special.cherryPickInProgress) args = ["cherry-pick", "--abort"];
      else throw new DomainError("VALIDATION", "No rebase or merge is in progress.");
      summary = "中止当前 rebase/合并并回到操作前状态";
      impact = ["恢复操作前的 HEAD 与工作区状态"];
      break;
    }
    case "resolve_conflict": {
      const paths = (request.paths ?? []).map((entry) => {
        const resolved = resolveInsideRoot(root, entry);
        return path.relative(root, resolved);
      });
      if (paths.length === 0) throw new DomainError("VALIDATION", "resolve_conflict requires at least one path.");
      args = ["add", "--", ...paths];
      summary = `标记冲突已手工解决：${paths.join(", ")}`;
      impact = ["将指定文件加入暂存区（不会自动编辑冲突内容）"];
      break;
    }
    case "conflict_continue": {
      if (special.conflictedPaths.length > 0) throw new DomainError("CONFLICT", "Unresolved conflicts remain; stage them first.");
      if (special.rebaseInProgress) args = ["-c", "core.editor=true", "rebase", "--continue"];
      else if (special.mergeInProgress) args = ["-c", "core.editor=true", "commit", "--no-edit"];
      else if (special.cherryPickInProgress) args = ["-c", "core.editor=true", "cherry-pick", "--continue"];
      else throw new DomainError("VALIDATION", "No conflict operation is in progress.");
      summary = "继续冲突中的操作";
      impact = ["完成当前被中断的 rebase/merge/cherry-pick"];
      break;
    }
    case "submodule_update":
      args = ["submodule", "update", "--init", "--recursive"];
      summary = "初始化并更新子模块到记录版本";
      impact = ["写入子模块工作目录（不改变父仓库提交）"];
      break;
    case "undo_restore": {
      if (request.explicitAck !== "undo_restore") {
        throw new DomainError("FORBIDDEN", "Restoring an undo point rewrites branch state and requires explicitAck: 'undo_restore'.");
      }
      const ref = safeRef(request.ref);
      args = ["reset", "--mixed", ref];
      summary = `恢复撤销点到 ${ref}（mixed，不丢弃工作区文件）`;
      impact = ["移动当前分支 HEAD 到旧提交并重置暂存区；工作区文件保留"];
      danger = "high";
      break;
    }
    case "migrate_export": {
      if (request.explicitAck !== "migrate_export") {
        throw new DomainError("FORBIDDEN", "History export requires explicitAck: 'migrate_export'.");
      }
      const ref = request.ref === undefined ? "HEAD" : safeRef(request.ref);
      const count = safeStashIndex(request.index === undefined ? 10 : Math.max(1, Math.min(request.index, 200)));
      args = ["format-patch", "--stdout", `-${count}`, ref];
      summary = `导出最近 ${count} 个提交为补丁（只读）`;
      impact = ["仅读取历史并输出补丁文本，不修改仓库"];
      danger = "high";
      break;
    }
    default:
      throw new DomainError("VALIDATION", `Unsupported advanced Git action: ${String(request.action)}`);
  }
  if (HIGH_DANGER.has(request.action) && request.explicitAck !== request.action) {
    throw new DomainError("FORBIDDEN", `Action ${request.action} requires explicitAck.`);
  }
  const token = randomBytes(24).toString("base64url");
  const plan: AdvancedGitPlan = {
    id: `advplan-${randomBytes(6).toString("hex")}`,
    action: request.action,
    workspacePath: root,
    summary,
    impact,
    args,
    danger,
    stateFingerprint: status.fingerprint,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ADVANCED_TTL_MS).toISOString(),
    confirmationToken: token,
    dataTrust: "local-git"
  };
  plans.set(token, plan);
  if (plans.size > 200) {
    const oldest = plans.keys().next().value;
    if (oldest !== undefined) plans.delete(oldest);
  }
  return plan;
}

export async function executeAdvancedGitPlan(
  confirmationToken: string,
  options: { now?: Date; timeoutMs?: number } = {}
): Promise<AdvancedGitExecution> {
  const plan = plans.get(confirmationToken);
  if (plan === undefined) {
    return { ok: false, action: "stash_apply", summary: "确认令牌无效或已使用", output: "", conflicts: [], error: { code: "FORBIDDEN", message: "Unknown or already used confirmation token." }, dataTrust: "local-git" };
  }
  plans.delete(confirmationToken);
  if ((options.now ?? new Date()).getTime() > Date.parse(plan.expiresAt)) {
    return { ok: false, action: plan.action, summary: "计划已过期", output: "", conflicts: [], error: { code: "TIMEOUT", message: "Advanced Git plan expired." }, dataTrust: "local-git" };
  }
  try {
    if (plan.args.some((arg) => arg === "--force" || arg === "-f" || arg === "--no-verify" || arg === "--amend")) {
      throw new DomainError("FORBIDDEN", "Dangerous option rejected.");
    }
    const status = await gitStatus(plan.workspacePath);
    if (status.fingerprint !== plan.stateFingerprint) {
      return { ok: false, action: plan.action, summary: "仓库状态已变化，拒绝陈旧计划", output: "", conflicts: [], error: { code: "CONFLICT", message: "Working tree state changed since the plan was created." }, dataTrust: "local-git" };
    }
    const result = await runGit(plan.args, { cwd: plan.workspacePath, timeoutMs: options.timeoutMs ?? 30000 });
    const conflicts = await gitConflictPaths(plan.workspacePath);
    const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim().slice(0, 20000);
    if (result.status !== 0) {
      return {
        ok: false,
        action: plan.action,
        summary: conflicts.length > 0 ? "操作停止：需要手工解决冲突" : "高级 Git 操作失败",
        output,
        conflicts,
        error: { code: conflicts.length > 0 ? "CONFLICT" : "UNKNOWN", message: output.slice(0, 500) || "git exited with a non-zero status." },
        dataTrust: "local-git"
      };
    }
    return { ok: true, action: plan.action, summary: plan.summary, output: conflicts.length > 0 ? output : output, conflicts, dataTrust: "local-git" };
  } catch (error) {
    const domain = error instanceof DomainError ? error : new DomainError("UNKNOWN", error instanceof Error ? error.message : String(error));
    return { ok: false, action: plan.action, summary: "高级 Git 操作被拒绝", output: "", conflicts: [], error: { code: domain.code, message: domain.message }, dataTrust: "local-git" };
  }
}

export function clearAdvancedGitStateForTests(): void {
  plans.clear();
  undoPoints.clear();
}
