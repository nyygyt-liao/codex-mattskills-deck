import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
  DATA_BOUNDARY,
  DomainError,
  isRecord,
  type BackendId,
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
import { resolveWorkspaceContext } from "../../workspace/index.js";

// ---------------------------------------------------------------------------
// Command runner boundary

export interface CommandRequest {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  cancelled?: boolean;
  /** Set when the process never started (for example ENOENT for a missing binary). */
  spawnErrorCode?: string;
}

/** Injectable process boundary. Tests supply a fake; production uses spawn with argv arrays. */
export interface CommandRunner {
  run(request: CommandRequest): Promise<CommandResult>;
}

const MAX_COMMAND_OUTPUT_CHARS = 4 * 1024 * 1024;

export function createProcessCommandRunner(): CommandRunner {
  return {
    run(request: CommandRequest): Promise<CommandResult> {
      return new Promise<CommandResult>((resolve) => {
        let settled = false;
        let stdout = "";
        let stderr = "";
        let timer: NodeJS.Timeout | null = null;
        let onAbort: (() => void) | null = null;

        const finish = (result: CommandResult): void => {
          if (settled) return;
          settled = true;
          if (timer !== null) clearTimeout(timer);
          if (onAbort !== null) request.signal?.removeEventListener("abort", onAbort);
          resolve(result);
        };

        if (request.signal?.aborted === true) {
          finish({ exitCode: -1, stdout: "", stderr: "", cancelled: true });
          return;
        }

        let child: ChildProcessWithoutNullStreams;
        const useShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(request.command);
        try {
          child = spawn(request.command, request.args, {
            cwd: request.cwd,
            env: { ...process.env, ...(request.env ?? {}) },
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
            shell: useShell
          });
        } catch (error) {
          finish({
            exitCode: 127,
            stdout: "",
            stderr: error instanceof Error ? error.message : String(error),
            spawnErrorCode: "SPAWN_FAILED"
          });
          return;
        }

        onAbort = (): void => {
          if (settled) return;
          try {
            child.kill();
          } catch {
            // Ignore kill failures after exit.
          }
          finish({ exitCode: -1, stdout, stderr, cancelled: true });
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });

        const timeoutMs = request.timeoutMs ?? 15000;
        timer = setTimeout(() => {
          if (settled) return;
          try {
            child.kill();
          } catch {
            // Ignore kill failures after exit.
          }
          finish({ exitCode: -1, stdout, stderr, timedOut: true });
        }, timeoutMs);
        timer.unref?.();

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          if (stdout.length < MAX_COMMAND_OUTPUT_CHARS) stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          if (stderr.length < MAX_COMMAND_OUTPUT_CHARS) stderr += chunk;
        });
        child.on("error", (error: NodeJS.ErrnoException) => {
          finish({
            exitCode: 127,
            stdout,
            stderr: stderr.length > 0 ? stderr : error.message,
            spawnErrorCode: error.code ?? "SPAWN_FAILED"
          });
        });
        child.on("close", (code, signal) => {
          const exitCode = typeof code === "number" ? code : signal !== null ? 128 : 1;
          finish({ exitCode, stdout, stderr });
        });
        child.stdin.on("error", () => {
          // EPIPE is reported through the close/error handlers.
        });
        if (request.stdin !== undefined) child.stdin.end(request.stdin, "utf8");
        else child.stdin.end();
      });
    }
  };
}

// ---------------------------------------------------------------------------
// Redaction and pure helpers

export function redactSecrets(input: string): string {
  let text = input;
  // URLs with embedded userinfo: https://oauth2:token@host/...
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi, "$1[REDACTED]@");
  // GitLab token prefixes (glpat-, glrt-, gldt-, glcbt-, gloas-, ...).
  text = text.replace(/\bgl(?!ab)[a-z]{2,10}-[A-Za-z0-9_.-]{4,}\b/gi, "[REDACTED]");
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
  text = text.replace(/\b(PRIVATE-TOKEN|Authorization)\s*:\s*[^\r\n]+/gi, "$1: [REDACTED]");
  text = text.replace(
    /\b(GITLAB_TOKEN|GLAB_TOKEN|CI_JOB_TOKEN|PRIVATE_TOKEN|GITLAB_ACCESS_TOKEN|GLAB_ACCESS_TOKEN)\s*[:=]\s*[^\s"',;]+/gi,
    "$1=[REDACTED]"
  );
  text = text.replace(/\b((?:private|access|refresh|job|deploy|runner)[_-]?token\s*[:=]\s*)[^\s&"',;]+/gi, "$1[REDACTED]");
  text = text.replace(/([?&][a-zA-Z0-9_-]*token=)[^&\s"']+/gi, "$1[REDACTED]");
  return text;
}

function truncateText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLength - 1))}…`;
}

function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function compareNumericIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return compareStrings(a, b);
}

function compareNumericIdsDesc(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
  return compareStrings(b, a);
}

function compareTimestamps(a: string | null, b: string | null, direction: "asc" | "desc"): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  const cmp = Number.isFinite(ta) && Number.isFinite(tb) ? ta - tb : compareStrings(a, b);
  return direction === "asc" ? cmp : -cmp;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return truncateText(redactSecrets(message), 300);
}

function normalizeLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of labels) {
    const label = raw.trim();
    if (label.length === 0 || seen.has(label)) continue;
    seen.add(label);
    out.push(label);
  }
  return out.sort(compareStrings);
}

function canonicalLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, " ");
}

function statusFromValue(value: string): IssueStatus | null {
  const normalized = value.trim().toLowerCase().replace(/\s+/g, "-");
  if (normalized === "ready" || normalized === "todo") return "ready";
  if (
    normalized === "in-progress" ||
    normalized === "in_progress" ||
    normalized === "inprogress" ||
    normalized === "doing" ||
    normalized === "wip"
  ) {
    return "in_progress";
  }
  if (normalized === "blocked") return "blocked";
  if (normalized === "closed" || normalized === "done" || normalized === "completed" || normalized === "complete") {
    return "closed";
  }
  if (normalized === "unknown") return "unknown";
  return null;
}

const STATUS_PREFIXES = ["status::", "status:", "status/"] as const;

function statusLabelValue(label: string): string | null {
  const normalized = canonicalLabel(label);
  for (const prefix of STATUS_PREFIXES) {
    if (normalized.startsWith(prefix)) return normalized.slice(prefix.length).trim();
  }
  return null;
}

function statusFromLabel(label: string): IssueStatus | null {
  const prefixed = statusLabelValue(label);
  if (prefixed !== null) return statusFromValue(prefixed);
  return statusFromValue(canonicalLabel(label));
}

function isStatusLabel(label: string): boolean {
  const normalized = canonicalLabel(label);
  if (STATUS_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return statusFromValue(normalized) !== null;
}

function statusToLabel(status: IssueStatus): string | null {
  switch (status) {
    case "ready":
      return "status::ready";
    case "in_progress":
      return "status::in-progress";
    case "blocked":
      return "status::blocked";
    case "closed":
      return null;
    case "unknown":
      return null;
  }
}

/**
 * GitLab has only opened/closed state plus labels. MattSkills workflow status
 * is derived from `status::*` (or legacy/plain status) labels and link blocking.
 */
export function inferIssueStatus(state: IssueState, labels: readonly string[], blockedBy: readonly string[] = []): IssueStatus {
  if (state === "closed") return "closed";
  let ready = false;
  let inProgress = false;
  let blocked = false;
  let closed = false;
  let unknown = false;
  for (const label of labels) {
    const status = statusFromLabel(label);
    if (status === "ready") ready = true;
    else if (status === "in_progress") inProgress = true;
    else if (status === "blocked") blocked = true;
    else if (status === "closed") closed = true;
    else if (status === "unknown") unknown = true;
  }
  if (blocked || blockedBy.length > 0) return "blocked";
  if (inProgress) return "in_progress";
  if (ready) return "ready";
  if (closed) return "closed";
  if (unknown) return "unknown";
  return "ready";
}

const EXPLORE_MAP_ALIASES = [
  "explore-map",
  "explore_map",
  "kind::explore-map",
  "kind:explore-map",
  "kind/explore-map",
  "type::explore-map",
  "map::explore",
  "map/explore"
] as const;

const IMPLEMENT_MAP_ALIASES = [
  "implement-map",
  "implement_map",
  "kind::implement-map",
  "kind:implement-map",
  "kind/implement-map",
  "type::implement-map",
  "map::implement",
  "map/implement"
] as const;

const MAP_ALIASES = ["map", "kind::map", "kind:map", "kind/map", "type::map"] as const;

export function inferIssueKind(labels: readonly string[]): IssueKind {
  const normalized = new Set(labels.map(canonicalLabel));
  if (EXPLORE_MAP_ALIASES.some((alias) => normalized.has(alias))) return "explore-map";
  if (IMPLEMENT_MAP_ALIASES.some((alias) => normalized.has(alias))) return "implement-map";
  if (MAP_ALIASES.some((alias) => normalized.has(alias))) return "map";
  return "issue";
}

function kindLabel(kind: IssueKind): string | null {
  switch (kind) {
    case "explore-map":
      return "explore-map";
    case "implement-map":
      return "implement-map";
    case "map":
      return "map";
    case "issue":
      return null;
  }
}

function summarizeDescription(description: string): string {
  for (const rawLine of description.split(/\r?\n/)) {
    const line = rawLine
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line.length > 0) return line.length > 200 ? `${line.slice(0, 199)}…` : line;
  }
  return "";
}

function acceptanceHeadingLevel(line: string): number | null {
  const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  return /验收标准|acceptance\s+criteria/i.test(match[2]) ? match[1].length : null;
}

const CHECKBOX_RE = /^\s*[-*+]\s+\[[ xX]\]\s+(.*\S)\s*$/;

/** Extracts `- [ ]` style acceptance items from the 验收标准 / Acceptance Criteria section. */
export function extractAcceptance(description: string): string[] {
  const lines = description.split(/\r?\n/);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (acceptanceHeadingLevel(lines[index] ?? "") !== null) {
      start = index;
      break;
    }
  }
  const items: string[] = [];
  if (start !== -1) {
    for (let index = start + 1; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (/^#{1,6}\s+/.test(line)) break;
      const match = CHECKBOX_RE.exec(line);
      if (match?.[1] !== undefined) items.push(match[1].trim());
    }
    return items;
  }
  for (const line of lines) {
    const match = CHECKBOX_RE.exec(line);
    if (match?.[1] !== undefined) items.push(match[1].trim());
  }
  return items;
}

/** Rewrites or appends an acceptance section while preserving line endings and unrelated text. */
export function replaceAcceptanceSection(description: string, items: readonly string[]): string {
  const eol = description.includes("\r\n") ? "\r\n" : "\n";
  const lines = description.length === 0 ? [] : description.split(/\r?\n/);
  let start = -1;
  let headingLine = "## 验收标准";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (acceptanceHeadingLevel(line) !== null) {
      start = index;
      headingLine = line.trimEnd();
      break;
    }
  }
  const rendered = items.map((item) => `- [ ] ${item.trim()}`);
  if (start === -1) {
    if (rendered.length === 0) return description;
    const base = description.replace(/\s+$/u, "");
    return base.length === 0 ? [headingLine, ...rendered].join(eol) : [base, "", headingLine, ...rendered].join(eol);
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{1,6}\s+/.test(lines[index] ?? "")) {
      end = index;
      break;
    }
  }
  const before = lines.slice(0, start);
  const after = lines.slice(end);
  if (rendered.length === 0) {
    return [...before, ...after].join(eol).replace(/\s+$/u, "");
  }
  const next = [...before, headingLine, ...rendered];
  if (after.some((line) => line.trim().length > 0)) next.push("", ...after);
  return next.join(eol).replace(/\s+$/u, "");
}

// ---------------------------------------------------------------------------
// URLs, remotes and project specifiers

interface BaseUrlInfo {
  baseUrl: string;
  host: string;
}

function normalizeGitLabBaseUrl(input: string): BaseUrlInfo {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new DomainError("VALIDATION", "GitLab baseUrl must not be empty.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new DomainError("VALIDATION", "GitLab baseUrl must be a valid http(s) URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DomainError("VALIDATION", "GitLab baseUrl must use http or https.");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new DomainError("VALIDATION", "GitLab baseUrl must not contain credentials.");
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new DomainError("VALIDATION", "GitLab baseUrl must not contain query parameters or fragments.");
  }
  const pathname = url.pathname.replace(/\/+$/g, "");
  if (pathname.length > 0) {
    throw new DomainError("VALIDATION", "GitLab baseUrl must not contain a path; use scheme://host[:port].");
  }
  return { baseUrl: `${url.protocol}//${url.host}`, host: url.host };
}

