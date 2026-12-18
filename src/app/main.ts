import "@openai/mcp-extensions/app/styles.css";
import "./styles.css";
import type { SetupWizardState } from "../contracts/index.js";
import { createTranslator, type I18nKey, type Translate } from "../i18n/index.js";
import { createBridge } from "./bridge.js";
import { button, el, errorMessage } from "./dom.js";
import { filterIssues } from "./format.js";
import type { AppState, AppTab, HostBridge, PendingConfirmation, SnapshotUi, ToastState, ViewKind } from "./types.js";
import { renderEnvSettings } from "./views/envSettings.js";
import { renderGit } from "./views/git.js";
import { renderNewRequest } from "./views/newRequest.js";
import { freshSetupState, renderSetup } from "./views/setup.js";
import { renderSkills } from "./views/skills.js";
import { renderTasks } from "./views/tasks.js";
import { renderWorkRoute } from "./views/workroute.js";
import type { ViewContext } from "./views/context.js";

const isPreview =
  window.parent === window ||
  new URLSearchParams(window.location.search).has("preview") ||
  window.location.protocol === "file:";

const bridge: HostBridge = createBridge(isPreview);

const state: AppState = {
  tab: "tasks",
  snapshot: null,
  selectedIssueId: null,
  issueFilter: { status: "all", label: "all", search: "" },
  issueDetail: null,
  loading: false,
  error: null,
  busy: null,
  toast: null,
  lastPrompt: null,
  lastPromptTitle: null,
  pending: null,
  skills: null,
  skillDetail: null,
  env: null,
  settingsDraft: null,
  newRequest: { mode: "explore", workspace: "", prompt: null },
  git: {
    status: null,
    diff: null,
    diffScope: "working",
    log: null,
    worktrees: null,
    action: "stage",
    paths: "",
    message: "",
    remote: "",
    branch: "",
    plan: null,
    execution: null,
    advancedAction: "diagnose",
    advancedRef: "",
    advancedIndex: "",
    advancedAck: "",
    advancedResult: null,
    advancedPlan: null
  },
  workRoute: null,
  setup: { state: freshSetupState(), envOk: null, backend: "markdown", workspacePath: "", labels: "", confirmWrite: false, plan: null, applyResult: null },
  previewTheme: "dark",
  probe: null,
  deepLinkPath: "",
  deepLinkUrl: null
};

let toastTimer: number | null = null;
let refreshTimer: number | null = null;

function currentView(): ViewKind {
  return state.snapshot?.view ?? (isPreview ? "global" : "global");
}

function currentT(): Translate {
  return createTranslator(state.snapshot?.settings.language ?? "zh-CN").t;
}

function toast(kind: ToastState["kind"], text: string): void {
  state.toast = { kind, text };
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    state.toast = null;
    render();
  }, 9000);
  render();
}

function update(mutator: (draft: AppState) => void): void {
  mutator(state);
  render();
}

async function run(label: string, action: () => Promise<void>): Promise<void> {
  if (state.busy !== null) return;
  state.busy = label;
  render();
  try {
    await action();
  } catch (error) {
    toast("error", `${label}: ${errorMessage(error)}`);
  } finally {
    state.busy = null;
    render();
  }
}

function acceptSnapshot(snapshot: SnapshotUi): void {
  state.snapshot = snapshot;
  state.error = null;
  if (state.settingsDraft === null) state.settingsDraft = { ...snapshot.settings, labelPalette: { ...snapshot.settings.labelPalette }, panel: { ...snapshot.settings.panel } };
  if (state.newRequest.workspace.trim().length === 0 && snapshot.workspace !== null) state.newRequest.workspace = snapshot.workspace.root;
  if (state.deepLinkPath.trim().length === 0 && snapshot.workspace !== null) state.deepLinkPath = snapshot.workspace.root;
  if (state.setup.workspacePath.trim().length === 0 && snapshot.workspace !== null) state.setup.workspacePath = snapshot.workspace.root;
  if (state.selectedIssueId === null || !snapshot.issues.some((issue) => issue.id === state.selectedIssueId)) {
    state.selectedIssueId = snapshot.issues[0]?.id ?? null;
    state.issueDetail = null;
  }
  scheduleRefresh();
}

async function refreshSnapshot(): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  try {
    const snapshot = await bridge.snapshot(currentView(), 6);
    acceptSnapshot(snapshot);
    if (state.selectedIssueId !== null) {
      try {
        state.issueDetail = await bridge.issueGet(state.selectedIssueId);
      } catch {
        state.issueDetail = null;
      }
    }
  } catch (error) {
    state.error = errorMessage(error);
  } finally {
    state.loading = false;
    render();
  }
}

