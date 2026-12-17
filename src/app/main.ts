import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { OpenAIExtensions } from "@openai/mcp-extensions/app";
import "@openai/mcp-extensions/app/styles.css";
import "./styles.css";
import { PROMPT_DATA_BOUNDARY, buildTaskPrompt } from "../domain/prompts.js";
import {
  DEMO_TASKS,
  TASK_STATUS_LABELS,
  type DemoTask,
  type PromptMode,
  type TaskStatus
} from "../domain/tasks.js";

type ViewKind = "global" | "thread";
type DraftTarget = "active" | "new";

interface SessionUi {
  sessionId: string;
  filePath: string;
  cwd: string | null;
  createdAt: string | null;
  lastActivityAt: string | null;
  lastActivityType: string | null;
  status: "running" | "idle" | "unknown" | string;
  startedTurns: number;
  completedTurns: number;
  malformedLines: number;
  truncated: boolean;
}

interface SnapshotUi {
  generatedAt: string;
  view: ViewKind;
  taskCount: number;
  tasks: DemoTask[];
  sessions: SessionUi[];
  sessionsDir: string;
  scannedFiles: number;
  malformedLines: number;
  sessionErrors: string[];
  statusLabels?: Record<string, string>;
}

interface ProbeUi {
  available: boolean;
  threadCount: number | null;
  durationMs: number;
  initialized: boolean;
  error?: string;
  testThread?: {
    id: string;
    cleanedUp: boolean;
    cleanupMethod: string | null;
  };
}

interface DraftResult {
  ok: boolean;
  via: "message.send" | "preview" | "clipboard";
  message: string;
}

interface HostBridge {
  mode: "codex" | "preview";
  connect(onSnapshot: (snapshot: SnapshotUi) => void): Promise<void>;
  snapshot(view: ViewKind, sessionsLimit: number): Promise<SnapshotUi>;
  buildPrompt(taskId: string, mode?: PromptMode): Promise<string>;
  sendDraft(prompt: string, target: DraftTarget): Promise<DraftResult>;
  copyText(text: string): Promise<boolean>;
  probeAppServer(withTestThread: boolean): Promise<ProbeUi>;
  buildDeepLink(path: string, prompt: string): Promise<string>;
}

interface ToastState {
  kind: "ok" | "error" | "info";
  text: string;
}

interface UiState {
  snapshot: SnapshotUi | null;
  selectedTaskId: string | null;
  loading: boolean;
  error: string | null;
  busyAction: string | null;
  toast: ToastState | null;
  lastPrompt: string | null;
  lastPromptTaskId: string | null;
  probing: boolean;
  probe: ProbeUi | null;
  deepLinkPath: string;
  deepLinkUrl: string | null;
  previewTheme: "light" | "dark";
}

const state: UiState = {
  snapshot: null,
  selectedTaskId: null,
  loading: false,
  error: null,
  busyAction: null,
  toast: null,
  lastPrompt: null,
  lastPromptTaskId: null,
  probing: false,
  probe: null,
  deepLinkPath: "",
  deepLinkUrl: null,
  previewTheme: "dark"
};

let toastTimer: number | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatTime(value: string | null): string {
  if (value === null) return "未知时间";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function extractText(result: { content?: unknown }): string | null {
  if (!Array.isArray(result.content)) return null;
  for (const item of result.content) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      return item.text;
    }
  }
  return null;
}

async function copyTextFallback(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Sandboxed iframes can deny the async clipboard API; fall back to execCommand.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "true");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function currentView(): ViewKind {
  return state.snapshot?.view ?? "global";
}

