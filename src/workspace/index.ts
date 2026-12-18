import { constants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { DomainError, type WorkspaceContext } from "../contracts/index.js";

export const MAX_READ_BYTES = 4 * 1024 * 1024;

function isWindowsAbsolute(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[?.][\\/]/.test(value);
}

/** Normalises separators and casing-sensitive prefixes while keeping native paths. */
export function normalizePath(input: string): string {
  const trimmed = input.trim().replace(/^"|"$/g, "");
  if (trimmed.length === 0) {
    throw new DomainError("VALIDATION", "Workspace path must not be empty.");
  }
  const resolved = path.resolve(trimmed);
  return resolved.length > 3 ? resolved.replace(/[\\/]+$/, "") : resolved;
}

function comparable(value: string): string {
  const normalized = path.resolve(value).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** True when candidate is the root itself or a descendant (string-level, no FS access). */
export function isWithinRoot(root: string, candidate: string): boolean {
  const rootCmp = comparable(root);
  const candidateCmp = comparable(candidate);
  if (candidateCmp === rootCmp) return true;
  const prefix = rootCmp.endsWith(path.sep) ? rootCmp : rootCmp + path.sep;
  return candidateCmp.startsWith(prefix);
}

/**
 * Resolves a user-supplied relative path under root and rejects traversal,
 * absolute paths outside root and NUL bytes.
 */
export function resolveInsideRoot(root: string, relativePath: string): string {
  if (relativePath.includes("\0")) {
    throw new DomainError("VALIDATION", "Path contains a NUL byte.");
  }
  const rootResolved = normalizePath(root);
  if (path.isAbsolute(relativePath) || isWindowsAbsolute(relativePath)) {
    const candidate = normalizePath(relativePath);
    if (!isWithinRoot(rootResolved, candidate)) {
      throw new DomainError("PATH_OUTSIDE_ROOT", `Path is outside the workspace root: ${relativePath}`);
    }
    return candidate;
  }
  const candidate = path.resolve(rootResolved, relativePath);
  if (!isWithinRoot(rootResolved, candidate)) {
    throw new DomainError("PATH_OUTSIDE_ROOT", `Path escapes the workspace root: ${relativePath}`);
  }
  return candidate;
}

/**
 * Resolves a path and verifies that existing symlink/junction components stay
 * inside root. Non-existent tail components are checked against the nearest
 * existing ancestor.
 */
export async function resolveRealInsideRoot(root: string, relativePath: string): Promise<string> {
  const rootReal = await realpath(normalizePath(root)).catch(() => normalizePath(root));
  const candidate = resolveInsideRoot(rootReal, relativePath);
  let probe = candidate;
  const tail: string[] = [];
  // Find the nearest existing ancestor; if candidate exists as a symlink, realpath follows it.
  for (;;) {
    try {
      const real = await realpath(probe);
      if (!isWithinRoot(rootReal, real)) {
        throw new DomainError("SYMLINK_ESCAPE", `Path resolves outside the workspace root through a link: ${relativePath}`);
      }
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch (error) {
      if (error instanceof DomainError) throw error;
      const lstatResult = await lstat(probe).catch(() => null);
      if (lstatResult !== null && lstatResult.isSymbolicLink()) {
        const target = await realpath(probe).catch(() => probe);
        if (!isWithinRoot(rootReal, target)) {
          throw new DomainError("SYMLINK_ESCAPE", `Path resolves outside the workspace root through a link: ${relativePath}`);
        }
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new DomainError("PATH_OUTSIDE_ROOT", `Cannot resolve path inside workspace root: ${relativePath}`);
      }
      tail.push(path.basename(probe));
      probe = parent;
    }
  }
}

export async function readTextInsideRoot(root: string, relativePath: string, maxBytes = MAX_READ_BYTES): Promise<string> {
  const target = await resolveRealInsideRoot(root, relativePath);
  const info = await stat(target);
  if (!info.isFile()) {
    throw new DomainError("VALIDATION", `Not a regular file: ${relativePath}`);
  }
  if (info.size > maxBytes) {
    throw new DomainError("SIZE_LIMIT", `File exceeds the ${maxBytes} byte read limit: ${relativePath}`);
  }
  return readFile(target, "utf8");
}

/** Atomic write: write sibling temp file then rename over the target. */
export async function atomicWriteFile(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, content, "utf8");
  await rename(temp, target);
}

export async function writeTextInsideRoot(
  root: string,
  relativePath: string,
  content: string,
  options: { mustExist?: boolean } = {}
): Promise<string> {
  const target = await resolveRealInsideRoot(root, relativePath);
  if (options.mustExist === true) {
    await access(target, constants.R_OK);
  }
  await atomicWriteFile(target, content);
  return target;
}

/** Detects dominant line ending so rewrites can preserve CRLF on Windows files. */
export function detectLineEnding(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export function applyLineEnding(text: string, ending: "\r\n" | "\n"): string {
  const lf = text.replace(/\r\n/g, "\n");
  return ending === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

export async function resolveWorkspaceContext(input?: string): Promise<WorkspaceContext> {
  const raw = input ?? process.env.MATTSKILLS_WORKSPACE ?? process.cwd();
  let root: string;
  try {
    root = normalizePath(raw);
  } catch (error) {
    throw error instanceof DomainError ? error : new DomainError("VALIDATION", `Invalid workspace path: ${raw}`);
  }
  let info;
  try {
    info = await stat(root);
  } catch {
    throw new DomainError("NOT_FOUND", `Workspace does not exist: ${root}`);
  }
  if (!info.isDirectory()) {
    throw new DomainError("VALIDATION", `Workspace is not a directory: ${root}`);
  }
  const realRoot = await realpath(root).catch(() => root);
  const isGitRepository = await stat(path.join(realRoot, ".git")).then(() => true, () => false);
  return {
    root: realRoot,
    displayPath: realRoot,
    isGitRepository,
    name: path.basename(realRoot) || realRoot,
    dataTrust: "local-workspace"
  };
}

/** Windows-safe uppercase drive letter normalisation used in display/tests. */
export function normalizeDriveLetter(value: string): string {
  return value.replace(/^([a-z]):/, (_, letter: string) => `${letter.toUpperCase()}:`);
}
