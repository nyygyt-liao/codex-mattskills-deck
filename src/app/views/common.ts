import type { IssueDetail, Settings } from "../../contracts/index.js";
import { button, el } from "../dom.js";
import { labelColor, promptModeForIssue } from "../format.js";
import type { ViewContext } from "./context.js";

export function section(title: string, ...children: Array<Node | string | null | undefined>): HTMLElement {
  return el("section", { className: "panel" }, el("h2", { className: "panel-title", text: title }), ...children);
}

export function promptPreview(ctx: ViewContext, prompt: string | null): HTMLElement {
  if (prompt === null) return el("p", { className: "muted small", text: ctx.t("task.noComments") });
  return el(
    "details",
    { className: "prompt-preview", attrs: { open: "open" } },
    el("summary", { text: `${ctx.t("action.previewPrompt")} (${prompt.length})` }),
    el("pre", { text: prompt, attrs: { "data-testid": "prompt-preview" } })
  );
}

export function promptActions(ctx: ViewContext, prompt: string | null): HTMLElement {
  if (prompt === null) return el("div");
  const wrap = el("div", { className: "actions" });
  wrap.append(
    button(ctx.t("action.injectNew"), { variant: "primary", disabled: ctx.state.busy !== null, attrs: { "data-action": "inject-new" }, onClick: () => void ctx.injectDraft(prompt, "new") }),
    button(ctx.t("action.injectActive"), { disabled: ctx.state.busy !== null, attrs: { "data-action": "inject-active" }, onClick: () => void ctx.injectDraft(prompt, "active") }),
    button(ctx.t("action.copyPrompt"), { disabled: ctx.state.busy !== null, onClick: () => void ctx.copyPrompt(prompt) })
  );
  return wrap;
}

export function labelChips(labels: string[], settings: Settings): HTMLElement {
  const row = el("div", { className: "label-row" });
  for (const label of labels) {
    const color = labelColor(label, settings.labelPalette);
    const chip = el("span", { className: "chip", text: label });
    if (color !== null) {
      chip.style.borderColor = color;
      chip.style.color = color;
    }
    row.append(chip);
  }
  if (labels.length === 0) row.append(el("span", { className: "muted small", text: "—" }));
  return row;
}

export function issuePrompt(ctx: ViewContext, detail: IssueDetail): Promise<void> {
  const mode = promptModeForIssue(detail);
  return ctx.run("build-prompt", async () => {
    const result = await ctx.bridge.promptBuild({ mode, taskId: detail.id, language: ctx.state.snapshot?.settings.language ?? "zh-CN", ...(ctx.state.snapshot?.workspace ? { workspacePath: ctx.state.snapshot.workspace.root } : {}), ...(ctx.state.snapshot ? { backend: ctx.state.snapshot.backend } : {}) });
    ctx.update((state) => {
      state.lastPrompt = result.prompt;
      state.lastPromptTitle = `${detail.id} · ${detail.title}`;
    });
  });
}

export function dataBoundaryNote(text: string): HTMLElement {
  return el("p", { className: "muted small boundary-note", text });
}
