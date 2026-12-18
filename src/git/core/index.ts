import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  DomainError,
  type GitAction,
  type GitActionExecution,
  type GitActionPlan,
  type GitBranch,
  type GitDiff,
  type GitLogEntry,
  type GitStatus,
  type GitStatusFile,
  type GitWorktree
} from "../../contracts/index.js";
export type { GitAction } from "../../contracts/index.js";
import { resolveInsideRoot, resolveWorkspaceContext } from "../../workspace/index.js";

export interface GitCommandResult {
  args: string[];
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface GitRunOptions {
  cwd: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  allowFailure?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const PLAN_TTL_MS = 10 * 60 * 1000;
const DATA_TRUST = "local-git" as const;

/** Runs git with an argv array (never a shell), bounded output and timeout. */
export function runGit(args: string[], options: GitRunOptions): Promise<GitCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(new DomainError("CANCELLED", "git command cancelled before start."));
      return;
    }
    const child = spawn("git", args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C.UTF-8", GIT_OPTIONAL_LOCKS: "0" }
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (result: GitCommandResult, error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve(result);
    };
    const onAbort = (): void => {
      child.kill();
      finish({ args, status: null, stdout: "", stderr: "", timedOut: false, truncated }, new DomainError("CANCELLED", "git command cancelled."));
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      const remaining = maxBytes - stdoutBytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > remaining) {
        stdout.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        truncated = true;
      } else {
        stdout.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.reduce((sum, part) => sum + part.length, 0) < 256 * 1024) stderr.push(chunk);
    });
    child.on("error", (error) => {
      finish({ args, status: null, stdout: "", stderr: "", timedOut, truncated }, new DomainError("UNKNOWN", `git failed to start: ${error.message}`));
    });
    child.on("close", (code) => {
      const result: GitCommandResult = {
        args,
        status: code,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        truncated
      };
      if (timedOut) {
        finish(result, new DomainError("TIMEOUT", `git ${args[0] ?? ""} timed out after ${timeoutMs}ms`, { retryable: true }));
      } else {
        finish(result);
      }
    });
  });
}

async function ensureRepository(workspacePath: string): Promise<string> {
  const ctx = await resolveWorkspaceContext(workspacePath);
  if (!ctx.isGitRepository) {
    const inside = await runGit(["-C", ctx.root, "rev-parse", "--is-inside-work-tree"], { cwd: ctx.root, allowFailure: true }).catch(() => null);
    if (inside === null || inside.status !== 0) {
      throw new DomainError("NOT_BOUND", `Not a Git repository: ${ctx.root}`);
    }
  }
  return ctx.root;
}

function classifyStatus(index: string, worktree: string): GitStatusFile["kind"] {
  if (index === "U" || worktree === "U" || `${index}${worktree}` === "AA" || `${index}${worktree}` === "DD") return "conflict";
  if (index === "?" && worktree === "?") return "untracked";
  if (index === "R" || worktree === "R") return "renamed";
  if (index === "A") return "added";
  if (index === "D" || worktree === "D") return "deleted";
  if (index === "M" || worktree === "M") return "modified";
  return "other";
}

export async function gitHead(workspacePath: string): Promise<string | null> {
  const root = await ensureRepository(workspacePath);
  const result = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: root, allowFailure: true });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function statusFingerprint(root: string, status: GitStatus): Promise<string> {
  const head = await gitHead(root);
  const body = JSON.stringify({
    head,
    branch: status.branch,
    detached: status.detached,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    files: status.files
  });
  return createHash("sha256").update(body).digest("hex");
}

function parseBranchHeader(header: string): Pick<GitStatus, "branch" | "detached" | "upstream" | "ahead" | "behind"> {
  if (header.startsWith("HEAD (no branch)")) {
    return { branch: null, detached: true, upstream: null, ahead: 0, behind: 0 };
  }
  const noCommits = /^No commits yet on (.+)$/.exec(header);
  if (noCommits !== null) {
    return { branch: noCommits[1] ?? null, detached: false, upstream: null, ahead: 0, behind: 0 };
  }
  const tracking = /^(.*?)\.\.\.(\S+)(?:\s+\[(.+)\])?$/.exec(header);
  let branch = header;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  if (tracking !== null) {
    branch = tracking[1] ?? header;
    upstream = tracking[2] ?? null;
    for (const part of (tracking[3] ?? "").split(",")) {
      const match = /^(ahead|behind)\s+(\d+)$/.exec(part.trim());
      if (match?.[1] === "ahead") ahead = Number.parseInt(match[2] ?? "0", 10);
      if (match?.[1] === "behind") behind = Number.parseInt(match[2] ?? "0", 10);
    }
  }
  return { branch: branch === "HEAD" ? null : branch, detached: branch === "HEAD", upstream, ahead, behind };
}

