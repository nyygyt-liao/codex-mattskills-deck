import { createHash } from "node:crypto";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  DATA_BOUNDARY,
  DomainError,
  isRecord,
  type CommentCreateInput,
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
  type WriteDisposition
} from "../../contracts/index.js";
import {
  applyLineEnding,
  atomicWriteFile,
  detectLineEnding,
  readTextInsideRoot,
  resolveRealInsideRoot,
  resolveWorkspaceContext,
  writeTextInsideRoot
} from "../../workspace/index.js";

export const MARKDOWN_TRACKER_DIR = "docs/agents/issue-tracker";
const ISSUE_DIR = "issues";
const MAP_DIR = "maps";
const TEMPLATE_ISSUE = "_template-issue.md";
const TEMPLATE_MAP = "_template-map.md";
const MAX_MARKDOWN_FILES = 2000;
const UNTRUSTED = "external-untrusted" as const;

export interface MarkdownTrackerOptions {
  workspaceRoot?: string;
  trackerDir?: string;
}

interface ParsedFile {
  frontmatter: Record<string, string | string[]>;
  body: string;
  extraSections: string;
  lineage: "\r\n" | "\n";
  raw: string;
}

function splitList(value: string): string[] {
  return value
    .trim()
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
    .filter((entry) => entry.length > 0);
}

function parseFrontmatterValue(raw: string): string | string[] {
  const value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) return splitList(value);
  return value.replace(/^["']|["']$/g, "");
}

export function parseMarkdownDocument(text: string): ParsedFile {
  const withoutBom = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lineage = detectLineEnding(withoutBom);
  const normalized = withoutBom.replace(/\r\n/g, "\n");
  const frontmatter: Record<string, string | string[]> = {};
  let rest = normalized;
  if (normalized.startsWith("---\n")) {
    const end = normalized.indexOf("\n---", 4);
    if (end === -1) {
      throw new DomainError("PARSE_FAILED", "Unclosed YAML frontmatter.");
    }
    const block = normalized.slice(4, end);
    for (const line of block.split("\n")) {
      if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim();
      frontmatter[key] = parseFrontmatterValue(line.slice(colon + 1));
    }
    rest = normalized.slice(end + 4).replace(/^\n/, "");
    if (rest.startsWith("---")) rest = rest.slice(3).replace(/^\n/, "");
  }
  return { frontmatter, body: rest, extraSections: "", lineage, raw: text };
}

function fmString(file: ParsedFile, key: string): string | null {
  const value = file.frontmatter[key];
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (Array.isArray(value) && value.length > 0) return value.join(", ");
  return null;
}

function fmList(file: ParsedFile, key: string): string[] {
  const value = file.frontmatter[key];
  if (Array.isArray(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) return splitList(value);
  return [];
}

function splitSections(body: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current = "__intro__";
  sections.set(current, []);
  for (const line of body.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      current = (heading[1] ?? "").trim().toLowerCase();
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    sections.get(current)?.push(line);
  }
  return sections;
}

const KNOWN_SECTIONS = new Set([
  "__intro__",
  "summary",
  "description",
  "acceptance criteria",
  "acceptance",
  "comments"
]);

function extractExtra(body: string): string {
  const lines = body.split("\n");
  const extra: string[] = [];
  let keep = false;
  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      const title = (heading[1] ?? "").trim().toLowerCase();
      keep = !KNOWN_SECTIONS.has(title);
    }
    if (keep) extra.push(line);
  }
  return extra.join("\n").trim();
}

function parseComments(lines: string[]): IssueComment[] {
  const comments: IssueComment[] = [];
  let current: { meta: string[]; body: string[] } | null = null;
  const flush = (): void => {
    if (current === null) return;
    const meta = current.meta.join(" ").trim();
    const [idPart, authorPart, datePart] = meta.split(/\s+[|·]\s+/);
    const body = current.body.join("\n").trim();
    if (body.length > 0) {
      comments.push({
        id: idPart?.trim() || `c-${comments.length + 1}`,
        author: authorPart?.trim() || "unknown",
        createdAt: datePart?.trim() || null,
        body,
        dataTrust: UNTRUSTED
      });
    }
    current = null;
  };
  for (const line of lines) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading !== null) {
      flush();
      current = { meta: [heading[1] ?? ""], body: [] };
    } else if (current !== null) {
      current.body.push(line);
    }
  }
  flush();
  return comments;
}

