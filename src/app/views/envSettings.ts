import type { EnvCheckItem, Settings } from "../../contracts/index.js";
import { button, checkbox, el, input, select } from "../dom.js";
import { paletteEntries } from "../format.js";
import { section } from "./common.js";
import type { ViewContext } from "./context.js";

let updateInfo: string | null = null;

function statusClass(status: EnvCheckItem["status"]): string {
  return status === "ok" ? "chip-ready" : status === "fail" ? "chip-blocked" : status === "warn" ? "chip-in_progress" : "chip-unknown";
}

function renderEnv(ctx: ViewContext): HTMLElement {
  const panel = section(ctx.t("env.title"));
  panel.append(
    button(ctx.state.busy === "env-check" ? "检查中…" : "重新检查", {
      variant: "primary",
      disabled: ctx.state.busy !== null,
      onClick: () => {
        void ctx.run("env-check", async () => {
          const result = await ctx.bridge.envCheck();
          ctx.update((state) => { state.env = result; });
        });
      }
    })
  );
  const env = ctx.state.env;
  if (env === null) {
    panel.append(el("p", { className: "muted small", text: ctx.t("state.loading") }));
    return panel;
  }
  const list = el("ul", { className: "comment-list" });
  for (const item of env.items) {
    list.append(
      el(
        "li",
        { className: "comment" },
        el("div", { className: "task-item-meta" },
          el("span", { className: `chip ${statusClass(item.status)}`, text: item.status }),
          el("strong", { text: item.label })
        ),
        el("div", { className: "detail-text", text: item.summary }),
        item.suggestion === undefined ? null : el("div", { className: "muted small", text: `建议：${item.suggestion}` })
      )
    );
  }
  panel.append(list);
  if (env.degraded) panel.append(el("p", { className: "muted small", text: ctx.t("state.degraded") }));
  panel.append(
    el("div", { className: "actions" },
      button("探测 codex app-server", {
        onClick: () => {
          void ctx.run("probe", async () => {
            const probe = await ctx.bridge.probeAppServer(false);
            ctx.update((state) => { state.probe = probe; });
          });
        }
      }),
      button("检查更新/兼容性", {
        onClick: () => {
          void ctx.run("update-check", async () => {
            const result = await ctx.bridge.updateCheck();
            updateInfo = JSON.stringify(result, null, 2);
            ctx.update(() => {});
          });
        }
      })
    )
  );
  if (ctx.state.probe !== null) {
    panel.append(el("p", { className: "diag-result", text: ctx.state.probe.available ? `app-server 可用：${ctx.state.probe.threadCount ?? 0} 个线程（${ctx.state.probe.durationMs}ms）` : `app-server 不可用：${ctx.state.probe.error ?? "未知"}；已降级为 JSONL 会话读取。` }));
  }
  if (updateInfo !== null) panel.append(el("pre", { className: "prompt-preview", text: updateInfo }));
  return panel;
}

function setDraft(ctx: ViewContext, patch: Partial<Settings>): void {
  ctx.update((state) => {
    const base = state.settingsDraft ?? state.snapshot?.settings;
    if (base === undefined) return;
    state.settingsDraft = { ...base, ...patch, labelPalette: { ...base.labelPalette, ...(patch.labelPalette ?? {}) }, panel: { ...base.panel, ...(patch.panel ?? {}) } };
  });
}

function renderSettings(ctx: ViewContext): HTMLElement {
  const panel = section(ctx.t("settings.title"));
  const draft = ctx.state.settingsDraft ?? ctx.state.snapshot?.settings;
  if (draft === undefined) {
    panel.append(el("p", { className: "muted small", text: ctx.t("state.loading") }));
    return panel;
  }
  const grid = el("div", { className: "form-grid" });
  grid.append(
    el("label", { className: "field" }, el("span", { text: ctx.t("settings.backend") }), select(draft.backend, [
      { value: "markdown", label: "Markdown" },
      { value: "github", label: "GitHub" },
      { value: "gitlab", label: "GitLab" }
    ], { label: ctx.t("settings.backend"), onInput: (value) => setDraft(ctx, { backend: value as Settings["backend"] }) })),
    el("label", { className: "field" }, el("span", { text: ctx.t("settings.language") }), select(draft.language, [
      { value: "zh-CN", label: "中文" },
      { value: "en-US", label: "English" }
    ], { label: ctx.t("settings.language"), onInput: (value) => setDraft(ctx, { language: value as Settings["language"] }) })),
    el("label", { className: "field" }, el("span", { text: ctx.t("settings.refreshInterval") }), input(String(draft.refreshIntervalSec), { type: "number", label: ctx.t("settings.refreshInterval"), onInput: (value) => setDraft(ctx, { refreshIntervalSec: Number.parseInt(value || "15", 10) }) })),
    el("label", { className: "field" }, el("span", { text: ctx.t("settings.workspace") }), input(draft.workspacePath ?? "", { placeholder: "可选：默认工作区绝对路径", label: ctx.t("settings.workspace"), onInput: (value) => setDraft(ctx, { workspacePath: value.trim().length === 0 ? null : value }) })),
    el("label", { className: "field" }, el("span", { text: ctx.t("settings.panel") }), checkbox(ctx.t("settings.showSessions"), draft.panel.showSessions, (checked) => setDraft(ctx, { panel: { ...draft.panel, showSessions: checked } }))),
    el("label", { className: "field" }, el("span", { text: "GitLab Base URL" }), input(draft.gitlabBaseUrl ?? "", { placeholder: "https://gitlab.example.com", label: "GitLab Base URL", onInput: (value) => setDraft(ctx, { gitlabBaseUrl: value.trim().length === 0 ? null : value.trim() }) }))
  );
  panel.append(grid);
  const palette = section(ctx.t("settings.palette"));
  const paletteGrid = el("div", { className: "palette-grid" });
  for (const entry of paletteEntries(draft)) {
    paletteGrid.append(
      el("label", { className: "palette-item" },
        el("span", { className: "chip", text: entry.label }),
        input(entry.color, { type: "color", label: `颜色 ${entry.label}`, onInput: (value) => setDraft(ctx, { labelPalette: { ...draft.labelPalette, [entry.label]: value } }) })
      )
    );
  }
  palette.append(paletteGrid);
  panel.append(palette);
  panel.append(
    el("div", { className: "actions" },
      button(ctx.t("action.confirm"), {
        variant: "primary",
        disabled: ctx.state.busy !== null,
        onClick: () => {
          const toSave = ctx.state.settingsDraft ?? draft;
          void ctx.run("settings-save", async () => {
            const saved = await ctx.bridge.settingsSet(toSave);
            ctx.update((state) => {
              state.settingsDraft = saved;
              if (state.snapshot !== null) state.snapshot.settings = saved;
              state.newRequest.workspace = saved.workspacePath ?? state.snapshot?.workspace?.root ?? "";
            });
            ctx.toast("ok", ctx.t("settings.saved"));
            await ctx.refreshSnapshot();
          });
        }
      }),
      button("重置草稿", { onClick: () => ctx.update((state) => { state.settingsDraft = state.snapshot?.settings ?? null; }) })
    )
  );
  panel.append(el("p", { className: "muted small", text: "设置保存在插件数据目录；损坏文件会先备份再回退默认值。" }));
  return panel;
}

export function renderEnvSettings(ctx: ViewContext): HTMLElement {
  return el("div", { className: "stack" }, renderEnv(ctx), renderSettings(ctx));
}