function normalizeProjectSpecifier(input: string): string {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) {
      throw new DomainError("VALIDATION", "GitLab project id must be a positive integer.");
    }
    return String(numeric);
  }
  const cleaned = trimmed.replace(/^\/+|\/+$/g, "");
  const segments = cleaned.split("/");
  if (segments.length < 2) {
    throw new DomainError("VALIDATION", "GitLab project must be a numeric id or a group/project path.");
  }
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || !/^[A-Za-z0-9_.-]+$/.test(segment)) {
      throw new DomainError("VALIDATION", "GitLab project path contains an invalid segment.");
    }
  }
  return segments.join("/");
}

export type GitRemotePlatform = "gitlab" | "github" | "bitbucket" | "other" | "local";

export interface ParsedGitRemote {
  platform: GitRemotePlatform;
  host: string | null;
  projectPath: string | null;
  webUrl: string | null;
}

function sanitizeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.toString().replace(/\/+$/g, "");
  } catch {
    return null;
  }
}

function cleanRemoteProjectPath(rawPath: string): string | null {
  let value = rawPath.trim();
  if (value.length === 0) return null;
  try {
    value = decodeURIComponent(value);
  } catch {
    // Keep the raw path when percent-decoding fails.
  }
  value = value.replace(/^\/+|\/+$/g, "");
  if (value.toLowerCase().endsWith(".git")) value = value.slice(0, -4);
  value = value.replace(/\/+$/g, "");
  if (value.length === 0) return null;
  const segments = value.split("/");
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === ".." || /[\s?#\\]/.test(segment)) return null;
  }
  return segments.join("/");
}

function hostMatchesBase(hostname: string, base: BaseUrlInfo): boolean {
  let baseHostname: string;
  try {
    baseHostname = new URL(base.baseUrl).hostname;
  } catch {
    baseHostname = base.host;
  }
  return hostname.toLowerCase() === baseHostname.toLowerCase();
}

export function parseGitRemote(raw: string, baseUrl?: string | null): ParsedGitRemote {
  const empty: ParsedGitRemote = { platform: "other", host: null, projectPath: null, webUrl: null };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return empty;
  let base: BaseUrlInfo | null = null;
  if (baseUrl !== undefined && baseUrl !== null && baseUrl.trim().length > 0) {
    try {
      base = normalizeGitLabBaseUrl(baseUrl);
    } catch {
      base = null;
    }
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\") || /^file:\/\//i.test(trimmed) || trimmed.startsWith(".")) {
    return { platform: "local", host: null, projectPath: null, webUrl: null };
  }

  let host: string | null = null;
  let projectPath: string | null = null;
  let webUrl: string | null = null;
  let isHttp = false;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return empty;
    }
    if (url.protocol === "file:") return { platform: "local", host: null, projectPath: null, webUrl: null };
    if (!["http:", "https:", "ssh:", "git:"].includes(url.protocol)) return empty;
    host = url.hostname.length > 0 ? url.hostname : null;
    projectPath = cleanRemoteProjectPath(url.pathname);
    isHttp = url.protocol === "http:" || url.protocol === "https:";
    if (host !== null && projectPath !== null) {
      if (isHttp) webUrl = sanitizeHttpUrl(`${url.protocol}//${url.host}/${projectPath}`);
      else if (base !== null && hostMatchesBase(host, base)) webUrl = `${base.baseUrl}/${projectPath}`;
      else webUrl = `https://${host}/${projectPath}`;
    }
  } else {
    const scpLike = /^(?:([^@\s/:]+)@)?([^:/\s]+):(.+)$/.exec(trimmed);
    if (scpLike === null || scpLike[2] === undefined || scpLike[3] === undefined) return empty;
    host = scpLike[2];
    projectPath = cleanRemoteProjectPath(scpLike[3]);
    if (host !== null && projectPath !== null) {
      if (base !== null && hostMatchesBase(host, base)) webUrl = `${base.baseUrl}/${projectPath}`;
      else webUrl = `https://${host}/${projectPath}`;
    }
  }

  if (host === null) return { platform: "other", host: null, projectPath, webUrl };
  const lowerHost = host.toLowerCase();
  let platform: GitRemotePlatform;
  if (lowerHost === "github.com" || lowerHost.endsWith(".github.com")) platform = "github";
  else if (lowerHost === "bitbucket.org" || lowerHost.endsWith(".bitbucket.org")) platform = "bitbucket";
  else if (base !== null) platform = hostMatchesBase(host, base) ? "gitlab" : "other";
  else if (lowerHost === "gitlab.com" || lowerHost.includes("gitlab")) platform = "gitlab";
  else platform = "other";

  return { platform, host, projectPath, webUrl: webUrl ?? null };
}

export interface ParsedGitLabRemote {
  host: string;
  projectPath: string;
  webUrl: string | null;
}

export function parseGitLabRemote(raw: string, baseUrl?: string | null): ParsedGitLabRemote | null {
  const parsed = parseGitRemote(raw, baseUrl);
  if (parsed.platform !== "gitlab" || parsed.host === null || parsed.projectPath === null) return null;
  return { host: parsed.host, projectPath: parsed.projectPath, webUrl: parsed.webUrl };
}

// ---------------------------------------------------------------------------
// Error classification

export interface GlabErrorInput {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  timedOut?: boolean;
  cancelled?: boolean;
  spawnErrorCode?: string;
  context?: string;
}