function kindFrom(type: string | null, filePath: string): IssueKind {
  const lower = (type ?? "").toLowerCase();
  if (lower.includes("explore")) return "explore-map";
  if (lower.includes("implement")) return "implement-map";
  if (lower === "map") return "map";
  if (lower === "issue") return "issue";
  return filePath.replace(/\\/g, "/").includes("/maps/") ? "map" : "issue";
}

function statusFrom(file: ParsedFile): { state: IssueState; status: IssueStatus } {
  const rawStatus = (fmString(file, "status") ?? "").toLowerCase();
  const explicitState = (fmString(file, "state") ?? "").toLowerCase();
  const state: IssueState = explicitState === "closed" || rawStatus === "closed" || explicitState === "close" ? "closed" : "open";
  if (state === "closed") return { state, status: "closed" };
  if (rawStatus === "in_progress" || rawStatus === "in-progress") return { state, status: "in_progress" };
  if (rawStatus === "blocked") return { state, status: "blocked" };
  if (rawStatus === "ready") return { state, status: "ready" };
  return { state, status: "unknown" };
}

function summaryFrom(description: string): string {
  const first = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("#"));
  return (first ?? "").slice(0, 240);
}

function parseAcceptance(lines: string[]): string[] {
  return lines
    .map((line) => /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line)?.[1]?.trim() ?? "")
    .filter((line) => line.length > 0);
}

function safeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "untitled";
}

function displayIdFrom(file: ParsedFile, fallback: string): string {
  return fmString(file, "id") ?? fallback;
}

function buildDetail(file: ParsedFile, filePath: string, fallbackId: string, relativePath: string): IssueDetail {
  const sections = splitSections(file.body);
  const extra = extractExtra(file.body);
  const id = displayIdFrom(file, fallbackId);
  const kind = kindFrom(fmString(file, "type") ?? fmString(file, "kind"), relativePath);
  const { state, status } = statusFrom(file);
  const sectionText = (keys: string[]): string => {
    for (const key of keys) {
      const lines = sections.get(key);
      if (lines !== undefined && lines.join("\n").trim().length > 0) return lines.join("\n").trim();
    }
    return "";
  };
  const description = sectionText(["description"]) || sections.get("__intro__")?.join("\n").trim() || "";
  const acceptance = parseAcceptance(sections.get("acceptance criteria") ?? sections.get("acceptance") ?? []);
  const comments = parseComments(sections.get("comments") ?? []);
  const parentId = fmString(file, "parent") ?? fmString(file, "parent_id");
  const blockedBy = fmList(file, "blocked_by");
  const relations: IssueRelation[] = [];
  if (parentId !== null) relations.push({ type: "parent", id: parentId });
  for (const id of blockedBy) relations.push({ type: "blocked_by", id });
  for (const id of fmList(file, "blocks")) relations.push({ type: "blocks", id });
  for (const id of fmList(file, "related")) relations.push({ type: "related", id });
  const title = fmString(file, "title") ?? /^#\s+(.+)$/m.exec(file.body)?.[1]?.trim() ?? id;
  const summary = fmString(file, "summary") ?? summaryFrom(description);
  return {
    id,
    title,
    summary,
    kind,
    state,
    status,
    labels: fmList(file, "labels"),
    parentId,
    blockedBy,
    createdAt: fmString(file, "created_at") ?? fmString(file, "created"),
    updatedAt: fmString(file, "updated_at") ?? fmString(file, "updated"),
    url: null,
    path: relativePath.replace(/\\/g, "/"),
    description,
    acceptance,
    comments,
    relations,
    fingerprint: createHash("sha256").update(file.raw, "utf8").digest("hex"),
    rawPath: filePath,
    extraSections: extra,
    dataTrust: UNTRUSTED
  } as IssueDetail & { extraSections: string };
}

