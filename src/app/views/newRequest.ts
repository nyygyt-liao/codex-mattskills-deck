import { button, el, input, select } from "../dom.js";
import { promptActions, promptPreview, section } from "./common.js";
import type { ViewContext } from "./context.js";

export function renderNewRequest(ctx: ViewContext): HTMLElement {
  const panel = section(ctx.t("new.title"));
  const req = ctx.state.newRequest;
  panel.append(
    el("div", { className: "form-grid" },
      select(req.mode, [
        { value: "explore", label: ctx.t("new.explore") },
        { value: "implement", label: ctx.t("new.implement") }
      ], { label: ctx.t("new.title"), onInput: (value) => ctx.update((state) => { state.newRequest.mode = value as "explore" | "implement"; state.newRequest.prompt = null; }) }),
      input(req.workspace, { placeholder: "目标工作区绝对路径", label: ctx.t("new.workspace"), onInput: (value) => ctx.update((state) => { state.newRequest.workspace = value; }) })
    ),
    el("p", { className: "muted small", text: req.mode === "explore" ? "探索流程：只读调查并输出发现、风险和建议。" : "实施流程：按验收标准实现并报告验证结果。" }),
    button(ctx.t("new.generate"), {
      variant: "primary",
      disabled: ctx.state.busy !== null,
      onClick: () => {
        void ctx.run("new-request-prompt", async () => {
          const workspace = req.workspace.trim() || ctx.state.snapshot?.workspace?.root || "";
          const result = await ctx.bridge.promptBuild({
            mode: req.mode,
            language: ctx.state.snapshot?.settings.language ?? "zh-CN",
            ...(workspace.length > 0 ? { workspacePath: workspace } : {}),
            ...(ctx.state.snapshot ? { backend: ctx.state.snapshot.backend } : {}),
            extraContext: req.mode === "explore" ? "请先探索该工作区并列出建议的下一步；不要修改文件。" : "请先给出简短实施计划，再按仓库约定实现并运行测试。"
          });
          ctx.update((state) => {
            state.newRequest.prompt = result.prompt;
            state.lastPrompt = result.prompt;
            state.lastPromptTitle = ctx.t("new.title");
          });
        });
      }
    })
  );
  if (req.prompt !== null) {
    panel.append(promptPreview(ctx, req.prompt), promptActions(ctx, req.prompt));
    panel.append(
      el("div", { className: "actions" },
        button("生成新会话深链", {
          onClick: () => {
            void ctx.run("new-request-deeplink", async () => {
              const workspace = req.workspace.trim() || ctx.state.snapshot?.workspace?.root || "";
              if (workspace.length === 0) throw new Error("请先填写目标工作区路径。");
              const url = await ctx.bridge.buildDeepLink(workspace, req.prompt ?? "");
              ctx.update((state) => { state.deepLinkUrl = url; });
              const copied = await ctx.bridge.copyText(url);
              ctx.toast(copied ? "ok" : "info", copied ? "已复制实验性深链（不会自动打开）。" : "深链已生成，请手动复制。");
            });
          }
        })
      )
    );
    if (ctx.state.deepLinkUrl !== null) panel.append(el("pre", { className: "prompt-preview", text: ctx.state.deepLinkUrl }));
  }
  panel.append(el("p", { className: "muted small boundary-note", text: ctx.t("prompt.boundary") }));
  return panel;
}
