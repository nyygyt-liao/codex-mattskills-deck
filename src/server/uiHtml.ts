import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let cachedHtml: string | null = null;

function candidatePaths(): string[] {
  const override = process.env.MATTSKILLS_UI_HTML_PATH;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled server: dist/server.mjs -> dist/ui/page.html
    path.join(here, "ui", "page.html"),
    // Running from source with tsx: src/server -> ../../dist/ui/page.html
    path.join(here, "..", "..", "dist", "ui", "page.html"),
    path.join(process.cwd(), "dist", "ui", "page.html")
  ];
  if (override !== undefined && override.length > 0) {
    candidates.unshift(path.resolve(override));
  }
  return candidates;
}

export function findUiHtmlPath(): string | null {
  for (const candidate of candidatePaths()) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Loads the single-file inline MCP App HTML produced by `npm run build`.
 * The caches are intentionally module-level: the resource is immutable between builds.
 */
export function loadUiHtml(): string {
  if (cachedHtml !== null) return cachedHtml;
  const found = findUiHtmlPath();
  if (found === null) {
    throw new Error(
      "MattSkills Deck UI resource is missing. Run `npm run build` before starting the MCP server."
    );
  }
  cachedHtml = readFileSync(found, "utf8");
  return cachedHtml;
}

export function resetUiHtmlCacheForTests(): void {
  cachedHtml = null;
}