function createPreviewBridge(): HostBridge {
  const previewSessions: SessionUi[] = [
    {
      sessionId: "preview-session-0001",
      filePath: "(browser preview sample)",
      cwd: "C:\\Users\\demo\\Desktop\\codex-mattskills-deck",
      createdAt: "2026-12-17T02:00:00.000Z",
      lastActivityAt: "2026-12-17T02:31:12.000Z",
      lastActivityType: "task_started",
      status: "running",
      startedTurns: 1,
      completedTurns: 0,
      malformedLines: 0,
      truncated: false
    },
    {
      sessionId: "preview-session-0002",
      filePath: "(browser preview sample)",
      cwd: "C:\\Users\\demo\\Desktop\\another-workspace",
      createdAt: "2026-12-16T13:05:00.000Z",
      lastActivityAt: "2026-12-16T13:42:08.000Z",
      lastActivityType: "task_complete",
      status: "idle",
      startedTurns: 2,
      completedTurns: 2,
      malformedLines: 0,
      truncated: false
    }
  ];

  return {
    mode: "preview",
    async connect() {
      return;
    },
    async snapshot(view, sessionsLimit) {
      return {
        generatedAt: new Date().toISOString(),
        view,
        taskCount: DEMO_TASKS.length,
        tasks: [...DEMO_TASKS],
        sessions: previewSessions.slice(0, sessionsLimit),
        sessionsDir: "(浏览器预览：示例会话，不读取本机 JSONL)",
        scannedFiles: previewSessions.length,
        malformedLines: 0,
        sessionErrors: [],
        statusLabels: TASK_STATUS_LABELS
      };
    },
    async buildPrompt(taskId, mode) {
      const task = DEMO_TASKS.find((item) => item.id === taskId);
      if (task === undefined) throw new Error(`Unknown demo task: ${taskId}`);
      return buildTaskPrompt(task, mode);
    },
    async sendDraft(prompt, target) {
      state.lastPrompt = prompt;
      return {
        ok: true,
        via: "preview",
        message: `浏览器预览：未调用 message.send。已模拟写入${target === "new" ? "新会话" : "当前会话"}草稿（send:false），提示词见下方预览。`
      };
    },
    copyText: copyTextFallback,
    async probeAppServer() {
      return {
        available: false,
        threadCount: null,
        durationMs: 0,
        initialized: false,
        error: "浏览器预览不会启动本地 codex app-server；真实宿主中会调用短生命周期探测。"
      };
    },
    async buildDeepLink(path, prompt) {
      const query = [`path=${encodeURIComponent(path.trim())}`];
      if (prompt.length > 0) query.push(`prompt=${encodeURIComponent(prompt)}`);
      return `codex://threads/new?${query.join("&")}`;
    }
  };
}

