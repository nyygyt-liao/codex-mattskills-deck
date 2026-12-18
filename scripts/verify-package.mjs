import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_WHITELIST = [
  ".agents",
  ".codex-plugin",
  ".gitignore",
  ".mcp.json",
  "AGENTS.md",
  "CHANGELOG.md",
  "README.md",
  "assets",
  "docs",
  "package-lock.json",
  "package.json",
  "scripts",
  "src",
  "test",
  "tsconfig.json"
];
const FORBIDDEN_NAMES = new Set(["node_modules", "dist", ".git", ".artifacts", "dist-package"]);
const SECRET_PATTERNS = [/(?:ghp_|gho_|glpat-|github_pat_)[A-Za-z0-9_-]{12,}/, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/];

async function collect(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (FORBIDDEN_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const relative = path.relative(base, full).replace(/\\/g, "/");
    if (relative === "package-lock.json") {
      out.push(relative);
      continue;
    }
    if (entry.isDirectory()) await collect(full, base, out);
    else if (entry.isFile()) out.push(relative);
  }
  return out;
}

export async function verifyPackage(rootDir = root) {
  const files = [];
  for (const entry of PACKAGE_WHITELIST) {
    const full = path.join(rootDir, entry);
    const info = await stat(full).catch(() => null);
    if (info === null) throw new Error(`Required package entry missing: ${entry}`);
    if (info.isDirectory()) await collect(full, rootDir, files);
    else files.push(entry);
  }
  const errors = [];
  for (const relative of files) {
    if (relative.split("/").some((part) => FORBIDDEN_NAMES.has(part))) errors.push(`Forbidden path in package: ${relative}`);
    if (/\.(jsonl|log|tmp|tsbuildinfo)$/i.test(relative)) errors.push(`Temporary/session file in package: ${relative}`);
    const full = path.join(rootDir, relative);
    const info = await stat(full);
    if (info.size > 2 * 1024 * 1024) errors.push(`Oversized file in package: ${relative}`);
    if (relative === "package-lock.json") continue;
    // Test files intentionally embed synthetic fake tokens to verify redaction.
    if (relative.startsWith("test/") || relative.startsWith("scripts/verify-package")) continue;
    const text = await readFile(full, "utf8");
    if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) errors.push(`Possible secret in package: ${relative}`);
  }
  const pkg = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8"));
  const plugin = JSON.parse(await readFile(path.join(rootDir, ".codex-plugin", "plugin.json"), "utf8"));
  if (pkg.version !== plugin.version) errors.push(`Version mismatch: package ${pkg.version} vs plugin ${plugin.version}`);
  return { ok: errors.length === 0, files: files.sort(), errors };
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("verify-package.mjs")) {
  const result = await verifyPackage();
  console.log(JSON.stringify({ ok: result.ok, fileCount: result.files.length, errors: result.errors }, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
