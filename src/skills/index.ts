import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DomainError, type SkillDetail, type SkillSummary } from "../contracts/index.js";
import { resolveRealInsideRoot } from "../workspace/index.js";

/** The 27 MattSkills shipped with MattSkillsDeck. */
export const MATTSKILLS_NAMES = [
  "grill-me",
  "write-a-prd",
  "prd-to-plan",
  "prd-to-issues",
  "tdd",
  "triage-issue",
  "improve-codebase-architecture",
  "design-an-interface",
  "qa",
  "request-refactor-plan",
  "git-guardrails",
  "ubiquitous-language",
  "domain-modeling",
  "codebase-design",
  "edit-article",
  "find-skills",
  "scaffold-exercises",
  "setup-pre-commit",
  "setup-ts-deep-modules",
  "code-review",
  "diagnosing-bugs",
  "migrate-to-shoehorn",
  "observability",
  "release",
  "security-review",
  "spec",
  "worktree"
] as const;

export const SKILL_COUNT = MATTSKILLS_NAMES.length;
const MAX_SKILL_FILE_BYTES = 512 * 1024;

export interface SkillCatalogOptions {
  skillsDirs?: string[];
  env?: NodeJS.ProcessEnv;
}

function defaultSkillsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const override = env.MATTSKILLS_SKILLS_DIR?.trim();
  if (override !== undefined && override.length > 0) {
    return override.split(path.delimiter).filter((entry) => entry.trim().length > 0);
  }
  const codexHome = env.CODEX_HOME?.trim();
  const dirs = [path.join(os.homedir(), ".agents", "skills")];
  if (codexHome !== undefined && codexHome.length > 0) {
    dirs.unshift(path.join(codexHome, "skills"));
  }
  const home = env.USERPROFILE ?? env.HOME;
  if (home !== undefined) {
    const homeSkills = path.join(home, ".agents", "skills");
    if (!dirs.includes(homeSkills)) dirs.push(homeSkills);
  }
  return dirs;
}

function parseSkillFile(text: string): { metadata: Record<string, string>; body: string } {
  const normalized = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, "\n");
  const metadata: Record<string, string> = {};
  let body = normalized;
  if (normalized.startsWith("---\n")) {
    const end = normalized.indexOf("\n---", 4);
    if (end !== -1) {
      for (const line of normalized.slice(4, end).split("\n")) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
        if (key.length > 0) metadata[key] = value;
      }
      body = normalized.slice(end + 4).replace(/^\n/, "");
    }
  }
  return { metadata, body };
}

function summarize(id: string, installed: boolean, filePath: string | null, metadata: Record<string, string>, content: string): SkillSummary {
  const hasChinese = /zh|chinese|中文/i.test(Object.keys(metadata).join(" ")) || /[\u4e00-\u9fff]/.test(content);
  const hasEnglish = /[A-Za-z]{3,}/.test(content) || Object.keys(metadata).length > 0;
  return {
    id,
    name: metadata.name ?? id,
    description: metadata.description ?? (installed ? "(no description)" : "Not installed"),
    installed,
    path: filePath,
    hasChineseResource: hasChinese,
    hasEnglishResource: hasEnglish,
    dataTrust: "local-workspace"
  };
}

export class SkillCatalog {
  private readonly dirs: string[];

  constructor(options: SkillCatalogOptions = {}) {
    this.dirs = options.skillsDirs ?? defaultSkillsDirs(options.env ?? process.env);
  }

  async list(): Promise<SkillSummary[]> {
    const summaries: SkillSummary[] = [];
    for (const id of MATTSKILLS_NAMES) {
      summaries.push(await this.inspect(id));
    }
    return summaries;
  }

  private async locate(id: string): Promise<{ filePath: string; root: string } | null> {
    if (!/^[a-z0-9._-]+$/i.test(id)) {
      throw new DomainError("VALIDATION", `Invalid skill id: ${id}`);
    }
    for (const root of this.dirs) {
      try {
        const filePath = await resolveRealInsideRoot(root, path.join(id, "SKILL.md"));
        const info = await stat(filePath);
        if (info.isFile()) return { filePath, root };
      } catch (error) {
        if (error instanceof DomainError && error.code === "SYMLINK_ESCAPE") throw error;
      }
    }
    return null;
  }

  private async inspect(id: string): Promise<SkillSummary> {
    const located = await this.locate(id);
    if (located === null) return summarize(id, false, null, {}, "");
    try {
      const info = await stat(located.filePath);
      if (info.size > MAX_SKILL_FILE_BYTES) {
        return { ...summarize(id, true, located.filePath, {}, ""), description: "SKILL.md exceeds size limit" };
      }
      const content = await readFile(located.filePath, "utf8");
      const parsed = parseSkillFile(content);
      return summarize(id, true, located.filePath, parsed.metadata, parsed.body);
    } catch {
      return { ...summarize(id, true, located.filePath, {}, ""), description: "SKILL.md could not be read" };
    }
  }

  async get(id: string): Promise<SkillDetail> {
    const located = await this.locate(id);
    if (located === null) throw new DomainError("NOT_FOUND", `Skill is not installed: ${id}`);
    const content = await readFile(located.filePath, "utf8");
    if (Buffer.byteLength(content, "utf8") > MAX_SKILL_FILE_BYTES) {
      throw new DomainError("SIZE_LIMIT", `Skill file is too large: ${id}`);
    }
    const parsed = parseSkillFile(content);
    return {
      ...summarize(id, true, located.filePath, parsed.metadata, parsed.body),
      content,
      body: parsed.body,
      metadata: parsed.metadata
    };
  }
}

export function createSkillCatalog(options: SkillCatalogOptions = {}): SkillCatalog {
  return new SkillCatalog(options);
}

/** Test/preview fixture helper: creates 27 tiny skill files in an explicit directory. */
export async function writeSkillFixture(root: string, missing: string[] = [], corrupt: string[] = []): Promise<void> {
  await readdir(root).catch(async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(root, { recursive: true });
  });
  const { mkdir, writeFile } = await import("node:fs/promises");
  for (const name of MATTSKILLS_NAMES) {
    if (missing.includes(name)) continue;
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    const content = corrupt.includes(name)
      ? "not a skill"
      : `---\nname: ${name}\ndescription: MattSkills ${name} 技能\n---\n\n# ${name}\n\nUse this skill for ${name} work.\n`;
    await writeFile(path.join(dir, "SKILL.md"), content, "utf8");
  }
}