function toSummary(detail: IssueDetail): IssueSummary {
  return {
    id: detail.id,
    title: detail.title,
    summary: detail.summary,
    kind: detail.kind,
    state: detail.state,
    status: detail.status,
    labels: detail.labels,
    parentId: detail.parentId,
    blockedBy: detail.blockedBy,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
    url: detail.url,
    path: detail.path ?? null,
    dataTrust: UNTRUSTED
  };
}

function renderFrontmatter(detail: IssueDetail, extra: { created?: string | null; updated?: string | null }): string {
  const list = (values: string[]): string => `[${values.join(", ")}]`;
  const lines = [
    "---",
    `id: ${detail.id}`,
    `title: ${detail.title.replace(/\n/g, " ")}`,
    `type: ${detail.kind}`,
    `status: ${detail.status === "closed" ? "closed" : detail.status === "unknown" ? "ready" : detail.status}`,
    `state: ${detail.state}`,
    `labels: ${list(detail.labels)}`
  ];
  if (detail.parentId !== null) lines.push(`parent: ${detail.parentId}`);
  if (detail.blockedBy.length > 0) lines.push(`blocked_by: ${list(detail.blockedBy)}`);
  if (detail.createdAt !== null || extra.created != null) lines.push(`created_at: ${detail.createdAt ?? extra.created}`);
  if (detail.updatedAt !== null || extra.updated != null) lines.push(`updated_at: ${detail.updatedAt ?? extra.updated}`);
  lines.push(`summary: ${detail.summary.replace(/\n/g, " ")}`, "---", "");
  return lines.join("\n");
}

function renderIssue(detail: IssueDetail, extraSections: string): string {
  const lines = [
    `# ${detail.title}`,
    "",
    "## Description",
    detail.description || "(no description)",
    "",
    "## Acceptance Criteria"
  ];
  for (const item of detail.acceptance) lines.push(`- [ ] ${item}`);
  lines.push("", "## Comments");
  for (const comment of detail.comments) {
    lines.push("", `### ${comment.id} | ${comment.author} | ${comment.createdAt ?? ""}`, "", comment.body);
  }
  if (extraSections.trim().length > 0) lines.push("", extraSections.trim());
  return renderFrontmatter(detail, { created: detail.createdAt, updated: detail.updatedAt }) + `${lines.join("\n")}\n`;
}

async function listMarkdownFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || files.length >= MAX_MARKDOWN_FILES) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md") && !entry.name.startsWith("_")) files.push(full);
    }
  }
  await walk(root, 0);
  return files;
}

export class MarkdownTracker implements TrackerBackend {
  readonly id = "markdown" as const;
  private readonly workspaceRoot: string;
  private readonly trackerRelative: string;

  constructor(options: MarkdownTrackerOptions = {}) {
    this.workspaceRoot = options.workspaceRoot ?? process.env.MATTSKILLS_WORKSPACE ?? process.cwd();
    this.trackerRelative = options.trackerDir ?? MARKDOWN_TRACKER_DIR;
  }

  private async trackerPath(relative = ""): Promise<string> {
    return resolveRealInsideRoot(this.workspaceRoot, relative.length === 0 ? this.trackerRelative : path.join(this.trackerRelative, relative));
  }

  private async hasTracker(): Promise<boolean> {
    try {
      const p = await this.trackerPath();
      return (await stat(p)).isDirectory();
    } catch {
      return false;
    }
  }

  private async readDetail(filePath: string): Promise<IssueDetail> {
    const relative = path.relative(this.workspaceRoot, filePath).replace(/\\/g, "/");
    const text = await readTextInsideRoot(this.workspaceRoot, relative);
    const parsed = parseMarkdownDocument(text);
    const base = path.basename(filePath, ".md");
    return buildDetail(parsed, filePath, base, relative);
  }

