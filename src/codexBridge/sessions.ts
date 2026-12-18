import { open, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type SessionActivityStatus = "running" | "idle" | "unknown";

export interface SessionSummary {
  sessionId: string;
  filePath: string;
  cwd: string | null;
  createdAt: string | null;
  lastActivityAt: string | null;
  lastActivityType: string | null;
  status: SessionActivityStatus;
  originator: string | null;
  cliVersion: string | null;
  source: string | null;
  startedTurns: number;
  completedTurns: number;
  malformedLines: number;
  truncated: boolean;
  dataTrust: "local-session-metadata";
  fileModifiedAt: string | null;
}

export interface ParseSessionOptions {
  filePath?: string;
  maxBytes?: number;
  /** Set by callers that already truncated the buffer at a byte boundary. */
  truncated?: boolean;
}

export const DEFAULT_MAX_SESSION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 8;
const SESSION_ID_PATTERN =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const TURN_STARTED_EVENTS = new Set(["task_started"]);
const TURN_FINISHED_EVENTS = new Set([
  "task_complete",
  "turn_aborted",
  "turn_failed",
  "turn_cancelled",
  "turn_completed"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function toIsoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function newerIso(current: string | null, candidate: string | null): string | null {
  if (candidate === null) return current;
  if (current === null) return candidate;
  return Date.parse(candidate) >= Date.parse(current) ? candidate : current;
}

function sessionIdFromFilePath(filePath: string | undefined): string | null {
  if (filePath === undefined) return null;
  return SESSION_ID_PATTERN.exec(path.basename(filePath))?.[1] ?? null;
}

/**
 * Defensively parses one Codex session rollout JSONL document.
 * Unknown record shapes, invalid JSON, BOMs, CRLF and truncated tails are tolerated.
 */
export function parseSessionJsonl(
  text: string,
  options: ParseSessionOptions = {}
): SessionSummary {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = withoutBom.split(/\r?\n/);

  let sessionId: string | null = null;
  let cwd: string | null = null;
  let createdAt: string | null = null;
  let lastActivityAt: string | null = null;
  let lastActivityType: string | null = null;
  let status: SessionActivityStatus = "unknown";
  let originator: string | null = null;
  let cliVersion: string | null = null;
  let source: string | null = null;
  let startedTurns = 0;
  let completedTurns = 0;
  let malformedLines = 0;
  let truncated = options.truncated ?? false;

  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SESSION_FILE_BYTES;
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    truncated = true;
  }

  for (const [index, rawLine] of lines.entries()) {
    if (index === lines.length - 1 && truncated) {
      // The last line may have been cut in the middle by the caller-supplied size cap.
      break;
    }
    const line = rawLine.trim();
    if (line.length === 0) continue;

    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isRecord(record)) {
      malformedLines += 1;
      continue;
    }

    const recordTimestamp = toIsoOrNull(record.timestamp);
    const payload = isRecord(record.payload) ? record.payload : null;
    const recordType = nonEmptyString(record.type);

    if (recordTimestamp !== null) {
      if (lastActivityAt === null || Date.parse(recordTimestamp) >= Date.parse(lastActivityAt)) {
        lastActivityAt = recordTimestamp;
        lastActivityType =
          nonEmptyString(payload?.type) ?? recordType ?? lastActivityType;
      }
    }

    if (recordType === "session_meta" && payload !== null) {
      sessionId =
        nonEmptyString(payload.session_id) ??
        nonEmptyString(payload.id) ??
        sessionId;
      cwd = nonEmptyString(payload.cwd) ?? cwd;
      createdAt = toIsoOrNull(payload.timestamp) ?? createdAt;
      originator = nonEmptyString(payload.originator) ?? originator;
      cliVersion = nonEmptyString(payload.cli_version) ?? cliVersion;
      source = nonEmptyString(payload.source) ?? nonEmptyString(payload.originator) ?? source;
      if (status === "unknown" && (sessionId !== null || cwd !== null)) {
        // A valid rollout header with no active turn yet is an idle session.
        status = "idle";
      }
      continue;
    }

    if (recordType === "turn_context" && payload !== null) {
      cwd = nonEmptyString(payload.cwd) ?? cwd;
      continue;
    }

    if (recordType === "event_msg" && payload !== null) {
      const eventType = nonEmptyString(payload.type);
      if (eventType !== null && TURN_STARTED_EVENTS.has(eventType)) {
        startedTurns += 1;
        status = "running";
      } else if (eventType !== null && TURN_FINISHED_EVENTS.has(eventType)) {
        completedTurns += 1;
        status = "idle";
      }
    }
  }

  const fallbackId = sessionIdFromFilePath(options.filePath);
  return {
    sessionId: sessionId ?? fallbackId ?? "unknown",
    filePath: options.filePath ?? "",
    cwd,
    createdAt: createdAt ?? newerIso(null, null),
    lastActivityAt,
    lastActivityType,
    status,
    originator,
    cliVersion,
    source,
    startedTurns,
    completedTurns,
    malformedLines,
    truncated,
    dataTrust: "local-session-metadata",
    fileModifiedAt: null
  };
}

export function defaultSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = nonEmptyString(env.CODEX_HOME) ?? path.join(os.homedir(), ".codex");
  return path.join(codexHome, "sessions");
}

async function readBoundedText(filePath: string, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const fileStat = await stat(filePath);
  if (fileStat.size <= maxBytes) {
    return { text: await readFile(filePath, "utf8"), truncated: false };
  }
  // Read only the head of an oversized rollout and let the parser ignore the cut tail line.
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return { text: buffer.subarray(0, bytesRead).toString("utf8"), truncated: true };
  } finally {
    await handle.close();
  }
}