function createCodexBridge(): HostBridge {
  const app = new App({ name: "mattskills-deck-app", version: "0.1.0" });
  const extensions = new OpenAIExtensions(app);
  let snapshotHandler: ((snapshot: SnapshotUi) => void) | null = null;

  const applyHostContext = (context: ReturnType<App["getHostContext"]>): void => {
    if (context?.theme != null) applyDocumentTheme(context.theme);
    if (context?.styles?.variables != null) applyHostStyleVariables(context.styles.variables);
  };

  app.addEventListener("hostcontextchanged", applyHostContext);
  app.ontoolresult = (params) => {
    const structured = params.structuredContent;
    if (isRecord(structured) && Array.isArray(structured.tasks) && snapshotHandler !== null) {
      snapshotHandler(structured as unknown as SnapshotUi);
    }
  };

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const result = await app.callServerTool({ name, arguments: args });
    if (result.isError) {
      throw new Error(extractText(result) ?? `${name} failed`);
    }
    return result;
  };

  return {
    mode: "codex",
    async connect(onSnapshot) {
      snapshotHandler = onSnapshot;
      await app.connect();
      applyHostContext(app.getHostContext());
    },
    async snapshot(view, sessionsLimit) {
      const result = await callTool("mattskills_snapshot", { view, sessionsLimit });
      const structured = result.structuredContent;
      if (!isRecord(structured) || !Array.isArray(structured.tasks)) {
        throw new Error("mattskills_snapshot returned an unexpected payload.");
      }
      return structured as unknown as SnapshotUi;
    },
    async buildPrompt(taskId, mode) {
      const result = await callTool("mattskills_prompt_build", {
        taskId,
        ...(mode === undefined ? {} : { mode })
      });
      const structured = result.structuredContent;
      if (isRecord(structured) && typeof structured.prompt === "string") {
        return structured.prompt;
      }
      const fallback = extractText(result);
      if (fallback !== null) return fallback;
      throw new Error("mattskills_prompt_build returned no prompt.");
    },
    async sendDraft(prompt, target) {
      const messageApi = extensions.message;
      if (messageApi == null) {
        const copied = await copyTextFallback(prompt);
        return {
          ok: copied,
          via: "clipboard",
          message: copied
            ? "当前宿主未提供 message.send；已回退为复制提示词，请手动粘贴到输入框。"
            : "当前宿主未提供 message.send，且自动复制失败；请展开下方提示词手动复制。"
        };
      }
      try {
        const result = await messageApi.send({
          role: "user",
          content: [{ type: "text", text: prompt }],
          _meta: { "openai/message": { target, send: false } }
        });
        if (result.isError === true) {
          throw new Error("宿主拒绝了 message.send 请求");
        }
        return {
          ok: true,
          via: "message.send",
          message:
            target === "new"
              ? "已通过 message.send 请求打开新会话草稿（target=new, send=false），不会自动发送。"
              : "已通过 message.send 请求写入当前会话草稿（target=active, send=false），不会自动发送；请检查草稿是否与原有内容并存。"
        };
      } catch (error) {
        const copied = await copyTextFallback(prompt);
        return {
          ok: copied,
          via: "clipboard",
          message: `message.send 调用失败（${errorMessage(error)}）；${
            copied ? "已回退为复制提示词，请手动粘贴到草稿。" : "自动复制也失败，请展开下方提示词手动复制。"
          }`
        };
      }
    },
    copyText: copyTextFallback,
    async probeAppServer(withTestThread) {
      const result = await callTool("mattskills_app_server_probe", { withTestThread });
      const structured = result.structuredContent;
      if (!isRecord(structured)) throw new Error("app-server probe returned no structured result.");
      return structured as unknown as ProbeUi;
    },
    async buildDeepLink(path, prompt) {
      const result = await callTool("mattskills_deep_link", {
        path,
        ...(prompt.length > 0 ? { prompt } : {})
      });
      const structured = result.structuredContent;
      if (isRecord(structured) && typeof structured.url === "string") {
        return structured.url;
      }
      throw new Error("mattskills_deep_link returned no URL.");
    }
  };
}

const isPreview =
  window.parent === window ||
  new URLSearchParams(window.location.search).has("preview") ||
  window.location.protocol === "file:";

const bridge: HostBridge = isPreview ? createPreviewBridge() : createCodexBridge();

function selectedTask(): DemoTask | null {
  if (state.snapshot === null) return null;
  return (
    state.snapshot.tasks.find((task) => task.id === state.selectedTaskId) ??
    state.snapshot.tasks[0] ??
    null
  );
}

function showToast(kind: ToastState["kind"], text: string): void {
  state.toast = { kind, text };
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    render();
  }, 9000);
}

function selectDefaultTask(snapshot: SnapshotUi): void {
  if (
    state.selectedTaskId === null ||
    !snapshot.tasks.some((task) => task.id === state.selectedTaskId)
  ) {
    state.selectedTaskId = snapshot.tasks[0]?.id ?? null;
  }
  if (state.deepLinkPath.trim().length === 0) {
    const firstWithCwd = snapshot.sessions.find((session) => session.cwd !== null);
    state.deepLinkPath = firstWithCwd?.cwd ?? "";
  }
}

function acceptSnapshot(snapshot: SnapshotUi): void {
  state.snapshot = snapshot;
  state.error = null;
  selectDefaultTask(snapshot);
  render();
}

