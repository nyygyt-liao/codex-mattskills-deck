import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  DATA_BOUNDARY,
  type BackendId,
  type EnvCheckItem,
  type EnvCheckResult
} from "../contracts/index.js";
import { resolveWorkspaceContext } from "../workspace/index.js";
import { MATTSKILLS_NAMES, SkillCatalog } from "../skills/index.js";

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string;
}

export interface CommandRunner {
  run(command: string, args: string[], options?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv }): Promise<CommandResult>;
}

/** argv-array runner with timeout; never uses a shell or logs raw output. */
export const spawnRunner: CommandRunner = {
  run(command, args, options = {}) {
    const timeoutMs = options.timeoutMs ?? 5000;
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      const finish = (result: CommandResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        child.kill();
        finish({ status: null, stdout: stdout.slice(0, 2000), stderr: stderr.slice(0, 1000), timedOut: true, errorCode: "TIMEOUT" });
      }, timeoutMs);
      timer.unref?.();
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length < 200000) stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < 50000) stderr += chunk;
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish({ status: null, stdout, stderr, errorCode: error.code ?? "ERROR" });
      });
      child.on("close", (code) => finish({ status: code, stdout, stderr }));
    });
  }
};

export interface EnvCheckOptions {
  workspaceRoot?: string;
  runner?: CommandRunner;
  skills?: SkillCatalog;
  backend?: BackendId;
  env?: NodeJS.ProcessEnv;
}

function redact(text: string): string {
  return text
    .replace(/(ghp_|gho_|glpat-|github_pat_)[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/https?:\/\/[^/\s@]+@/g, "https://[redacted]@")
    .replace(/(token|password|secret|authorization)[=:]\s*\S+/gi, "$1=[redacted]");
}

async function checkCommand(runner: CommandRunner, command: string, args: string[], timeoutMs = 4000): Promise<CommandResult> {
  return runner.run(command, args, { timeoutMs });
}

export async function checkEnvironment(options: EnvCheckOptions = {}): Promise<EnvCheckResult> {
  const runner = options.runner ?? spawnRunner;
  const items: EnvCheckItem[] = [];
  const add = (id: string, label: string, status: EnvCheckItem["status"], summary: string, suggestion?: string): void => {
    items.push({ id, label, status, summary: redact(summary), ...(suggestion === undefined ? {} : { suggestion }), dataTrust: "local-session-metadata" });
  };

  let workspaceRoot = options.workspaceRoot ?? options.env?.MATTSKILLS_WORKSPACE ?? process.cwd();
  let workspaceOk = false;
  try {
    const ctx = await resolveWorkspaceContext(workspaceRoot);
    workspaceRoot = ctx.root;
    workspaceOk = true;
    add("workspace", "工作区路径", "ok", `工作区可访问：${path.basename(ctx.root)}`);
    add("git_repo", "Git 仓库", ctx.isGitRepository ? "ok" : "warn", ctx.isGitRepository ? "当前工作区是 Git 仓库。" : "当前工作区不是 Git 仓库。", ctx.isGitRepository ? undefined : "可在工作区运行 git init 或选择已有仓库。");
  } catch (error) {
    add("workspace", "工作区路径", "fail", error instanceof Error ? error.message : String(error), "选择存在的本地目录。");
    add("git_repo", "Git 仓库", "unknown", "工作区不可用，无法检查仓库。");
  }

  const git = await checkCommand(runner, "git", ["--version"]);
  if (git.timedOut) add("git", "git", "warn", "git 检测超时。", "检查终端环境后重试。");
  else if (git.status === 0) add("git", "git", "ok", "git 可用。");
  else add("git", "git", "fail", "未找到 git 或无法执行。", "安装 Git 并加入 PATH。");

  const ghVersion = await checkCommand(runner, "gh", ["--version"]);
  if (ghVersion.status === 0) {
    const auth = await checkCommand(runner, "gh", ["auth", "status"]);
    if (auth.timedOut) add("gh", "GitHub CLI", "warn", "gh 登录状态检测超时。", "稍后重试 gh auth status。");
    else if (auth.status === 0) add("gh", "GitHub CLI", "ok", "gh 已安装并已登录。");
    else add("gh", "GitHub CLI", "warn", "gh 已安装但未登录。", "运行 gh auth login。");
  } else add("gh", "GitHub CLI", "warn", ghVersion.timedOut ? "gh 检测超时。" : "未安装 gh。", "安装 GitHub CLI 以使用 GitHub 后端。");

  const glabVersion = await checkCommand(runner, "glab", ["--version"]);
  if (glabVersion.status === 0) {
    const auth = await checkCommand(runner, "glab", ["auth", "status"]);
    if (auth.timedOut) add("glab", "GitLab CLI", "warn", "glab 登录状态检测超时。", "稍后重试 glab auth status。");
    else if (auth.status === 0) add("glab", "GitLab CLI", "ok", "glab 已安装并已登录。");
    else add("glab", "GitLab CLI", "warn", "glab 已安装但未登录。", "运行 glab auth login。");
  } else add("glab", "GitLab CLI", "warn", glabVersion.timedOut ? "glab 检测超时。" : "未安装 glab。", "安装 GitLab CLI 以使用 GitLab 后端。");

  const catalog = options.skills ?? new SkillCatalog({ env: options.env });
  try {
    const skills = await catalog.list();
    const installed = skills.filter((skill) => skill.installed).length;
    add(
      "skills",
      "MattSkills 技能",
      installed === MATTSKILLS_NAMES.length ? "ok" : installed > 0 ? "warn" : "fail",
      `${installed}/${MATTSKILLS_NAMES.length} 个技能已安装。`,
      installed === MATTSKILLS_NAMES.length ? undefined : "补齐缺失技能目录或检查 ~/.agents/skills。"
    );
  } catch (error) {
    add("skills", "MattSkills 技能", "fail", `技能目录检查失败：${error instanceof Error ? error.message : String(error)}`, "检查技能目录权限。");
  }

  if (workspaceOk) {
    let remoteSummary = "未配置 Git 远端。";
    let remoteStatus: EnvCheckItem["status"] = "warn";
    try {
      const remote = await checkCommand(runner, "git", ["remote", "-v"], 3000);
      const lines = remote.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
      if (lines.length > 0) {
        remoteSummary = `已配置 ${new Set(lines.map((line) => line.split(/\s+/)[0])).size} 个远端：${redact(lines[0] ?? "")}`;
        remoteStatus = "ok";
      }
    } catch {
      remoteSummary = "无法读取 Git 远端。";
    }
    add("remote", "仓库远端", remoteStatus, remoteSummary, remoteStatus === "ok" ? undefined : "可添加 origin remote 以使用 GitHub/GitLab 后端。");
    let markdownDir = false;
    try {
      markdownDir = (await stat(path.join(workspaceRoot, "docs", "agents", "issue-tracker"))).isDirectory();
    } catch {
      markdownDir = false;
    }
    add("backend_binding", "后端绑定", markdownDir ? "ok" : "warn", markdownDir ? "检测到本地 Markdown 跟踪器目录。" : "未检测到 docs/agents/issue-tracker。", markdownDir ? undefined : "可在初始化向导中创建 Markdown 模板。");
  }

  return {
    generatedAt: new Date().toISOString(),
    items,
    ok: items.every((item) => item.status !== "fail"),
    degraded: items.some((item) => item.status === "warn" || item.status === "unknown"),
    dataBoundary: DATA_BOUNDARY
  };
}