export async function readSessionFile(
  filePath: string,
  options: { maxBytes?: number } = {}
): Promise<SessionSummary> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SESSION_FILE_BYTES;
  const { text, truncated } = await readBoundedText(filePath, maxBytes);
  const summary = parseSessionJsonl(text, {
    filePath,
    maxBytes,
    truncated
  });
  summary.truncated = truncated;
  try {
    const fileStat = await stat(filePath);
    summary.fileModifiedAt = new Date(fileStat.mtimeMs).toISOString();
  } catch {
    summary.fileModifiedAt = null;
  }
  return summary;
}

export interface SessionScanOptions {
  sessionsDir?: string;
  limit?: number;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface SessionScanResult {
  sessionsDir: string;
  sessions: SessionSummary[];
  scannedFiles: number;
  malformedLines: number;
  errors: string[];
}

async function collectJsonlFiles(rootDir: string): Promise<{ files: string[]; errors: string[] }> {
  const files: string[] = [];
  const errors: string[] = [];

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) {
      errors.push(`Skipped directory deeper than ${MAX_DEPTH} levels: ${dir}`);
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      errors.push(`Cannot read directory ${dir}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".jsonl")) {
        files.push(fullPath);
      }
    }
  }

  await walk(rootDir, 0);
  return { files, errors };
}

function compareSessions(a: SessionSummary, b: SessionSummary): number {
  if ((a.lastActivityAt === null) !== (b.lastActivityAt === null)) {
    return a.lastActivityAt === null ? 1 : -1;
  }
  const aTime = Date.parse(a.lastActivityAt ?? a.fileModifiedAt ?? "");
  const bTime = Date.parse(b.lastActivityAt ?? b.fileModifiedAt ?? "");
  const safeA = Number.isFinite(aTime) ? aTime : 0;
  const safeB = Number.isFinite(bTime) ? bTime : 0;
  return safeB - safeA;
}

/**
 * Read-only scan of `~/.codex/sessions/**` (or CODEX_HOME / explicit directory).
 * Never throws for a missing directory; per-file failures are reported in `errors`.
 */
export async function scanSessions(options: SessionScanOptions = {}): Promise<SessionScanResult> {
  const sessionsDir = options.sessionsDir ?? defaultSessionsDir(options.env ?? process.env);
  const limit = Math.max(1, Math.min(options.limit ?? 8, 50));
  const { files, errors } = await collectJsonlFiles(sessionsDir);
  const sessions: SessionSummary[] = [];

  for (const filePath of files) {
    try {
      sessions.push(await readSessionFile(filePath, { maxBytes: options.maxBytes }));
    } catch (error) {
      errors.push(`Cannot read session ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  sessions.sort(compareSessions);
  return {
    sessionsDir,
    sessions: sessions.slice(0, limit),
    scannedFiles: files.length,
    malformedLines: sessions.reduce((sum, session) => sum + session.malformedLines, 0),
    errors
  };
}

interface SessionCacheEntry {
  expiresAt: number;
  result: SessionScanResult;
}

const SESSION_CACHE_LIMIT = 8;
const sessionCache = new Map<string, SessionCacheEntry>();

export interface SessionQueryOptions extends SessionScanOptions {
  cwd?: string;
  sinceMinutes?: number;
  cacheTtlMs?: number;
  now?: number;
}

function normalizedWorkspace(value: string): string {
  const trimmed = value.trim().replace(/[\\/]+$/, "");
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** Bounded, short-lived cache so repeated UI refreshes do not rescan the disk every time. */
export async function querySessions(options: SessionQueryOptions = {}): Promise<SessionScanResult> {
  const sessionsDir = options.sessionsDir ?? defaultSessionsDir(options.env ?? process.env);
  const limit = Math.max(1, Math.min(options.limit ?? 20, 200));
  const ttl = Math.max(0, options.cacheTtlMs ?? 3000);
  const cacheKey = `${sessionsDir}|${options.maxBytes ?? DEFAULT_MAX_SESSION_FILE_BYTES}`;
  const now = options.now ?? Date.now();
  let cached = ttl > 0 ? sessionCache.get(cacheKey) : undefined;
  if (cached === undefined || cached.expiresAt <= now) {
    const result = await scanSessions({ ...options, limit: 200 });
    cached = { expiresAt: now + ttl, result };
    if (ttl > 0) {
      sessionCache.set(cacheKey, cached);
      while (sessionCache.size > SESSION_CACHE_LIMIT) {
        const oldest = sessionCache.keys().next().value;
        if (oldest === undefined) break;
        sessionCache.delete(oldest);
      }
    }
  }
  let sessions = cached.result.sessions;
  if (options.cwd !== undefined) {
    const target = normalizedWorkspace(options.cwd);
    sessions = sessions.filter((session) => session.cwd !== null && normalizedWorkspace(session.cwd) === target);
  }
  if (options.sinceMinutes !== undefined) {
    const cutoff = now - options.sinceMinutes * 60_000;
    sessions = sessions.filter((session) => {
      const stamp = Date.parse(session.lastActivityAt ?? session.fileModifiedAt ?? "");
      // Undated rollouts stay visible as unknown rather than silently disappearing.
      return !Number.isFinite(stamp) || stamp >= cutoff;
    });
  }
  return { ...cached.result, sessions: sessions.slice(0, limit) };
}

export function clearSessionCache(): void {
  sessionCache.clear();
}