async function refresh(): Promise<void> {
  if (state.loading) return;
  state.loading = true;
  state.error = null;
  render();
  try {
    const snapshot = await bridge.snapshot(currentView(), 6);
    acceptSnapshot(snapshot);
  } catch (error) {
    state.error = errorMessage(error);
  } finally {
    state.loading = false;
    render();
  }
}

async function injectPrompt(target: DraftTarget): Promise<void> {
  const task = selectedTask();
  if (task === null || state.busyAction !== null) return;
  state.busyAction = `${target}-prompt`;
  render();
  try {
    const prompt = await bridge.buildPrompt(task.id);
    state.lastPrompt = prompt;
    state.lastPromptTaskId = task.id;
    const result = await bridge.sendDraft(prompt, target);
    showToast(result.ok ? "ok" : "error", result.message);
  } catch (error) {
    showToast("error", `注入失败：${errorMessage(error)}`);
  } finally {
    state.busyAction = null;
    render();
  }
}

async function copyPrompt(): Promise<void> {
  const task = selectedTask();
  if (task === null || state.busyAction !== null) return;
  state.busyAction = "copy";
  render();
  try {
    const prompt = await bridge.buildPrompt(task.id);
    state.lastPrompt = prompt;
    state.lastPromptTaskId = task.id;
    const copied = await bridge.copyText(prompt);
    showToast(
      copied ? "ok" : "error",
      copied
        ? "已复制提示词到剪贴板；未发送任何消息。"
        : "自动复制失败，请展开下方“提示词预览”手动复制。"
    );
  } catch (error) {
    showToast("error", `构建提示词失败：${errorMessage(error)}`);
  } finally {
    state.busyAction = null;
    render();
  }
}

async function probeAppServer(): Promise<void> {
  if (state.probing) return;
  state.probing = true;
  render();
  try {
    state.probe = await bridge.probeAppServer(false);
  } catch (error) {
    state.probe = {
      available: false,
      threadCount: null,
      durationMs: 0,
      initialized: false,
      error: errorMessage(error)
    };
  } finally {
    state.probing = false;
    render();
  }
}

async function makeDeepLink(): Promise<void> {
  const path = state.deepLinkPath.trim();
  if (path.length === 0) {
    showToast("error", "请先填写目标工作区路径。");
    render();
    return;
  }
  const task = selectedTask();
  if (task === null) return;
  state.busyAction = "deep-link";
  render();
  try {
    const prompt = await bridge.buildPrompt(task.id);
    state.lastPrompt = prompt;
    state.lastPromptTaskId = task.id;
    const url = await bridge.buildDeepLink(path, prompt);
    state.deepLinkUrl = url;
    const copied = await bridge.copyText(url);
    showToast(
      copied ? "ok" : "info",
      copied
        ? "已复制 codex://threads/new 深链（实验性，不会自动打开）。请粘贴到浏览器地址栏手工验证。"
        : "已生成实验性深链（未自动打开）；自动复制失败，请从下方手动复制。"
    );
  } catch (error) {
    showToast("error", `生成深链失败：${errorMessage(error)}`);
  } finally {
    state.busyAction = null;
    render();
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: {
    className?: string;
    text?: string;
    title?: string;
    attrs?: Record<string, string>;
    on?: Partial<{
      [E in keyof HTMLElementEventMap]: (event: HTMLElementEventMap[E]) => void;
    }>;
  } = {},
  ...children: Array<Node | string | null | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.className !== undefined) node.className = props.className;
  if (props.text !== undefined) node.textContent = props.text;
  if (props.title !== undefined) node.title = props.title;
  if (props.attrs !== undefined) {
    for (const [key, value] of Object.entries(props.attrs)) {
      node.setAttribute(key, value);
    }
  }
  if (props.on !== undefined) {
    for (const [event, handler] of Object.entries(props.on)) {
      node.addEventListener(event, handler as EventListener);
    }
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(child);
  }
  return node;
}