  private async loadAll(): Promise<{ details: IssueDetail[]; warnings: string[] }> {
    const warnings: string[] = [];
    if (!(await this.hasTracker())) {
      return { details: [], warnings: [`Markdown tracker directory not found: ${this.trackerRelative}`] };
    }
    const dir = await this.trackerPath();
    const files = await listMarkdownFiles(dir);
    const details: IssueDetail[] = [];
    const seen = new Map<string, string>();
    for (const file of files) {
      try {
        const detail = await this.readDetail(file);
        if (seen.has(detail.id)) {
          throw new DomainError("PARSE_FAILED", `Duplicate issue id ${detail.id} (${seen.get(detail.id)} and ${path.basename(file)})`);
        }
        seen.set(detail.id, path.basename(file));
        details.push(detail);
      } catch (error) {
        warnings.push(`${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    details.sort((a, b) => a.id.localeCompare(b.id));
    return { details, warnings };
  }

  async snapshot(options: { includeClosed?: boolean; limit?: number } = {}): Promise<TrackerSnapshot> {
    const workspace = await resolveWorkspaceContext(this.workspaceRoot).catch(() => null);
    const { details, warnings } = await this.loadAll();
    const filtered = details.filter((detail) => options.includeClosed === true || detail.state !== "closed");
    const limited = filtered.slice(0, Math.max(1, Math.min(options.limit ?? 500, 2000)));
    const maps: MapSummary[] = [];
    for (const detail of details) {
      if (detail.kind === "issue") continue;
      maps.push({
        id: detail.id,
        title: detail.title,
        kind: detail.kind === "map" ? "map" : detail.kind,
        path: detail.path ?? null,
        issueIds: details.filter((entry) => entry.parentId === detail.id).map((entry) => entry.id),
        dataTrust: UNTRUSTED
      });
    }
    const labels = [...new Set(details.flatMap((detail) => detail.labels))].sort();
    const hasTracker = await this.hasTracker();
    return {
      backend: "markdown",
      workspace,
      generatedAt: new Date().toISOString(),
      maps,
      issues: limited.map(toSummary),
      labels,
      capabilities: {
        read: hasTracker,
        write: hasTracker,
        comments: true,
        relations: true,
        ...(hasTracker ? {} : { reason: `未找到 ${this.trackerRelative}；请先初始化 Markdown 跟踪器。` })
      },
      degraded: warnings.length > 0 || !hasTracker,
      warnings,
      dataBoundary: DATA_BOUNDARY
    };
  }

  async listIssues(filter: IssueListFilter = {}): Promise<IssueSummary[]> {
    const { details } = await this.loadAll();
    const state = filter.state ?? "open";
    const search = filter.search?.trim().toLowerCase();
    return details
      .filter((detail) => state === "all" || detail.state === state)
      .filter((detail) => filter.status === undefined || filter.status === "all" || detail.status === filter.status)
      .filter((detail) => filter.kind === undefined || filter.kind === "all" || detail.kind === filter.kind)
      .filter((detail) => filter.label === undefined || detail.labels.includes(filter.label))
      .filter((detail) => search === undefined || search.length === 0 || `${detail.id} ${detail.title} ${detail.description}`.toLowerCase().includes(search))
      .slice(0, Math.max(1, Math.min(filter.limit ?? 200, 2000)))
      .map(toSummary);
  }

  async getIssue(id: string): Promise<IssueDetail> {
    const { details } = await this.loadAll();
    const found = details.find((detail) => detail.id === id);
    if (found === undefined) throw new DomainError("NOT_FOUND", `Issue not found: ${id}`);
    return found;
  }

  async listComments(id: string): Promise<IssueComment[]> {
    return (await this.getIssue(id)).comments;
  }

  private async nextId(prefix: string): Promise<string> {
    const dir = await this.trackerPath();
    const files = await listMarkdownFiles(dir);
    let max = 0;
    for (const file of files) {
      const match = new RegExp(`^${prefix}-(\\d+)$`).exec(path.basename(file, ".md"));
      if (match !== null) max = Math.max(max, Number.parseInt(match[1] ?? "0", 10));
    }
    return `${prefix}-${max + 1}`;
  }

  private async templateFor(kind: IssueKind): Promise<string> {
    if (!(await this.hasTracker())) {
      throw new DomainError("NOT_BOUND", `Markdown tracker is not initialized: ${this.trackerRelative}`);
    }
    const template = kind === "issue" ? TEMPLATE_ISSUE : TEMPLATE_MAP;
    try {
      const target = await resolveRealInsideRoot(this.workspaceRoot, path.join(this.trackerRelative, template));
      await stat(target);
      return template;
    } catch {
      throw new DomainError("TEMPLATE_MISSING", `Missing template ${this.trackerRelative}/${template}; refusing to write with an unknown format.`);
    }
  }

  async createIssue(input: IssueCreateInput): Promise<WriteDisposition> {
    try {
      if (input.title.trim().length === 0) throw new DomainError("VALIDATION", "Issue title is required.");
      const kind = input.kind ?? "issue";
      await this.templateFor(kind);
      const prefix = kind === "issue" ? "ISS" : kind === "explore-map" ? "EXP" : kind === "implement-map" ? "IMP" : "MAP";
      const id = await this.nextId(prefix);
      const now = new Date().toISOString();
      const detail: IssueDetail = {
        id,
        title: input.title.trim(),
        summary: summaryFrom(input.description),
        kind,
        state: "open",
        status: "ready",
        labels: input.labels ?? [],
        parentId: input.parentId ?? null,
        blockedBy: input.blockedBy ?? [],
        createdAt: now,
        updatedAt: now,
        url: null,
        path: `${this.trackerRelative}/${kind === "issue" ? ISSUE_DIR : MAP_DIR}/${safeId(id)}.md`,
        description: input.description,
        acceptance: input.acceptance ?? [],
        comments: [],
        relations: [],
        fingerprint: "",
        rawPath: null,
        dataTrust: UNTRUSTED
      };
      const relative = `${this.trackerRelative}/${kind === "issue" ? ISSUE_DIR : MAP_DIR}/${safeId(id)}.md`;
      await writeTextInsideRoot(this.workspaceRoot, relative, renderIssue(detail, ""));
      const written = await this.getIssue(id);
      return { ok: true, id, fingerprint: written.fingerprint };
    } catch (error) {
      if (error instanceof DomainError) return { ok: false, error: { code: error.code, message: error.message } };
      throw error;
    }
  }

  async updateIssue(input: IssueUpdateInput): Promise<WriteDisposition> {
    try {
      const current = await this.getIssue(input.id);
      const pathRelative = current.path;
      if (pathRelative == null) throw new DomainError("PARSE_FAILED", "Issue has no backing file path.");
      if (input.expectedFingerprint !== undefined && input.expectedFingerprint !== current.fingerprint) {
        throw new DomainError("CONFLICT", "Issue changed since it was read (fingerprint mismatch).");
      }
      const raw = await readTextInsideRoot(this.workspaceRoot, pathRelative);
      const parsed = parseMarkdownDocument(raw);
      const extraSections = extractExtra(parsed.body);
      const next: IssueDetail = {
        ...current,
        title: input.title ?? current.title,
        description: input.description ?? current.description,
        acceptance: input.acceptance ?? current.acceptance,
        labels: input.labels ?? current.labels,
        status: input.status ?? current.status,
        state: input.state ?? (input.status === "closed" ? "closed" : current.state),
        parentId: input.parentId === undefined ? current.parentId : input.parentId,
        blockedBy: input.blockedBy ?? current.blockedBy,
        updatedAt: new Date().toISOString()
      };
      next.summary = summaryFrom(next.description);
      const rendered = applyLineEnding(renderIssue(next, extraSections), parsed.lineage);
      // Guard against an external writer between the read and the rename.
      const latest = await readTextInsideRoot(this.workspaceRoot, pathRelative);
      if (latest !== raw) throw new DomainError("CONFLICT", "Issue file changed during update.");
      await atomicWriteFile(await resolveRealInsideRoot(this.workspaceRoot, pathRelative), rendered);
      const written = await this.getIssue(input.id);
      return { ok: true, id: input.id, fingerprint: written.fingerprint };
    } catch (error) {
      if (error instanceof DomainError) return { ok: false, error: { code: error.code, message: error.message } };
      throw error;
    }
  }

  async addComment(input: CommentCreateInput): Promise<WriteDisposition> {
    const detail = await this.getIssue(input.issueId);
    if (input.body.trim().length === 0) {
      return { ok: false, error: { code: "VALIDATION", message: "Comment body is required." } };
    }
    const comment: IssueComment = {
      id: `c-${Date.now().toString(36)}-${detail.comments.length + 1}`,
      author: input.author ?? "local",
      body: input.body.trim(),
      createdAt: new Date().toISOString(),
      dataTrust: UNTRUSTED
    };
    return this.updateIssue({ id: input.issueId, expectedFingerprint: detail.fingerprint }).then(async (result) => {
      if (!result.ok) return result;
      // updateIssue rewrote identical content; append the comment safely with a fresh fingerprint.
      const fresh = await this.getIssue(input.issueId);
      const pathRelative = fresh.path;
      if (pathRelative == null) return { ok: false, error: { code: "PARSE_FAILED", message: "Issue has no path." } };
      const updated = await this.updateIssueWithComments(input.issueId, [...fresh.comments, comment]);
      return updated;
    });
  }

  private async updateIssueWithComments(id: string, comments: IssueComment[]): Promise<WriteDisposition> {
    try {
      const current = await this.getIssue(id);
      if (current.path == null) throw new DomainError("PARSE_FAILED", "Issue has no path.");
      const raw = await readTextInsideRoot(this.workspaceRoot, current.path);
      const parsed = parseMarkdownDocument(raw);
      const rendered = applyLineEnding(renderIssue({ ...current, comments, updatedAt: new Date().toISOString() }, extractExtra(parsed.body)), parsed.lineage);
      const target = await resolveRealInsideRoot(this.workspaceRoot, current.path);
      await atomicWriteFile(target, rendered);
      return { ok: true, id, fingerprint: createHash("sha256").update(rendered, "utf8").digest("hex") };
    } catch (error) {
      if (error instanceof DomainError) return { ok: false, error: { code: error.code, message: error.message } };
      throw error;
    }
  }
}

export function createMarkdownTracker(options: MarkdownTrackerOptions = {}): TrackerBackend {
  return new MarkdownTracker(options);
}

/** Writes the template guard files so a workspace can safely opt into Markdown tracking. */
export async function initMarkdownTracker(workspaceRoot: string, trackerDir = MARKDOWN_TRACKER_DIR): Promise<string[]> {
  const written: string[] = [];
  await resolveWorkspaceContext(workspaceRoot);
  for (const [relative, content] of [
    [path.join(trackerDir, TEMPLATE_ISSUE), "# Issue template\n\n## Description\n\n## Acceptance Criteria\n\n- [ ] \n\n## Comments\n"],
    [path.join(trackerDir, TEMPLATE_MAP), "# Map template\n\n## Description\n\n## Acceptance Criteria\n\n## Comments\n"],
    [path.join(trackerDir, ISSUE_DIR, ".gitkeep"), ""],
    [path.join(trackerDir, MAP_DIR, ".gitkeep"), ""]
  ] as const) {
    const target = await resolveRealInsideRoot(workspaceRoot, relative);
    try {
      await stat(target);
    } catch {
      await writeTextInsideRoot(workspaceRoot, relative, content);
      written.push(relative.replace(/\\/g, "/"));
    }
  }
  return written;
}

export function markdownDetailExtra(detail: IssueDetail): Record<string, unknown> {
  return isRecord(detail) ? detail : {};
}
