import { CONTRACTS_SCHEMA_VERSION, DomainError, isRecord } from "../contracts/index.js";
import { migrateSettings } from "../settings/index.js";

export const PLUGIN_VERSION = "0.3.0";
export const MIN_CODEX_VERSION = "0.170.0";
export const BASELINE_CODEX_VERSION = "0.178.0-alpha.5";
export const UPDATE_CHECK_TIMEOUT_MS = 5000;

export interface SemanticVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

export function parseSemver(input: string | null | undefined): SemanticVersion | null {
  if (typeof input !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(input.trim());
  if (match === null) return null;
  return {
    major: Number.parseInt(match[1] ?? "0", 10),
    minor: Number.parseInt(match[2] ?? "0", 10),
    patch: Number.parseInt(match[3] ?? "0", 10),
    prerelease: match[4] ?? null
  };
}

export function compareSemver(a: SemanticVersion, b: SemanticVersion): number {
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;
  return a.prerelease < b.prerelease ? -1 : 1;
}

export interface HostCapabilities {
  messageSend: boolean | null;
  appServer: boolean | null;
  sessionJsonl: boolean | null;
  globalEntrypoint: boolean | null;
  threadEntrypoint: boolean | null;
}

export interface CompatibilityResult {
  status: "compatible" | "degraded" | "incompatible" | "unknown";
  pluginVersion: string;
  codexVersion: string | null;
  contractsSchemaVersion: number;
  reason: string;
  fallbacks: string[];
  capabilities: HostCapabilities;
  dataBoundaryNote: string;
}

/** Compatibility is capability-driven; an unrecognised version never blocks core features. */
export function checkCompatibility(input: { codexVersion?: string | null; capabilities?: Partial<HostCapabilities> }): CompatibilityResult {
  const capabilities: HostCapabilities = {
    messageSend: input.capabilities?.messageSend ?? null,
    appServer: input.capabilities?.appServer ?? null,
    sessionJsonl: input.capabilities?.sessionJsonl ?? null,
    globalEntrypoint: input.capabilities?.globalEntrypoint ?? null,
    threadEntrypoint: input.capabilities?.threadEntrypoint ?? null
  };
  const fallbacks: string[] = [];
  if (capabilities.messageSend === false) fallbacks.push("message.send 不可用：提示词注入回退为复制。");
  if (capabilities.appServer === false) fallbacks.push("app-server 不可用：新会话创建回退为深链/手工。");
  if (capabilities.sessionJsonl === false) fallbacks.push("会话 JSONL 不可用：WorkRoute 显示降级状态。");
  const parsed = parseSemver(input.codexVersion);
  const baseline = parseSemver(BASELINE_CODEX_VERSION);
  const minimum = parseSemver(MIN_CODEX_VERSION);
  let status: CompatibilityResult["status"] = "unknown";
  let reason = "未提供可识别的 Codex 版本；按能力探测结果运行。";
  if (parsed !== null && baseline !== null && minimum !== null) {
    if (compareSemver(parsed, baseline) >= 0) {
      status = "compatible";
      reason = `Codex ${input.codexVersion} 不低于已验证基线 ${BASELINE_CODEX_VERSION}。`;
    } else if (compareSemver(parsed, minimum) >= 0) {
      status = "degraded";
      reason = `Codex ${input.codexVersion} 低于已验证基线，实验接口可能不同；已启用降级路径。`;
    } else {
      status = "incompatible";
      reason = `Codex ${input.codexVersion} 低于最低支持版本 ${MIN_CODEX_VERSION}。`;
    }
  }
  if (status !== "incompatible" && fallbacks.length > 0) status = "degraded";
  return {
    status,
    pluginVersion: PLUGIN_VERSION,
    codexVersion: input.codexVersion ?? null,
    contractsSchemaVersion: CONTRACTS_SCHEMA_VERSION,
    reason,
    fallbacks,
    capabilities,
    dataBoundaryNote: "版本探测只读取本地能力，不上传遥测、不修改 Codex 安装目录。"
  };
}

export interface UpdateCheckOptions {
  currentVersion?: string;
  /** Must be supplied explicitly by the user's action; there is no background polling. */
  endpoint?: string;
  fetcher?: (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  timeoutMs?: number;
}

export interface UpdateCheckResult {
  checked: boolean;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  downloadUrl: string | null;
  autoInstall: false;
  error?: string;
}

/**
 * Explicit, user-triggered update hint. Never downloads, installs, or uploads data.
 * Without an endpoint it reports only the local version.
 */
export async function checkForUpdates(options: UpdateCheckOptions = {}): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion ?? PLUGIN_VERSION;
  const base: UpdateCheckResult = { checked: false, currentVersion, latestVersion: null, updateAvailable: false, downloadUrl: null, autoInstall: false };
  if (options.endpoint === undefined) return base;
  let endpoint: URL;
  try {
    endpoint = new URL(options.endpoint);
  } catch {
    return { ...base, error: "更新地址无效。" };
  }
  if (endpoint.protocol !== "https:") {
    return { ...base, error: "更新检查仅允许 https 地址。" };
  }
  const fetcher = options.fetcher ?? (globalThis.fetch as unknown as UpdateCheckOptions["fetcher"]);
  if (fetcher === undefined) return { ...base, error: "当前运行环境不支持网络检查。" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetcher(endpoint.toString(), { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) return { ...base, checked: true, error: `更新检查失败（HTTP ${response.status}）。` };
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.version !== "string") return { ...base, checked: true, error: "更新响应格式无效。" };
    const current = parseSemver(currentVersion);
    const latest = parseSemver(body.version);
    if (latest === null) return { ...base, checked: true, error: "最新版本号格式无效。" };
    const newer = current === null ? false : compareSemver(latest, current) > 0;
    const rawUrl = typeof body.url === "string" ? body.url : null;
    const downloadUrl = rawUrl !== null && /^https:\/\//.test(rawUrl) ? rawUrl : null;
    return {
      checked: true,
      currentVersion,
      latestVersion: body.version,
      updateAvailable: newer,
      downloadUrl,
      autoInstall: false
    };
  } catch (error) {
    return { ...base, checked: true, error: error instanceof Error && error.name === "AbortError" ? "更新检查超时。" : "更新检查失败，不影响主要功能。" };
  } finally {
    clearTimeout(timer);
  }
}

export interface DataMigration {
  fromVersion: number;
  toVersion: number;
  migrate(raw: unknown): unknown;
}

export const MIGRATIONS: readonly DataMigration[] = [
  {
    fromVersion: 0,
    toVersion: 1,
    migrate(raw: unknown) {
      return migrateSettings(raw).settings;
    }
  }
];

export function migrateData(raw: unknown, currentVersion = 0): { value: unknown; version: number; applied: number[] } {
  let value = raw;
  let version = currentVersion;
  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.fromVersion === version) {
      value = migration.migrate(value);
      version = migration.toVersion;
      applied.push(version);
    }
  }
  if (version !== CONTRACTS_SCHEMA_VERSION) {
    throw new DomainError("UNSUPPORTED", `No migration path from schema ${version} to ${CONTRACTS_SCHEMA_VERSION}.`);
  }
  return { value, version, applied };
}
