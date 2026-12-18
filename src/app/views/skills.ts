import { button, el } from "../dom.js";
import { installedSkillCount } from "../format.js";
import { promptActions, promptPreview, section } from "./common.js";
import type { ViewContext } from "./context.js";

export function renderSkills(ctx: ViewContext): HTMLElement {
  const skills = ctx.state.skills;
  const wrap = el("div", { className: "deck-main" });
  if (skills === null) {
    wrap.append(section(ctx.t("nav.skills"), el("p", { className: "muted small", text: ctx.t("state.loading") })));
    return wrap;
  }
  const listPanel = section(`${ctx.t("nav.skills")} (${installedSkillCount(skills)}/${skills.length})`);
  listPanel.append(
    button(ctx.t("action.refresh"), {
      onClick: () => {
        void ctx.run("skills-load", async () => {
          const list = await ctx.bridge.skillList();
          ctx.update((state) => { state.skills = list; });
        });
      }
    })
  );
  const list = el("ul", { className: "task-list" });
  for (const skill of skills) {
    const item = el(
      "li",
      {},
      el(
        "button",
        {
          className: "task-item cursor-interaction",
          attrs: { type: "button", "aria-pressed": String(ctx.state.skillDetail?.id === skill.id), "data-skill-id": skill.id },
          on: {
            click: () => {
              void ctx.run("skill-load", async () => {
                try {
                  const detail = await ctx.bridge.skillGet(skill.id);
                  ctx.update((state) => { state.skillDetail = detail; });
                } catch {
                  ctx.update((state) => { state.skillDetail = { ...skill, content: "", body: "", metadata: {}, error: ctx.t("skill.missingHint") }; });
                }
              });
            }
          }
        },
        el("span", { className: "task-item-title", text: skill.id }),
        el(
          "span",
          { className: "task-item-meta" },
          el("span", { className: `chip ${skill.installed ? "chip-ready" : "chip-blocked"}`, text: skill.installed ? ctx.t("skill.installed") : ctx.t("skill.missing") }),
          skill.hasChineseResource ? el("span", { className: "chip", text: "中文" }) : null,
          skill.hasEnglishResource ? el("span", { className: "chip", text: "EN" }) : null
        )
      )
    );
    list.append(item);
  }
  listPanel.append(el("p", { className: "muted small", text: `${ctx.t("skill.missingHint")}` }), list);

  const detailPanel = section(ctx.t("skill.detail"));
  const detail = ctx.state.skillDetail;
  if (detail === null) {
    detailPanel.append(el("p", { className: "muted small", text: "从左侧选择一个技能查看说明。" }));
  } else {
    detailPanel.append(
      el("h3", { className: "detail-title", text: detail.name }),
      el("p", { className: "detail-summary", text: detail.description }),
      el("p", { className: "muted small detail-id", text: detail.path ?? ctx.t("skill.missing") }),
      el("pre", { className: "prompt-preview", text: detail.error ?? (detail.body || detail.content || "—") })
    );
    detailPanel.append(
      button("生成技能提示词", {
        variant: "primary",
        onClick: () => {
          void ctx.run("skill-prompt", async () => {
            const result = await ctx.bridge.promptBuild({ mode: "skill", skillId: detail.id, language: ctx.state.snapshot?.settings.language ?? "zh-CN" });
            ctx.update((state) => { state.lastPrompt = result.prompt; state.lastPromptTitle = `${detail.id} · skill`; });
          });
        }
      })
    );
    if (ctx.state.lastPrompt !== null) {
      detailPanel.append(promptPreview(ctx, ctx.state.lastPrompt), promptActions(ctx, ctx.state.lastPrompt));
    }
  }
  wrap.append(listPanel, detailPanel);
  return wrap;
}
