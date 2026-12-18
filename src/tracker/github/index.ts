import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  DATA_BOUNDARY,
  DomainError,
  isRecord,
  type CommentCreateInput,
  type ErrorCode,
  type IssueComment,
  type IssueCreateInput,
  type IssueDetail,
  type IssueKind,
  type IssueListFilter,
  type IssueRelation,
  type IssueState,
  type IssueStatus,
  type IssueSummary,
  type IssueUpdateInput,
  type MapSummary,
  type TrackerBackend,
  type TrackerSnapshot,
  type WorkspaceContext,
  type WriteDisposition
} from "../../contracts/index.js";

const DEFAULT_HOST = "github.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PER_PAGE = 100;
const DEFAULT_MAX_PAGES = 50;
const MAX_COMMAND_OUTPUT_CHARS = 8 * 1024 * 1024;

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  errorCode?: string;
}

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
}

/**
 * Injected command adapter. Implementations must not use a shell and should
 * honour the supplied timeout/abort options. Tests use fake runners only.
 */
export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandOptions
) => Promise<CommandResult> | CommandResult;

export type GitHubPermission = "ADMIN" | "MAINTAIN" | "WRITE" | "TRIAGE" | "READ" | "NONE" | "UNKNOWN";

export interface GitHubRepository {
  host: string;
  owner: string;
  name: string;
  slug: string;
  url: string | null;
  defaultBranch: string | null;
  viewerPermission: GitHubPermission;
  isArchived: boolean;
  hasIssuesEnabled: boolean;
  remoteName: string | null;
  dataTrust: "external-untrusted";
}

export interface GitHubAuthStatus {
  authenticated: boolean;
  host: string | null;
  user: string | null;
}

export interface GitHubDetection {
  ghInstalled: boolean;
  ghVersion: string | null;
  auth: GitHubAuthStatus;
  repository: GitHubRepository | null;
  capabilities: TrackerSnapshot["capabilities"];
  warnings: string[];
  error?: { code: ErrorCode; message: string; retryable: boolean };
}

export interface GitHubRemote {
  remote: string;
  host: string;
  owner: string;
  name: string;
  slug: string;
}

export interface GitHubTrackerOptions {
  runner?: CommandRunner;
  /** Alias kept for callers that prefer an explicit name. */
  commandRunner?: CommandRunner;
  cwd?: string;
  workspace?: WorkspaceContext | null;
  host?: string;
  repo?: string | { owner: string; name: string };
  timeoutMs?: number;
  perPage?: number;
  maxPages?: number;
  allowWrite?: boolean;
  fetchRelations?: boolean;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}

export type GitHubIssueDetail = IssueDetail & { author: string | null };

interface RelationRef {
  id: string;
  title?: string;
}

interface RelationData {
  parent: RelationRef | null;
  children: RelationRef[];
  blockedBy: RelationRef[];
  blocking: RelationRef[];
  related: RelationRef[];
}

interface MappedIssue {
  summary: IssueSummary;
  description: string;
}

const ISSUE_KINDS: readonly IssueKind[] = ["map", "issue", "explore-map", "implement-map"];
const ISSUE_STATUSES: readonly IssueStatus[] = ["ready", "in_progress", "blocked", "closed", "unknown"];
const ISSUE_STATES: readonly IssueState[] = ["open", "closed"];
const PERMISSIONS: readonly GitHubPermission[] = ["ADMIN", "MAINTAIN", "WRITE", "TRIAGE", "READ", "NONE", "UNKNOWN"];

const EMPTY_RELATIONS: RelationData = {
  parent: null,
  children: [],
  blockedBy: [],
  blocking: [],
  related: []
};

function errorCodeOf(error: unknown): string | undefined {
  if (isRecord(error) && typeof error.code === "string") return error.code;
  return undefined;
}

function strippedEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...(extra ?? {}),
    GH_PROMPT_DISABLED: "1",
    NO_COLOR: "1"
  };
}

/** Default CLI runner: argument arrays only, no shell, bounded output and timeout. */
export const defaultCommandRunner: CommandRunner = (command, args, options = {}) =>
  new Promise<CommandResult>((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...(options.env ?? {}) },
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (error) {
      resolve({
        exitCode: 127,
        stdout: "",
        stderr: "",
        errorCode: errorCodeOf(error) ?? "ENOENT"
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let forceTimer: NodeJS.Timeout | undefined;

    const append = (current: string, chunk: string): string => {
      if (current.length >= MAX_COMMAND_OUTPUT_CHARS) return current;
      return current + chunk.slice(0, MAX_COMMAND_OUTPUT_CHARS - current.length);
    };

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      if (forceTimer !== undefined) clearTimeout(forceTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = (): void => {
      if (settled) return;
      aborted = true;
      child.kill();
      if (forceTimer === undefined) {
        forceTimer = setTimeout(
          () => finish({ exitCode: 130, stdout, stderr, errorCode: "ABORT_ERR" }),
          1_000
        );
        forceTimer.unref?.();
      }
    };

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            timedOut = true;
            child.kill();
            forceTimer = setTimeout(
              () => finish({ exitCode: 124, stdout, stderr, timedOut: true, errorCode: "ETIMEDOUT" }),
              1_000
            );
            forceTimer.unref?.();
          }, timeoutMs)
        : undefined;
    timer?.unref?.();

    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = append(stderr, chunk);
    });
    child.stdin?.on("error", () => {
      // The process may exit before consuming stdin; the result classification handles it.
    });
    if (options.stdin !== undefined) {
      child.stdin?.end(options.stdin, "utf8");
    } else {
      child.stdin?.end();
    }

    child.on("error", (error) => {
      finish({
        exitCode: 127,
        stdout,
        stderr,
        errorCode: errorCodeOf(error) ?? "ENOENT"
      });
    });

    child.on("close", (code) => {
      const errorCode = timedOut ? "ETIMEDOUT" : aborted ? "ABORT_ERR" : undefined;
      const exitCode = code ?? (timedOut ? 124 : aborted ? 130 : 1);
      finish({
        exitCode,
        stdout,
        stderr,
        ...(timedOut ? { timedOut: true } : {}),
        ...(errorCode !== undefined ? { errorCode } : {})
      });
    });
  });

function normaliseTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.max(100, Math.floor(value));
}

function normalisePerPage(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_PER_PAGE;
  return Math.min(100, Math.max(1, Math.floor(value)));
}

function normaliseMaxPages(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_MAX_PAGES;
  return Math.min(1_000, Math.max(1, Math.floor(value)));
}

function normaliseHost(value: string | undefined): string {
  const raw = (value ?? DEFAULT_HOST).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (raw === "www.github.com") return "github.com";
  return raw.length > 0 ? raw : DEFAULT_HOST;
}

function isSuccessful(result: CommandResult): boolean {
  return result.exitCode === 0 && result.timedOut !== true && result.errorCode === undefined;
}

function resultFromThrown(error: unknown): CommandResult {
  const code = errorCodeOf(error);
  if (error instanceof DomainError) {
    return { exitCode: 1, stdout: "", stderr: error.message, errorCode: error.code };
  }
  if (error instanceof Error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: error.message,
      ...(code !== undefined ? { errorCode: code } : {})
    };
  }
  return { exitCode: 1, stdout: "", stderr: String(error) };
}

async function runSafely(
  runner: CommandRunner,
  command: string,
  args: string[],
  options: CommandOptions
): Promise<CommandResult> {
  try {
    return await runner(command, args, options);
  } catch (error) {
    return resultFromThrown(error);
  }
}