function extractHttpStatus(text: string): number | null {
  const patterns = [
    /\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/i,
    /\b(?:status(?:\s+code)?|code)\s*[:=]?\s*(\d{3})\b/i,
    /\b(\d{3})\s+(?:Unauthorized|Forbidden|Not Found|Conflict|Unprocessable Entity|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)\b/i,
    /^\s*(?:glab:\s*)?(\d{3})\b/im
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1] !== undefined) {
      const status = Number(match[1]);
      if (status >= 400 && status <= 599) return status;
    }
  }
  return null;
}

function parseRetryAfterSeconds(text: string): number | null {
  const match = /retry-after\s*[:=]\s*([^\r\n,;]+)/i.exec(text);
  if (match?.[1] === undefined) return null;
  const raw = match[1].trim().replace(/^["']|["']$/g, "");
  if (/^\d+$/.test(raw)) return Math.max(0, Number.parseInt(raw, 10));
  const timestamp = Date.parse(raw);
  if (Number.isFinite(timestamp)) return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
  return null;
}

const NETWORK_SPAWN_CODES = new Set([
  "ENOTFOUND",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ENETDOWN",
  "EHOSTDOWN"
]);

/** Maps glab stderr/stdout, HTTP status and process failures onto contract ErrorCodes. */
export function classifyGlabError(input: GlabErrorInput): DomainError {
  const combined = `${input.stderr ?? ""}\n${input.stdout ?? ""}`.trim();
  const preferred = (input.stderr ?? "").trim().length > 0 ? (input.stderr ?? "").trim() : (input.stdout ?? "").trim();
  const safeDetail = truncateText(redactSecrets(preferred), 240);
  const detailSuffix = safeDetail.length > 0 ? ` ${safeDetail}` : "";
  const httpStatus = extractHttpStatus(combined);
  const statusSuffix = httpStatus !== null ? ` (HTTP ${httpStatus})` : "";
  const prefix = input.context !== undefined && input.context.length > 0 ? `${input.context}: ` : "GitLab: ";
  const spawnErrorCode = input.spawnErrorCode?.toUpperCase();
  const detailsBase: Record<string, unknown> = {};
  if (httpStatus !== null) detailsBase.httpStatus = httpStatus;

  const fail = (code: ErrorCode, message: string, retryable = false, extra?: Record<string, unknown>): DomainError => {
    const details = { ...detailsBase, ...(extra ?? {}) };
    return new DomainError(code, message, {
      retryable,
      ...(Object.keys(details).length > 0 ? { details } : {})
    });
  };

  if (input.timedOut === true || spawnErrorCode === "ETIMEDOUT" || /\btimed?\s*out\b|\btimeout\b/i.test(combined)) {
    return fail("TIMEOUT", `${prefix}GitLab request timed out.${detailSuffix}`, true);
  }
  if (input.cancelled === true || spawnErrorCode === "ABORT_ERR") {
    return fail("CANCELLED", `${prefix}GitLab request was cancelled.`);
  }
  if (spawnErrorCode === "ENOENT" || spawnErrorCode === "EACCES" || /command not found|executable file not found|is not recognized as an internal or external command/i.test(combined)) {
    return fail("UNKNOWN", `${prefix}glab CLI is not installed or not on PATH.${detailSuffix}`);
  }

  const retryAfterSeconds = parseRetryAfterSeconds(combined);
  if (httpStatus === 429 || /rate[ -]?limit|too many requests|retry-after/i.test(combined)) {
    const retryText = retryAfterSeconds !== null ? `; retry after ${retryAfterSeconds}s` : "";
    return fail(
      "RATE_LIMITED",
      `${prefix}GitLab rate limit exceeded${statusSuffix}${retryText}.${detailSuffix}`,
      true,
      retryAfterSeconds !== null ? { retryAfterSeconds } : undefined
    );
  }
  if (httpStatus === 401 || /unauthori[sz]ed|not logged in|no token|invalid token|authentication required|token.*expired|expired token|http basic: access denied/i.test(combined)) {
    return fail(
      "AUTH_REQUIRED",
      `${prefix}GitLab authentication required${statusSuffix}. Run \`glab auth login\` or refresh the token.${detailSuffix}`
    );
  }
  if (httpStatus === 403 || /\bforbidden\b|insufficient permissions?|permission denied|not allowed|access denied/i.test(combined)) {
    return fail("FORBIDDEN", `${prefix}GitLab denied the request${statusSuffix} (insufficient permissions).${detailSuffix}`);
  }
  if (httpStatus === 404 || /not found|does not exist|no such project/i.test(combined)) {
    return fail("NOT_FOUND", `${prefix}GitLab resource not found or not accessible${statusSuffix}.${detailSuffix}`);
  }
  if (httpStatus === 409 || /\bconflict\b|already exists/i.test(combined)) {
    return fail("CONFLICT", `${prefix}GitLab reported a conflict${statusSuffix}.${detailSuffix}`);
  }
  if (httpStatus === 400 || httpStatus === 422 || /\bunprocessable\b|validation (?:error|failed)|bad request|is invalid/i.test(combined)) {
    return fail("VALIDATION", `${prefix}GitLab rejected the request${statusSuffix}.${detailSuffix}`);
  }
  if (
    (httpStatus !== null && httpStatus >= 500) ||
    (spawnErrorCode !== undefined && NETWORK_SPAWN_CODES.has(spawnErrorCode)) ||
    /dial tcp|connection (?:refused|reset|closed)|no such host|network is unreachable|temporary failure|socket hang up|\bEOF\b|tls handshake|proxyconnect|bad gateway|service unavailable|internal server error/i.test(combined)
  ) {
    return fail("NETWORK", `${prefix}GitLab network error${statusSuffix}.${detailSuffix}`, true);
  }
  return fail("UNKNOWN", `${prefix}GitLab request failed${statusSuffix}.${detailSuffix || (input.exitCode !== undefined ? `glab exited with code ${input.exitCode}.` : "Unknown error.")}`);
}

// ---------------------------------------------------------------------------
// GitLab payload parsing

interface RawIssue {
  iid: string;
  title: string;
  description: string;
  state: IssueState;
  labels: string[];
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
}

export interface IssueFingerprintInput {
  id: string;
  title: string;
  description: string;
  state: IssueState;
  labels: readonly string[];
  updatedAt: string | null;
}

export function computeIssueFingerprint(input: IssueFingerprintInput): string {
  const canonical = JSON.stringify([
    input.id,
    input.title,
    input.description,
    input.state,
    [...input.labels].sort(compareStrings),
    input.updatedAt
  ]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parsePositiveIdString(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    const numeric = Number(value.trim());
    if (Number.isSafeInteger(numeric) && numeric > 0) return String(numeric);
  }
  return null;
}

export function normalizeIssueIid(id: string): string {
  if (typeof id !== "string") throw new DomainError("VALIDATION", "GitLab issue id must be a string.");
  let raw = id.trim();
  if (raw.startsWith("#") || raw.startsWith("!")) raw = raw.slice(1);
  if (!/^\d+$/.test(raw)) {
    throw new DomainError("VALIDATION", "GitLab issue id must be a positive project issue number (iid).");
  }
  const numeric = Number(raw);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) {
    throw new DomainError("VALIDATION", "GitLab issue id must be a positive project issue number (iid).");
  }
  return String(numeric);
}

function parseRawLabels(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DomainError("PARSE_FAILED", "GitLab issue payload has an invalid labels field.");
  const labels: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string") labels.push(entry);
    else if (isRecord(entry) && typeof entry.name === "string") labels.push(entry.name);
    else throw new DomainError("PARSE_FAILED", "GitLab issue payload has an invalid label entry.");
  }
  return normalizeLabels(labels);
}

function buildIssueUrl(projectWebUrl: string | null, iid: string): string | null {
  if (projectWebUrl === null) return null;
  return sanitizeHttpUrl(`${projectWebUrl.replace(/\/+$/g, "")}/-/issues/${iid}`);
}

function parseRawIssue(value: unknown, projectWebUrl: string | null): RawIssue {
  if (!isRecord(value)) throw new DomainError("PARSE_FAILED", "GitLab issue payload is not an object.");
  const iid = parsePositiveIdString(value.iid);
  if (iid === null) throw new DomainError("PARSE_FAILED", "GitLab issue payload is missing a valid iid.");
  if (typeof value.title !== "string") throw new DomainError("PARSE_FAILED", "GitLab issue payload is missing a title.");
  let description: string;
  if (value.description === undefined || value.description === null) description = "";
  else if (typeof value.description === "string") description = value.description;
  else throw new DomainError("PARSE_FAILED", "GitLab issue payload has an invalid description.");
  let state: IssueState;
  if (value.state === "opened" || value.state === "open") state = "open";
  else if (value.state === "closed") state = "closed";
  else throw new DomainError("PARSE_FAILED", "GitLab issue payload has an invalid state.");
  const labels = parseRawLabels(value.labels);
  const createdAt = stringOrNull(value.created_at);
  const updatedAt = stringOrNull(value.updated_at);
  const url = sanitizeHttpUrl(value.web_url) ?? buildIssueUrl(projectWebUrl, iid);
  return { iid, title: value.title, description, state, labels, createdAt, updatedAt, url };
}

interface RawNote {
  id: string;
  author: string;
  body: string;
  createdAt: string | null;
  updatedAt: string | null;
}

function parseRawNote(value: unknown): RawNote {
  if (!isRecord(value)) throw new DomainError("PARSE_FAILED", "GitLab note payload is not an object.");
  const id = parsePositiveIdString(value.id);
  if (id === null) throw new DomainError("PARSE_FAILED", "GitLab note payload is missing a valid id.");
  if (typeof value.body !== "string") throw new DomainError("PARSE_FAILED", "GitLab note payload has an invalid body.");
  let author = "unknown";
  if (isRecord(value.author)) {
    if (typeof value.author.username === "string" && value.author.username.length > 0) author = value.author.username;
    else if (typeof value.author.name === "string" && value.author.name.length > 0) author = value.author.name;
  }
  return {
    id,
    author,
    body: value.body,
    createdAt: stringOrNull(value.created_at),
    updatedAt: stringOrNull(value.updated_at)
  };
}

type LinkRelationType = "related" | "blocks" | "blocked_by";

interface ParsedLink {
  linkId: string | null;
  relationType: LinkRelationType | null;
  targetId: string;
  targetTitle: string | undefined;
}

function invertLinkType(linkType: string): string {
  if (linkType === "blocks") return "is_blocked_by";
  if (linkType === "is_blocked_by") return "blocks";
  return linkType;
}

function mapLinkType(linkType: string): LinkRelationType | null {
  if (linkType === "relates_to") return "related";
  if (linkType === "blocks") return "blocks";
  if (linkType === "is_blocked_by") return "blocked_by";
  return null;
}

function linkedIssueRef(value: unknown): { id: string; title: string | undefined } | null {
  if (!isRecord(value)) return null;
  const id = parsePositiveIdString(value.iid) ?? parsePositiveIdString(value.id);
  if (id === null) return null;
  const title = typeof value.title === "string" ? value.title : undefined;
  return { id, title };
}

function parseRawLinks(value: unknown, currentIid: string): ParsedLink[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DomainError("PARSE_FAILED", "GitLab issue links payload is not an array.");
  const links: ParsedLink[] = [];
  for (const item of value) {
    if (!isRecord(item)) throw new DomainError("PARSE_FAILED", "GitLab issue link payload is not an object.");
    const linkId = parsePositiveIdString(item.issue_link_id) ?? parsePositiveIdString(item.id);
    let linkType = typeof item.link_type === "string" ? item.link_type : "";
    const source = linkedIssueRef(item.source_issue);
    const target = linkedIssueRef(item.target_issue);
    let other: { id: string; title: string | undefined } | null = null;
    if (source !== null && target !== null) {
      if (source.id === currentIid) {
        other = target;
      } else if (target.id === currentIid) {
        other = source;
        linkType = invertLinkType(linkType);
      } else {
        other = target;
      }
    } else {
      other = linkedIssueRef(item.issue) ?? target ?? source;
    }
    if (other === null) continue;
    links.push({
      linkId,
      relationType: mapLinkType(linkType),
      targetId: other.id,
      targetTitle: other.title
    });
  }
  return links;
}

export interface GitLabProjectRef {
  id: number;
  pathWithNamespace: string;
  webUrl: string | null;
  defaultBranch: string | null;
  archived: boolean;
  accessLevel: number | null;
}

function extractAccessLevel(value: unknown): number | null {
  if (!isRecord(value)) return null;
  const levels: number[] = [];
  for (const key of ["project_access", "group_access"]) {
    const entry = value[key];
    if (isRecord(entry) && typeof entry.access_level === "number" && Number.isFinite(entry.access_level)) {
      levels.push(entry.access_level);
    }
  }
  return levels.length > 0 ? Math.max(...levels) : null;
}

function parseProjectPayload(value: unknown): GitLabProjectRef {
  if (!isRecord(value)) throw new DomainError("PARSE_FAILED", "GitLab project payload is not an object.");
  let id: number | null = null;
  if (typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id > 0) id = value.id;
  else {
    const parsed = parsePositiveIdString(value.id);
    if (parsed !== null) id = Number(parsed);
  }
  if (id === null) throw new DomainError("PARSE_FAILED", "GitLab project payload is missing a valid id.");
  if (typeof value.path_with_namespace !== "string" || value.path_with_namespace.trim().length === 0) {
    throw new DomainError("PARSE_FAILED", "GitLab project payload is missing path_with_namespace.");
  }
  return {
    id,
    pathWithNamespace: value.path_with_namespace.trim(),
    webUrl: sanitizeHttpUrl(value.web_url),
    defaultBranch: stringOrNull(value.default_branch),
    archived: value.archived === true,
    accessLevel: extractAccessLevel(value.permissions)
  };
}

function parseTokenScopes(value: unknown): string[] | null {
  if (!isRecord(value) || !Array.isArray(value.scopes)) return null;
  return value.scopes.filter((entry): entry is string => typeof entry === "string");
}

// ---------------------------------------------------------------------------
// Tracker

export interface GitLabTrackerOptions {
  /** Working directory used for git remote discovery and workspace context. */
  cwd?: string;
  /** Injectable process runner; tests must supply a fake runner. */
  runner?: CommandRunner;
  /** Alias for `runner` to match callers that prefer an explicit name. */
  commandRunner?: CommandRunner;
  /** Override the glab executable (defaults to GLAB_BIN/GLAB_PATH or "glab"). */
  glabCommand?: string;
  /** Self-hosted GitLab base URL, for example https://gitlab.example.com. */
  baseUrl?: string | null;
  /** Explicit numeric project id or group/project path. */
  project?: string | null;
  /** GitLab API per_page (1..100). Defaults to 100. */
  pageSize?: number;
  /** Hard stop for runaway pagination (default 50 pages). */
  maxPages?: number;
  /** Per-command timeout in milliseconds (default 15000). */
  timeoutMs?: number;
}

export interface GitLabCapabilities {
  installed: boolean;
  authenticated: boolean;
  projectResolved: boolean;
  read: boolean;
  write: boolean;
  comments: boolean;
  relations: boolean;
  reason?: string;
  errorCode?: ErrorCode;
  glabVersion: string | null;
  username: string | null;
  project: GitLabProjectRef | null;
  baseUrl: string | null;
  host: string | null;
  checkedAt: string;
}

export type GitLabIssueLinkType = "relates_to" | "blocks" | "is_blocked_by";

function makeCapabilities(overrides: Partial<GitLabCapabilities>): GitLabCapabilities {
  return {
    installed: false,
    authenticated: false,
    projectResolved: false,
    read: false,
    write: false,
    comments: false,
    relations: false,
    glabVersion: null,
    username: null,
    project: null,
    baseUrl: null,
    host: null,
    checkedAt: new Date().toISOString(),
    ...overrides
  };
}

function validateTitle(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DomainError("VALIDATION", "Issue title must be a non-empty string.");
  }
  return value.trim();
}