function button(
  label: string,
  options: {
    variant?: "primary" | "ghost" | "default";
    disabled?: boolean;
    title?: string;
    attrs?: Record<string, string>;
    onClick?: () => void;
  } = {}
): HTMLButtonElement {
  const className =
    options.variant === "primary"
      ? "btn btn-primary cursor-interaction"
      : options.variant === "ghost"
        ? "btn btn-ghost cursor-interaction"
        : "btn cursor-interaction";
  return el("button", {
    className,
    text: label,
    ...(options.title === undefined ? {} : { title: options.title }),
    attrs: { type: "button", ...(options.attrs ?? {}) },
    on: {
      click: () => options.onClick?.()
    }
  }) as HTMLButtonElement;
}

function renderHeader(): HTMLElement {
  const header = el("header", { className: "deck-header" });
  const brand = el(
    "div",
    { className: "brand" },
    el("span", { className: "brand-mark", text: "M", attrs: { "aria-hidden": "true" } }),
    el(
      "div",
      {},
      el("h1", { text: "MattSkills Deck" }),
      el("p", {
        className: "brand-subtitle",
        text: `Phase 0 纵向原型 · ${currentView() === "thread" ? "会话侧面板" : "全局页"}`
      })
    )
  );
  const actions = el("div", { className: "header-actions" });
  actions.append(
    el("span", {
      className: "mode-badge",
      text: bridge.mode === "codex" ? "Codex 宿主" : "浏览器预览",
      title:
        bridge.mode === "codex"
          ? "运行在 Codex MCP App iframe 中"
          : "浏览器直接打开：使用示例会话，不调用 message.send"
    })
  );
  if (bridge.mode === "preview") {
    actions.append(
      button(state.previewTheme === "dark" ? "切换浅色" : "切换深色", {
        variant: "ghost",
        onClick: () => {
          state.previewTheme = state.previewTheme === "dark" ? "light" : "dark";
          document.documentElement.dataset.theme = state.previewTheme;
          render();
        }
      })
    );
  }
  actions.append(
    button(state.loading ? "刷新中…" : "刷新", {
      disabled: state.loading,
      onClick: () => {
        void refresh();
      }
    })
  );
  header.append(brand, actions);
  return header;
}

function statusLabel(status: string): string {
  const labels: Record<string, string> = {
    ...TASK_STATUS_LABELS,
    running: "运行中",
    idle: "空闲",
    unknown: "未知"
  };
  return labels[status] ?? status;
}

function renderTaskList(snapshot: SnapshotUi): HTMLElement {
  const panel = el("section", { className: "panel", attrs: { "aria-label": "演示任务列表" } });
  panel.append(
    el(
      "h2",
      { className: "panel-title" },
      el("span", { text: "演示任务" }),
      el("span", { className: "count-pill", text: String(snapshot.tasks.length) })
    )
  );
  if (snapshot.tasks.length === 0) {
    panel.append(
      el(
        "div",
        { className: "state-box" },
        el("strong", { text: "暂无任务" }),
        el("span", { text: "快照返回了空任务列表。点击“刷新”重试。" })
      )
    );
    return panel;
  }
  const list = el("ul", { className: "task-list" });
  for (const task of snapshot.tasks) {
    const selected = task.id === state.selectedTaskId;
    const item = el(
      "li",
      {},
      el(
        "button",
        {
          className: "task-item cursor-interaction",
          attrs: {
            type: "button",
            "aria-pressed": selected ? "true" : "false",
            "data-task-id": task.id
          },
          on: {
            click: () => {
              state.selectedTaskId = task.id;
              render();
            }
          }
        },
        el("span", { className: "task-item-title", text: task.title }),
        el(
          "span",
          { className: "task-item-meta" },
          el("span", { className: "detail-id", text: task.id }),
          el("span", {
            className: `chip chip-${task.status}`,
            text: statusLabel(task.status)
          }),
          el("span", { className: "chip", text: task.kind })
        )
      )
    );
    list.append(item);
  }
  panel.append(list);
  return panel;
}