async function selectIssue(id: string): Promise<void> {
  state.selectedIssueId = id;
  state.issueDetail = null;
  render();
  try {
    state.issueDetail = await bridge.issueGet(id);
  } catch (error) {
    toast("error", `票据详情加载失败：${errorMessage(error)}`);
  }
  render();
}

async function loadGit(): Promise<void> {
  if (state.snapshot?.workspace === null || state.snapshot === null) return;
  const [status, diff, log, worktrees] = await Promise.all([
    bridge.gitStatus(),
    bridge.gitDiff(state.git.diffScope),
    bridge.gitLog(),
    bridge.gitWorktrees()
  ]);
  state.git.status = status;
  state.git.diff = diff.truncated ? `${diff.patch}\n[truncated]` : diff.patch;
  state.git.log = log;
  state.git.worktrees = worktrees;
}

async function loadWorkRoute(): Promise<void> {
  state.workRoute = await bridge.workRoute();
}

async function loadTabData(tab: AppTab): Promise<void> {
  const workspace = state.snapshot?.workspace?.root;
  if (tab === "skills" && state.skills === null) {
    state.skills = await bridge.skillList();
  } else if (tab === "env") {
    if (state.env === null) state.env = await bridge.envCheck();
    if (state.settingsDraft === null && state.snapshot !== null) state.settingsDraft = { ...state.snapshot.settings, labelPalette: { ...state.snapshot.settings.labelPalette }, panel: { ...state.snapshot.settings.panel } };
  } else if (tab === "git" && workspace !== undefined && state.git.status === null) {
    await loadGit();
  } else if (tab === "workroute" && state.workRoute === null) {
    await loadWorkRoute();
  }
}

function scheduleRefresh(): void {
  if (refreshTimer !== null) window.clearInterval(refreshTimer);
  const seconds = state.snapshot?.settings.refreshIntervalSec ?? 15;
  refreshTimer = window.setInterval(() => {
    if (document.hidden || state.loading || state.busy !== null || state.pending !== null || isPreview) return;
    void refreshSnapshot();
  }, Math.max(5, seconds) * 1000);
}

const ctx: ViewContext = {
  state,
  get t(): Translate {
    return currentT();
  },
  bridge,
  update,
  run,
  toast,
  refreshSnapshot,
  selectIssue,
  showPrompt(prompt: string, title: string) {
    update((draft) => {
      draft.lastPrompt = prompt;
      draft.lastPromptTitle = title;
    });
  },
  async injectDraft(prompt: string, target: "active" | "new") {
    await run(`inject-${target}`, async () => {
      update((draft) => {
        draft.lastPrompt = prompt;
      });
      const result = await bridge.sendDraft(prompt, target);
      toast(result.ok ? "ok" : "error", result.message);
    });
  },
  async copyPrompt(prompt: string) {
    await run("copy", async () => {
      const copied = await bridge.copyText(prompt);
      toast(copied ? "ok" : "error", copied ? currentT()("action.copied") : currentT()("prompt.clipboardFailed"));
    });
  },
  requestConfirmation(pending: PendingConfirmation) {
    update((draft) => {
      draft.pending = pending;
    });
  },
  loadGit,
  loadWorkRoute
};

const TABS: Array<{ id: AppTab; key: I18nKey }> = [
  { id: "tasks", key: "nav.tasks" },
  { id: "skills", key: "nav.skills" },
  { id: "new", key: "nav.new" },
  { id: "env", key: "nav.env" },
  { id: "git", key: "nav.git" },
  { id: "workroute", key: "nav.workroute" },
  { id: "setup", key: "nav.setup" }
];

function renderHeader(t: Translate): HTMLElement {
  const header = el("header", { className: "deck-header" });
  const brand = el(
    "div",
    { className: "brand" },
    el("span", { className: "brand-mark", text: "M", attrs: { "aria-hidden": "true" } }),
    el("div", {}, el("h1", { text: t("app.title") }), el("p", { className: "brand-subtitle", text: t("app.subtitle") }))
  );
  const actions = el("div", { className: "header-actions" });
  actions.append(el("span", { className: "mode-badge", text: bridge.mode === "codex" ? t("app.codexHost") : t("app.preview") }));
  if (isPreview) {
    actions.append(
      button(state.previewTheme === "dark" ? t("theme.light") : t("theme.dark"), {
        variant: "ghost",
        onClick: () => {
          state.previewTheme = state.previewTheme === "dark" ? "light" : "dark";
          document.documentElement.dataset.theme = state.previewTheme;
          render();
        }
      })
    );
  }
  actions.append(button(state.loading ? `${t("action.refresh")}…` : t("action.refresh"), { disabled: state.loading, onClick: () => void refreshSnapshot() }));
  header.append(brand, actions);
  return header;
}