export function redactGitHubText(input: string): string {
  let text = input.replace(/\u001b\[[0-9;]*m/g, "");
  text = text.replace(
    /(authorization\s*[:=]\s*)(?:bearer\s+|token\s+|basic\s+)?[^\s,;]+/gi,
    "$1[REDACTED]"
  );
  text = text.replace(/\b(Bearer|token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]");
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{6,}|github_pat_[A-Za-z0-9_]{6,})\b/g, "[REDACTED]");
  text = text.replace(/\b(cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, "$1: [REDACTED]");
  text = text.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");
  text = text.replace(
    /([?&](?:token|access_token|api_key|apikey|password|passwd|client_secret)=)[^&\s]+/gi,
    "$1[REDACTED]"
  );
  text = text.replace(
    /((?:token|password|passwd|secret|api_key|apikey)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    "$1[REDACTED]"
  );
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ");
  return text.replace(/\s+/g, " ").trim().slice(0, 320);
}

function classifyFailureText(text: string, result: CommandResult): { code: ErrorCode; retryable: boolean } {
  const haystack = `${text}\n${result.errorCode ?? ""}`;
  if (
    result.timedOut === true ||
    result.errorCode === "ETIMEDOUT" ||
    /\bETIMEDOUT\b|timed?\s*out|timeout/i.test(haystack)
  ) {
    return { code: "TIMEOUT", retryable: true };
  }
  if (
    result.errorCode === "ENOENT" ||
    /spawn\s+\S+\s+ENOENT|not recognized as an internal or external command|command not found|not installed/i.test(
      haystack
    )
  ) {
    return { code: "NOT_BOUND", retryable: false };
  }
  if (result.errorCode === "ABORT_ERR" || /\babort(?:ed)?\b|\bcancelled\b|\bcanceled\b/i.test(haystack)) {
    return { code: "CANCELLED", retryable: false };
  }
  if (/rate[\s-]*limit|secondary rate|abuse detection|too many requests|retry-after|http\s*429\b|status\s*429\b/i.test(haystack)) {
    return { code: "RATE_LIMITED", retryable: true };
  }
  if (
    /not logged (?:in|into)|authentication (?:required|failed)|gh auth login|bad credentials|http\s*401\b|status\s*401\b|requires authentication|invalid token|expired token|missing (?:oauth )?token|401 unauthorized/i.test(
      haystack
    )
  ) {
    return { code: "AUTH_REQUIRED", retryable: false };
  }
  if (/repository has been archived|archived repository|read[\s-]*only/i.test(haystack)) {
    return { code: "READ_ONLY", retryable: false };
  }
  if (
    /http\s*403\b|status\s*403\b|\bforbidden\b|resource not accessible|permission denied|must have .*permission|insufficient.*(?:scope|permission)|not authorized|write access/i.test(
      haystack
    )
  ) {
    return { code: "FORBIDDEN", retryable: false };
  }
  if (
    /http\s*404\b|status\s*404\b|\bnot found\b|could not resolve to (?:a )?(?:repository|issue)|repository not found|no such issue/i.test(
      haystack
    )
  ) {
    return { code: "NOT_FOUND", retryable: false };
  }
  if (/http\s*422\b|status\s*422\b|validation failed|unprocessable|field .*invalid|missing required/i.test(haystack)) {
    return { code: "VALIDATION", retryable: false };
  }
  if (
    /econnrefused|econnreset|enotfound|eai_again|enetunreach|ehostunreach|network is unreachable|connection (?:refused|reset)|could not resolve host|no such host|tls handshake|dial tcp|proxy error|socket hang up|failed to connect/i.test(
      haystack
    )
  ) {
    return { code: "NETWORK", retryable: true };
  }
  if (/http\s*5\d\d\b|status\s*5\d\d\b|server error|bad gateway|service unavailable/i.test(haystack)) {
    return { code: "NETWORK", retryable: true };
  }
  if (result.errorCode === "VALIDATION" || result.errorCode === "READ_ONLY") {
    return { code: result.errorCode, retryable: false };
  }
  if (
    result.errorCode === "AUTH_REQUIRED" ||
    result.errorCode === "FORBIDDEN" ||
    result.errorCode === "RATE_LIMITED" ||
    result.errorCode === "NETWORK" ||
    result.errorCode === "NOT_BOUND" ||
    result.errorCode === "TIMEOUT" ||
    result.errorCode === "CANCELLED"
  ) {
    return { code: result.errorCode, retryable: result.errorCode === "TIMEOUT" || result.errorCode === "NETWORK" || result.errorCode === "RATE_LIMITED" };
  }
  return { code: "UNKNOWN", retryable: false };
}

function failureFromResult(result: CommandResult, context: string): DomainError {
  const combined = `${result.stderr}\n${result.stdout}`.trim();
  const classified = classifyFailureText(combined, result);
  const detail = redactGitHubText(combined);
  let message: string;
  if (classified.code === "TIMEOUT" && detail.length === 0) {
    message = `${context} timed out.`;
  } else if (classified.code === "NOT_BOUND" && detail.length === 0) {
    message = "GitHub CLI (gh) is not installed.";
  } else if (detail.length > 0) {
    message = `${context}: ${detail}`;
  } else {
    message = `${context} failed (${classified.code}).`;
  }
  return new DomainError(classified.code, message, { retryable: classified.retryable });
}

function failureFromThrown(error: unknown, context: string): DomainError {
  if (error instanceof DomainError) {
    return new DomainError(error.code, redactGitHubText(error.message), {
      retryable: error.retryable
    });
  }
  return failureFromResult(resultFromThrown(error), context);
}

function parseJsonOutput(text: string, context: string): unknown {
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (clean.length === 0) {
    throw new DomainError("PARSE_FAILED", `${context} returned an empty response.`);
  }
  try {
    return JSON.parse(clean) as unknown;
  } catch {
    throw new DomainError("PARSE_FAILED", `${context} returned invalid JSON.`);
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberString(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? String(parsed) : null;
  }
  return null;
}

function normalisePermission(value: unknown): GitHubPermission {
  if (typeof value !== "string") return "UNKNOWN";
  const upper = value.trim().toUpperCase() as GitHubPermission;
  return PERMISSIONS.includes(upper) ? upper : "UNKNOWN";
}

function permissionFromRepo(raw: Record<string, unknown>): GitHubPermission {
  if (raw.viewerPermission !== undefined) return normalisePermission(raw.viewerPermission);
  if (!isRecord(raw.permissions)) return "UNKNOWN";
  const permissions = raw.permissions;
  if (permissions.admin === true) return "ADMIN";
  if (permissions.maintain === true) return "MAINTAIN";
  if (permissions.push === true) return "WRITE";
  if (permissions.triage === true) return "TRIAGE";
  if (permissions.pull === true) return "READ";
  return "NONE";
}

function parseRepositoryObject(
  raw: unknown,
  fallback: { host: string; slug: string | null; remoteName: string | null }
): GitHubRepository | null {
  if (!isRecord(raw)) return null;
  const fullName =
    stringValue(raw.full_name) ??
    stringValue(raw.nameWithOwner) ??
    fallback.slug;
  if (fullName === null) return null;
  const parts = fullName.split("/");
  if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined) return null;
  const owner = parts[0];
  const name = parts[1];
  if (owner.length === 0 || name.length === 0) return null;
  const defaultBranchRef = isRecord(raw.defaultBranchRef) ? raw.defaultBranchRef : null;
  const defaultBranch =
    stringValue(raw.default_branch) ??
    stringValue(raw.defaultBranch) ??
    (defaultBranchRef !== null ? stringValue(defaultBranchRef.name) : null);
  const url =
    stringValue(raw.html_url) ??
    stringValue(raw.url) ??
    `https://${fallback.host}/${owner}/${name}`;
  const archivedValue = raw.archived ?? raw.isArchived;
  const issuesValue = raw.has_issues ?? raw.hasIssuesEnabled;
  return {
    host: fallback.host,
    owner,
    name,
    slug: `${owner}/${name}`,
    url,
    defaultBranch,
    viewerPermission: permissionFromRepo(raw),
    isArchived: typeof archivedValue === "boolean" ? archivedValue : false,
    hasIssuesEnabled: typeof issuesValue === "boolean" ? issuesValue : true,
    remoteName: fallback.remoteName,
    dataTrust: "external-untrusted"
  };
}

function parseAuthStatus(stdout: string, stderr: string): GitHubAuthStatus {
  const text = `${stdout}\n${stderr}`;
  if (/not logged (?:in|into)|no accounts?\b/i.test(text)) {
    return { authenticated: false, host: null, user: null };
  }
  const userMatch = text.match(/\b(?:account|as)\s+([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\b/i);
  const hostMatch = text.match(/\bLogged in to\s+([A-Za-z0-9.-]+)/i);
  const user = userMatch?.[1] ?? null;
  const host = hostMatch?.[1]?.toLowerCase() ?? null;
  return { authenticated: true, host, user };
}

function parseRemoteUrlWithHost(rawUrl: string, host: string): { host: string; owner: string; name: string; slug: string } | null {
  const cleaned = rawUrl.trim().replace(/^["']|["']$/g, "");
  if (cleaned.length === 0) return null;
  const expectedHost = normaliseHost(host);
  const cleanSegment = (segment: string): string => segment.replace(/\.git$/i, "").replace(/\/+$/, "");
  const validSegment = (segment: string): boolean =>
    segment.length > 0 && segment !== "." && segment !== ".." && /^[A-Za-z0-9_.-]+$/.test(segment);
  const build = (remoteHost: string | null, path: string): { host: string; owner: string; name: string; slug: string } | null => {
    if (remoteHost === null) return null;
    const lowerHost = remoteHost.toLowerCase();
    const matchesHost = lowerHost === expectedHost || (expectedHost === "github.com" && lowerHost === "www.github.com");
    if (!matchesHost) return null;
    const pieces = path.replace(/^\/+|\/+$/g, "").split("/").filter((piece) => piece.length > 0);
    if (pieces.length !== 2) return null;
    const owner = cleanSegment(pieces[0] ?? "");
    const name = cleanSegment(pieces[1] ?? "");
    if (!validSegment(owner) || !validSegment(name)) return null;
    return { host: normaliseHost(remoteHost), owner, name, slug: `${owner}/${name}` };
  };

  const scpMatch = cleaned.match(/^(?:[^@\s/]+@)?([^:/\s]+):(.+)$/);
  if (scpMatch !== null && !/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    return build(scpMatch[1] ?? null, scpMatch[2] ?? "");
  }

  try {
    const parsed = new URL(cleaned);
    if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
    return build(parsed.hostname, parsed.pathname);
  } catch {
    return null;
  }
}

export function parseGitHubRemoteUrl(rawUrl: string, host = DEFAULT_HOST): GitHubRemote | null {
  const parsed = parseRemoteUrlWithHost(rawUrl, host);
  if (parsed === null) return null;
  return { remote: "", ...parsed };
}

export function parseGitHubRemotes(output: string, host = DEFAULT_HOST): GitHubRemote[] {
  const byRemote = new Map<string, { fetchUrl?: string; pushUrl?: string }>();
  for (const rawLine of output.replace(/\r\n/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = line.match(/^(\S+)\s+(.+?)\s+\((fetch|push)\)$/);
    if (match === null) continue;
    const remote = match[1] ?? "";
    const url = (match[2] ?? "").trim();
    const kind = match[3];
    if (remote.length === 0 || url.length === 0) continue;
    const entry = byRemote.get(remote) ?? {};
    if (kind === "fetch" && entry.fetchUrl === undefined) entry.fetchUrl = url;
    if (kind === "push" && entry.pushUrl === undefined) entry.pushUrl = url;
    byRemote.set(remote, entry);
  }
  const remotes: GitHubRemote[] = [];
  for (const [remote, urls] of byRemote) {
    const url = urls.fetchUrl ?? urls.pushUrl;
    if (url === undefined) continue;
    const parsed = parseRemoteUrlWithHost(url, host);
    if (parsed === null) continue;
    remotes.push({ remote, ...parsed });
  }
  return remotes;
}

function parseExplicitRepo(
  repo: GitHubTrackerOptions["repo"],
  host: string
): { slug: string; host: string } | null {
  if (repo === undefined) return null;
  if (typeof repo === "string") {
    const trimmed = repo.trim();
    const fromUrl = parseRemoteUrlWithHost(trimmed, host);
    if (fromUrl !== null) return { slug: fromUrl.slug, host: fromUrl.host };
    const parts = trimmed.split("/");
    if (parts.length === 2) {
      const owner = parts[0] ?? "";
      const name = parts[1] ?? "";
      if (
        owner.length > 0 &&
        name.length > 0 &&
        owner !== "." &&
        owner !== ".." &&
        name !== "." &&
        name !== ".." &&
        /^[A-Za-z0-9_.-]+$/.test(owner) &&
        /^[A-Za-z0-9_.-]+$/.test(name)
      ) {
        return { slug: `${owner}/${name}`, host };
      }
    }
    return null;
  }
  const owner = repo.owner.trim();
  const name = repo.name.trim();
  if (owner.length === 0 || name.length === 0 || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    return null;
  }
  return { slug: `${owner}/${name}`, host };
}

function computeCapabilities(
  authenticated: boolean,
  repo: GitHubRepository | null,
  allowWrite: boolean
): TrackerSnapshot["capabilities"] {
  if (!authenticated) {
    return {
      read: false,
      write: false,
      comments: false,
      relations: false,
      reason: "GitHub CLI is not authenticated."
    };
  }
  if (repo === null) {
    return {
      read: false,
      write: false,
      comments: false,
      relations: false,
      reason: "No GitHub repository is available."
    };
  }
  if (!repo.hasIssuesEnabled) {
    return {
      read: false,
      write: false,
      comments: false,
      relations: false,
      reason: "Issues are disabled for this repository."
    };
  }
  if (repo.viewerPermission === "NONE") {
    return {
      read: false,
      write: false,
      comments: false,
      relations: false,
      reason: "GitHub account does not have access to this repository."
    };
  }

  const read = true;
  const canWritePermission = repo.viewerPermission === "ADMIN" || repo.viewerPermission === "MAINTAIN" || repo.viewerPermission === "WRITE";
  const canCommentPermission = canWritePermission || repo.viewerPermission === "TRIAGE";
  const writableRepository = !repo.isArchived && allowWrite;
  const write = read && writableRepository && canWritePermission;
  const comments = read && writableRepository && canCommentPermission;
  let reason: string | undefined;
  if (repo.isArchived) {
    reason = "GitHub repository is archived and read-only.";
  } else if (!allowWrite) {
    reason = "Write operations are disabled by configuration.";
  } else if (!canWritePermission) {
    reason = repo.viewerPermission === "UNKNOWN"
      ? "Write permission could not be verified."
      : "GitHub repository access is read-only.";
  }
  return {
    read,
    write,
    comments,
    relations: read,
    ...(reason !== undefined ? { reason } : {})
  };
}

export async function detectGitHubEnvironment(options: GitHubTrackerOptions = {}): Promise<GitHubDetection> {
  const runner = options.runner ?? options.commandRunner ?? defaultCommandRunner;
  const host = normaliseHost(options.host);
  const timeoutMs = normaliseTimeout(options.timeoutMs);
  const allowWrite = options.allowWrite !== false;
  const commandOptions: CommandOptions = {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    timeoutMs,
    env: strippedEnv(options.env)
  };

  const baseDetection = (): GitHubDetection => ({
    ghInstalled: false,
    ghVersion: null,
    auth: { authenticated: false, host: null, user: null },
    repository: null,
    capabilities: computeCapabilities(false, null, allowWrite),
    warnings: []
  });

  const versionResult = await runSafely(runner, "gh", ["--version"], commandOptions);
  if (!isSuccessful(versionResult)) {
    const error = failureFromResult(versionResult, "GitHub CLI check");
    const installed = error.code !== "NOT_BOUND";
    return {
      ...baseDetection(),
      ghInstalled: installed,
      warnings: [installed ? `GitHub CLI could not be checked (${error.code}).` : "GitHub CLI (gh) is not installed."],
      error: { code: error.code, message: redactGitHubText(error.message), retryable: error.retryable }
    };
  }
  const versionText = `${versionResult.stdout}\n${versionResult.stderr}`;
  const versionMatch = versionText.match(/gh version\s+([^\s]+)/i);
  const ghVersion = versionMatch?.[1] ?? null;

  const authResult = await runSafely(runner, "gh", ["auth", "status"], commandOptions);
  if (!isSuccessful(authResult)) {
    const error = failureFromResult(authResult, "GitHub authentication check");
    const warning =
      error.code === "AUTH_REQUIRED"
        ? "GitHub CLI is not authenticated. Run `gh auth login`."
        : `GitHub authentication could not be verified (${error.code}).`;
    return {
      ...baseDetection(),
      ghInstalled: true,
      ghVersion,
      warnings: [warning],
      error: { code: error.code, message: redactGitHubText(error.message), retryable: error.retryable }
    };
  }
  const auth = parseAuthStatus(authResult.stdout, authResult.stderr);
  if (!auth.authenticated) {
    return {
      ...baseDetection(),
      ghInstalled: true,
      ghVersion,
      warnings: ["GitHub CLI is not authenticated. Run `gh auth login`."],
      error: {
        code: "AUTH_REQUIRED",
        message: "GitHub authentication check: not logged in.",
        retryable: false
      }
    };
  }

  const explicitRepo = options.repo !== undefined ? parseExplicitRepo(options.repo, host) : null;
  if (options.repo !== undefined && explicitRepo === null) {
    const message = "GitHub repository option must be owner/name or a GitHub URL.";
    return {
      ...baseDetection(),
      ghInstalled: true,
      ghVersion,
      auth,
      capabilities: computeCapabilities(true, null, allowWrite),
      warnings: [message],
      error: { code: "VALIDATION", message, retryable: false }
    };
  }

  let repository: GitHubRepository | null = null;
  let repoError: DomainError | null = null;
  let slug: string | null = explicitRepo?.slug ?? null;
  let remoteName: string | null = null;
  const repoHost = explicitRepo?.host ?? host;

  if (slug === null) {
    const remoteResult = await runSafely(runner, "git", ["remote", "-v"], commandOptions);
    if (isSuccessful(remoteResult)) {
      const remotes = parseGitHubRemotes(remoteResult.stdout, host);
      const chosen = remotes.find((remote) => remote.remote === "origin") ?? remotes[0];
      if (chosen !== undefined) {
        slug = chosen.slug;
        remoteName = chosen.remote;
      } else if (remoteResult.stdout.trim().length > 0) {
        repoError = new DomainError("NOT_BOUND", "No GitHub remote was found for this repository.");
      }
    }

    if (slug === null && repoError === null) {
      const viewResult = await runSafely(
        runner,
        "gh",
        [
          "repo",
          "view",
          "--json",
          "nameWithOwner,url,isArchived,viewerPermission,hasIssuesEnabled,defaultBranchRef"
        ],
        commandOptions
      );
      if (isSuccessful(viewResult)) {
        try {
          const parsed = parseJsonOutput(viewResult.stdout, "GitHub repository lookup");
          repository = parseRepositoryObject(parsed, { host, slug: null, remoteName: null });
          if (repository === null) {
            repoError = new DomainError("PARSE_FAILED", "GitHub repository lookup returned an unexpected shape.");
          }
        } catch (error) {
          repoError = failureFromThrown(error, "GitHub repository lookup");
        }
      } else {
        repoError = failureFromResult(viewResult, "GitHub repository lookup");
      }
    }
  }

  if (repository === null && repoError === null && slug !== null) {
    const repoResult = await runSafely(
      runner,
      "gh",
      ["api", "--method", "GET", `repos/${slug}`],
      commandOptions
    );
    if (isSuccessful(repoResult)) {
      try {
        const parsed = parseJsonOutput(repoResult.stdout, "GitHub repository lookup");
        repository = parseRepositoryObject(parsed, { host: repoHost, slug, remoteName });
        if (repository === null) {
          repoError = new DomainError("PARSE_FAILED", "GitHub repository lookup returned an unexpected shape.");
        }
      } catch (error) {
        repoError = failureFromThrown(error, "GitHub repository lookup");
      }
    } else {
      repoError = failureFromResult(repoResult, "GitHub repository lookup");
    }
  }

  if (repoError !== null) {
    const warning = `GitHub repository could not be resolved (${repoError.code}).`;
    return {
      ghInstalled: true,
      ghVersion,
      auth,
      repository: null,
      capabilities: computeCapabilities(true, null, allowWrite),
      warnings: [warning],
      error: { code: repoError.code, message: redactGitHubText(repoError.message), retryable: repoError.retryable }
    };
  }

  const capabilities = computeCapabilities(true, repository, allowWrite);
  const warnings: string[] = [];
  if (repository !== null && !repository.hasIssuesEnabled) {
    warnings.push("Issues are disabled for this repository.");
  } else if (repository !== null && repository.isArchived) {
    warnings.push("GitHub repository is archived and read-only.");
  } else if (repository !== null && capabilities.read && !capabilities.write) {
    warnings.push(capabilities.reason ?? "Write operations are unavailable.");
  }

  return {
    ghInstalled: true,
    ghVersion,
    auth,
    repository,
    capabilities,
    warnings
  };
}

function isPullRequest(raw: Record<string, unknown>): boolean {
  if (raw.pull_request !== undefined && raw.pull_request !== null) return true;
  const url = stringValue(raw.html_url);
  return url !== null && /\/pull\/\d+(?:[/?#]|$)/.test(url);
}

function extractLabels(raw: Record<string, unknown>): string[] {
  if (!Array.isArray(raw.labels)) return [];
  const labels: string[] = [];
  for (const label of raw.labels) {
    if (typeof label === "string") {
      if (label.trim().length > 0) labels.push(label.trim());
    } else if (isRecord(label)) {
      const name = stringValue(label.name);
      if (name !== null && name.trim().length > 0) labels.push(name.trim());
    }
  }
  return sortLabels(labels);
}

function labelKey(label: string): string {
  return label.trim().toLowerCase().replace(/[\s_:]+/g, "-").replace(/\//g, "-");
}

function sortLabels(labels: readonly string[]): string[] {
  const unique = new Map<string, string>();
  for (const raw of labels) {
    const label = raw.trim();
    if (label.length === 0) continue;
    const key = label.toLowerCase();
    if (!unique.has(key)) unique.set(key, label);
  }
  return [...unique.values()].sort((a, b) => {
    const byLower = a.toLowerCase().localeCompare(b.toLowerCase());
    return byLower !== 0 ? byLower : a.localeCompare(b);
  });
}

function kindFromLabels(labels: readonly string[]): IssueKind {
  for (const label of labels) {
    const key = labelKey(label);
    if (
      key === "explore-map" ||
      key === "map-explore" ||
      key === "kind-explore-map" ||
      key === "type-explore-map" ||
      key === "探索地图"
    ) {
      return "explore-map";
    }
    if (
      key === "implement-map" ||
      key === "map-implement" ||
      key === "kind-implement-map" ||
      key === "type-implement-map" ||
      key === "实施地图"
    ) {
      return "implement-map";
    }
  }
  for (const label of labels) {
    const key = labelKey(label);
    if (key === "map" || key === "kind-map" || key === "type-map" || key === "地图") return "map";
  }
  return "issue";
}

function hasStatusMarker(labels: readonly string[], marker: "ready" | "in_progress" | "blocked"): boolean {
  for (const label of labels) {
    const key = labelKey(label);
    if (marker === "in_progress" && (key === "in-progress" || key === "status-in-progress" || key === "doing" || key === "status-doing" || key === "进行中")) {
      return true;
    }
    if (marker === "blocked" && (key === "blocked" || key === "status-blocked" || key === "阻塞")) {
      return true;
    }
    if (marker === "ready" && (key === "ready" || key === "status-ready" || key === "可接")) {
      return true;
    }
  }
  return false;
}

function statusFromIssue(state: IssueState, labels: readonly string[], blockedBy: readonly string[]): IssueStatus {
  if (state === "closed") return "closed";
  if (hasStatusMarker(labels, "blocked") || blockedBy.length > 0) return "blocked";
  if (hasStatusMarker(labels, "in_progress")) return "in_progress";
  if (hasStatusMarker(labels, "ready")) return "ready";
  return "ready";
}

function isStatusLabel(label: string): boolean {
  const key = labelKey(label);
  return (
    key.startsWith("status-") ||
    key === "ready" ||
    key === "in-progress" ||
    key === "doing" ||
    key === "blocked" ||
    key === "可接" ||
    key === "进行中" ||
    key === "阻塞"
  );
}

function statusLabelFor(status: IssueStatus): string | null {
  if (status === "ready") return "status:ready";
  if (status === "in_progress") return "status:in-progress";
  if (status === "blocked") return "status:blocked";
  return null;
}

function idFromReference(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    const direct = trimmed.match(/^#?(\d+)$/);
    if (direct !== null) return numberString(direct[1]);
    const hash = trimmed.match(/#(\d+)$/);
    if (hash !== null) return numberString(hash[1]);
    const url = trimmed.match(/\/(\d+)\/?(?:[?#].*)?$/);
    if (url !== null) return numberString(url[1]);
    return null;
  }
  if (!isRecord(value)) return null;
  if (value.pull_request !== undefined && value.pull_request !== null) return null;
  const nestedIssue = value.issue;
  if (isRecord(nestedIssue)) {
    const nested = idFromReference(nestedIssue);
    if (nested !== null) return nested;
  }
  return (
    numberString(value.number) ??
    numberString(value.issue_number) ??
    numberString(value.issueNumber) ??
    numberString(value.id)
  );
}

function extractRef(value: unknown, selfId?: string): RelationRef | null {
  const id = idFromReference(value);
  if (id === null || id === selfId) return null;
  let title: string | undefined;
  if (isRecord(value)) {
    const rawTitle = stringValue(value.title);
    if (rawTitle !== null && rawTitle.trim().length > 0) title = rawTitle.trim();
    else if (isRecord(value.issue)) {
      const nestedTitle = stringValue(value.issue.title);
      if (nestedTitle !== null && nestedTitle.trim().length > 0) title = nestedTitle.trim();
    }
  }
  return { id, ...(title !== undefined ? { title } : {}) };
}

function dedupeRefs(refs: readonly RelationRef[]): RelationRef[] {
  const byId = new Map<string, RelationRef>();
  for (const ref of refs) {
    if (!byId.has(ref.id)) byId.set(ref.id, ref);
  }
  return [...byId.values()].sort((a, b) => {
    const an = Number(a.id);
    const bn = Number(b.id);
    if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
    return a.id.localeCompare(b.id);
  });
}

function mergeRefs(base: readonly RelationRef[], extra: readonly RelationRef[]): RelationRef[] {
  return dedupeRefs([...base, ...extra]);
}

function extractRefs(value: unknown, selfId?: string): RelationRef[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    const refs: RelationRef[] = [];
    for (const item of value) {
      const ref = extractRef(item, selfId);
      if (ref !== null) refs.push(ref);
    }
    return dedupeRefs(refs);
  }
  if (isRecord(value) && Array.isArray(value.nodes)) return extractRefs(value.nodes, selfId);
  if (isRecord(value) && value.node !== undefined) return extractRefs(value.node, selfId);
  const single = extractRef(value, selfId);
  return single !== null ? [single] : [];
}

function extractEmbeddedRelations(raw: Record<string, unknown>, selfId?: string): RelationData {
  const parentRaw = raw.parent ?? raw.parent_issue ?? raw.parentIssue ?? raw.parent_id;
  const parent = parentRaw === undefined || parentRaw === null ? null : extractRef(parentRaw, selfId);
  const childrenRaw = raw.sub_issues ?? raw.subIssues ?? raw.children ?? raw.child_issues;
  const blockedRaw =
    raw.blocked_by ??
    raw.blockedBy ??
    (isRecord(raw.dependencies) ? raw.dependencies.blocked_by ?? raw.dependencies.blockedBy : undefined);
  const blockingRaw =
    raw.blocking ??
    raw.blocks ??
    (isRecord(raw.dependencies) ? raw.dependencies.blocking ?? raw.dependencies.blocks : undefined);
  const relatedRaw = raw.related ?? raw.related_issues ?? raw.relatedIssues;
  return {
    parent,
    children: extractRefs(childrenRaw, selfId),
    blockedBy: extractRefs(blockedRaw, selfId),
    blocking: extractRefs(blockingRaw, selfId),
    related: extractRefs(relatedRaw, selfId)
  };
}

function hasOwn(raw: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((key) => Object.prototype.hasOwnProperty.call(raw, key));
}

function summarizeBody(body: string): string {
  for (const rawLine of body.replace(/\r\n/g, "\n").split("\n")) {
    let line = rawLine.trim();
    if (line.length === 0) continue;
    if (/^<!--[\s\S]*-->$/.test(line)) continue;
    line = line.replace(/^#{1,6}\s+/, "").replace(/^[-*+]\s+(?:\[[ xX]\]\s+)?/, "").replace(/^\d+[.)]\s+/, "");
    line = line.replace(/\s+/g, " ").trim();
    if (line.length === 0) continue;
    return line.length > 180 ? `${line.slice(0, 179)}…` : line;
  }
  return "";
}

function extractAcceptance(body: string): string[] {
  const items: string[] = [];
  const checkbox = /^\s*[-*+]\s*\[[ xX]\]\s+(.+?)\s*$/gm;
  for (const match of body.matchAll(checkbox)) {
    const value = match[1]?.trim();
    if (value !== undefined && value.length > 0) items.push(value);
  }
  if (items.length > 0) return items;

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#{1,6}\s+/.test(line)) {
      inSection = /验收|acceptance\s+criteria/i.test(line);
      continue;
    }
    if (!inSection) continue;
    const bullet = line.match(/^[-*+]\s+(.+?)\s*$/) ?? line.match(/^\d+[.)]\s+(.+?)\s*$/);
    const value = bullet?.[1]?.trim();
    if (value !== undefined && value.length > 0) items.push(value);
  }
  return items;
}

function syntaxShape(raw: Record<string, unknown>, relations: RelationData): MappedIssue | null {
  const id = idFromReference(raw);
  if (id === null) return null;
  const rawState = stringValue(raw.state)?.toLowerCase();
  const state: IssueState = rawState === "closed" ? "closed" : "open";
  const title = stringValue(raw.title) ?? "";
  const description = stringValue(raw.body) ?? "";
  const labels = extractLabels(raw);
  const blockedBy = relations.blockedBy.map((ref) => ref.id);
  const summary: IssueSummary = {
    id,
    title,
    summary: summarizeBody(description),
    kind: kindFromLabels(labels),
    state,
    status: statusFromIssue(state, labels, blockedBy),
    labels,
    parentId: relations.parent?.id ?? null,
    blockedBy,
    createdAt: stringValue(raw.created_at) ?? stringValue(raw.createdAt),
    updatedAt: stringValue(raw.updated_at) ?? stringValue(raw.updatedAt),
    url: stringValue(raw.html_url) ?? stringValue(raw.url),
    dataTrust: "external-untrusted"
  };
  return { summary, description };
}

function mapIssue(raw: Record<string, unknown>, relations: RelationData): MappedIssue {
  const mapped = syntaxShape(raw, relations);
  if (mapped === null) {
    throw new DomainError("PARSE_FAILED", "GitHub issue payload is missing a valid number.");
  }
  return mapped;
}

function issueFingerprint(raw: Record<string, unknown>): string {
  const number = idFromReference(raw) ?? "";
  const title = stringValue(raw.title) ?? "";
  const body = stringValue(raw.body) ?? "";
  const state = stringValue(raw.state)?.toLowerCase() ?? "";
  const labels = extractLabels(raw);
  const updatedAt = stringValue(raw.updated_at) ?? stringValue(raw.updatedAt);
  const canonical = JSON.stringify([number, title, body, state, labels, updatedAt]);
  return createHash("sha256").update(canonical).digest("hex");
}

function buildRelationList(relations: RelationData): IssueRelation[] {
  const list: IssueRelation[] = [];
  const pushRef = (type: IssueRelation["type"], ref: RelationRef): void => {
    list.push({
      type,
      id: ref.id,
      ...(ref.title !== undefined ? { title: ref.title } : {})
    });
  };
  if (relations.parent !== null) pushRef("parent", relations.parent);
  for (const child of relations.children) pushRef("child", child);
  for (const blocker of relations.blockedBy) pushRef("blocked_by", blocker);
  for (const blocking of relations.blocking) pushRef("blocks", blocking);
  for (const related of relations.related) pushRef("related", related);
  return list;
}

function normaliseIssueId(value: unknown): string {
  const id = idFromReference(value);
  if (id === null) {
    throw new DomainError("VALIDATION", "Issue id must be a positive issue number, reference, or GitHub issue URL.");
  }
  return id;
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("VALIDATION", "Issue title must not be empty.");
  }
  const title = value.trim();
  if (title.length > 256) {
    throw new DomainError("VALIDATION", "Issue title must be 256 characters or fewer.");
  }
  return title;
}

function validateDescription(value: unknown): string {
  if (typeof value !== "string") {
    throw new DomainError("VALIDATION", "Issue description must be a string.");
  }
  return value;
}

function validateLabels(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new DomainError("VALIDATION", "Labels must be an array of strings.");
  }
  const labels: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new DomainError("VALIDATION", "Each label must be a string.");
    }
    const label = item.trim();
    if (label.length === 0) continue;
    if (label.length > 50) {
      throw new DomainError("VALIDATION", "GitHub labels must be 50 characters or fewer.");
    }
    labels.push(label);
  }
  return sortLabels(labels);
}

function validateAcceptance(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new DomainError("VALIDATION", "Acceptance criteria must be an array of strings.");
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new DomainError("VALIDATION", "Each acceptance criterion must be a string.");
    }
    const clean = item.replace(/\s+/g, " ").trim();
    if (clean.length > 0) items.push(clean);
  }
  return items;
}

function validateIssueIdList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new DomainError("VALIDATION", "Related issue ids must be an array.");
  }
  const ids: string[] = [];
  for (const item of value) ids.push(normaliseIssueId(item));
  return dedupeRefs(ids.map((id) => ({ id }))).map((ref) => ref.id);
}

function validateFilter(filter: IssueListFilter): Required<Pick<IssueListFilter, "state">> & IssueListFilter {
  const state = filter.state ?? "open";
  if (state !== "all" && !ISSUE_STATES.includes(state)) {
    throw new DomainError("VALIDATION", "Issue state filter must be open, closed, or all.");
  }
  if (filter.status !== undefined && filter.status !== "all" && !ISSUE_STATUSES.includes(filter.status)) {
    throw new DomainError("VALIDATION", "Unknown issue status filter.");
  }
  if (filter.kind !== undefined && filter.kind !== "all" && !ISSUE_KINDS.includes(filter.kind)) {
    throw new DomainError("VALIDATION", "Unknown issue kind filter.");
  }
  if (filter.label !== undefined && typeof filter.label !== "string") {
    throw new DomainError("VALIDATION", "Issue label filter must be a string.");
  }
  if (filter.search !== undefined && typeof filter.search !== "string") {
    throw new DomainError("VALIDATION", "Issue search filter must be a string.");
  }
  if (filter.limit !== undefined) {
    validateLimit(filter.limit);
  }
  const label = filter.label?.trim();
  const search = filter.search?.trim();
  return {
    ...filter,
    state,
    ...(label !== undefined && label.length > 0 ? { label } : {}),
    ...(search !== undefined && search.length > 0 ? { search } : {})
  };
}

function validateLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 10_000) {
    throw new DomainError("VALIDATION", "Issue limit must be a positive integer.");
  }
  return value;
}

function replaceAcceptanceSection(body: string, acceptance: readonly string[]): string {
  const cleaned = body.replace(/\r\n/g, "\n");
  const withoutExisting = cleaned
    .replace(/(^|\n)##\s*(?:验收标准|Acceptance Criteria)\s*\n[\s\S]*?(?=\n##\s|$)/gi, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  if (acceptance.length === 0) return withoutExisting;
  const section = `## 验收标准\n\n${acceptance.map((item) => `- [ ] ${item}`).join("\n")}`;
  return withoutExisting.length > 0 ? `${withoutExisting}\n\n${section}` : section;
}

function appendAcceptanceSection(description: string, acceptance: readonly string[]): string {
  if (acceptance.length === 0) return description;
  const section = `## 验收标准\n\n${acceptance.map((item) => `- [ ] ${item}`).join("\n")}`;
  const trimmed = description.replace(/\r\n/g, "\n").trimEnd();
  return trimmed.length > 0 ? `${trimmed}\n\n${section}` : section;
}

function writeFailure(error: unknown): WriteDisposition {
  if (error instanceof DomainError) {
    return {
      ok: false,
      error: { code: error.code, message: redactGitHubText(error.message) }
    };
  }
  const mapped = failureFromThrown(error, "GitHub write operation");
  return {
    ok: false,
    error: { code: mapped.code, message: redactGitHubText(mapped.message) }
  };
}

function hasIssueNumber(raw: Record<string, unknown>): boolean {
  return numberString(raw.number) !== null;
}

export class GitHubTracker implements TrackerBackend {
  readonly id = "github" as const;

  private readonly options: GitHubTrackerOptions;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;
  private readonly perPage: number;
  private readonly maxPages: number;
  private readonly allowWrite: boolean;
  private readonly fetchRelations: boolean;
  private readonly now: () => Date;
  private detectionPromise: Promise<GitHubDetection> | null = null;

  constructor(options: GitHubTrackerOptions = {}) {
    this.options = options;
    this.runner = options.runner ?? options.commandRunner ?? defaultCommandRunner;
    this.timeoutMs = normaliseTimeout(options.timeoutMs);
    this.perPage = normalisePerPage(options.perPage);
    this.maxPages = normaliseMaxPages(options.maxPages);
    this.allowWrite = options.allowWrite !== false;
    this.fetchRelations = options.fetchRelations !== false;
    this.now = options.now ?? (() => new Date());
  }

  async detect(options: { refresh?: boolean } = {}): Promise<GitHubDetection> {
    if (options.refresh === true || this.detectionPromise === null) {
      this.detectionPromise = detectGitHubEnvironment({
        ...this.options,
        runner: this.runner,
        allowWrite: this.allowWrite
      });
    }
    return this.detectionPromise;
  }

  private commandOptions(stdin?: string): CommandOptions {
    return {
      ...(this.options.cwd !== undefined ? { cwd: this.options.cwd } : {}),
      timeoutMs: this.timeoutMs,
      env: strippedEnv(this.options.env),
      ...(stdin !== undefined ? { stdin } : {})
    };
  }

  private async runGh(args: string[], context: string, stdin?: string): Promise<CommandResult> {
    let result: CommandResult;
    try {
      result = await this.runner("gh", args, this.commandOptions(stdin));
    } catch (error) {
      throw failureFromThrown(error, context);
    }
    if (!isSuccessful(result)) throw failureFromResult(result, context);
    return result;
  }

  private async ghJson(args: string[], context: string, stdin?: string): Promise<unknown> {
    const result = await this.runGh(args, context, stdin);
    return parseJsonOutput(result.stdout, context);
  }

  private async apiGet(endpoint: string, context: string): Promise<unknown> {
    return this.ghJson(["api", "--method", "GET", endpoint], context);
  }

  private async apiGetObject(endpoint: string, context: string): Promise<Record<string, unknown>> {
    const value = await this.apiGet(endpoint, context);
    if (!isRecord(value)) {
      throw new DomainError("PARSE_FAILED", `${context} returned an unexpected response.`);
    }
    return value;
  }

  private async apiWrite(
    method: "POST" | "PATCH",
    endpoint: string,
    payload: Record<string, unknown>,
    context: string
  ): Promise<Record<string, unknown>> {
    const result = await this.runGh(
      ["api", "--method", method, endpoint, "--input", "-"],
      context,
      JSON.stringify(payload)
    );
    const text = result.stdout.replace(/^\uFEFF/, "").trim();
    if (text.length === 0) return {};
    const value = parseJsonOutput(text, context);
    if (!isRecord(value)) {
      throw new DomainError("PARSE_FAILED", `${context} returned an unexpected response.`);
    }
    return value;
  }

  private blockedError(detection: GitHubDetection, mode: "read" | "write" | "comment", operation: string): DomainError {
    const action = `Cannot ${operation}.`;
    if (!detection.ghInstalled) {
      return new DomainError("NOT_BOUND", `GitHub CLI (gh) is not installed. ${action}`);
    }
    if (!detection.auth.authenticated) {
      const mapped = detection.error;
      return new DomainError(
        mapped?.code ?? "AUTH_REQUIRED",
        mapped?.message ?? `GitHub CLI is not authenticated. ${action}`,
        { retryable: mapped?.retryable ?? false }
      );
    }
    const repo = detection.repository;
    if (repo === null) {
      const mapped = detection.error;
      return new DomainError(
        mapped?.code ?? "NOT_BOUND",
        mapped?.message ?? `No GitHub repository is available. ${action}`,
        { retryable: mapped?.retryable ?? false }
      );
    }
    if (!repo.hasIssuesEnabled) {
      return new DomainError("UNSUPPORTED", `Issues are disabled for this repository. ${action}`);
    }
    if (repo.viewerPermission === "NONE") {
      return new DomainError("FORBIDDEN", `GitHub account does not have access to this repository. ${action}`);
    }
    if (repo.isArchived) {
      return new DomainError("READ_ONLY", `GitHub repository is archived and read-only. ${action}`);
    }
    if (mode === "read") {
      if (!detection.capabilities.read) {
        return new DomainError("FORBIDDEN", `${detection.capabilities.reason ?? "GitHub repository is not readable."} ${action}`);
      }
      return new DomainError("UNKNOWN", `GitHub read operation is unavailable. ${action}`);
    }
    if (!this.allowWrite) {
      return new DomainError("READ_ONLY", `Write operations are disabled by configuration. ${action}`);
    }
    if (mode === "write") {
      if (repo.viewerPermission === "READ" || repo.viewerPermission === "TRIAGE") {
        return new DomainError("READ_ONLY", `GitHub repository access is read-only. ${action}`);
      }
      if (repo.viewerPermission === "UNKNOWN") {
        return new DomainError("FORBIDDEN", `Write permission could not be verified. ${action}`);
      }
      return new DomainError("FORBIDDEN", `GitHub account cannot ${operation}. ${action}`);
    }
    if (repo.viewerPermission === "READ") {
      return new DomainError("READ_ONLY", `GitHub repository access is read-only. ${action}`);
    }
    if (repo.viewerPermission === "UNKNOWN") {
      return new DomainError("FORBIDDEN", `Comment permission could not be verified. ${action}`);
    }
    return new DomainError("FORBIDDEN", `GitHub account cannot ${operation}. ${action}`);
  }

  private async requireReadable(operation: string): Promise<{ detection: GitHubDetection; repo: GitHubRepository }> {
    const detection = await this.detect();
    if (!detection.capabilities.read || detection.repository === null) {
      throw this.blockedError(detection, "read", operation);
    }
    return { detection, repo: detection.repository };
  }

  private async requireWritable(
    operation: string,
    mode: "write" | "comment"
  ): Promise<{ detection: GitHubDetection; repo: GitHubRepository }> {
    const detection = await this.detect();
    const allowed = mode === "comment" ? detection.capabilities.comments : detection.capabilities.write;
    if (!allowed || detection.repository === null) {
      throw this.blockedError(detection, mode, operation);
    }
    return { detection, repo: detection.repository };
  }

  snapshot(options: { includeClosed?: boolean; limit?: number } = {}): Promise<TrackerSnapshot> {
    const limit = options.limit !== undefined ? validateLimit(options.limit) : undefined;
    return this.buildSnapshot(options.includeClosed === true, limit);
  }

  private async buildSnapshot(includeClosed: boolean, limit: number | undefined): Promise<TrackerSnapshot> {
    const detection = await this.detect();
    const warnings = [...detection.warnings];
    const addWarning = (warning: string): void => {
      const clean = redactGitHubText(warning);
      if (clean.length > 0 && !warnings.includes(clean)) warnings.push(clean);
    };

    if (detection.capabilities.read && !detection.capabilities.write) {
      addWarning(`Write operations are disabled: ${detection.capabilities.reason ?? "read-only access."}`);
    }

    let issues: IssueSummary[] = [];
    let refreshFailed = false;
    if (detection.capabilities.read && detection.repository !== null) {
      try {
        const filter = validateFilter({
          state: includeClosed ? "all" : "open",
          ...(limit !== undefined ? { limit } : {})
        });
        const mapped = await this.fetchIssueSummaries(detection.repository, filter);
        issues = mapped.map((item) => item.summary);
      } catch (error) {
        refreshFailed = true;
        const mapped = error instanceof DomainError ? error : failureFromThrown(error, "GitHub issue refresh");
        addWarning(`GitHub issues could not be refreshed: ${redactGitHubText(mapped.message)}`);
      }
    }

    const labels = sortLabels(issues.flatMap((issue) => issue.labels));
    const maps: MapSummary[] = issues
      .filter((issue): issue is IssueSummary & { kind: "map" | "explore-map" | "implement-map" } =>
        issue.kind === "map" || issue.kind === "explore-map" || issue.kind === "implement-map"
      )
      .map((issue) => ({
        id: issue.id,
        title: issue.title,
        kind: issue.kind,
        path: null,
        issueIds: issues.filter((candidate) => candidate.parentId === issue.id).map((candidate) => candidate.id),
        dataTrust: "external-untrusted" as const
      }));

    const capabilities: TrackerSnapshot["capabilities"] = {
      ...detection.capabilities
    };
    return {
      backend: "github",
      workspace: this.options.workspace ?? null,
      generatedAt: this.now().toISOString(),
      maps,
      issues,
      labels,
      capabilities,
      degraded: !capabilities.read || refreshFailed,
      warnings,
      dataBoundary: DATA_BOUNDARY
    };
  }

  async listIssues(filter: IssueListFilter = {}): Promise<IssueSummary[]> {
    const validated = validateFilter(filter);
    const { repo } = await this.requireReadable("list GitHub issues");
    const mapped = await this.fetchIssueSummaries(repo, validated);
    return mapped.map((item) => item.summary);
  }

  private async fetchIssueSummaries(
    repo: GitHubRepository,
    filter: ReturnType<typeof validateFilter>
  ): Promise<MappedIssue[]> {
    const stateParam = filter.state ?? "open";
    const matched: MappedIssue[] = [];
    const seen = new Set<string>();
    const limit = filter.limit;

    for (let page = 1; page <= this.maxPages; page += 1) {
      const params = new URLSearchParams({
        state: stateParam,
        per_page: String(this.perPage),
        page: String(page),
        sort: "created",
        direction: "desc"
      });
      if (filter.label !== undefined && filter.label.length > 0) params.set("labels", filter.label);
      const endpoint = `repos/${repo.slug}/issues?${params.toString()}`;
      const raw = await this.apiGet(endpoint, "GitHub issue list");
      if (!Array.isArray(raw)) {
        throw new DomainError("PARSE_FAILED", "GitHub issue list returned an unexpected response.");
      }
      if (raw.length === 0) break;

      for (const item of raw) {
        if (!isRecord(item) || isPullRequest(item)) continue;
        const relations = extractEmbeddedRelations(item);
        const mapped = mapIssue(item, relations);
        if (!matchesFilter(mapped, filter)) continue;
        if (seen.has(mapped.summary.id)) continue;
        seen.add(mapped.summary.id);
        matched.push(mapped);
        if (limit !== undefined && matched.length >= limit) break;
      }

      if (limit !== undefined && matched.length >= limit) break;
      if (raw.length < this.perPage) break;
    }

    matched.sort((a, b) => compareIssuesStable(a.summary, b.summary));
    return limit !== undefined ? matched.slice(0, limit) : matched;
  }

  async getIssue(id: string): Promise<GitHubIssueDetail> {
    const number = normaliseIssueId(id);
    const { repo } = await this.requireReadable(`get GitHub issue #${number}`);
    const raw = await this.fetchRawIssue(repo, number);
    if (isPullRequest(raw)) {
      throw new DomainError("NOT_FOUND", `GitHub issue #${number} was not found.`);
    }
    const embedded = extractEmbeddedRelations(raw, number);
    const relations = await this.completeRelations(repo, number, raw, embedded);
    const mapped = mapIssue(raw, relations);
    const comments = await this.fetchComments(repo, number);
    const user = isRecord(raw.user) ? raw.user : null;
    const author =
      (user !== null ? stringValue(user.login) : null) ??
      stringValue(raw.author);
    return {
      ...mapped.summary,
      description: mapped.description,
      acceptance: extractAcceptance(mapped.description),
      comments,
      relations: buildRelationList(relations),
      fingerprint: issueFingerprint(raw),
      author: author !== null && author.trim().length > 0 ? author.trim() : null,
      dataTrust: "external-untrusted"
    } satisfies GitHubIssueDetail;
  }

  private async fetchRawIssue(repo: GitHubRepository, number: string): Promise<Record<string, unknown>> {
    return this.apiGetObject(`repos/${repo.slug}/issues/${number}`, `GitHub issue #${number}`);
  }

  private async fetchPages(endpointBase: string, context: string): Promise<unknown[]> {
    const values: unknown[] = [];
    for (let page = 1; page <= this.maxPages; page += 1) {
      const separator = endpointBase.includes("?") ? "&" : "?";
      const endpoint = `${endpointBase}${separator}per_page=${this.perPage}&page=${page}`;
      const raw = await this.apiGet(endpoint, context);
      if (!Array.isArray(raw)) {
        throw new DomainError("PARSE_FAILED", `${context} returned an unexpected response.`);
      }
      values.push(...raw);
      if (raw.length < this.perPage) break;
    }
    return values;
  }

  private async completeRelations(
    repo: GitHubRepository,
    number: string,
    raw: Record<string, unknown>,
    embedded: RelationData
  ): Promise<RelationData> {
    if (!this.fetchRelations) return embedded;

    let parent = embedded.parent;
    let children = embedded.children;
    let blockedBy = embedded.blockedBy;
    let blocking = embedded.blocking;

    const base = `repos/${repo.slug}/issues/${number}`;
    if (!hasOwn(raw, ["parent", "parent_issue", "parentIssue", "parent_id"])) {
      try {
        const parentValue = await this.apiGet(`${base}/parent`, `GitHub parent issue for #${number}`);
        const parentRef = parentValue === null ? null : extractRef(parentValue, number);
        if (parentRef !== null) parent = parentRef;
      } catch {
        // Relationship endpoints are best-effort and vary by GitHub API version.
      }
    }
    if (!hasOwn(raw, ["sub_issues", "subIssues", "children", "child_issues"])) {
      try {
        const values = await this.fetchPages(`${base}/sub_issues`, `GitHub sub-issues for #${number}`);
        children = mergeRefs(children, extractRefs(values, number));
      } catch {
        // Best-effort relationship support.
      }
    }
    const dependenciesRaw = isRecord(raw.dependencies) ? raw.dependencies : null;
    const hasBlockedField =
      hasOwn(raw, ["blocked_by", "blockedBy"]) ||
      (dependenciesRaw !== null && hasOwn(dependenciesRaw, ["blocked_by", "blockedBy"]));
    if (!hasBlockedField) {
      try {
        const values = await this.fetchPages(
          `${base}/dependencies/blocked_by`,
          `GitHub blockers for #${number}`
        );
        blockedBy = mergeRefs(blockedBy, extractRefs(values, number));
      } catch {
        // Best-effort relationship support.
      }
    }
    const hasBlockingField =
      hasOwn(raw, ["blocking", "blocks"]) ||
      (dependenciesRaw !== null && hasOwn(dependenciesRaw, ["blocking", "blocks"]));
    if (!hasBlockingField) {
      try {
        const values = await this.fetchPages(
          `${base}/dependencies/blocking`,
          `GitHub blocking issues for #${number}`
        );
        blocking = mergeRefs(blocking, extractRefs(values, number));
      } catch {
        // Best-effort relationship support.
      }
    }

    return {
      parent,
      children,
      blockedBy,
      blocking,
      related: embedded.related
    };
  }

  async listComments(id: string): Promise<IssueComment[]> {
    const number = normaliseIssueId(id);
    const { repo } = await this.requireReadable(`list comments for GitHub issue #${number}`);
    return this.fetchComments(repo, number);
  }

  private async fetchComments(repo: GitHubRepository, number: string): Promise<IssueComment[]> {
    const values = await this.fetchPages(
      `repos/${repo.slug}/issues/${number}/comments`,
      `GitHub comments for issue #${number}`
    );
    const comments: IssueComment[] = [];
    for (const item of values) {
      if (!isRecord(item)) continue;
      const commentId = idFromReference({ id: item.id });
      if (commentId === null) continue;
      const user = isRecord(item.user) ? item.user : null;
      const author = (user !== null ? stringValue(user.login) : null) ?? "unknown";
      const updatedAt = stringValue(item.updated_at) ?? stringValue(item.updatedAt);
      comments.push({
        id: commentId,
        author,
        body: stringValue(item.body) ?? "",
        createdAt: stringValue(item.created_at) ?? stringValue(item.createdAt),
        ...(updatedAt !== null ? { updatedAt } : {}),
        dataTrust: "external-untrusted"
      });
    }
    comments.sort((a, b) => {
      const at = a.createdAt ?? "";
      const bt = b.createdAt ?? "";
      if (at !== bt) return at.localeCompare(bt);
      const an = Number(a.id);
      const bn = Number(b.id);
      if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
      return a.id.localeCompare(b.id);
    });
    return comments;
  }

  async createIssue(input: IssueCreateInput): Promise<WriteDisposition> {
    try {
      const title = validateTitle(input.title);
      const description = validateDescription(input.description);
      const labels = validateLabels(input.labels ?? []);
      if (input.kind !== undefined && !ISSUE_KINDS.includes(input.kind)) {
        throw new DomainError("VALIDATION", "Unknown issue kind.");
      }
      if (input.kind !== undefined && input.kind !== "issue" && !labels.some((label) => labelKey(label) === input.kind)) {
        labels.push(input.kind);
      }
      const acceptance = input.acceptance === undefined ? [] : validateAcceptance(input.acceptance);
      const parentId =
        input.parentId !== undefined && input.parentId !== null ? normaliseIssueId(input.parentId) : null;
      const blockedBy = input.blockedBy === undefined ? [] : validateIssueIdList(input.blockedBy);
      const body = appendAcceptanceSection(description, acceptance);
      const { repo } = await this.requireWritable("create a GitHub issue", "write");

      const payload: Record<string, unknown> = {
        title,
        body,
        labels: sortLabels(labels)
      };
      const raw = await this.apiWrite("POST", `repos/${repo.slug}/issues`, payload, "Could not create GitHub issue");
      const createdId = idFromReference(raw);
      if (createdId === null) {
        throw new DomainError("PARSE_FAILED", "GitHub did not return the created issue number.");
      }
      if (parentId !== null) {
        if (parentId === createdId) {
          throw new DomainError("VALIDATION", "An issue cannot be its own parent.");
        }
        await this.addSubIssue(repo, parentId, createdId, raw);
      }
      if (blockedBy.length > 0) {
        await this.addBlockedBy(repo, createdId, blockedBy);
      }
      return {
        ok: true,
        id: createdId,
        fingerprint: issueFingerprint(raw)
      };
    } catch (error) {
      return writeFailure(error);
    }
  }

  async updateIssue(input: IssueUpdateInput): Promise<WriteDisposition> {
    try {
      const number = normaliseIssueId(input.id);
      const title = input.title !== undefined ? validateTitle(input.title) : undefined;
      const description = input.description !== undefined ? validateDescription(input.description) : undefined;
      const acceptance = input.acceptance !== undefined ? validateAcceptance(input.acceptance) : undefined;
      const inputLabels = input.labels !== undefined ? validateLabels(input.labels) : undefined;
      if (input.state !== undefined && !ISSUE_STATES.includes(input.state)) {
        throw new DomainError("VALIDATION", "Issue state must be open or closed.");
      }
      if (input.status !== undefined && !ISSUE_STATUSES.includes(input.status)) {
        throw new DomainError("VALIDATION", "Unknown issue status.");
      }
      const parentId =
        input.parentId === undefined
          ? undefined
          : input.parentId === null
            ? null
            : normaliseIssueId(input.parentId);
      const blockedBy = input.blockedBy !== undefined ? validateIssueIdList(input.blockedBy) : undefined;
      if (parentId !== undefined && parentId !== null && parentId === number) {
        throw new DomainError("VALIDATION", "An issue cannot be its own parent.");
      }
      if (blockedBy !== undefined && blockedBy.includes(number)) {
        throw new DomainError("VALIDATION", "An issue cannot block itself.");
      }
      const hasFields =
        title !== undefined ||
        description !== undefined ||
        acceptance !== undefined ||
        inputLabels !== undefined ||
        input.state !== undefined ||
        input.status !== undefined;
      const hasRelationChanges =
        (parentId !== undefined && parentId !== null) || (blockedBy !== undefined && blockedBy.length > 0);
      if (!hasFields && !hasRelationChanges) {
        throw new DomainError("VALIDATION", "No issue changes were provided.");
      }
      const { repo } = await this.requireWritable(`update GitHub issue #${number}`, "write");

      const needsCurrent =
        input.expectedFingerprint !== undefined ||
        (acceptance !== undefined && description === undefined) ||
        (input.status !== undefined && inputLabels === undefined) ||
        (parentId !== undefined && parentId !== null) ||
        (blockedBy !== undefined && blockedBy.length > 0);
      const currentRaw = needsCurrent ? await this.fetchRawIssue(repo, number) : null;
      if (input.expectedFingerprint !== undefined) {
        if (currentRaw === null || issueFingerprint(currentRaw) !== input.expectedFingerprint) {
          return {
            ok: false,
            error: {
              code: "CONFLICT",
              message: "GitHub issue changed since it was loaded."
            }
          };
        }
      }

      let body: string | undefined;
      if (description !== undefined) {
        body = acceptance !== undefined ? replaceAcceptanceSection(description, acceptance) : description;
      } else if (acceptance !== undefined) {
        body = replaceAcceptanceSection(stringValue(currentRaw?.body) ?? "", acceptance);
      }

      let nextState: IssueState | undefined = input.state;
      let labels: string[] | undefined = inputLabels;
      if (input.status !== undefined) {
        const currentLabels = labels ?? extractLabels(currentRaw ?? {});
        const cleaned = currentLabels.filter((label) => !isStatusLabel(label));
        const statusLabel = statusLabelFor(input.status);
        if (statusLabel !== null) cleaned.push(statusLabel);
        labels = sortLabels(cleaned);
        if (input.status === "closed" && nextState === undefined) nextState = "closed";
        if (input.status !== "closed" && input.status !== "unknown" && nextState === undefined) nextState = "open";
      }

      const payload: Record<string, unknown> = {};
      if (title !== undefined) payload.title = title;
      if (body !== undefined) payload.body = body;
      if (nextState !== undefined) payload.state = nextState;
      if (labels !== undefined) payload.labels = sortLabels(labels);

      let responseRaw: Record<string, unknown> = {};
      if (Object.keys(payload).length > 0) {
        responseRaw = await this.apiWrite(
          "PATCH",
          `repos/${repo.slug}/issues/${number}`,
          payload,
          `Could not update GitHub issue #${number}`
        );
      }

      const mergedRaw: Record<string, unknown> = {
        ...(currentRaw ?? {}),
        ...(payload as Record<string, unknown>),
        ...responseRaw
      };
      if (!hasIssueNumber(mergedRaw)) mergedRaw.number = number;

      if (parentId !== undefined && parentId !== null) {
        await this.addSubIssue(repo, parentId, number, mergedRaw);
      }
      if (blockedBy !== undefined && blockedBy.length > 0) {
        await this.addBlockedBy(repo, number, blockedBy);
      }

      return {
        ok: true,
        id: idFromReference(mergedRaw) ?? number,
        fingerprint: issueFingerprint(mergedRaw)
      };
    } catch (error) {
      return writeFailure(error);
    }
  }

  async addComment(input: CommentCreateInput): Promise<WriteDisposition> {
    try {
      const number = normaliseIssueId(input.issueId);
      if (typeof input.body !== "string" || input.body.trim().length === 0) {
        throw new DomainError("VALIDATION", "Comment body must not be empty.");
      }
      const { repo } = await this.requireWritable(`comment on GitHub issue #${number}`, "comment");
      const raw = await this.apiWrite(
        "POST",
        `repos/${repo.slug}/issues/${number}/comments`,
        { body: input.body },
        `Could not add a comment to GitHub issue #${number}`
      );
      const id = idFromReference({ id: raw.id });
      if (id === null) {
        throw new DomainError("PARSE_FAILED", "GitHub did not return the created comment id.");
      }
      return { ok: true, id };
    } catch (error) {
      return writeFailure(error);
    }
  }

  private async resolveDatabaseId(
    repo: GitHubRepository,
    number: string,
    known: Record<string, unknown> | null
  ): Promise<number> {
    if (known !== null) {
      const direct = numberString(known.id);
      if (direct !== null && Number.isSafeInteger(Number(direct))) return Number(direct);
    }
    const raw = await this.fetchRawIssue(repo, number);
    const direct = numberString(raw.id);
    if (direct !== null && Number.isSafeInteger(Number(direct))) return Number(direct);
    throw new DomainError("PARSE_FAILED", `GitHub issue #${number} did not include a database id.`);
  }

  private async addSubIssue(
    repo: GitHubRepository,
    parentNumber: string,
    childNumber: string,
    knownChild: Record<string, unknown> | null
  ): Promise<void> {
    const childDatabaseId = await this.resolveDatabaseId(repo, childNumber, knownChild);
    await this.runGh(
      [
        "api",
        "--method",
        "POST",
        `repos/${repo.slug}/issues/${parentNumber}/sub_issues`,
        "--input",
        "-"
      ],
      `Could not add GitHub issue #${childNumber} as a sub-issue of #${parentNumber}`,
      JSON.stringify({ sub_issue_id: childDatabaseId })
    );
  }

  private async addBlockedBy(
    repo: GitHubRepository,
    issueNumber: string,
    blockers: readonly string[]
  ): Promise<void> {
    for (const blocker of blockers) {
      if (blocker === issueNumber) {
        throw new DomainError("VALIDATION", "An issue cannot block itself.");
      }
      const blockerDatabaseId = await this.resolveDatabaseId(repo, blocker, null);
      await this.runGh(
        [
          "api",
          "--method",
          "POST",
          `repos/${repo.slug}/issues/${issueNumber}/dependencies/blocked_by`,
          "--input",
          "-"
        ],
        `Could not mark GitHub issue #${issueNumber} as blocked by #${blocker}`,
        JSON.stringify({ issue_id: blockerDatabaseId })
      );
    }
  }
}

function matchesFilter(mapped: MappedIssue, filter: IssueListFilter): boolean {
  const { summary, description } = mapped;
  if (filter.state !== undefined && filter.state !== "all" && summary.state !== filter.state) return false;
  if (filter.status !== undefined && filter.status !== "all" && summary.status !== filter.status) return false;
  if (filter.kind !== undefined && filter.kind !== "all" && summary.kind !== filter.kind) return false;
  if (filter.label !== undefined && filter.label.length > 0) {
    const expected = filter.label.toLowerCase();
    if (!summary.labels.some((label) => label.toLowerCase() === expected)) return false;
  }
  if (filter.search !== undefined && filter.search.length > 0) {
    const needle = filter.search.toLowerCase();
    const haystack = `${summary.id}\n${summary.title}\n${description}\n${summary.labels.join(" ")}`.toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

function compareIssuesStable(a: IssueSummary, b: IssueSummary): number {
  const an = Number(a.id);
  const bn = Number(b.id);
  if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return bn - an;
  return a.id.localeCompare(b.id);
}

export function createGitHubTracker(options: GitHubTrackerOptions = {}): GitHubTracker {
  return new GitHubTracker(options);
}

export const createGithubTracker = createGitHubTracker;
export type GithubTrackerOptions = GitHubTrackerOptions;