function renderTaskDetail(): HTMLElement {
  const panel = el("section", { className: "panel", attrs: { "aria-label": "任务详情" } });
  const task = selectedTask();
  if (task === null) {
    panel.append(
      el(
        "div",
        { className: "state-box" },
        el("strong", { text: "未选择任务" }),
        el("span", { text: "请从左侧任务列表选择一条演示任务。" })
      )
    );
    return panel;
  }

  const busy = state.busyAction !== null;
  const head = el(
    "div",
    { className: "detail-head" },
    el(
      "div",
      { className: "task-item-meta" },
      el("span", { className: "detail-id", text: task.id }),
      el("span", { className: `chip chip-${task.status}`, text: statusLabel(task.status) }),
      el("span", { className: "chip", text: task.kind })
    ),
    el("h2", { className: "detail-title", text: task.title }),
    el("p", { className: "detail-summary", text: task.summary })
  );

  const labels = el(
    "div",
    { className: "detail-section" },
    el("h3", { text: "标签" }),
    el(
      "div",
      { className: "label-row" },
      ...task.labels.map((label) =>
        el("span", {
          className: "chip",
          text: label,
          title: label
        })
      )
    )
  );

  const description = el(
    "div",
    { className: "detail-section" },
    el("h3", { text: "说明（演示数据）" }),
    el("p", { className: "detail-text", text: task.description })
  );

  const acceptance = el(
    "div",
    { className: "detail-section" },
    el("h3", { text: "验收标准" }),
    el(
      "ul",
      { className: "acceptance" },
      ...task.acceptance.map((item) => el("li", { text: item }))
    )
  );

  const comments = el(
    "div",
    { className: "detail-section" },
    el("h3", { text: `评论（${task.comments.length}）` }),
    task.comments.length === 0
      ? el("p", { className: "muted small", text: "暂无评论。" })
      : el(
          "ul",
          { className: "comment-list" },
          ...task.comments.map((comment) =>
            el(
              "li",
              { className: "comment" },
              el("div", {
                className: "comment-meta",
                text: `${comment.author} · ${formatTime(comment.createdAt)}`
              }),
              el("div", { text: comment.body })
            )
          )
        )
  );

  const actions = el(
    "div",
    { className: "actions" },
    button(state.busyAction === "new-prompt" ? "正在打开新会话草稿…" : "注入新会话草稿", {
      variant: "primary",
      disabled: busy,
      title: "message.send target=new, send=false；不会自动发送",
      attrs: { "data-action": "inject-new" },
      onClick: () => {
        void injectPrompt("new");
      }
    }),
    button(state.busyAction === "active-prompt" ? "正在写入当前草稿…" : "注入当前会话草稿", {
      disabled: busy,
      title: "message.send target=active, send=false；不会自动发送",
      attrs: { "data-action": "inject-active" },
      onClick: () => {
        void injectPrompt("active");
      }
    }),
    button(state.busyAction === "copy" ? "复制中…" : "仅复制提示词", {
      disabled: busy,
      attrs: { "data-action": "copy-prompt" },
      onClick: () => {
        void copyPrompt();
      }
    })
  );

  const actionsBlock = el(
    "div",
    {},
    actions,
    el("p", {
      className: "actions-note",
      text: "所有注入均使用 send:false，只请求草稿，不会自动发送；若宿主不支持 message.send 或调用失败，会回退为复制提示词并提示。"
    })
  );

  panel.append(head, description, acceptance, labels, comments, actionsBlock);

  if (state.lastPrompt !== null && state.lastPromptTaskId === task.id) {
    const preview = el(
      "details",
      { className: "prompt-preview", attrs: { open: "" } },
      el("summary", { text: "提示词预览（由 mattskills_prompt_build 生成）" }),
      el("pre", { text: state.lastPrompt, attrs: { "data-testid": "prompt-preview" } })
    );
    panel.append(preview);
  }
  return panel;
}

