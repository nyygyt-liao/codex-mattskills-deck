import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import {
  BACKEND_IDS,
  DATA_BOUNDARY,
  DomainError,
  SETTINGS_SCHEMA_VERSION,
  type BackendId,
  type LanguageCode,
  type SetupStep,
  type SetupWizardState,
  type WritePreviewPlan
} from "../contracts/index.js";
import { initMarkdownTracker, MARKDOWN_TRACKER_DIR } from "../tracker/markdown/index.js";
import { buildPrompt } from "../prompts/index.js";
import { SettingsStore } from "../settings/index.js";
import { resolveWorkspaceContext } from "../workspace/index.js";

export type SetupEvent =
  | { type: "env_checked"; ok: boolean; error?: string }
  | { type: "choose_backend"; backend: BackendId }
  | { type: "confirm_layout"; workspacePath: string; labels: string[]; confirmWrite: boolean }
  | { type: "preview_prompt" }
  | { type: "deliver"; channel: "message.send" | "clipboard"; target?: "active" | "new" }
  | { type: "complete" }
  | { type: "fail"; error: string }
  | { type: "retry" }
  | { type: "back" };

const nowIso = (): string => new Date().toISOString();

export function createSetupWizard(language: LanguageCode = "zh-CN"): SetupWizardState {
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    step: "check_env",
    backend: null,
    workspacePath: null,
    language,
    labels: [],
    confirmWrite: false,
    prompt: null,
    deliveries: [],
    error: null,
    history: [],
    updatedAt: nowIso()
  };
}

function move(state: SetupWizardState, to: SetupStep, reason: string): SetupWizardState {
  const at = nowIso();
  return {
    ...state,
    step: to,
    error: to === "failed" ? state.error : null,
    history: [...state.history.slice(-49), { at, from: state.step, to, reason }],
    updatedAt: at
  };
}

/** Pure state machine. It never sends messages or writes files by itself. */
export function transitionSetup(state: SetupWizardState, event: SetupEvent): SetupWizardState {
  const fail = (message: string): SetupWizardState => ({ ...state, step: "failed", error: message, updatedAt: nowIso(), history: [...state.history, { at: nowIso(), from: state.step, to: "failed", reason: message }] });
  switch (event.type) {
    case "back": {
      const order: SetupStep[] = ["check_env", "choose_backend", "confirm_layout", "preview_prompt", "await_draft", "completed"];
      const index = order.indexOf(state.step);
      if (index <= 0) return state;
      const target = order[index - 1] ?? "check_env";
      return { ...state, step: target, error: null, history: [...state.history, { at: nowIso(), from: state.step, to: target, reason: "back" }], updatedAt: nowIso() };
    }
    case "fail":
      return fail(event.error);
    case "retry": {
      if (state.step !== "failed") return state;
      const previous = [...state.history].reverse().find((entry) => entry.to !== "failed");
      return { ...state, step: previous?.to ?? "check_env", error: null, updatedAt: nowIso(), history: [...state.history, { at: nowIso(), from: "failed", to: previous?.to ?? "check_env", reason: "retry" }] };
    }
    default:
      break;
  }
  if (state.step === "failed") return state;
  switch (event.type) {
    case "env_checked":
      if (state.step !== "check_env") return fail(`env_checked is only valid in check_env (current: ${state.step})`);
      if (!event.ok) return fail(event.error ?? "环境检查存在失败项，请修复后重试。");
      return move(state, "choose_backend", "env ok");
    case "choose_backend":
      if (state.step !== "choose_backend") return fail(`choose_backend is only valid in choose_backend (current: ${state.step})`);
      if (!(BACKEND_IDS as readonly string[]).includes(event.backend)) return fail(`Unknown backend: ${String(event.backend)}`);
      return { ...move(state, "confirm_layout", `backend=${event.backend}`), backend: event.backend };
    case "confirm_layout": {
      if (state.step !== "confirm_layout") return fail(`confirm_layout is only valid in confirm_layout (current: ${state.step})`);
      if (event.workspacePath.trim().length === 0) return fail("Workspace path is required.");
      if (!event.confirmWrite) return fail("Layout confirmation requires explicit confirmWrite: true (preview only, no write yet).");
      const labels = [...new Set(event.labels.map((label) => label.trim()).filter((label) => /^[a-zA-Z0-9_-]+$/.test(label)))];
      return { ...move(state, "preview_prompt", `workspace=${event.workspacePath}`), workspacePath: event.workspacePath.trim(), labels, confirmWrite: true };
    }
    case "preview_prompt": {
      if (state.step !== "preview_prompt") return fail(`preview_prompt is only valid in preview_prompt (current: ${state.step})`);
      if (state.backend === null || state.workspacePath === null) return fail("Backend and workspace must be selected before generating the prompt.");
      const prompt = buildPrompt({
        mode: "workflow-init",
        language: state.language,
        backend: state.backend,
        workspacePath: state.workspacePath,
        extraContext: state.labels.length > 0 ? `Labels: ${state.labels.join(", ")}` : "Labels: (defaults)"
      }).prompt;
      return { ...move(state, "await_draft", "prompt preview generated"), prompt };
    }
    case "deliver": {
      if (state.step !== "await_draft") return fail(`deliver is only valid in await_draft (current: ${state.step})`);
      if (event.channel === "message.send" && event.target === undefined) return fail("message.send delivery requires an explicit target (active|new).");
      return {
        ...state,
        deliveries: [...state.deliveries, { at: nowIso(), channel: event.channel, ...(event.target === undefined ? {} : { target: event.target }) }],
        updatedAt: nowIso()
      };
    }
    case "complete":
      if (state.step !== "await_draft") return fail(`complete is only valid in await_draft (current: ${state.step})`);
      if (state.deliveries.length === 0) return fail("At least one explicit draft/clipboard delivery is required before completing.");
      return move(state, "completed", "delivered");
    default:
      return state;
  }
}

