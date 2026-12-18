import { mkdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BACKEND_IDS,
  DomainError,
  SETTINGS_SCHEMA_VERSION,
  isRecord,
  type BackendId,
  type LanguageCode,
  type Settings,
  type WritePreviewPlan
} from "../contracts/index.js";
import { readJsonWithRecovery, resolvePluginDataDir, writeJsonAtomic } from "../storage/index.js";
import { normalizePath, resolveWorkspaceContext } from "../workspace/index.js";

export const SETTINGS_FILE_NAME = "settings.json";
export const MIN_REFRESH_SEC = 5;
export const MAX_REFRESH_SEC = 300;
export const DEFAULT_PALETTE: Record<string, string> = {
  bug: "#dc2626",
  enhancement: "#2563eb",
  implementation: "#0ea5e9",
  blocked: "#b45309",
  ready: "#16a34a"
};

export function defaultSettings(now = new Date().toISOString()): Settings {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    backend: "markdown",
    workspaceEnabled: true,
    workspacePath: null,
    refreshIntervalSec: 15,
    language: "zh-CN",
    labelPalette: { ...DEFAULT_PALETTE },
    panel: { displayMode: "inline", compact: false, showSessions: true },
    gitlabBaseUrl: null,
    updatedAt: now
  };
}

function isLanguage(value: unknown): value is LanguageCode {
  return value === "zh-CN" || value === "en-US";
}

function validHex(value: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(value);
}

export function normalizeSettings(input: unknown, base: Settings = defaultSettings()): Settings {
  if (!isRecord(input)) return base;
  const next: Settings = { ...base, labelPalette: { ...base.labelPalette }, panel: { ...base.panel } };
  if (typeof input.backend === "string" && (BACKEND_IDS as readonly string[]).includes(input.backend)) next.backend = input.backend as BackendId;
  if (typeof input.workspaceEnabled === "boolean") next.workspaceEnabled = input.workspaceEnabled;
  if (typeof input.workspacePath === "string" && input.workspacePath.trim().length > 0) next.workspacePath = normalizePath(input.workspacePath);
  if (typeof input.refreshIntervalSec === "number" && Number.isFinite(input.refreshIntervalSec)) {
    next.refreshIntervalSec = Math.min(MAX_REFRESH_SEC, Math.max(MIN_REFRESH_SEC, Math.round(input.refreshIntervalSec)));
  }
  if (isLanguage(input.language)) next.language = input.language;
  if (isRecord(input.labelPalette)) {
    for (const [key, value] of Object.entries(input.labelPalette)) {
      if (typeof value === "string" && validHex(value)) next.labelPalette[key] = value.toLowerCase();
    }
  }
  if (isRecord(input.panel)) {
    if (input.panel.displayMode === "inline" || input.panel.displayMode === "fullscreen") next.panel.displayMode = input.panel.displayMode;
    if (typeof input.panel.compact === "boolean") next.panel.compact = input.panel.compact;
    if (typeof input.panel.showSessions === "boolean") next.panel.showSessions = input.panel.showSessions;
  }
  if (input.gitlabBaseUrl === null) next.gitlabBaseUrl = null;
  else if (typeof input.gitlabBaseUrl === "string" && /^https?:\/\//.test(input.gitlabBaseUrl)) next.gitlabBaseUrl = input.gitlabBaseUrl.replace(/\/+$/, "");
  next.schemaVersion = SETTINGS_SCHEMA_VERSION;
  next.updatedAt = typeof input.updatedAt === "string" ? input.updatedAt : base.updatedAt;
  return next;
}

export function migrateSettings(raw: unknown): { settings: Settings; migrated: boolean; notes: string[] } {
  if (!isRecord(raw)) return { settings: defaultSettings(), migrated: false, notes: [] };
  const version = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 0;
  const notes: string[] = [];
  let migrated = false;
  if (version < SETTINGS_SCHEMA_VERSION) {
    migrated = true;
    notes.push(`Upgraded settings schema ${version} -> ${SETTINGS_SCHEMA_VERSION}.`);
  }
  const settings = normalizeSettings(raw);
  return { settings, migrated, notes };
}

export interface SettingsLoadResult {
  settings: Settings;
  path: string;
  recovered: boolean;
  error?: string;
  backupPath?: string;
}

export class SettingsStore {
  readonly dir: string;
  readonly filePath: string;

  constructor(options: { dir?: string; env?: NodeJS.ProcessEnv } = {}) {
    this.dir = options.dir ?? resolvePluginDataDir(options.env ?? process.env);
    this.filePath = path.join(this.dir, SETTINGS_FILE_NAME);
  }

  async load(): Promise<SettingsLoadResult> {
    const result = await readJsonWithRecovery<unknown>(this.filePath, defaultSettings(), (value): value is unknown => isRecord(value));
    const migrated = isRecord(result.value) ? migrateSettings(result.value) : { settings: defaultSettings(), migrated: false, notes: [] };
    return {
      settings: migrated.settings,
      path: this.filePath,
      recovered: result.recoveredFromBackup,
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.backupPath === undefined ? {} : { backupPath: result.backupPath })
    };
  }

  async update(patch: Partial<Settings>): Promise<Settings> {
    const current = (await this.load()).settings;
    const merged = normalizeSettings({ ...current, ...patch, labelPalette: { ...current.labelPalette, ...(patch.labelPalette ?? {}) }, panel: { ...current.panel, ...(patch.panel ?? {}) } }, current);
    merged.schemaVersion = SETTINGS_SCHEMA_VERSION;
    merged.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.filePath, merged);
    return merged;
  }
}