function renderSessions(snapshot: SnapshotUi): HTMLElement {
  const panel = el("section", { className: "panel", attrs: { "aria-label": "Codex 会话" } });
  panel.append(
    el(
      "h2",
      { className: "panel-title" },
      el("span", { text: "Codex 会话（只读 JSONL）" }),
      el("span", {
        className: "count-pill",
        text: `${snapshot.sessions.length} / ${snapshot.scannedFiles} 文件`
      })
    )
  );

  if (snapshot.sessions.length === 0) {
    panel.append(
      el(
        "div",
        { className: "state-box" },
        el("strong", { text: "未找到可读的会话 JSONL" }),
        el("span", { text: `读取目录：${snapshot.sessionsDir}` }),
        el("span", {
          className: "small",
          text: "这不影响演示任务；会话区域已清晰降级为空状态。"
        })
      )
    );
  } else {
    const list = el("ul", { className: "sessions-list" });
    for (const session of snapshot.sessions) {
      const status = String(session.status);
      const cwd = session.cwd ?? "(未知 cwd)";
      const meta = [
        statusLabel(status),
        session.lastActivityType ?? "无活动记录",
        `${session.startedTurns} 次开始 / ${session.completedTurns} 次结束`
      ].join(" · ");
      list.append(
        el(
          "li",
          { className: "session-row", attrs: { "data-session-id": session.sessionId }, title: meta },
          el("span", { className: `chip chip-${status}`, text: statusLabel(status) }),
          el("span", { className: "session-cwd", text: cwd, title: cwd }),
          el("span", { className: "session-time", text: formatTime(session.lastActivityAt) }),
          el("span", {
            className: "session-id",
            text: `${session.sessionId}${session.malformedLines > 0 ? ` · 跳过 ${session.malformedLines} 行` : ""}${session.truncated ? " · 已截断" : ""}`,
            title: session.sessionId
          })
        )
      );
    }
    panel.append(list);
  }

  if (snapshot.malformedLines > 0 || snapshot.sessionErrors.length > 0) {
    panel.append(
      el("p", {
        className: "muted small",
        text: `防御性解析：跳过 ${snapshot.malformedLines} 行无效 JSON，${snapshot.sessionErrors.length} 个文件/目录读取错误。`
      })
    );
  }
  return panel;
}