function renderNav(t: Translate): HTMLElement {
  const nav = el("nav", { className: "tabs", attrs: { "aria-label": "MattSkills Deck pages" } });
  for (const tab of TABS) {
    nav.append(
      button(t(tab.key), {
        variant: state.tab === tab.id ? "primary" : "ghost",
        attrs: { "aria-current": state.tab === tab.id ? "page" : "false", "data-tab": tab.id },
        onClick: () => {
          update((draft) => {
            draft.tab = tab.id;
            draft.pending = null;
          });
          void run(`load-${tab.id}`, async () => {
            await loadTabData(tab.id);
          });
        }
      })
    );
  }
  return nav;
}

function renderStatus(t: Translate): HTMLElement {
  const snapshot = state.snapshot;
  if (snapshot === null) return el("div", { className: "status-bar", text: t("state.loading") });
  const bits = [
    `backend: ${snapshot.backend}`,
    snapshot.workspace === null ? t("state.unbound") : `workspace: ${snapshot.workspace.name}`,
    snapshot.capabilities.write ? "写操作：可用（需预览确认）" : `${t("state.readOnly")}${snapshot.capabilities.reason ? ` — ${snapshot.capabilities.reason}` : ""}`,
    snapshot.degraded ? t("state.degraded") : null
  ].filter((part): part is string => part !== null);
  return el("div", { className: "status-bar", text: bits.join(" · ") });
}

function renderPending(): HTMLElement | null {
  const pending = state.pending;
  if (pending === null) return null;
  return el(
    "div",
    { className: "confirm-box", attrs: { role: "alertdialog", "aria-label": "写入确认" } },
    el("strong", { text: `确认：${pending.title}` }),
    el("p", { className: "detail-text", text: pending.summary }),
    el("p", { className: "muted small", text: `令牌将在 ${pending.expiresAt || "计划过期时间"} 过期；确认前不会写入任何数据。` }),
    el(
      "div",
      { className: "actions" },
      button("确认执行", {
        variant: "danger",
        disabled: state.busy !== null,
        attrs: { "data-action": "confirm-pending" },
        onClick: () => {
          const current = state.pending;
          if (current === null) return;
          void run("confirm-write", async () => {
            try {
              await current.run(current.token);
            } finally {
              update((draft) => {
                draft.pending = null;
              });
            }
          });
        }
      }),
      button("取消", { onClick: () => update((draft) => { draft.pending = null; }) })
    )
  );
}

function renderContent(): HTMLElement {
  switch (state.tab) {
    case "tasks":
      return renderTasks(ctx);
    case "skills":
      return renderSkills(ctx);
    case "new":
      return renderNewRequest(ctx);
    case "env":
      return renderEnvSettings(ctx);
    case "git":
      return renderGit(ctx);
    case "workroute":
      return renderWorkRoute(ctx);
    case "setup":
      return renderSetup(ctx);
    default:
      return el("div");
  }
}

function render(): void {
  const root = document.getElementById("app");
  if (root === null) return;
  const t = currentT();
  root.replaceChildren();
  root.setAttribute("aria-busy", state.loading || state.busy !== null ? "true" : "false");
  const deck = el("div", { className: "deck" });
  deck.append(renderHeader(t), renderNav(t), renderStatus(t));
  if (state.toast !== null) {
    deck.append(el("div", { className: "toast", text: state.toast.text, attrs: { role: state.toast.kind === "error" ? "alert" : "status", "aria-live": "polite", "data-kind": state.toast.kind, "data-testid": "toast" } }));
  }
  const pending = renderPending();
  if (pending !== null) deck.append(pending);
  if (state.error !== null) {
    deck.append(
      el("div", { className: "state-box", attrs: { role: "alert", "data-testid": "error-state" } },
        el("strong", { text: t("state.error") }),
        el("span", { text: state.error }),
        button(t("action.retry"), { onClick: () => void refreshSnapshot() })
      )
    );
  } else if (state.snapshot === null) {
    deck.append(
      el("div", { className: "state-box", attrs: { "data-testid": "loading-state" } },
        el("strong", { text: state.loading ? t("state.loading") : t("state.unbound") }),
        el("span", { text: t("action.refresh") })
      )
    );
  } else {
    deck.append(el("main", { className: "deck-body" }, renderContent()));
  }
  deck.append(el("footer", { className: "deck-footer", text: `${t("prompt.boundary")} · ${state.snapshot?.dataBoundary.note ?? ""}` }));
  root.append(deck);
}

async function bootstrap(): Promise<void> {
  if (isPreview) {
    const prefersDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
    state.previewTheme = prefersDark ? "dark" : "light";
    document.documentElement.dataset.theme = state.previewTheme;
  }
  render();
  try {
    await bridge.connect((snapshot) => {
      acceptSnapshot(snapshot);
      render();
    });
  } catch (error) {
    state.error = `无法连接宿主：${errorMessage(error)}`;
    render();
    return;
  }
  await refreshSnapshot();
}

void bootstrap();
