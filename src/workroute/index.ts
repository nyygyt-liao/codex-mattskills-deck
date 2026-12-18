import {
  DATA_BOUNDARY,
  type SessionContractSummary,
  type WorkRouteGroup,
  type WorkRouteSummary
} from "../contracts/index.js";
import { querySessions, type SessionSummary } from "../codexBridge/sessions.js";

export interface WorkRouteOptions {
  sessionsDir?: string;
  windowMinutes?: number;
  cwd?: string;
  limit?: number;
  now?: number;
  cacheTtlMs?: number;
  maxBytes?: number;
  env?: NodeJS.ProcessEnv;
}

function normalizeWorkspaceKey(cwd: string | null): string {
  if (cwd === null) return "(unknown)";
  const normalized = cwd.trim().replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function toContractStatus(session: SessionSummary): SessionContractSummary["status"] {
  if (session.status === "running") return "running";
  if (session.status === "idle") return session.completedTurns > 0 ? "completed" : "idle";
  return "unknown";
}

function toContractSummary(session: SessionSummary): SessionContractSummary {
  return {
    sessionId: session.sessionId,
    cwd: session.cwd,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    lastActivityType: session.lastActivityType,
    status: toContractStatus(session),
    originator: session.originator,
    cliVersion: session.cliVersion,
    source: session.source,
    startedTurns: session.startedTurns,
    completedTurns: session.completedTurns,
    malformedLines: session.malformedLines,
    truncated: session.truncated,
    fileModifiedAt: session.fileModifiedAt,
    dataTrust: "local-session-metadata"
  };
}

/**
 * Aggregates read-only session metadata by workspace and recent activity.
 * Only metadata/event names are used; message bodies never enter this module.
 */
export async function aggregateWorkRoute(options: WorkRouteOptions = {}): Promise<WorkRouteSummary> {
  const now = options.now ?? Date.now();
  const windowMinutes = Math.max(1, Math.min(options.windowMinutes ?? 24 * 60, 60 * 24 * 30));
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  let scan;
  try {
    scan = await querySessions({
      ...(options.sessionsDir === undefined ? {} : { sessionsDir: options.sessionsDir }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      sinceMinutes: windowMinutes,
      now,
      cacheTtlMs: options.cacheTtlMs ?? 3000,
      limit: 200
    });
  } catch (error) {
    return {
      generatedAt: new Date(now).toISOString(),
      windowMinutes,
      groups: [],
      totalSessions: 0,
      degraded: true,
      warnings: [`WorkRoute 读取失败：${error instanceof Error ? error.message : String(error)}`],
      dataBoundary: DATA_BOUNDARY
    };
  }
  const groups = new Map<string, WorkRouteGroup>();
  for (const raw of scan.sessions.slice(0, limit)) {
    const session = toContractSummary(raw);
    const key = normalizeWorkspaceKey(session.cwd);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        workspaceKey: key,
        cwd: session.cwd,
        sessionCount: 0,
        running: 0,
        idle: 0,
        completed: 0,
        unknown: 0,
        lastActivityAt: null,
        sessions: [],
        dataTrust: "local-session-metadata"
      };
      groups.set(key, group);
    }
    group.sessionCount += 1;
    group[session.status] += 1;
    group.sessions.push(session);
    if (session.lastActivityAt !== null && (group.lastActivityAt === null || Date.parse(session.lastActivityAt) > Date.parse(group.lastActivityAt))) {
      group.lastActivityAt = session.lastActivityAt;
    }
  }
  const sortedGroups = [...groups.values()].sort((a, b) => Date.parse(b.lastActivityAt ?? "") - Date.parse(a.lastActivityAt ?? ""));
  const warnings = scan.errors.slice(0, 10);
  return {
    generatedAt: new Date(now).toISOString(),
    windowMinutes,
    groups: sortedGroups,
    totalSessions: sortedGroups.reduce((sum, group) => sum + group.sessionCount, 0),
    degraded: warnings.length > 0,
    warnings,
    dataBoundary: DATA_BOUNDARY
  };
}

export function deriveSessionStatus(session: Pick<SessionSummary, "status" | "completedTurns">): SessionContractSummary["status"] {
  return toContractStatus(session as SessionSummary);
}