export async function gitStatus(workspacePath: string): Promise<GitStatus> {
  const root = await ensureRepository(workspacePath);
  const result = await runGit(["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all"], { cwd: root });
  if (result.status !== 0) throw new DomainError("UNKNOWN", `git status failed: ${result.stderr.trim().slice(0, 300)}`);
  const tokens = result.stdout.split("\0").filter((token) => token.length > 0);
  let branchInfo = parseBranchHeader("HEAD (no branch)");
  const files: GitStatusFile[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (token.startsWith("## ")) {
      branchInfo = parseBranchHeader(token.slice(3));
      continue;
    }
    if (token.length < 4) continue;
    const x = token[0] ?? " ";
    const y = token[1] ?? " ";
    const filePath = token.slice(3);
    const entry: GitStatusFile = { path: filePath, index: x, worktree: y, kind: classifyStatus(x, y) };
    if (x === "R" || x === "C") {
      const orig = tokens[index + 1];
      if (orig !== undefined) {
        entry.origPath = orig;
        index += 1;
      }
    }
    files.push(entry);
  }
  const status: GitStatus = {
    ...branchInfo,
    clean: files.length === 0,
    files,
    fingerprint: "",
    dataTrust: DATA_TRUST
  };
  status.fingerprint = await statusFingerprint(root, status);
  return status;
}

export async function gitDiff(workspacePath: string, options: { scope?: "working" | "staged"; path?: string; maxBytes?: number } = {}): Promise<GitDiff> {
  const root = await ensureRepository(workspacePath);
  const scope = options.scope ?? "working";
  const args = ["diff", "--no-color", "--no-ext-diff"];
  if (scope === "staged") args.push("--cached");
  if (options.path !== undefined) {
    const safe = resolveInsideRoot(root, options.path);
    args.push("--", path.relative(root, safe));
  }
  const maxBytes = Math.max(1024, options.maxBytes ?? 200 * 1024);
  const result = await runGit(args, { cwd: root, maxBytes });
  if (result.status !== 0) throw new DomainError("UNKNOWN", `git diff failed: ${result.stderr.trim().slice(0, 300)}`);
  const names = await runGit([...args.slice(0, scope === "staged" ? 3 : 2), "--name-only"], { cwd: root, allowFailure: true });
  const filesChanged = new Set(names.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0)).size;
  return { scope, patch: result.stdout, truncated: result.truncated, filesChanged, dataTrust: DATA_TRUST };
}

export async function gitLog(workspacePath: string, options: { limit?: number; offset?: number; path?: string } = {}): Promise<GitLogEntry[]> {
  const root = await ensureRepository(workspacePath);
  const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
  const offset = Math.max(0, options.offset ?? 0);
  const args = [
    "log",
    `--max-count=${limit}`,
    `--skip=${offset}`,
    "--format=%H%x1f%h%x1f%an%x1f%aI%x1f%s"
  ];
  if (options.path !== undefined) {
    args.push("--", path.relative(root, resolveInsideRoot(root, options.path)));
  }
  const result = await runGit(args, { cwd: root, allowFailure: true });
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [hash = "", shortHash = "", author = "", date = "", subject = ""] = line.split("\x1f");
      return { hash, shortHash, author, date, subject };
    });
}

export async function gitBranches(workspacePath: string): Promise<GitBranch[]> {
  const root = await ensureRepository(workspacePath);
  const result = await runGit(
    ["branch", "--all", "--format=%(refname)%09%(refname:short)%09%(HEAD)%09%(upstream:short)"],
    { cwd: root }
  );
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [refname = "", name = "", head = "", upstream = ""] = line.split("\t");
      return {
        name,
        current: head.trim() === "*",
        remote: refname.startsWith("refs/remotes/"),
        upstream: upstream.trim().length > 0 ? upstream.trim() : null
      };
    })
    .filter((branch) => branch.name.length > 0 && !branch.name.endsWith("/HEAD"));
}

export async function gitWorktrees(workspacePath: string): Promise<GitWorktree[]> {
  const root = await ensureRepository(workspacePath);
  const result = await runGit(["worktree", "list", "--porcelain"], { cwd: root });
  if (result.status !== 0) return [];
  const worktrees: GitWorktree[] = [];
  let current: Partial<GitWorktree> = {};
  const flush = (): void => {
    if (current.path !== undefined) {
      worktrees.push({
        path: current.path,
        head: current.head ?? null,
        branch: current.branch ?? null,
        bare: current.bare ?? false,
        detached: current.detached ?? false
      });
    }
    current = {};
  };
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) current.path = path.resolve(line.slice(9));
    else if (line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (line.startsWith("branch ")) current.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line === "bare") current.bare = true;
    else if (line === "detached") current.detached = true;
  }
  flush();
  return worktrees;
}