export function createSettingsStore(options: { dir?: string; env?: NodeJS.ProcessEnv } = {}): SettingsStore {
  return new SettingsStore(options);
}

export interface DshMigrationPlan {
  id: string;
  sourceDir: string;
  sourceFiles: string[];
  targetPath: string;
  backupPath: string;
  proposedSettings: Settings;
  changes: string[];
  requiresConfirmation: true;
  expiresAt: string;
  confirmationToken: string;
}

export function resolveDshDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MATTSKILLS_DSH_DIR?.trim();
  if (override !== undefined && override.length > 0) return path.resolve(override);
  const home = env.USERPROFILE ?? env.HOME ?? os.homedir();
  return path.join(home, ".dsh", "mattskillsdeck");
}

function parseSimpleYaml(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const key = match[1] ?? "";
    const raw = (match[2] ?? "").trim().replace(/^["']|["']$/g, "");
    if (raw === "true") result[key] = true;
    else if (raw === "false") result[key] = false;
    else if (/^\d+$/.test(raw)) result[key] = Number.parseInt(raw, 10);
    else if (raw.length > 0) result[key] = raw;
  }
  return result;
}

/** Read-only scan of legacy DSH settings. Never deletes or modifies the DSH directory. */
export async function planDshMigration(options: { store?: SettingsStore; dshDir?: string; now?: Date } = {}): Promise<DshMigrationPlan | null> {
  const store = options.store ?? new SettingsStore();
  const sourceDir = options.dshDir ?? resolveDshDir();
  const candidates = ["settings.yaml", "settings.json", "choices.json"];
  const sourceFiles: string[] = [];
  let legacy: Record<string, unknown> = {};
  for (const name of candidates) {
    const file = path.join(sourceDir, name);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > 512 * 1024) continue;
      const text = await readFile(file, "utf8");
      sourceFiles.push(name);
      if (name.endsWith(".json")) {
        try {
          const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
          if (isRecord(parsed)) legacy = { ...legacy, ...parsed };
        } catch {
          // Corrupt legacy files are ignored; source directory stays untouched.
        }
      } else {
        legacy = { ...legacy, ...parseSimpleYaml(text) };
      }
    } catch {
      // Missing candidate is normal.
    }
  }
  if (sourceFiles.length === 0) return null;
  const current = (await store.load()).settings;
  const proposedSettings = normalizeSettings(
    {
      backend: legacy.backend,
      workspaceEnabled: legacy.workspaceEnabled,
      refreshIntervalSec: legacy.refreshIntervalSec ?? legacy.refreshInterval,
      language: legacy.language ?? legacy.locale,
      labelPalette: isRecord(legacy.labelPalette) ? legacy.labelPalette : undefined,
      panel: isRecord(legacy.panel) ? legacy.panel : undefined
    },
    current
  );
  const changes = Object.keys(proposedSettings).filter(
    (key) => key !== "updatedAt" && key !== "schemaVersion" && JSON.stringify((proposedSettings as unknown as Record<string, unknown>)[key]) !== JSON.stringify((current as unknown as Record<string, unknown>)[key])
  );
  const now = options.now ?? new Date();
  const token = Buffer.from(`dsh-migration:${sourceDir}:${now.toISOString()}`).toString("base64url");
  return {
    id: "dsh-migration",
    sourceDir,
    sourceFiles,
    targetPath: store.filePath,
    backupPath: `${store.filePath}.bak-${now.toISOString().replace(/[:.]/g, "-")}`,
    proposedSettings,
    changes,
    requiresConfirmation: true,
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
    confirmationToken: token
  };
}

/** Applies a migration plan only after explicit confirmation; idempotent for equal settings. */
export async function applyDshMigration(
  plan: DshMigrationPlan,
  confirmation: { confirmed: boolean; token: string; now?: Date },
  store = new SettingsStore()
): Promise<{ ok: boolean; changed: boolean; backupPath: string | null; error?: string }> {
  if (!confirmation.confirmed) throw new DomainError("VALIDATION", "Migration requires explicit confirmation.");
  if (confirmation.token !== plan.confirmationToken) throw new DomainError("FORBIDDEN", "Migration confirmation token does not match.");
  if ((confirmation.now ?? new Date()).getTime() > Date.parse(plan.expiresAt)) throw new DomainError("TIMEOUT", "Migration plan expired.");
  const current = (await store.load()).settings;
  const same = JSON.stringify({ ...current, updatedAt: "" }) === JSON.stringify({ ...plan.proposedSettings, updatedAt: "" });
  if (same) return { ok: true, changed: false, backupPath: null };
  let backupPath: string | null = null;
  try {
    const existing = await readFile(store.filePath, "utf8");
    await mkdir(path.dirname(plan.backupPath), { recursive: true });
    await writeJsonAtomic(plan.backupPath, { savedAt: new Date().toISOString(), raw: existing });
    backupPath = plan.backupPath;
  } catch {
    // No prior settings file to back up.
  }
  await writeJsonAtomic(store.filePath, { ...plan.proposedSettings, updatedAt: new Date().toISOString() });
  return { ok: true, changed: true, backupPath };
}

export async function resolveSettingsWorkspace(settings: Settings, override?: string): Promise<string | null> {
  const candidate = override ?? settings.workspacePath;
  if (candidate === null || candidate.trim().length === 0) return null;
  try {
    return (await resolveWorkspaceContext(candidate)).root;
  } catch {
    return null;
  }
}

export type { WritePreviewPlan };