function renderDiagnostics(snapshot: SnapshotUi | null): HTMLElement {
  const panel = el("section", { className: "panel", attrs: { "aria-label": "诊断与新会话深链" } });
  panel.append(el("h2", { className: "panel-title" }, el("span", { text: "诊断（可选）" })));

  const probeRow = el("div", { className: "diag-row" });
  probeRow.append(
    button(state.probing ? "探测中…" : "探测 codex app-server", {
      disabled: state.probing,
      attrs: { "data-action": "probe-app-server" },
      onClick: () => {
        void probeAppServer();
      }
    }),
    el("span", {
      className: "muted small",
      text: "启动短生命周期进程，调用 initialize + thread/list 后关闭；不创建线程。"
    })
  );
  panel.append(probeRow);

  if (state.probe !== null) {
    const probe = state.probe;
    const text = probe.available
      ? `可用：列出 ${probe.threadCount ?? 0} 个线程，耗时 ${probe.durationMs}ms，initialized=${String(probe.initialized)}。`
      : `不可用：${(probe.error ?? "未知错误").replace(/[。.]+$/, "")}。已降级为上方只读 JSONL 会话读取。`;
    panel.append(
      el("p", {
        className: "diag-result",
        text,
        attrs: { "data-ok": probe.available ? "true" : "false", "data-testid": "probe-result" }
      })
    );
  }

  const linkRow = el("div", { className: "diag-row" });
  const input = el("input", {
    className: "inline-input cursor-interaction",
    attrs: {
      type: "text",
      value: state.deepLinkPath,
      placeholder: "目标工作区绝对路径",
      "aria-label": "目标工作区路径",
      "data-testid": "deeplink-path"
    },
    on: {
      input: (event) => {
        state.deepLinkPath = (event.target as HTMLInputElement).value;
      }
    }
  }) as HTMLInputElement;
  input.value = state.deepLinkPath;
  linkRow.append(
    input,
    button(state.busyAction === "deep-link" ? "生成中…" : "生成并复制深链", {
      disabled: state.busyAction !== null,
      title: "生成 codex://threads/new?path=...&prompt=...，仅复制，不自动打开",
      attrs: { "data-action": "make-deeplink" },
      onClick: () => {
        void makeDeepLink();
      }
    })
  );
  panel.append(
    el("p", {
      className: "muted small",
      text: "实验性深链：不会自动打开；复制后可手动粘贴到浏览器地址栏验证 codex:// 处理器是否可用。"
    }),
    linkRow
  );
  if (state.deepLinkUrl !== null) {
    panel.append(
      el("pre", {
        className: "prompt-preview",
        text: state.deepLinkUrl,
        attrs: { "data-testid": "deeplink-result", style: "margin-top:6px;padding:6px 8px;border:1px solid var(--border);border-radius:8px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px" }
      })
    );
  }
  if (snapshot !== null && snapshot.sessionErrors.length > 0) {
    panel.append(
      el("p", { className: "diag-result", text: `会话读取警告：${snapshot.sessionErrors.join("；")}` })
    );
  }
  return panel;
}

function render(): void {
  const root = document.getElementById("app");
  if (root === null) return;
  root.replaceChildren();
  root.setAttribute("aria-busy", state.loading ? "true" : "false");

  const deck = el("div", { className: "deck" });
  deck.append(renderHeader());

  if (state.toast !== null) {
    deck.append(
      el("div", {
        className: "toast",
        text: state.toast.text,
        attrs: {
          role: state.toast.kind === "error" ? "alert" : "status",
          "aria-live": "polite",
          "data-kind": state.toast.kind,
          "data-testid": "toast"
        }
      })
    );
  }

  if (state.error !== null) {
    const box = el(
      "div",
      { className: "state-box", attrs: { role: "alert", "data-testid": "error-state" } },
      el("strong", { text: "加载失败" }),
      el("span", { text: state.error }),
      button("重试", {
        onClick: () => {
          void refresh();
        }
      })
    );
    deck.append(box);
  } else if (state.snapshot === null) {
    deck.append(
      el(
        "div",
        { className: "state-box", attrs: { "data-testid": "loading-state" } },
        el("strong", { text: state.loading ? "正在加载演示快照…" : "尚未加载快照" }),
        el("span", { text: "若长时间没有内容，请点击“刷新”。" })
      )
    );
  } else {
    const main = el("main", { className: "deck-main" });
    main.append(renderTaskList(state.snapshot), renderTaskDetail());
    deck.append(main, renderSessions(state.snapshot), renderDiagnostics(state.snapshot));
  }

  deck.append(
    el("footer", {
      className: "deck-footer",
      text: `数据边界：演示任务为假数据（Phase 0）；会话字段来自本机只读扫描；提示词通过草稿写入，不自动发送。${PROMPT_DATA_BOUNDARY}`
    })
  );
  root.append(deck);
}

async function bootstrap(): Promise<void> {
  if (isPreview) {
    const prefersDark =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    state.previewTheme = prefersDark ? "dark" : "light";
    document.documentElement.dataset.theme = state.previewTheme;
  }
  render();
  try {
    await bridge.connect((snapshot) => {
      acceptSnapshot(snapshot);
    });
  } catch (error) {
    state.error = `无法连接宿主：${errorMessage(error)}`;
    render();
    return;
  }
  await refresh();
}

void bootstrap();