export async function gitRemotes(workspacePath: string): Promise<Array<{ name: string; url: string }>> {
  const root = await ensureRepository(workspacePath);
  const result = await runGit(["remote", "-v"], { cwd: root });
  const seen = new Set<string>();
  const remotes: Array<{ name: string; url: string }> = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch)\)$/.exec(line.trim());
    if (match === null || seen.has(match[1] ?? "")) continue;
    const name = match[1] ?? "";
    seen.add(name);
    const url = (match[2] ?? "").replace(/https?:\/\/[^/\s@]+@/, "https://[redacted]@");
    remotes.push({ name, url });
  }
  return remotes;
}

export interface GitPlanRequest {
  workspacePath: string;
  action: GitAction;
  paths?: string[];
  message?: string;
  remote?: string;
  branch?: string;
}

const plans = new Map<string, GitActionPlan>();

function remoteName(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new DomainError("VALIDATION", "Invalid remote name.");
  if (value.startsWith("-")) throw new DomainError("VALIDATION", "Remote name must not start with '-'.");
  return value;
}

function branchName(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!/^[A-Za-z0-9._/-]+$/.test(value) || value.includes("..") || value.startsWith("-")) {
    throw new DomainError("VALIDATION", "Invalid branch name.");
  }
  return value;
}

function buildActionArgs(request: GitPlanRequest, root: string): { args: string[]; summary: string; impact: string[]; danger: "low" | "medium" } {
  const relativePaths = (request.paths ?? []).map((entry) => {
    const resolved = resolveInsideRoot(root, entry);
    const relative = path.relative(root, resolved);
    return relative.length === 0 ? "." : relative;
  });
  switch (request.action) {
    case "stage": {
      if (relativePaths.length === 0) throw new DomainError("VALIDATION", "stage requires at least one path.");
      return { args: ["add", "--", ...relativePaths], summary: `暂存 ${relativePaths.length} 个路径`, impact: relativePaths.map((p) => `git add ${p}`), danger: "low" };
    }
    case "unstage": {
      if (relativePaths.length === 0) throw new DomainError("VALIDATION", "unstage requires at least one path.");
      return { args: ["reset", "-q", "--", ...relativePaths], summary: `取消暂存 ${relativePaths.length} 个路径`, impact: relativePaths.map((p) => `git reset ${p}`), danger: "low" };
    }
    case "commit": {
      const message = (request.message ?? "").trim();
      if (message.length === 0) throw new DomainError("VALIDATION", "commit requires a non-empty message.");
      if (message.length > 4000 || /[\0]/.test(message)) throw new DomainError("VALIDATION", "commit message is invalid.");
      return { args: ["commit", "-m", message], summary: `提交：${message.split(/\r?\n/)[0]}`, impact: ["创建新的本地提交（不推送、不跳过钩子）"], danger: "low" };
    }
    case "fetch": {
      const remote = remoteName(request.remote);
      return { args: remote === null ? ["fetch"] : ["fetch", "--", remote], summary: remote === null ? "获取所有远端更新" : `获取远端 ${remote} 更新`, impact: ["仅更新远端跟踪引用，不修改工作区"], danger: "low" };
    }
    case "pull": {
      const remote = remoteName(request.remote);
      const branch = branchName(request.branch);
      const args = ["pull", "--no-rebase", "--no-edit"];
      if (remote !== null) args.push("--", remote);
      if (branch !== null) args.push(branch);
      return { args, summary: "拉取并合并远端提交", impact: ["可能创建合并提交；冲突时会停止并报告，不自动解决"], danger: "medium" };
    }
    case "push": {
      const remote = remoteName(request.remote);
      const branch = branchName(request.branch);
      const args = ["push"];
      if (remote !== null) args.push("--", remote);
      if (branch !== null) args.push(branch);
      return { args, summary: "推送本地提交到远端", impact: ["更新远端分支（永不强制推送）"], danger: "medium" };
    }
    default:
      throw new DomainError("VALIDATION", `Unsupported Git action: ${String(request.action)}`);
  }
}