export function setupProgress(state: SetupWizardState): { steps: SetupStep[]; current: SetupStep; percent: number } {
  const steps: SetupStep[] = ["check_env", "choose_backend", "confirm_layout", "preview_prompt", "await_draft", "completed"];
  const index = steps.indexOf(state.step);
  return { steps, current: state.step, percent: index < 0 ? 0 : Math.round((index / (steps.length - 1)) * 100) };
}

interface StoredWritePlan {
  plan: WritePreviewPlan;
  workspacePath: string;
  backend: BackendId;
  labels: string[];
}

const writePlans = new Map<string, StoredWritePlan>();

export interface SetupWriteRequest {
  workspacePath: string;
  backend: BackendId;
  labels?: string[];
  settingsStore?: SettingsStore;
  now?: Date;
}

export async function previewSetupWrites(request: SetupWriteRequest): Promise<WritePreviewPlan> {
  const ctx = await resolveWorkspaceContext(request.workspacePath);
  if (!(BACKEND_IDS as readonly string[]).includes(request.backend)) throw new DomainError("VALIDATION", "Unknown backend.");
  const changes: WritePreviewPlan["changes"] = [];
  if (request.backend === "markdown") {
    for (const name of ["_template-issue.md", "_template-map.md", "issues", "maps"]) {
      const relative = `${MARKDOWN_TRACKER_DIR}/${name}`;
      const exists = await stat(path.join(ctx.root, relative)).then(() => true, () => false);
      changes.push({ path: relative, action: exists ? "update" : "create", summary: exists ? "已存在，不会覆盖" : "创建 Markdown tracker 模板/目录占位" });
    }
  }
  changes.push({ path: "插件设置 settings.json", action: "update", summary: `设置 backend=${request.backend} 与标签默认值` });
  const now = request.now ?? new Date();
  const token = randomBytes(18).toString("base64url");
  const plan: WritePreviewPlan = {
    id: `setupplan-${randomBytes(5).toString("hex")}`,
    title: "初始化 MattSkills 工作区",
    targetPath: ctx.root,
    changes,
    requiresConfirmation: true,
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
    confirmationToken: token
  };
  writePlans.set(token, { plan, workspacePath: ctx.root, backend: request.backend, labels: request.labels ?? [] });
  return plan;
}

export async function applySetupWrites(
  plan: WritePreviewPlan,
  confirmation: { confirmed: boolean; token: string; now?: Date },
  settingsStore = new SettingsStore()
): Promise<{ ok: boolean; written: string[]; error?: string }> {
  const stored = writePlans.get(plan.confirmationToken);
  if (stored === undefined) throw new DomainError("FORBIDDEN", "Unknown or already used setup confirmation token.");
  if (!confirmation.confirmed) throw new DomainError("VALIDATION", "Setup writes require explicit confirmation.");
  if (confirmation.token !== plan.confirmationToken) throw new DomainError("FORBIDDEN", "Setup confirmation token mismatch.");
  if ((confirmation.now ?? new Date()).getTime() > Date.parse(plan.expiresAt)) throw new DomainError("TIMEOUT", "Setup plan expired.");
  writePlans.delete(plan.confirmationToken);
  const written: string[] = [];
  if (stored.backend === "markdown") {
    const files = await initMarkdownTracker(stored.workspacePath);
    written.push(...files);
  }
  await settingsStore.update({ backend: stored.backend, workspacePath: stored.workspacePath, ...(stored.labels.length === 0 ? {} : {}) });
  written.push(settingsStore.filePath);
  return { ok: true, written };
}

export function clearSetupPlansForTests(): void {
  writePlans.clear();
}

export { DATA_BOUNDARY };
