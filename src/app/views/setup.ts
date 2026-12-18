import type { SetupWizardState } from "../../contracts/index.js";
import { button, checkbox, el, input, select } from "../dom.js";
import { promptPreview, section } from "./common.js";
import type { ViewContext } from "./context.js";

export function freshSetupState(language: "zh-CN" | "en-US" = "zh-CN"): SetupWizardState {
  return {
    schemaVersion: 1,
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
    updatedAt: new Date().toISOString()
  };
}

const STEP_KEYS: Record<string, import("../../i18n/index.js").I18nKey> = {
  check_env: "setup.checkEnv",
  choose_backend: "setup.chooseBackend",
  confirm_layout: "setup.confirmLayout",
  preview_prompt: "setup.previewPrompt",
  await_draft: "setup.awaitDraft",
  completed: "setup.completed",
  failed: "setup.failed"
};

export function renderSetup(ctx: ViewContext): HTMLElement {
  const setup = ctx.state.setup;
  const wrap = el("div", { className: "stack" });
  const panel = section(ctx.t("setup.title"));
  const steps = ["check_env", "choose_backend", "confirm_layout", "preview_prompt", "await_draft", "completed"];
  const currentIndex = steps.indexOf(setup.state.step);
  const progress = el("div", { className: "label-row" });
  steps.forEach((step, index) => {
    const chip = el("span", { className: `chip ${index === currentIndex ? "chip-running" : index < currentIndex ? "chip-ready" : "chip-idle"}`, text: `${index + 1}. ${ctx.t(STEP_KEYS[step] ?? "setup.title")}` });
    progress.append(chip);
  });
  panel.append(progress);
  if (setup.state.error !== null) panel.append(el("p", { className: "diag-result", text: `${ctx.t("common.fail")}: ${setup.state.error}` }));

  const transition = (event: Record<string, unknown>): Promise<void> =>
    ctx.run("setup-transition", async () => {
      const result = await ctx.bridge.setupTransition(setup.state, event);
      ctx.update((state) => { state.setup.state = result.state; });
    });

  switch (setup.state.step) {
    case "check_env":
      panel.append(
        el("p", { className: "muted small", text: "先检查 git、后端 CLI、技能与会话能力，不修改任何文件。" }),
        button("检查环境并继续", {
          variant: "primary",
          disabled: ctx.state.busy !== null,
          onClick: () => {
            void ctx.run("setup-env", async () => {
              const env = await ctx.bridge.envCheck();
              ctx.update((state) => { state.env = env; state.setup.envOk = env.ok; });
              await transition({ type: "env_checked", ok: env.ok, ...(env.ok ? {} : { error: "部分环境检查未通过" }) });
            });
          }
        })
      );
      break;
    case "choose_backend":
      panel.append(
        el("div", { className: "form-grid" },
          select(setup.backend, [
            { value: "markdown", label: "Markdown（本地）" },
            { value: "github", label: "GitHub（gh）" },
            { value: "gitlab", label: "GitLab（glab）" }
          ], { label: "初始化后端", onInput: (value) => ctx.update((state) => { state.setup.backend = value as typeof setup.backend; }) })
        ),
        el("p", { className: "muted small", text: "切换后端会影响仓库配置与写操作目标，请确认后再继续。" }),
        button(ctx.t("action.next"), { variant: "primary", onClick: () => void transition({ type: "choose_backend", backend: setup.backend }) })
      );
      break;
    case "confirm_layout":
      panel.append(
        el("div", { className: "form-grid" },
          input(setup.workspacePath, { placeholder: "工作区绝对路径", label: "初始化工作区", onInput: (value) => ctx.update((state) => { state.setup.workspacePath = value; }) }),
          input(setup.labels, { placeholder: "默认标签（逗号分隔）", label: "初始化标签", onInput: (value) => ctx.update((state) => { state.setup.labels = value; }) })
        ),
        checkbox(ctx.t("setup.confirmWrite"), setup.confirmWrite, (checked) => ctx.update((state) => { state.setup.confirmWrite = checked; })),
        button(ctx.t("action.next"), {
          variant: "primary",
          onClick: () => void transition({ type: "confirm_layout", workspacePath: setup.workspacePath.trim(), labels: setup.labels.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0), confirmWrite: setup.confirmWrite })
        })
      );
      break;
    case "preview_prompt":
      panel.append(
        el("p", { className: "muted small", text: `后端：${setup.state.backend ?? "?"} · 工作区：${setup.state.workspacePath ?? "?"}` }),
        button("生成初始化提示词预览", { variant: "primary", onClick: () => void transition({ type: "preview_prompt" }) })
      );
      break;
    case "await_draft": {
      const prompt = setup.state.prompt;
      panel.append(el("p", { className: "muted small", text: "仅在你点击按钮时写入草稿或复制；不会自动发送。" }), promptPreview(ctx, prompt));
      if (prompt !== null) {
        const deliver = (target: "active" | "new") => {
          void ctx.run("setup-deliver", async () => {
            const result = await ctx.bridge.sendDraft(prompt, target);
            await transition({ type: "deliver", channel: result.via === "message.send" ? "message.send" : "clipboard", ...(result.via === "message.send" ? { target } : {}) });
            ctx.toast(result.ok ? "ok" : "error", result.message);
          });
        };
        panel.append(
          el("div", { className: "actions" },
            button(ctx.t("action.injectNew"), { variant: "primary", onClick: () => deliver("new") }),
            button(ctx.t("action.injectActive"), { onClick: () => deliver("active") }),
            button(ctx.t("action.copyPrompt"), {
              onClick: () => {
                void ctx.run("setup-copy", async () => {
                  const copied = await ctx.bridge.copyText(prompt);
                  await transition({ type: "deliver", channel: "clipboard" });
                  ctx.toast(copied ? "ok" : "error", copied ? ctx.t("action.copied") : ctx.t("prompt.clipboardFailed"));
                });
              }
            })
          )
        );
      }
      panel.append(button("标记向导完成", { variant: "primary", disabled: setup.state.deliveries.length === 0, onClick: () => void transition({ type: "complete" }) }));
      break;
    }
    case "failed":
      panel.append(button(ctx.t("action.retry"), { variant: "primary", onClick: () => void transition({ type: "retry" }) }));
      break;
    case "completed":
      panel.append(
        el("p", { className: "diag-result", text: `初始化向导完成。已记录的草稿/复制操作：${setup.state.deliveries.length} 次。` }),
        button("重新开始向导", { onClick: () => ctx.update((state) => { state.setup.state = freshSetupState(state.snapshot?.settings.language ?? "zh-CN"); state.setup.plan = null; state.setup.applyResult = null; }) })
      );
      break;
    default:
      panel.append(el("p", { className: "muted small", text: setup.state.step }));
  }
  wrap.append(panel);

  const writePanel = section("初始化文件写入（预览 → 确认）");
  writePanel.append(
    el("div", { className: "form-grid" },
      input(setup.workspacePath || ctx.state.snapshot?.workspace?.root || "", { placeholder: "工作区绝对路径", label: "写入目标工作区", onInput: (value) => ctx.update((state) => { state.setup.workspacePath = value; state.setup.plan = null; }) }),
      select(setup.backend, [
        { value: "markdown", label: "Markdown" },
        { value: "github", label: "GitHub" },
        { value: "gitlab", label: "GitLab" }
      ], { label: "写入后端", onInput: (value) => ctx.update((state) => { state.setup.backend = value as typeof setup.backend; state.setup.plan = null; }) })
    ),
    el("div", { className: "actions" },
      button("预览初始化写入", {
        variant: "primary",
        disabled: ctx.state.busy !== null,
        onClick: () => {
          void ctx.run("setup-write-preview", async () => {
            const target = setup.workspacePath.trim() || ctx.state.snapshot?.workspace?.root || "";
            if (target.length === 0) throw new Error("请先填写工作区路径。");
            const plan = await ctx.bridge.setupWrite({ workspacePath: target, backend: setup.backend, labels: setup.labels.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0) });
            ctx.update((state) => { state.setup.plan = plan as unknown as typeof state.setup.plan; state.setup.applyResult = null; });
          });
        }
      })
    )
  );
  if (setup.plan !== null) {
    writePanel.append(
      el("div", { className: "state-box" },
        el("strong", { text: setup.plan.title }),
        el("span", { text: `目标：${setup.plan.targetPath} · 过期：${setup.plan.expiresAt}` }),
        el("ul", { className: "acceptance" }, ...setup.plan.changes.map((change) => el("li", { text: `${change.action} ${change.path} — ${change.summary}` })))
      ),
      button(ctx.t("action.execute"), {
        variant: "danger",
        disabled: ctx.state.busy !== null,
        onClick: () => {
          const plan = setup.plan;
          if (plan === null) return;
          void ctx.run("setup-write-apply", async () => {
            const target = setup.workspacePath.trim() || ctx.state.snapshot?.workspace?.root || "";
            const result = await ctx.bridge.setupWrite({ workspacePath: target, backend: setup.backend, confirmationToken: plan.confirmationToken, confirmed: true });
            const written = Array.isArray(result.written) ? result.written : [];
            ctx.update((state) => { state.setup.plan = null; state.setup.applyResult = `已写入 ${written.length} 项：${written.join(", ")}`; });
            ctx.toast("ok", "初始化写入完成");
            await ctx.refreshSnapshot();
          });
        }
      })
    );
  }
  if (setup.applyResult !== null) writePanel.append(el("p", { className: "diag-result", text: setup.applyResult }));
  wrap.append(writePanel);
  return wrap;
}