export async function planGitAction(request: GitPlanRequest, now = new Date()): Promise<GitActionPlan> {
  const root = await ensureRepository(request.workspacePath);
  const status = await gitStatus(root);
  if (request.action === "commit" && !status.files.some((file) => file.index !== " " && file.index !== "?")) {
    throw new DomainError("VALIDATION", "Nothing is staged to commit.");
  }
  const built = buildActionArgs(request, root);
  const token = randomBytes(24).toString("base64url");
  const createdAt = now.toISOString();
  const plan: GitActionPlan = {
    id: `gitplan-${randomBytes(6).toString("hex")}`,
    action: request.action,
    workspacePath: root,
    summary: built.summary,
    impact: built.impact,
    args: built.args,
    stateFingerprint: status.fingerprint,
    createdAt,
    expiresAt: new Date(now.getTime() + PLAN_TTL_MS).toISOString(),
    danger: built.danger,
    confirmationToken: token,
    dataTrust: DATA_TRUST
  };
  plans.set(token, plan);
  if (plans.size > 200) {
    const oldest = plans.keys().next().value;
    if (oldest !== undefined) plans.delete(oldest);
  }
  return plan;
}

function assertSafePlan(plan: GitActionPlan): void {
  const forbidden = /\s(--force|-f|--force-with-lease|--no-verify|--no-gpg-sign|--amend)\s/;
  if (forbidden.test(` ${plan.args.join(" ")} `)) {
    throw new DomainError("FORBIDDEN", "Git plan contains a dangerous option.");
  }
  if (!["stage", "unstage", "commit", "fetch", "pull", "push"].includes(plan.action)) {
    throw new DomainError("FORBIDDEN", "Git plan action is not allowed.");
  }
}

export async function executeGitPlan(
  confirmationToken: string,
  options: { now?: Date; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<GitActionExecution> {
  const plan = plans.get(confirmationToken);
  if (plan === undefined) {
    return { ok: false, action: "stage", summary: "确认令牌无效或已使用", output: "", conflicts: [], error: { code: "FORBIDDEN", message: "Unknown or already used confirmation token." }, dataTrust: DATA_TRUST };
  }
  plans.delete(confirmationToken);
  const now = options.now ?? new Date();
  if (now.getTime() > Date.parse(plan.expiresAt)) {
    return { ok: false, action: plan.action, summary: "计划已过期", output: "", conflicts: [], error: { code: "TIMEOUT", message: "Git action plan expired." }, dataTrust: DATA_TRUST };
  }
  try {
    assertSafePlan(plan);
    const current = await gitStatus(plan.workspacePath);
    if (current.fingerprint !== plan.stateFingerprint) {
      return { ok: false, action: plan.action, summary: "仓库状态已变化，拒绝执行陈旧计划", output: "", conflicts: [], stateFingerprint: current.fingerprint, error: { code: "CONFLICT", message: "Working tree state changed since the plan was created." }, dataTrust: DATA_TRUST };
    }
    const result = await runGit(plan.args, { cwd: plan.workspacePath, timeoutMs: options.timeoutMs ?? 30000, ...(options.signal === undefined ? {} : { signal: options.signal }) });
    const conflicts = await gitConflictPaths(plan.workspacePath);
    const output = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim().slice(0, 20000);
    if (result.status !== 0) {
      return {
        ok: false,
        action: plan.action,
        summary: conflicts.length > 0 ? "操作停止：存在合并冲突，需要手工解决" : "Git 操作失败",
        output,
        conflicts,
        error: { code: conflicts.length > 0 ? "CONFLICT" : "UNKNOWN", message: output.slice(0, 500) || "git exited with a non-zero status." },
        dataTrust: DATA_TRUST
      };
    }
    return { ok: true, action: plan.action, summary: plan.summary, output, conflicts, dataTrust: DATA_TRUST };
  } catch (error) {
    const domain = error instanceof DomainError ? error : new DomainError("UNKNOWN", error instanceof Error ? error.message : String(error));
    return { ok: false, action: plan.action, summary: "Git 操作被拒绝或失败", output: "", conflicts: [], error: { code: domain.code, message: domain.message }, dataTrust: DATA_TRUST };
  }
}

export async function gitConflictPaths(workspacePath: string): Promise<string[]> {
  const root = await ensureRepository(workspacePath);
  const result = await runGit(["diff", "--name-only", "--diff-filter=U"], { cwd: root, allowFailure: true });
  return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
}

export async function gitStage(workspacePath: string, paths: string[], options: { now?: Date } = {}): Promise<GitActionExecution> {
  const plan = await planGitAction({ workspacePath, action: "stage", paths }, options.now);
  return executeGitPlan(plan.confirmationToken, options);
}

export function clearGitPlansForTests(): void {
  plans.clear();
}

export async function isInsideGitWorktree(dir: string): Promise<boolean> {
  try {
    return (await stat(path.join(dir, ".git"))).isDirectory() || (await stat(path.join(dir, ".git"))).isFile();
  } catch {
    return false;
  }
}
