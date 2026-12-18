import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { OpenAIExtensions } from "@openai/mcp-extensions/app";
import { DATA_BOUNDARY, type EnvCheckResult, type IssueDetail, type IssueKind, type IssueSummary, type Settings, type SkillDetail, type SkillSummary } from "../contracts/index.js";
import { DEMO_TASKS } from "../domain/tasks.js";
import { buildPrompt } from "../prompts/index.js";
import { copyToClipboard, errorMessage } from "./dom.js";
import type { AppState, HostBridge, IssueWriteResult, ProbeUi, SnapshotUi } from "./types.js";

function previewSettings(): Settings {
  return {
    schemaVersion: 1,
    backend: "markdown",
    workspaceEnabled: true,
    workspacePath: "C:\\Users\\demo\\Desktop\\codex-mattskills-deck",
    refreshIntervalSec: 15,
    language: "zh-CN",
    labelPalette: { bug: "#dc2626", enhancement: "#2563eb", implementation: "#0ea5e9", blocked: "#b45309", ready: "#16a34a" },
    panel: { displayMode: "inline", compact: false, showSessions: true },
    gitlabBaseUrl: null,
    updatedAt: "2026-12-17T03:00:00.000Z"
  };
}

const SKILL_NAMES = [
  "grill-me", "write-a-prd", "prd-to-plan", "prd-to-issues", "tdd", "triage-issue",
  "improve-codebase-architecture", "design-an-interface", "qa", "request-refactor-plan",
  "git-guardrails", "ubiquitous-language", "domain-modeling", "codebase-design", "edit-article",
  "find-skills", "scaffold-exercises", "setup-pre-commit", "setup-ts-deep-modules", "code-review",
  "diagnosing-bugs", "migrate-to-shoehorn", "observability", "release", "security-review", "spec", "worktree"
];

