import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DomainError, isRecord } from "../contracts/index.js";

export const DATA_DIR_ENV = "MATTSKILLS_DATA_DIR";
export const CODEX_HOME_ENV = "CODEX_HOME";

/** Resolves the plugin data directory; tests/dev can override with MATTSKILLS_DATA_DIR. */
export function resolvePluginDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[DATA_DIR_ENV]?.trim();
  if (override !== undefined && override.length > 0) return path.resolve(override);
  const codexHome = env[CODEX_HOME_ENV]?.trim();
  const base = codexHome !== undefined && codexHome.length > 0 ? codexHome : path.join(os.homedir(), ".codex");
  return path.join(base, "plugins", "data", "codex-mattskills-deck-mattskills-local");
}

export interface JsonReadResult<T> {
  value: T;
  existed: boolean;
  recoveredFromBackup: boolean;
  backupPath?: string;
  error?: string;
}

function backupStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

/**
 * Reads a JSON file. A corrupt file is backed up (never overwritten silently)
 * and the caller-provided default is returned with recovery metadata.
 */
export async function readJsonWithRecovery<T>(
  filePath: string,
  defaults: T,
  validate?: (value: unknown) => value is T
): Promise<JsonReadResult<T>> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { value: defaults, existed: false, recoveredFromBackup: false };
    throw new DomainError("UNKNOWN", `Cannot read ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    if (validate !== undefined && !validate(parsed)) {
      throw new Error("Schema validation failed");
    }
    return { value: parsed as T, existed: true, recoveredFromBackup: false };
  } catch (error) {
    const backupPath = `${filePath}.corrupt-${backupStamp()}.bak`;
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(backupPath, text, "utf8");
    const message = error instanceof Error ? error.message : String(error);
    return {
      value: defaults,
      existed: true,
      recoveredFromBackup: false,
      backupPath,
      error: `Corrupt JSON backed up to ${path.basename(backupPath)}: ${message}`
    };
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temp, filePath);
}

export async function updateJsonAtomic<T>(
  filePath: string,
  updater: (current: T) => T,
  defaults: T,
  validate?: (value: unknown) => value is T
): Promise<T> {
  const result = await readJsonWithRecovery(filePath, defaults, validate);
  const next = updater(result.value);
  await writeJsonAtomic(filePath, next);
  return next;
}

export function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}