function validateLabelInput(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) throw new DomainError("VALIDATION", `${field} must be an array of strings.`);
  const labels: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new DomainError("VALIDATION", `${field} must contain non-empty strings.`);
    }
    labels.push(entry.trim());
  }
  return normalizeLabels(labels);
}

function validateAcceptanceItems(value: unknown): string[] {
  if (!Array.isArray(value)) throw new DomainError("VALIDATION", "acceptance must be an array of strings.");
  return value.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new DomainError("VALIDATION", `acceptance[${index}] must be a non-empty string.`);
    }
    const trimmed = entry.trim();
    if (/[\r\n]/.test(trimmed)) throw new DomainError("VALIDATION", "Acceptance items must be single-line strings.");
    return trimmed;
  });
}

function validateLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new DomainError("VALIDATION", "limit must be a positive integer.");
  }
  return value;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function normalizeIssueIdList(ids: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) unique.add(normalizeIssueIid(id));
  return [...unique].sort(compareNumericIds);
}

export class GitLabTracker implements TrackerBackend {
  readonly id: BackendId = "gitlab";
  private readonly runner: CommandRunner;
  private readonly cwd: string;
  private readonly glabCommand: string;
  private readonly baseUrlInfo: BaseUrlInfo | null;
  private readonly projectOption: string | null;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private readonly timeoutMs: number;
  private cachedCapabilities: GitLabCapabilities | null = null;