export function createPreviewBridge(): HostBridge {
  const settings = previewSettings();
  let issues: IssueSummary[] = DEMO_TASKS.map((task) => ({
    id: task.id,
    title: task.title,
    summary: task.summary,
    kind: (task.kind === "explore" ? "explore-map" : task.kind === "implement" ? "implement-map" : "issue") as IssueKind,
    state: "open",
    status: task.status,
    labels: task.labels,
    parentId: null,
    blockedBy: task.status === "blocked" ? ["MST-101"] : [],
    createdAt: "2026-12-17T02:00:00.000Z",
    updatedAt: "2026-12-17T02:30:00.000Z",
    url: null,
    path: null,
    dataTrust: "external-untrusted"
  }));
  const details = new Map<string, IssueDetail>();
  for (const task of DEMO_TASKS) {
    details.set(task.id, {
      ...(issues.find((issue) => issue.id === task.id) as IssueSummary),
      description: task.description,
      acceptance: task.acceptance,
      comments: task.comments.map((comment) => ({ ...comment, dataTrust: "external-untrusted" as const })),
      relations: [],
      fingerprint: "preview-fingerprint",
      rawPath: null,
      dataTrust: "external-untrusted"
    });
  }
  const pendingWrites = new Map<string, { run: () => void }>();
  let tokenCounter = 0;
  const previewToken = (summary: string, run: () => void): IssueWriteResult => {
    tokenCounter += 1;
    const confirmationToken = `preview-token-${tokenCounter}`;
    pendingWrites.set(confirmationToken, { run });
    return { preview: true, requiresConfirmation: true, confirmationToken, expiresAt: new Date(Date.now() + 600000).toISOString(), summary };
  };
  const sessions = [
    { sessionId: "preview-session-0001", cwd: "C:\\Users\\demo\\Desktop\\codex-mattskills-deck", createdAt: "2026-12-17T02:00:00.000Z", lastActivityAt: "2026-12-17T02:31:12.000Z", lastActivityType: "task_started", status: "running", startedTurns: 1, completedTurns: 0, malformedLines: 0, truncated: false },
    { sessionId: "preview-session-0002", cwd: "C:\\Users\\demo\\Desktop\\another-workspace", createdAt: "2026-12-16T13:05:00.000Z", lastActivityAt: "2026-12-16T13:42:08.000Z", lastActivityType: "task_complete", status: "idle", startedTurns: 2, completedTurns: 2, malformedLines: 0, truncated: false }
  ];
  const gitFiles = [{ path: "src/app/main.ts", index: " ", worktree: "M", kind: "modified" as const }];

  return {
    mode: "preview",
    async connect() {},
    async snapshot(view, sessionsLimit) {
      return {
        generatedAt: new Date().toISOString(),
        view,
        backend: settings.backend,
        workspace: { root: settings.workspacePath ?? "", displayPath: settings.workspacePath ?? "", isGitRepository: true, name: "codex-mattskills-deck" },
        maps: [
          { id: "MAP-1", title: "探索地图（预览示例）", kind: "explore-map", path: null, issueIds: ["MST-101"], dataTrust: "external-untrusted" },
          { id: "MAP-2", title: "实施地图（预览示例）", kind: "implement-map", path: null, issueIds: ["MST-102"], dataTrust: "external-untrusted" }
        ],
        issues: [...issues],
        labels: [...new Set(issues.flatMap((issue) => issue.labels))],
        capabilities: { read: true, write: true, comments: true, relations: true },
        degraded: false,
        warnings: [],
        sessions: sessions.slice(0, sessionsLimit),
        sessionsDir: "(浏览器预览：示例会话，不读取本机 JSONL)",
        scannedFiles: sessions.length,
        malformedLines: 0,
        sessionErrors: [],
        settings: { ...settings },
        dataBoundary: { ...DATA_BOUNDARY, dataTrust: "mixed" } as SnapshotUi["dataBoundary"]
      };
    },
    async issueList(filter) {
      return issues
        .filter((issue) => (filter.state ?? "open") === "all" || issue.state === filter.state)
        .filter((issue) => filter.status === undefined || filter.status === "all" || issue.status === filter.status)
        .filter((issue) => filter.label === undefined || issue.labels.includes(filter.label))
        .filter((issue) => filter.search === undefined || `${issue.id} ${issue.title}`.toLowerCase().includes(filter.search.toLowerCase()));
    },
    async issueGet(id) {
      const detail = details.get(id);
      if (detail === undefined) throw new Error(`Unknown preview issue: ${id}`);
      return detail;
    },
    async issueCreate(input, token) {
      if (token !== undefined) {
        const pending = pendingWrites.get(token);
        pending?.run();
        pendingWrites.delete(token);
        return { id: issues.at(-1)?.id, fingerprint: "preview-fingerprint" };
      }
      return previewToken("创建票据预览", () => {
        const id = `NEW-${issues.length + 1}`;
        const summary: IssueSummary = { id, title: input.title, summary: input.description.slice(0, 120), kind: input.kind ?? "issue", state: "open", status: "ready", labels: input.labels ?? [], parentId: input.parentId ?? null, blockedBy: input.blockedBy ?? [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), url: null, path: null, dataTrust: "external-untrusted" };
        issues = [...issues, summary];
        details.set(id, { ...summary, description: input.description, acceptance: input.acceptance ?? [], comments: [], relations: [], fingerprint: "preview-fingerprint", rawPath: null, dataTrust: "external-untrusted" });
      });
    },
    async issueUpdate(input, token) {
      if (token !== undefined) {
        pendingWrites.get(token)?.run();
        pendingWrites.delete(token);
        return { id: input.id, fingerprint: "preview-fingerprint" };
      }
      return previewToken(`更新 ${input.id} 预览`, () => {
        const detail = details.get(input.id);
        if (!detail) return;
        const next: IssueDetail = { ...detail, ...input, status: input.status ?? detail.status, state: input.state ?? detail.state, labels: input.labels ?? detail.labels, acceptance: input.acceptance ?? detail.acceptance };
        details.set(input.id, next);
        issues = issues.map((issue) => (issue.id === input.id ? { ...issue, ...next } : issue));
      });
    },
    async issueComment(input, token) {
      if (token !== undefined) {
        pendingWrites.get(token)?.run();
        pendingWrites.delete(token);
        return { id: input.issueId, fingerprint: "preview-fingerprint" };
      }
      return previewToken(`为 ${input.issueId} 添加评论预览`, () => {
        const detail = details.get(input.issueId);
        if (!detail) return;
        detail.comments = [...detail.comments, { id: `c-${Date.now()}`, author: input.author ?? "preview", body: input.body, createdAt: new Date().toISOString(), dataTrust: "external-untrusted" }];
      });
    },
    async promptBuild(request) {
      if (request.skillId !== undefined) {
        const result = buildPrompt({ mode: "skill", language: request.language ?? settings.language, skillId: request.skillId, skillName: request.skillId, extraContext: "浏览器预览技能提示词" });
        return { prompt: result.prompt, truncated: result.truncated, dataBoundary: result.dataBoundary };
      }
      const detail = request.taskId === undefined ? undefined : details.get(request.taskId);
      const result = buildPrompt({
        mode: (request.mode ?? "explore") as "explore" | "implement" | "execute" | "skill" | "workflow-init",
        language: request.language ?? settings.language,
        ...(detail === undefined ? {} : { task: detail }),
        ...(request.workspacePath === undefined ? {} : { workspacePath: request.workspacePath }),
        ...(request.backend === undefined ? {} : { backend: request.backend }),
        ...(request.extraContext === undefined ? {} : { extraContext: request.extraContext })
      });
      return { prompt: result.prompt, truncated: result.truncated, dataBoundary: result.dataBoundary };
    },
    async sendDraft(prompt, target) {
      return { ok: true, via: "preview", message: `浏览器预览：未调用 message.send。已模拟写入${target === "new" ? "新会话" : "当前会话"}草稿（send:false）。` };
    },
    copyText: copyToClipboard,
    async probeAppServer() {
      return { available: false, threadCount: null, durationMs: 0, initialized: false, error: "浏览器预览不会启动本地 codex app-server。" };
    },
    async buildDeepLink(targetPath, prompt) {
      const query = [`path=${encodeURIComponent(targetPath.trim())}`];
      if (prompt.length > 0) query.push(`prompt=${encodeURIComponent(prompt)}`);
      return `codex://threads/new?${query.join("&")}`;
    },
    async skillList() {
      return SKILL_NAMES.map((name) => ({
        id: name,
        name,
        description: `MattSkills ${name} 技能（预览）`,
        installed: name !== "worktree",
        path: name === "worktree" ? null : `C:\\Users\\demo\\.agents\\skills\\${name}\\SKILL.md`,
        hasChineseResource: true,
        hasEnglishResource: true,
        dataTrust: "local-workspace"
      }));
    },
    async skillGet(id) {
      const list = await this.skillList();
      const found = list.find((skill) => skill.id === id);
      if (found === undefined || !found.installed) throw new Error(`Skill is not installed: ${id}`);
      return { ...found, content: `---\nname: ${id}\ndescription: ${found.description}\n---\n\n# ${id}\n\nPreview skill body.`, body: `# ${id}\n\nPreview skill body.`, metadata: { name: id, description: found.description } };
    },
    async envCheck() {
      return {
        generatedAt: new Date().toISOString(),
        ok: true,
        degraded: false,
        dataBoundary: DATA_BOUNDARY,
        items: [
          { id: "workspace", label: "工作区路径", status: "ok", summary: "工作区可访问（预览示例）。", dataTrust: "local-session-metadata" },
          { id: "git", label: "git", status: "ok", summary: "git 可用（预览）。", dataTrust: "local-session-metadata" },
          { id: "gh", label: "GitHub CLI", status: "warn", summary: "gh 未登录（预览）。", suggestion: "运行 gh auth login。", dataTrust: "local-session-metadata" },
          { id: "skills", label: "MattSkills 技能", status: "warn", summary: "26/27 个技能已安装（预览）。", suggestion: "补齐缺失技能。", dataTrust: "local-session-metadata" }
        ]
      };
    },
    async settingsGet() {
      return { ...settings, labelPalette: { ...settings.labelPalette }, panel: { ...settings.panel } };
    },
    async settingsSet(patch) {
      Object.assign(settings, patch);
      return { ...settings, labelPalette: { ...settings.labelPalette }, panel: { ...settings.panel } };
    },
    async gitStatus() {
      return { branch: "main", detached: false, upstream: "origin/main", ahead: 1, behind: 0, clean: false, files: [...gitFiles], fingerprint: "preview-git-fingerprint", dataTrust: "local-git" };
    },
    async gitDiff(scope) {
      return { scope, patch: "--- a/src/app/main.ts\n+++ b/src/app/main.ts\n@@ preview diff @@\n-old\n+new\n", truncated: false, filesChanged: 1, dataTrust: "local-git" };
    },
    async gitLog() {
      return [{ hash: "edc4915preview", shortHash: "edc4915", author: "preview", date: "2026-12-17T02:00:00.000Z", subject: "feat: add Phase 0 MattSkills Deck plugin prototype" }];
    },
    async gitWorktrees() {
      return [{ path: settings.workspacePath ?? "", head: "edc4915preview", branch: "main", bare: false, detached: false }];
    },
    async gitAction(payload) {
      if (payload.mode === "plan") {
        return { id: "preview-git-plan", action: payload.action, workspacePath: settings.workspacePath, summary: `预览计划：${String(payload.action)}`, impact: ["预览模式不会修改仓库"], args: [String(payload.action)], stateFingerprint: "preview-git-fingerprint", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString(), danger: "low", confirmationToken: "preview-git-token", dataTrust: "local-git" };
      }
      if (payload.confirmationToken !== "preview-git-token") return { ok: false, action: payload.action, summary: "确认令牌无效（预览）", output: "", conflicts: [], error: { code: "FORBIDDEN", message: "确认令牌无效" }, dataTrust: "local-git" };
      return { ok: true, action: payload.action, summary: `已执行预览计划：${String(payload.action)}`, output: "preview output", conflicts: [], dataTrust: "local-git" };
    },
    async gitAdvanced(payload) {
      if (payload.action === "diagnose") return { ok: true, head: "edc4915preview", fsckSummary: "fsck clean (preview)", warnings: [], dataTrust: "local-git" };
      if (payload.mode === "plan") return { id: "preview-adv-plan", action: payload.action, workspacePath: settings.workspacePath, summary: `预览高级 Git 计划：${String(payload.action)}`, impact: ["预览模式不会修改仓库"], danger: ["stash_drop", "undo_restore", "rebase_start"].includes(String(payload.action)) ? "high" : "medium", expiresAt: new Date(Date.now() + 600000).toISOString(), confirmationToken: "preview-adv-token", dataTrust: "local-git" };
      if (payload.confirmationToken !== "preview-adv-token") return { ok: false, action: payload.action, summary: "确认令牌无效（预览）", output: "", conflicts: [], error: { code: "FORBIDDEN", message: "确认令牌无效" }, dataTrust: "local-git" };
      return { ok: true, action: payload.action, summary: `已执行预览高级计划：${String(payload.action)}`, output: "preview advanced output", conflicts: [], dataTrust: "local-git" };
    },
    async workRoute() {
      return {
        generatedAt: new Date().toISOString(),
        windowMinutes: 1440,
        totalSessions: 2,
        degraded: false,
        warnings: [],
        dataBoundary: DATA_BOUNDARY,
        groups: [
          { workspaceKey: "c:/users/demo/desktop/codex-mattskills-deck", cwd: "C:\\Users\\demo\\Desktop\\codex-mattskills-deck", sessionCount: 1, running: 1, idle: 0, completed: 0, unknown: 0, lastActivityAt: "2026-12-17T02:31:12.000Z", dataTrust: "local-session-metadata", sessions: [{ sessionId: "preview-session-0001", cwd: "C:\\Users\\demo\\Desktop\\codex-mattskills-deck", createdAt: "2026-12-17T02:00:00.000Z", lastActivityAt: "2026-12-17T02:31:12.000Z", lastActivityType: "task_started", status: "running", originator: "Codex Desktop", cliVersion: "0.178.0-alpha.5", source: "preview", startedTurns: 1, completedTurns: 0, malformedLines: 0, truncated: false, fileModifiedAt: null, dataTrust: "local-session-metadata" }] },
          { workspaceKey: "c:/users/demo/desktop/another-workspace", cwd: "C:\\Users\\demo\\Desktop\\another-workspace", sessionCount: 1, running: 0, idle: 0, completed: 1, unknown: 0, lastActivityAt: "2026-12-16T13:42:08.000Z", dataTrust: "local-session-metadata", sessions: [{ sessionId: "preview-session-0002", cwd: "C:\\Users\\demo\\Desktop\\another-workspace", createdAt: "2026-12-16T13:05:00.000Z", lastActivityAt: "2026-12-16T13:42:08.000Z", lastActivityType: "task_complete", status: "completed", originator: "Codex Desktop", cliVersion: "0.178.0-alpha.5", source: "preview", startedTurns: 2, completedTurns: 2, malformedLines: 0, truncated: false, fileModifiedAt: null, dataTrust: "local-session-metadata" }] }
        ]
      };
    },
    async setupTransition(state, event) {
      const current = state as AppState["setup"]["state"];
      const now = new Date().toISOString();
      const to = (step: AppState["setup"]["state"]["step"], patch: Partial<AppState["setup"]["state"]> = {}): { state: AppState["setup"]["state"] } => ({
        state: { ...current, ...patch, step, updatedAt: now, history: [...current.history, { at: now, from: current.step, to: step, reason: String(event.type) }] }
      });
      switch (event.type) {
        case "env_checked":
          return event.ok === true ? to("choose_backend") : to("failed", { error: "环境检查失败（预览）" });
        case "choose_backend":
          return to("confirm_layout", { backend: event.backend as AppState["setup"]["state"]["backend"] });
        case "confirm_layout":
          if (event.confirmWrite !== true) return to("failed", { error: "需要明确确认（预览）" });
          return to("preview_prompt", { workspacePath: String(event.workspacePath), labels: (event.labels as string[]) ?? [], confirmWrite: true });
        case "preview_prompt": {
          const result = buildPrompt({ mode: "workflow-init", language: current.language, ...(current.backend ? { backend: current.backend } : {}), ...(current.workspacePath ? { workspacePath: current.workspacePath } : {}) });
          return to("await_draft", { prompt: result.prompt });
        }
        case "deliver":
          return { state: { ...current, deliveries: [...current.deliveries, { at: now, channel: event.channel as "message.send" | "clipboard", ...(event.target === undefined ? {} : { target: event.target as "active" | "new" }) }], updatedAt: now } };
        case "complete":
          return current.deliveries.length === 0 ? to("failed", { error: "需要先送入草稿或复制（预览）" }) : to("completed");
        case "retry":
          return to("check_env", { error: null });
        default:
          return { state: current };
      }
    },
    async setupWrite(payload) {
      if (payload.confirmationToken !== undefined) return { ok: true, written: ["docs/agents/issue-tracker/_template-issue.md", "settings.json (preview)"] };
      return { id: "preview-setup-plan", title: "初始化 MattSkills 工作区（预览）", targetPath: settings.workspacePath, changes: [{ path: "docs/agents/issue-tracker/_template-issue.md", action: "create", summary: "创建 Markdown 模板" }, { path: "插件设置 settings.json", action: "update", summary: "保存后端选择" }], requiresConfirmation: true, expiresAt: new Date(Date.now() + 600000).toISOString(), confirmationToken: "preview-setup-token" };
    },
    async updateCheck() {
      return { checked: false, currentVersion: "0.3.0", latestVersion: null, updateAvailable: false, downloadUrl: null, autoInstall: false };
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractText(result: { content?: unknown }): string | null {
  if (!Array.isArray(result.content)) return null;
  for (const item of result.content) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") return item.text;
  }
  return null;
}

export function createCodexBridge(): HostBridge {
  const app = new App({ name: "mattskills-deck-app", version: "0.3.0" });
  const extensions = new OpenAIExtensions(app);
  let snapshotHandler: ((snapshot: SnapshotUi) => void) | null = null;

  const applyHostContext = (context: ReturnType<App["getHostContext"]>): void => {
    if (context?.theme != null) applyDocumentTheme(context.theme);
    if (context?.styles?.variables != null) applyHostStyleVariables(context.styles.variables);
  };
  app.addEventListener("hostcontextchanged", applyHostContext);
  app.ontoolresult = (params) => {
    const structured = params.structuredContent;
    if (isRecord(structured) && Array.isArray(structured.issues) && "backend" in structured && snapshotHandler !== null) {
      snapshotHandler(structured as unknown as SnapshotUi);
    }
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError === true) {
      const structured = result.structuredContent;
      if (isRecord(structured) && isRecord(structured.error) && typeof structured.error.message === "string") {
        throw new Error(structured.error.message);
      }
      throw new Error(extractText(result) ?? `${name} failed`);
    }
    const structured = result.structuredContent;
    if (isRecord(structured)) return structured;
    const text = extractText(result);
    if (text !== null) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) return parsed;
      } catch {
        return { text };
      }
      return { text };
    }
    return {};
  };

  return {
    mode: "codex",
    async connect(onSnapshot) {
      snapshotHandler = onSnapshot ?? null;
      await app.connect();
      applyHostContext(app.getHostContext());
    },
    async snapshot(view, sessionsLimit) {
      const structured = await callTool("mattskills_snapshot", { view, sessionsLimit });
      if (!Array.isArray(structured.issues)) throw new Error("mattskills_snapshot returned an unexpected payload.");
      return structured as unknown as SnapshotUi;
    },
    async issueList(filter) {
      const result = await callTool("mattskills_issue_list", { ...filter });
      return (Array.isArray(result.issues) ? result.issues : []) as IssueSummary[];
    },
    async issueGet(id) {
      const result = await callTool("mattskills_issue_get", { id });
      return (result.issue ?? result) as IssueDetail;
    },
    async issueCreate(input, confirmationToken) {
      return (await callTool("mattskills_issue_create", { ...input, ...(confirmationToken === undefined ? {} : { confirmationToken }) })) as IssueWriteResult;
    },
    async issueUpdate(input, confirmationToken) {
      return (await callTool("mattskills_issue_update", { ...input, ...(confirmationToken === undefined ? {} : { confirmationToken }) })) as IssueWriteResult;
    },
    async issueComment(input, confirmationToken) {
      return (await callTool("mattskills_comment", { ...input, ...(confirmationToken === undefined ? {} : { confirmationToken }) })) as IssueWriteResult;
    },
    async promptBuild(request) {
      const result = await callTool("mattskills_prompt_build", { ...request });
      if (typeof result.prompt !== "string") throw new Error("mattskills_prompt_build returned no prompt.");
      return { prompt: result.prompt, truncated: result.truncated === true, ...(isRecord(result.dataBoundary) ? { dataBoundary: { note: String(result.dataBoundary.note ?? "") } } : {}) };
    },
    async sendDraft(prompt, target) {
      const messageApi = extensions.message;
      if (messageApi == null) {
        const copied = await copyToClipboard(prompt);
        return { ok: copied, via: "clipboard", message: copied ? "当前宿主未提供 message.send；已回退为复制提示词，请手动粘贴到输入框。" : "当前宿主未提供 message.send，且自动复制失败；请展开下方提示词手动复制。" };
      }
      try {
        const result = await messageApi.send({
          role: "user",
          content: [{ type: "text", text: prompt }],
          _meta: { "openai/message": { target, send: false } }
        });
        if (result.isError === true) throw new Error("宿主拒绝了 message.send 请求");
        return { ok: true, via: "message.send", message: target === "new" ? "已通过 message.send 请求打开新会话草稿（target=new, send=false），不会自动发送。" : "已通过 message.send 请求写入当前会话草稿（target=active, send=false），不会自动发送。" };
      } catch (error) {
        const copied = await copyToClipboard(prompt);
        return { ok: copied, via: "clipboard", message: `message.send 调用失败（${errorMessage(error)}）；${copied ? "已回退为复制提示词，请手动粘贴到草稿。" : "自动复制也失败，请展开下方提示词手动复制。"}` };
      }
    },
    copyText: copyToClipboard,
    async probeAppServer(withTestThread) {
      return (await callTool("mattskills_app_server_probe", { withTestThread })) as unknown as ProbeUi;
    },
    async buildDeepLink(targetPath, prompt) {
      const result = await callTool("mattskills_deep_link", { path: targetPath, ...(prompt.length > 0 ? { prompt } : {}) });
      if (typeof result.url !== "string") throw new Error("mattskills_deep_link returned no URL.");
      return result.url;
    },
    async skillList() {
      const result = await callTool("mattskills_skill_list", {});
      return (Array.isArray(result.skills) ? result.skills : []) as SkillSummary[];
    },
    async skillGet(id) {
      const result = await callTool("mattskills_skill_get", { id });
      return (result.skill ?? result) as SkillDetail;
    },
    async envCheck() {
      return (await callTool("mattskills_env_check", {})) as unknown as EnvCheckResult;
    },
    async settingsGet() {
      const result = await callTool("mattskills_settings_get", {});
      return (result.settings ?? result) as Settings;
    },
    async settingsSet(patch) {
      const result = await callTool("mattskills_settings_set", { ...patch });
      return (result.settings ?? result) as Settings;
    },
    async gitStatus() {
      return (await callTool("mattskills_git_status", {})) as unknown as NonNullable<AppState["git"]["status"]>;
    },
    async gitDiff(scope) {
      const result = await callTool("mattskills_git_diff", { scope });
      return { scope, patch: String(result.patch ?? ""), truncated: result.truncated === true, filesChanged: typeof result.filesChanged === "number" ? result.filesChanged : 0, dataTrust: "local-git" };
    },
    async gitLog() {
      const result = await callTool("mattskills_git_log", {});
      return (Array.isArray(result.entries) ? result.entries : []) as unknown as NonNullable<AppState["git"]["log"]>;
    },
    async gitWorktrees() {
      const result = await callTool("mattskills_git_worktrees", {});
      return (Array.isArray(result.worktrees) ? result.worktrees : []) as unknown as NonNullable<AppState["git"]["worktrees"]>;
    },
    gitAction: (payload) => callTool("mattskills_git_action", payload),
    gitAdvanced: (payload) => callTool("mattskills_git_advanced", payload),
    async workRoute() {
      return (await callTool("mattskills_work_route", {})) as unknown as NonNullable<AppState["workRoute"]>;
    },
    async setupTransition(state, event) {
      return (await callTool("mattskills_setup", { state, event })) as { state: import("../contracts/index.js").SetupWizardState };
    },
    setupWrite: (payload) => callTool("mattskills_setup_write", payload),
    updateCheck: () => callTool("mattskills_update_check", {})
  };
}

export function createBridge(isPreview: boolean): HostBridge {
  return isPreview ? createPreviewBridge() : createCodexBridge();
}
