import type { IssueDetail, IssueSummary, LanguageCode, Settings } from "../contracts/index.js";
import type { I18nKey } from "../i18n/index.js";

export interface IssueFilterState {
  status: string;
  label: string;
  search: string;
}

export function filterIssues(issues: IssueSummary[], filter: IssueFilterState): IssueSummary[] {
  const search = filter.search.trim().toLowerCase();
  return issues
    .filter((issue) => filter.status === "all" || filter.status === "" || issue.status === filter.status)
    .filter((issue) => filter.label === "all" || filter.label === "" || issue.labels.includes(filter.label))
    .filter((issue) => search.length === 0 || `${issue.id} ${issue.title} ${issue.summary}`.toLowerCase().includes(search));
}

export function groupIssuesByStatus(issues: IssueSummary[]): Record<string, IssueSummary[]> {
  const groups: Record<string, IssueSummary[]> = {};
  for (const issue of issues) {
    const key = issue.status;
    (groups[key] ??= []).push(issue);
  }
  return groups;
}

export function formatTime(value: string | null, language: LanguageCode): string {
  if (value === null) return language === "en-US" ? "unknown time" : "未知时间";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(language, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

export function statusLabel(status: string, t: (key: I18nKey) => string): string {
  const key = `task.${status}` as I18nKey;
  const known: Record<string, I18nKey> = {
    ready: "task.ready",
    in_progress: "task.in_progress",
    blocked: "task.blocked",
    closed: "task.closed",
    unknown: "task.unknown"
  };
  return known[status] === undefined ? status : t(known[status] ?? key);
}

export function sessionStatusLabel(status: string, t: (key: I18nKey) => string): string {
  const map: Record<string, I18nKey> = {
    running: "workroute.running",
    idle: "workroute.idle",
    completed: "workroute.completed",
    unknown: "workroute.unknown"
  };
  return map[status] === undefined ? status : t(map[status]);
}

export function labelColor(label: string, palette: Record<string, string>): string | null {
  const exact = palette[label] ?? palette[label.toLowerCase()];
  return exact !== undefined && /^#[0-9a-fA-F]{6}$/.test(exact) ? exact : null;
}

export function installedSkillCount(skills: Array<{ installed: boolean }>): number {
  return skills.filter((skill) => skill.installed).length;
}

export function truncateText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

export function promptModeForIssue(issue: Pick<IssueDetail, "kind">): "explore" | "implement" | "execute" {
  if (issue.kind === "explore-map") return "explore";
  if (issue.kind === "implement-map") return "implement";
  return "execute";
}

export function settingsEqual(a: Settings, b: Settings): boolean {
  return JSON.stringify({ ...a, updatedAt: "" }) === JSON.stringify({ ...b, updatedAt: "" });
}

export function parsePathList(value: string): string[] {
  return value.split(/[\n,]+/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export function paletteEntries(settings: Settings): Array<{ label: string; color: string }> {
  const labels = new Set([...Object.keys(settings.labelPalette), "bug", "enhancement", "implementation", "blocked", "ready"]);
  return [...labels].map((label) => ({ label, color: settings.labelPalette[label] ?? "#64748b" }));
}