  constructor(options: GitLabTrackerOptions = {}) {
    this.runner = options.runner ?? options.commandRunner ?? createProcessCommandRunner();
    this.cwd = options.cwd ?? process.cwd();
    const envCommand = options.glabCommand ?? process.env.GLAB_BIN ?? process.env.GLAB_PATH;
    const trimmedCommand = typeof envCommand === "string" ? envCommand.trim() : "";
    this.glabCommand = trimmedCommand.length > 0 ? trimmedCommand : "glab";
    this.baseUrlInfo = options.baseUrl !== undefined && options.baseUrl !== null && options.baseUrl.trim().length > 0
      ? normalizeGitLabBaseUrl(options.baseUrl)
      : null;
    this.projectOption = options.project !== undefined && options.project !== null && options.project.trim().length > 0
      ? normalizeProjectSpecifier(options.project)
      : null;
    const pageSize = options.pageSize ?? 100;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new DomainError("VALIDATION", "pageSize must be an integer between 1 and 100.");
    }
    this.pageSize = pageSize;
    const maxPages = options.maxPages ?? 50;
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 500) {
      throw new DomainError("VALIDATION", "maxPages must be an integer between 1 and 500.");
    }
    this.maxPages = maxPages;
    const timeoutMs = options.timeoutMs ?? 15000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100) {
      throw new DomainError("VALIDATION", "timeoutMs must be an integer of at least 100ms.");
    }
    this.timeoutMs = timeoutMs;
  }

  clearCapabilitiesCache(): void {
    this.cachedCapabilities = null;
  }

  private hostEnv(): Record<string, string> | undefined {
    return this.baseUrlInfo === null ? undefined : { GITLAB_HOST: this.baseUrlInfo.host };
  }

  private async execute(request: CommandRequest): Promise<CommandResult> {
    try {
      const result = await this.runner.run(request);
      return {
        exitCode: typeof result.exitCode === "number" ? result.exitCode : 1,
        stdout: typeof result.stdout === "string" ? result.stdout : "",
        stderr: typeof result.stderr === "string" ? result.stderr : "",
        ...(result.timedOut === true ? { timedOut: true } : {}),
        ...(result.cancelled === true ? { cancelled: true } : {}),
        ...(result.spawnErrorCode !== undefined ? { spawnErrorCode: result.spawnErrorCode } : {})
      };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      const record: Record<string, unknown> = isRecord(error) ? error : {};
      const code = typeof record.code === "string" ? record.code : undefined;
      const name = typeof record.name === "string" ? record.name : undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (name === "AbortError" || code === "ABORT_ERR") {
        return { exitCode: -1, stdout: "", stderr: message, cancelled: true };
      }
      if (code === "ETIMEDOUT") {
        return { exitCode: -1, stdout: "", stderr: message, timedOut: true };
      }
      return { exitCode: 127, stdout: "", stderr: message, spawnErrorCode: code ?? "RUNNER_ERROR" };
    }
  }

  private errorFromResult(result: CommandResult, context: string): DomainError {
    return classifyGlabError({
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      ...(result.timedOut === true ? { timedOut: true } : {}),
      ...(result.cancelled === true ? { cancelled: true } : {}),
      ...(result.spawnErrorCode !== undefined ? { spawnErrorCode: result.spawnErrorCode } : {}),
      context
    });
  }

  private async runApi<T>(
    method: string,
    endpoint: string,
    options: { body?: unknown; allowEmpty?: boolean } = {}
  ): Promise<T> {
    const args = ["api", endpoint];
    if (method !== "GET") args.push("--method", method);
    if (this.baseUrlInfo !== null) args.push("--hostname", this.baseUrlInfo.host);
    const hasBody = options.body !== undefined;
    if (hasBody) args.push("--header", "Content-Type: application/json", "--input", "-");
    const env = this.hostEnv();
    const request: CommandRequest = {
      command: this.glabCommand,
      args,
      ...(this.cwd.length > 0 ? { cwd: this.cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      ...(hasBody ? { stdin: JSON.stringify(options.body) } : {}),
      timeoutMs: this.timeoutMs
    };
    const result = await this.execute(request);
    const safeEndpoint = endpoint.split("?")[0] ?? endpoint;
    const context = `${method} ${safeEndpoint}`;
    if (result.timedOut === true || result.cancelled === true || result.exitCode !== 0 || result.spawnErrorCode !== undefined) {
      throw this.errorFromResult(result, context);
    }
    const text = result.stdout.trim();
    if (text.length === 0) {
      if (options.allowEmpty === true) return undefined as T;
      throw new DomainError("PARSE_FAILED", `GitLab API returned an empty response for ${context}.`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new DomainError("PARSE_FAILED", `GitLab API returned invalid JSON for ${context}.`);
    }
  }

  private async fetchPaginated<T>(
    endpointBase: string,
    params: Record<string, string>,
    parseItem: (item: unknown) => T
  ): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= this.maxPages; page += 1) {
      const query = new URLSearchParams({ ...params, per_page: String(this.pageSize), page: String(page) });
      const payload = await this.runApi<unknown>("GET", `${endpointBase}?${query.toString()}`);
      if (!Array.isArray(payload)) {
        throw new DomainError("PARSE_FAILED", `GitLab API returned a non-array payload for ${endpointBase}.`);
      }
      for (const entry of payload) items.push(parseItem(entry));
      if (payload.length < this.pageSize) return items;
      if (page === this.maxPages) {
        throw new DomainError("SIZE_LIMIT", `GitLab pagination exceeded the configured maximum of ${this.maxPages} pages.`);
      }
    }
    return items;
  }

  private failedCapabilities(baseUrlInfo: BaseUrlInfo | null, overrides: Partial<GitLabCapabilities>): GitLabCapabilities {
    return makeCapabilities({
      baseUrl: baseUrlInfo?.baseUrl ?? null,
      host: baseUrlInfo?.host ?? null,
      ...overrides
    });
  }

  private async resolveProjectSpecifier(): Promise<string> {
    if (this.projectOption !== null) return this.projectOption;
    const gitResult = await this.execute({
      command: "git",
      args: ["remote", "get-url", "origin"],
      ...(this.cwd.length > 0 ? { cwd: this.cwd } : {})
    });
    if (gitResult.exitCode === 0 && gitResult.timedOut !== true && gitResult.spawnErrorCode === undefined) {
      const firstLine = gitResult.stdout.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
      if (firstLine !== undefined) {
        const parsed = parseGitRemote(firstLine, this.baseUrlInfo?.baseUrl ?? null);
        if (parsed.platform === "gitlab" && parsed.projectPath !== null) return parsed.projectPath;
        if (parsed.platform === "github" || parsed.platform === "bitbucket") {
          throw new DomainError("NOT_BOUND", `Workspace origin is a ${parsed.platform} remote, not GitLab.`);
        }
        if (parsed.platform === "other" && parsed.host !== null && this.baseUrlInfo !== null) {
          throw new DomainError("NOT_BOUND", "Workspace origin host does not match the configured GitLab baseUrl.");
        }
      }
    }
    // Fall back to glab's own repository resolution only when no explicit remote is available
    // or the remote is a local/unknown self-hosted path.
    const env = this.hostEnv();
    const viewResult = await this.execute({
      command: this.glabCommand,
      args: ["repo", "view", "--output", "json"],
      ...(this.cwd.length > 0 ? { cwd: this.cwd } : {}),
      ...(env !== undefined ? { env } : {}),
      timeoutMs: this.timeoutMs
    });
    if (viewResult.exitCode === 0 && viewResult.timedOut !== true && viewResult.spawnErrorCode === undefined) {
      try {
        const payload: unknown = JSON.parse(viewResult.stdout);
        if (isRecord(payload)) {
          if (typeof payload.path_with_namespace === "string" && payload.path_with_namespace.trim().length > 0) {
            return normalizeProjectSpecifier(payload.path_with_namespace);
          }
          const id = parsePositiveIdString(payload.id);
          if (id !== null) return id;
        }
      } catch {
        // Fall through to the clear NOT_BOUND error below.
      }
    }
    throw new DomainError(
      "NOT_BOUND",
      "No GitLab project could be resolved. Configure baseUrl/project or check out a GitLab repository remote."
    );
  }

  async detectCapabilities(options: { refresh?: boolean } = {}): Promise<GitLabCapabilities> {
    if (options.refresh !== true && this.cachedCapabilities !== null) return this.cachedCapabilities;
    const caps = await this.runDetection();
    if (caps.installed && caps.authenticated && caps.projectResolved) this.cachedCapabilities = caps;
    else this.cachedCapabilities = null;
    return caps;
  }

  /** Alias for `detectCapabilities` for integration callers that probe trackers uniformly. */
  async detect(options: { refresh?: boolean } = {}): Promise<GitLabCapabilities> {
    return this.detectCapabilities(options);
  }

  private async runDetection(): Promise<GitLabCapabilities> {
    const env = this.hostEnv();
    let versionResult: CommandResult;
    try {
      versionResult = await this.execute({
        command: this.glabCommand,
        args: ["--version"],
        ...(this.cwd.length > 0 ? { cwd: this.cwd } : {}),
        ...(env !== undefined ? { env } : {}),
        timeoutMs: this.timeoutMs
      });
    } catch (error) {
      return this.failedCapabilities(this.baseUrlInfo, {
        reason: `glab CLI detection failed: ${safeErrorMessage(error)}`,
        errorCode: error instanceof DomainError ? error.code : "UNKNOWN"
      });
    }
    if (versionResult.spawnErrorCode !== undefined || versionResult.exitCode !== 0 || versionResult.timedOut === true) {
      if (
        versionResult.spawnErrorCode === "ENOENT" ||
        /not found|command not found|is not recognized/i.test(`${versionResult.stderr}\n${versionResult.stdout}`)
      ) {
        return this.failedCapabilities(this.baseUrlInfo, {
          reason: "glab CLI is not installed or not on PATH.",
          errorCode: "UNKNOWN"
        });
      }
      const error = this.errorFromResult(versionResult, "glab --version");
      return this.failedCapabilities(this.baseUrlInfo, { reason: error.message, errorCode: error.code });
    }
    const versionOutput = `${versionResult.stdout}\n${versionResult.stderr}`;
    const versionMatch = /\bglab\s+(?:version\s+)?v?([0-9][0-9A-Za-z.+-]*)/i.exec(versionOutput);
    const glabVersion = versionMatch?.[1] ?? null;

    // Auth status is informative; the API /user call below is authoritative because
    // `glab auth status` without --hostname checks every configured host.
    let authFailure: DomainError | null = null;
    try {
      const authResult = await this.execute({
        command: this.glabCommand,
        args: ["auth", "status", ...(this.baseUrlInfo !== null ? ["--hostname", this.baseUrlInfo.host] : [])],
        ...(this.cwd.length > 0 ? { cwd: this.cwd } : {}),
        ...(env !== undefined ? { env } : {}),
        timeoutMs: this.timeoutMs
      });
      const authOutput = `${authResult.stdout}\n${authResult.stderr}`;
      if (
        authResult.timedOut === true ||
        authResult.cancelled === true ||
        authResult.exitCode !== 0 ||
        authResult.spawnErrorCode !== undefined ||
        /not logged in|no token found|not authenticated/i.test(authOutput)
      ) {
        authFailure = this.errorFromResult(authResult, "authentication check");
      }
    } catch (error) {
      authFailure = error instanceof DomainError ? error : new DomainError("UNKNOWN", safeErrorMessage(error));
    }

    let username: string;
    try {
      const userPayload = await this.runApi<unknown>("GET", "user");
      if (!isRecord(userPayload) || typeof userPayload.username !== "string" || userPayload.username.length === 0) {
        throw new DomainError("PARSE_FAILED", "GitLab user payload is missing username.");
      }
      username = userPayload.username.slice(0, 200);
    } catch (error) {
      const domainError = error instanceof DomainError ? error : new DomainError("UNKNOWN", safeErrorMessage(error));
      const authCode = authFailure?.code === "AUTH_REQUIRED" ? authFailure : domainError;
      return this.failedCapabilities(this.baseUrlInfo, {
        installed: true,
        glabVersion,
        authenticated: false,
        reason: authCode.message,
        errorCode: authCode.code
      });
    }

    let specifier: string;
    try {
      specifier = await this.resolveProjectSpecifier();
    } catch (error) {
      const domainError = error instanceof DomainError ? error : new DomainError("NOT_BOUND", safeErrorMessage(error));
      return this.failedCapabilities(this.baseUrlInfo, {
        installed: true,
        glabVersion,
        authenticated: true,
        username,
        reason: domainError.message,
        errorCode: domainError.code
      });
    }

    let project: GitLabProjectRef;
    try {
      const projectPayload = await this.runApi<unknown>("GET", `projects/${encodeURIComponent(specifier)}`);
      project = parseProjectPayload(projectPayload);
    } catch (error) {
      const domainError = error instanceof DomainError ? error : new DomainError("UNKNOWN", safeErrorMessage(error));
      return this.failedCapabilities(this.baseUrlInfo, {
        installed: true,
        glabVersion,
        authenticated: true,
        username,
        reason: domainError.message,
        errorCode: domainError.code
      });
    }

    let scopes: string[] | null = null;
    try {
      const tokenPayload = await this.runApi<unknown>("GET", "personal_access_tokens/self");
      scopes = parseTokenScopes(tokenPayload);
    } catch {
      // Fine-grained/OAuth tokens and older GitLab versions may not expose this endpoint.
      scopes = null;
    }

    let scopeAllowsRead = true;
    let scopeAllowsWrite = true;
    let scopeReason: { code: ErrorCode; message: string } | null = null;
    if (scopes !== null) {
      const normalized = scopes.map((scope) => scope.toLowerCase());
      const hasApi = normalized.includes("api");
      const hasRead = hasApi || normalized.includes("read_api");
      scopeAllowsRead = hasRead;
      scopeAllowsWrite = hasApi;
      if (!hasRead) {
        scopeReason = {
          code: "FORBIDDEN",
          message: "GitLab token lacks the read_api or api scope."
        };
      } else if (!hasApi) {
        scopeReason = {
          code: "READ_ONLY",
          message: "GitLab token scope is read-only (read_api); write operations are disabled."
        };
      }
    }

    let projectAllowsWrite = false;
    let projectReason: { code: ErrorCode; message: string } | null = null;
    if (project.archived) {
      projectReason = { code: "READ_ONLY", message: "GitLab project is archived and read-only." };
    } else if (project.accessLevel === null) {
      projectReason = {
        code: "FORBIDDEN",
        message: "GitLab project permissions could not be verified; write operations are disabled."
      };
    } else if (project.accessLevel < 20) {
      projectReason = {
        code: "FORBIDDEN",
        message: `GitLab project access level (${project.accessLevel}) does not allow issue writes.`
      };
    } else {
      projectAllowsWrite = true;
    }

    const read = scopeAllowsRead;
    const write = read && scopeAllowsWrite && projectAllowsWrite;
    let reason: string | undefined;
    let errorCode: ErrorCode | undefined;
    if (!read) {
      reason = scopeReason?.message ?? "GitLab token cannot read this project.";
      errorCode = scopeReason?.code ?? "FORBIDDEN";
    } else if (!write) {
      const disabled = scopeReason ?? projectReason;
      reason = disabled?.message ?? "GitLab backend is read-only.";
      errorCode = disabled?.code ?? "READ_ONLY";
    }

    let host: string | null = this.baseUrlInfo?.host ?? null;
    if (host === null && project.webUrl !== null) {
      try {
        host = new URL(project.webUrl).host;
      } catch {
        host = null;
      }
    }

    return makeCapabilities({
      installed: true,
      authenticated: true,
      projectResolved: true,
      read,
      write,
      comments: read,
      relations: read,
      ...(reason !== undefined ? { reason } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      glabVersion,
      username,
      project,
      baseUrl: this.baseUrlInfo?.baseUrl ?? null,
      host
    });
  }

  private async requireReadable(): Promise<{ capabilities: GitLabCapabilities; project: GitLabProjectRef }> {
    const capabilities = await this.detectCapabilities();
    if (!capabilities.installed) {
      throw new DomainError(capabilities.errorCode ?? "UNKNOWN", capabilities.reason ?? "glab CLI is not installed.");
    }
    if (!capabilities.authenticated) {
      throw new DomainError(capabilities.errorCode ?? "AUTH_REQUIRED", capabilities.reason ?? "GitLab authentication required.");
    }
    if (!capabilities.projectResolved || capabilities.project === null) {
      throw new DomainError(capabilities.errorCode ?? "NOT_BOUND", capabilities.reason ?? "GitLab project is not resolved.");
    }
    if (!capabilities.read) {
      throw new DomainError(capabilities.errorCode ?? "FORBIDDEN", capabilities.reason ?? "GitLab project is not readable.");
    }
    return { capabilities, project: capabilities.project };
  }

  private async requireWritable(): Promise<{ capabilities: GitLabCapabilities; project: GitLabProjectRef }> {
    const context = await this.requireReadable();
    if (!context.capabilities.write) {
      throw new DomainError(
        context.capabilities.errorCode ?? "READ_ONLY",
        context.capabilities.reason ?? "GitLab backend is read-only."
      );
    }
    return context;
  }

  private writeFailure(error: unknown): WriteDisposition {
    if (error instanceof DomainError) {
      const suffix = error.code === "PARSE_FAILED" ? " The write may have been applied; refresh before retrying." : "";
      return { ok: false, error: { code: error.code, message: `${error.message}${suffix}` } };
    }
    return {
      ok: false,
      error: { code: "UNKNOWN", message: `GitLab write failed: ${safeErrorMessage(error)}` }
    };
  }

  async snapshot(options: { includeClosed?: boolean; limit?: number } = {}): Promise<TrackerSnapshot> {
    const limit = options.limit !== undefined ? validateLimit(options.limit) : undefined;
    const warnings: string[] = [];
    let degraded = false;
    let workspace: WorkspaceContext | null = null;
    try {
      workspace = await resolveWorkspaceContext(this.cwd);
    } catch {
      workspace = null;
    }
    const caps = await this.detectCapabilities({ refresh: true });
    const capabilities: TrackerSnapshot["capabilities"] = {
      read: caps.read,
      write: caps.write,
      comments: caps.comments,
      relations: caps.relations,
      ...(caps.reason !== undefined ? { reason: caps.reason } : {})
    };
    const base = {
      backend: this.id,
      workspace,
      generatedAt: new Date().toISOString(),
      maps: [] as MapSummary[],
      issues: [] as IssueSummary[],
      labels: [] as string[],
      capabilities,
      degraded: false,
      warnings,
      dataBoundary: DATA_BOUNDARY
    };
    if (!caps.read) {
      degraded = true;
      warnings.push(caps.reason ?? "GitLab backend is not readable.");
      return { ...base, degraded, warnings };
    }
    let issues: IssueSummary[] = [];
    try {
      issues = await this.listIssues({
        state: options.includeClosed === true ? "all" : "open",
        ...(limit !== undefined ? { limit } : {})
      });
    } catch (error) {
      degraded = true;
      warnings.push(`Could not list GitLab issues: ${safeErrorMessage(error)}`);
    }
    let labels: string[] = [];
    try {
      labels = await this.listLabels();
    } catch (error) {
      degraded = true;
      warnings.push(`Could not list GitLab labels: ${safeErrorMessage(error)}`);
      labels = normalizeLabels(issues.flatMap((issue) => issue.labels));
    }
    const maps: MapSummary[] = issues
      .filter((issue): issue is IssueSummary & { kind: "map" | "explore-map" | "implement-map" } => issue.kind !== "issue")
      .map((issue) => ({
        id: issue.id,
        title: issue.title,
        kind: issue.kind,
        path: null,
        issueIds: [issue.id],
        dataTrust: "external-untrusted" as const
      }))
      .sort((a, b) => compareNumericIds(a.id, b.id));
    return { ...base, maps, issues, labels, degraded, warnings };
  }

  async listLabels(): Promise<string[]> {
    const { project } = await this.requireReadable();
    const names = await this.fetchPaginated<string>(`projects/${project.id}/labels`, {}, (entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string" || entry.name.trim().length === 0) {
        throw new DomainError("PARSE_FAILED", "GitLab label payload is missing a valid name.");
      }
      return entry.name.trim();
    });
    return normalizeLabels(names);
  }

  async listIssues(filter: IssueListFilter = {}): Promise<IssueSummary[]> {
    if (filter.state !== undefined && filter.state !== "open" && filter.state !== "closed" && filter.state !== "all") {
      throw new DomainError("VALIDATION", "Invalid issue state filter.");
    }
    if (
      filter.status !== undefined &&
      filter.status !== "ready" &&
      filter.status !== "in_progress" &&
      filter.status !== "blocked" &&
      filter.status !== "closed" &&
      filter.status !== "unknown" &&
      filter.status !== "all"
    ) {
      throw new DomainError("VALIDATION", "Invalid issue status filter.");
    }
    if (
      filter.kind !== undefined &&
      filter.kind !== "map" &&
      filter.kind !== "issue" &&
      filter.kind !== "explore-map" &&
      filter.kind !== "implement-map" &&
      filter.kind !== "all"
    ) {
      throw new DomainError("VALIDATION", "Invalid issue kind filter.");
    }
    if (filter.label !== undefined && (typeof filter.label !== "string" || filter.label.trim().length === 0)) {
      throw new DomainError("VALIDATION", "label filter must be a non-empty string.");
    }
    if (filter.search !== undefined && typeof filter.search !== "string") {
      throw new DomainError("VALIDATION", "search filter must be a string.");
    }
    const limit = filter.limit !== undefined ? validateLimit(filter.limit) : undefined;
    const { project } = await this.requireReadable();

    const params: Record<string, string> = { order_by: "updated_at", sort: "desc" };
    if (filter.state === "open") params.state = "opened";
    else if (filter.state === "closed") params.state = "closed";
    else params.state = "all";
    if (filter.label !== undefined) params.labels = filter.label.trim();
    if (filter.search !== undefined && filter.search.trim().length > 0) params.search = filter.search.trim();

    const rawIssues = await this.fetchPaginated<RawIssue>(`projects/${project.id}/issues`, params, (entry) =>
      parseRawIssue(entry, project.webUrl)
    );
    let summaries = rawIssues.map((raw) => this.summaryFromRaw(raw, [], raw.labels));
    if (filter.state === "open" || filter.state === "closed") {
      summaries = summaries.filter((issue) => issue.state === filter.state);
    }
    if (filter.status !== undefined && filter.status !== "all") {
      summaries = summaries.filter((issue) => issue.status === filter.status);
    }
    if (filter.kind !== undefined && filter.kind !== "all") {
      summaries = summaries.filter((issue) => issue.kind === filter.kind);
    }
    if (filter.label !== undefined) {
      const wanted = filter.label.trim();
      summaries = summaries.filter((issue) => issue.labels.includes(wanted));
    }
    summaries.sort((a, b) => {
      const byUpdated = compareTimestamps(a.updatedAt, b.updatedAt, "desc");
      if (byUpdated !== 0) return byUpdated;
      return compareNumericIdsDesc(a.id, b.id);
    });
    return limit !== undefined ? summaries.slice(0, limit) : summaries;
  }

  private summaryFromRaw(raw: RawIssue, blockedBy: readonly string[], labels: readonly string[]): IssueSummary {
    const status = inferIssueStatus(raw.state, labels, blockedBy);
    return {
      id: raw.iid,
      title: raw.title,
      summary: summarizeDescription(raw.description),
      kind: inferIssueKind(labels),
      state: raw.state,
      status,
      labels: [...labels],
      parentId: null,
      blockedBy: [...blockedBy],
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      url: raw.url,
      path: null,
      dataTrust: "external-untrusted"
    };
  }

  private async fetchComments(project: GitLabProjectRef, iid: string): Promise<IssueComment[]> {
    const rawNotes = await this.fetchPaginated<RawNote | null>(
      `projects/${project.id}/issues/${iid}/notes`,
      { sort: "asc", order_by: "created_at" },
      (entry) => {
        if (!isRecord(entry)) throw new DomainError("PARSE_FAILED", "GitLab note payload is not an object.");
        if (entry.system === true) return null;
        return parseRawNote(entry);
      }
    );
    const notes = rawNotes.filter((note): note is RawNote => note !== null);
    notes.sort((a, b) => {
      const byCreated = compareTimestamps(a.createdAt, b.createdAt, "asc");
      if (byCreated !== 0) return byCreated;
      return compareNumericIds(a.id, b.id);
    });
    return notes.map((note) => ({
      id: note.id,
      author: note.author,
      body: note.body,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      dataTrust: "external-untrusted"
    }));
  }

  private async fetchLinksBestEffort(project: GitLabProjectRef, iid: string): Promise<ParsedLink[]> {
    try {
      const payload = await this.runApi<unknown>("GET", `projects/${project.id}/issues/${iid}/links`);
      return parseRawLinks(payload, iid);
    } catch (error) {
      if (error instanceof DomainError && (error.code === "NOT_FOUND" || error.code === "FORBIDDEN" || error.code === "UNSUPPORTED")) {
        return [];
      }
      throw error;
    }
  }

  /**
   * Reads details, comments and links. GitLab REST issue links expose related/blocks/blocked_by;
   * parent/child work-item hierarchy is not available there, so parentId stays null and relations
   * are limited to links. If the links endpoint is unavailable (404/403), relations/blockedBy
   * degrade to [] while the issue still loads.
   */
  async getIssue(id: string): Promise<IssueDetail> {
    const iid = normalizeIssueIid(id);
    const { project } = await this.requireReadable();
    const raw = parseRawIssue(
      await this.runApi<unknown>("GET", `projects/${project.id}/issues/${iid}`),
      project.webUrl
    );
    const [comments, links] = await Promise.all([this.fetchComments(project, iid), this.fetchLinksBestEffort(project, iid)]);
    const relationTypeOrder: Record<IssueRelation["type"], number> = {
      parent: 0,
      child: 1,
      blocks: 2,
      blocked_by: 3,
      related: 4
    };
    const relationSeen = new Set<string>();
    const relations: IssueRelation[] = [];
    for (const link of links) {
      if (link.relationType === null) continue;
      const key = `${link.relationType}:${link.targetId}`;
      if (relationSeen.has(key)) continue;
      relationSeen.add(key);
      relations.push({
        type: link.relationType,
        id: link.targetId,
        ...(link.targetTitle !== undefined ? { title: link.targetTitle } : {})
      });
    }
    relations.sort((a, b) => {
      const byType = relationTypeOrder[a.type] - relationTypeOrder[b.type];
      if (byType !== 0) return byType;
      return compareNumericIds(a.id, b.id);
    });
    const blockedBy = normalizeIssueIdList(links.filter((link) => link.relationType === "blocked_by").map((link) => link.targetId));
    const status = inferIssueStatus(raw.state, raw.labels, blockedBy);
    const summary = this.summaryFromRaw(raw, blockedBy, raw.labels);
    return {
      ...summary,
      status,
      description: raw.description,
      acceptance: extractAcceptance(raw.description),
      comments,
      relations,
      parentId: null,
      fingerprint: computeIssueFingerprint({
        id: raw.iid,
        title: raw.title,
        description: raw.description,
        state: raw.state,
        labels: raw.labels,
        updatedAt: raw.updatedAt
      }),
      rawPath: null,
      dataTrust: "external-untrusted"
    };
  }

  async listComments(id: string): Promise<IssueComment[]> {
    const iid = normalizeIssueIid(id);
    const { project } = await this.requireReadable();
    return this.fetchComments(project, iid);
  }

  async createIssue(input: IssueCreateInput): Promise<WriteDisposition> {
    try {
      const title = validateTitle(input.title);
      if (typeof input.description !== "string") {
        throw new DomainError("VALIDATION", "Issue description must be a string.");
      }
      const description = input.description;
      if (input.parentId !== undefined && input.parentId !== null) {
        return {
          ok: false,
          error: {
            code: "UNSUPPORTED",
            message: "GitLab REST issue creation does not support parentId. Create the issue first, then link it explicitly."
          }
        };
      }
      if (input.blockedBy !== undefined && input.blockedBy.length > 0) {
        return {
          ok: false,
          error: {
            code: "UNSUPPORTED",
            message: "GitLab REST issue creation does not accept blockedBy atomically. Create the issue, then use addIssueLink with is_blocked_by."
          }
        };
      }
      if (input.kind !== undefined && !["map", "issue", "explore-map", "implement-map"].includes(input.kind)) {
        throw new DomainError("VALIDATION", "Invalid issue kind.");
      }
      let labels = input.labels !== undefined ? validateLabelInput(input.labels, "labels") : [];
      const kindAsLabel = input.kind !== undefined ? kindLabel(input.kind) : null;
      if (kindAsLabel !== null && !labels.some((label) => label.toLowerCase() === kindAsLabel.toLowerCase())) {
        labels = normalizeLabels([...labels, kindAsLabel]);
      }
      const { project } = await this.requireWritable();
      const body: Record<string, unknown> = { title, description };
      if (labels.length > 0) body.labels = labels.join(",");
      const payload = await this.runApi<unknown>("POST", `projects/${project.id}/issues`, { body });
      const raw = parseRawIssue(payload, project.webUrl);
      return {
        ok: true,
        id: raw.iid,
        fingerprint: computeIssueFingerprint({
          id: raw.iid,
          title: raw.title,
          description: raw.description,
          state: raw.state,
          labels: raw.labels,
          updatedAt: raw.updatedAt
        })
      };
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  /**
   * Updates title/description/acceptance/labels/state/status. Status is stored as `status::*`
   * labels (closed maps to state_event=close); parentId/blockedBy are reported as UNSUPPORTED
   * instead of partially applying; use addIssueLink/removeIssueLink for issue links.
   */
  async updateIssue(input: IssueUpdateInput): Promise<WriteDisposition> {
    try {
      const iid = normalizeIssueIid(input.id);
      if (input.parentId !== undefined && input.parentId !== null) {
        return {
          ok: false,
          error: {
            code: "UNSUPPORTED",
            message: "GitLab REST issue updates do not support parentId (work-item hierarchy is not exposed by issue links)."
          }
        };
      }
      if (input.blockedBy !== undefined) {
        return {
          ok: false,
          error: {
            code: "UNSUPPORTED",
            message: "GitLab REST issue updates do not accept blockedBy atomically. Use addIssueLink/removeIssueLink for issue links."
          }
        };
      }
      if (input.title === undefined && input.description === undefined && input.acceptance === undefined && input.labels === undefined && input.status === undefined && input.state === undefined) {
        throw new DomainError("VALIDATION", "No issue update fields were provided.");
      }
      const title = input.title !== undefined ? validateTitle(input.title) : undefined;
      if (input.description !== undefined && typeof input.description !== "string") {
        throw new DomainError("VALIDATION", "Issue description must be a string.");
      }
      const acceptance = input.acceptance !== undefined ? validateAcceptanceItems(input.acceptance) : undefined;
      const labelsInput = input.labels !== undefined ? validateLabelInput(input.labels, "labels") : undefined;
      if (input.state !== undefined && input.state !== "open" && input.state !== "closed") {
        throw new DomainError("VALIDATION", "Invalid issue state.");
      }
      if (
        input.status !== undefined &&
        input.status !== "ready" &&
        input.status !== "in_progress" &&
        input.status !== "blocked" &&
        input.status !== "closed"
      ) {
        throw new DomainError("VALIDATION", "Invalid issue status update.");
      }
      if (input.status === "closed" && input.state === "open") {
        throw new DomainError("VALIDATION", "Conflicting update: status closed requires a closed state.");
      }
      if (input.state === "closed" && input.status !== undefined && input.status !== "closed") {
        throw new DomainError("VALIDATION", "Conflicting update: closing an issue requires status closed or omitting status.");
      }
      const expectedFingerprint = input.expectedFingerprint;
      if (expectedFingerprint !== undefined && (typeof expectedFingerprint !== "string" || expectedFingerprint.length === 0)) {
        throw new DomainError("VALIDATION", "expectedFingerprint must be a non-empty string.");
      }

      const { project } = await this.requireWritable();
      const current = parseRawIssue(
        await this.runApi<unknown>("GET", `projects/${project.id}/issues/${iid}`),
        project.webUrl
      );
      const currentFingerprint = computeIssueFingerprint({
        id: current.iid,
        title: current.title,
        description: current.description,
        state: current.state,
        labels: current.labels,
        updatedAt: current.updatedAt
      });
      if (expectedFingerprint !== undefined && expectedFingerprint !== currentFingerprint) {
        return {
          ok: false,
          error: {
            code: "CONFLICT",
            message: "GitLab issue changed since it was read (fingerprint mismatch). Refresh the issue and retry."
          }
        };
      }

      const nextTitle = title ?? current.title;
      let nextDescription = input.description !== undefined ? input.description : current.description;
      if (acceptance !== undefined) nextDescription = replaceAcceptanceSection(nextDescription, acceptance);
      let nextLabels = labelsInput !== undefined ? [...labelsInput] : [...current.labels];
      let desiredState: IssueState = input.state ?? current.state;
      if (input.status !== undefined) {
        if (input.status === "closed") desiredState = "closed";
        nextLabels = nextLabels.filter((label) => !isStatusLabel(label));
        const canonical = statusToLabel(input.status);
        if (canonical !== null && !nextLabels.some((label) => label.toLowerCase() === canonical.toLowerCase())) {
          nextLabels.push(canonical);
        }
        nextLabels = normalizeLabels(nextLabels);
      }

      const payload: Record<string, unknown> = {};
      if (nextTitle !== current.title) payload.title = nextTitle;
      if (nextDescription !== current.description) payload.description = nextDescription;
      if (!sameStringArray(nextLabels, current.labels)) payload.labels = nextLabels.join(",");
      if (desiredState !== current.state) payload.state_event = desiredState === "closed" ? "close" : "reopen";
      if (Object.keys(payload).length === 0) {
        return { ok: true, id: iid, fingerprint: currentFingerprint };
      }
      const updated = parseRawIssue(
        await this.runApi<unknown>("PUT", `projects/${project.id}/issues/${iid}`, { body: payload }),
        project.webUrl
      );
      return {
        ok: true,
        id: updated.iid,
        fingerprint: computeIssueFingerprint({
          id: updated.iid,
          title: updated.title,
          description: updated.description,
          state: updated.state,
          labels: updated.labels,
          updatedAt: updated.updatedAt
        })
      };
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  async addComment(input: CommentCreateInput): Promise<WriteDisposition> {
    try {
      const iid = normalizeIssueIid(input.issueId);
      if (typeof input.body !== "string" || input.body.trim().length === 0) {
        throw new DomainError("VALIDATION", "Comment body must not be empty.");
      }
      const { project } = await this.requireWritable();
      const payload = await this.runApi<unknown>("POST", `projects/${project.id}/issues/${iid}/notes`, {
        body: { body: input.body }
      });
      const note = parseRawNote(payload);
      return { ok: true, id: note.id };
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  /**
   * Available GitLab relation write. GitLab only supports same-project link targets
   * through this REST endpoint; cross-project targets need a separate project ref.
   */
  async addIssueLink(issueId: string, targetIssueId: string, linkType: GitLabIssueLinkType = "relates_to"): Promise<WriteDisposition> {
    try {
      const iid = normalizeIssueIid(issueId);
      const targetIid = normalizeIssueIid(targetIssueId);
      if (iid === targetIid) throw new DomainError("VALIDATION", "Cannot link an issue to itself.");
      if (linkType !== "relates_to" && linkType !== "blocks" && linkType !== "is_blocked_by") {
        throw new DomainError("VALIDATION", "Invalid GitLab issue link type.");
      }
      const { project } = await this.requireWritable();
      const payload = await this.runApi<unknown>("POST", `projects/${project.id}/issues/${iid}/links`, {
        body: {
          target_project_id: project.id,
          target_issue_iid: Number(targetIid),
          link_type: linkType
        }
      });
      let linkId: string | null = null;
      if (isRecord(payload)) {
        linkId = parsePositiveIdString(payload.issue_link_id) ?? parsePositiveIdString(payload.id);
      }
      return { ok: true, id: linkId ?? targetIid };
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  async removeIssueLink(issueId: string, linkId: string): Promise<WriteDisposition> {
    try {
      const iid = normalizeIssueIid(issueId);
      const normalizedLinkId = parsePositiveIdString(linkId);
      if (normalizedLinkId === null) throw new DomainError("VALIDATION", "GitLab issue link id must be a positive integer.");
      const { project } = await this.requireWritable();
      await this.runApi<unknown>("DELETE", `projects/${project.id}/issues/${iid}/links/${normalizedLinkId}`, {
        allowEmpty: true
      });
      return { ok: true, id: normalizedLinkId };
    } catch (error) {
      return this.writeFailure(error);
    }
  }
}

export function createGitLabTracker(options: GitLabTrackerOptions = {}): GitLabTracker {
  return new GitLabTracker(options);
}

export async function detectGitLabCapabilities(options: GitLabTrackerOptions = {}): Promise<GitLabCapabilities> {
  const tracker = new GitLabTracker(options);
  return tracker.detectCapabilities({ refresh: true });
}
