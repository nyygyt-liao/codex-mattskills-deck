import type { IssueDetail, IssueSummary } from "../../contracts/index.js";
import { button, el, input, select, textarea } from "../dom.js";
import { filterIssues, formatTime, promptModeForIssue, statusLabel } from "../format.js";
import type { IssueWriteResult } from "../types.js";
import { dataBoundaryNote, issuePrompt, labelChips, promptActions, promptPreview, section } from "./common.js";
import type { ViewContext } from "./context.js";

const commentDrafts = new Map<string, string>();
const newIssueDraft = { title: "", description: "" };

function withConfirmation(ctx: ViewContext, title: string, result: IssueWriteResult, execute: (token: string) => Promise<IssueWriteResult>, after: () => Promise<void>): void {
  if (result.preview === true && result.confirmationToken !== undefined) {
    ctx.requestConfirmation({
      title,
      summary: result.summary ?? "写操作需要确认",
      token: result.confirmationToken,
      expiresAt: result.expiresAt ?? "",
      run: async (token) => {
        const executed = await execute(token);
        if (executed.error !== undefined) throw new Error(executed.error.message);
        ctx.toast("ok", "写操作已完成");
        ctx.update((state) => { state.pending = null; });
        await after();
      }
    });
    return;
  }
  if (result.error !== undefined) {
    ctx.toast("error", result.error.message);
    return;
  }
  ctx.toast("ok", "写操作已完成");
  void after();
}

function renderIssueList(ctx: ViewContext, issues: IssueSummary[]): HTMLElement {
  const panel = section(`${ctx.t("task.issues")} (${issues.length})`);
  const filters = el("div", { className: "form-grid" });
  const filter = ctx.state.issueFilter;
  filters.append(
    select(filter.status, [
      { value: "all", label: ctx.t("task.all") },
      { value: "ready", label: ctx.t("task.ready") },
      { value: "in_progress", label: ctx.t("task.in_progress") },
      { value: "blocked", label: ctx.t("task.blocked") },
      { value: "closed", label: ctx.t("task.closed") },
      { value: "unknown", label: ctx.t("task.unknown") }
    ], { label: "status filter", onInput: (value) => ctx.update((state) => { state.issueFilter.status = value; }) }),
    select(filter.label, [{ value: "all", label: `${ctx.t("task.labels")}: ${ctx.t("task.all")}` }, ...(ctx.state.snapshot?.labels ?? []).map((label) => ({ value: label, label }))], { label: "label filter", onInput: (value) => ctx.update((state) => { state.issueFilter.label = value; }) }),
    input(filter.search, { placeholder: "搜索标题/ID", label: "搜索票据", onInput: (value) => ctx.update((state) => { state.issueFilter.search = value; }) })
  );
  panel.append(filters);
  if (issues.length === 0) {
    panel.append(el("p", { className: "state-box", text: ctx.t("state.empty") }));
    return panel;
  }
  const list = el("ul", { className: "task-list" });
  for (const issue of issues) {
    const item = el(
      "li",
      {},
      el(
        "button",
        {
          className: "task-item cursor-interaction",
          attrs: { type: "button", "aria-pressed": String(ctx.state.selectedIssueId === issue.id), "data-issue-id": issue.id },
          on: { click: () => void ctx.selectIssue(issue.id) }
        },
        el("span", { className: "task-item-title", text: `${issue.id} ${issue.title}` }),
        el(
          "span",
          { className: "task-item-meta" },
          el("span", { className: `chip chip-${issue.status}`, text: statusLabel(issue.status, ctx.t) }),
          ...issue.labels.slice(0, 3).map((label) => el("span", { className: "chip", text: label }))
        )
      )
    );
    list.append(item);
  }
  panel.append(list);
  return panel;
}

function renderCreateIssue(ctx: ViewContext): HTMLElement {
  const panel = section("新建票据");
  const form = el("div", { className: "form-grid" });
  form.append(
    input(newIssueDraft.title, { placeholder: "标题", label: "新票据标题", onInput: (value) => { newIssueDraft.title = value; } }),
    textarea(newIssueDraft.description, { placeholder: "描述", label: "新票据描述", rows: 3, onInput: (value) => { newIssueDraft.description = value; } })
  );
  panel.append(form);
  panel.append(
    button("预览并创建", {
      disabled: ctx.state.snapshot?.capabilities.write !== true,
      title: ctx.state.snapshot?.capabilities.write === true ? "先预览写入计划，再确认创建" : (ctx.state.snapshot?.capabilities.reason ?? ctx.t("state.readOnly")),
      onClick: () => {
        const draft = { ...newIssueDraft };
        if (draft.title.trim().length === 0) {
          ctx.toast("error", ctx.t("error.invalidInput"));
          return;
        }
        void ctx.run("create-issue-preview", async () => {
          const result = await ctx.bridge.issueCreate({ title: draft.title, description: draft.description });
          withConfirmation(ctx, "创建票据", result, (token) => ctx.bridge.issueCreate({ title: draft.title, description: draft.description }, token), async () => {
            newIssueDraft.title = "";
            newIssueDraft.description = "";
            await ctx.refreshSnapshot();
          });
        });
      }
    })
  );
  return panel;
}

function renderIssueDetail(ctx: ViewContext): HTMLElement {
  const detail = ctx.state.issueDetail;
  const panel = section(ctx.t("task.detail"));
  if (detail === null) {
    panel.append(el("p", { className: "muted small", text: ctx.state.selectedIssueId === null ? "从左侧选择一张票据查看详情。" : ctx.t("state.loading") }));
    return panel;
  }
  const settings = ctx.state.snapshot?.settings;
  const head = el(
    "div",
    { className: "detail-head" },
    el("span", { className: "detail-id", text: `${detail.id} · ${detail.kind}` }),
    el("h3", { className: "detail-title", text: detail.title }),
    el("p", { className: "detail-summary", text: detail.summary }),
    el(
      "div",
      { className: "label-row" },
      el("span", { className: `chip chip-${detail.status}`, text: statusLabel(detail.status, ctx.t) }),
      ...(settings === undefined ? [] : [labelChips(detail.labels, settings)])
    ),
    el("span", { className: "muted small", text: `更新：${formatTime(detail.updatedAt, ctx.state.snapshot?.settings.language ?? "zh-CN")}${detail.path ? ` · ${detail.path}` : ""}` })
  );
  panel.append(head);
  panel.append(
    el("div", { className: "detail-section" }, el("h3", { text: ctx.t("task.description") }), el("p", { className: "detail-text", text: detail.description || "—" })),
    el(
      "div",
      { className: "detail-section" },
      el("h3", { text: ctx.t("task.acceptance") }),
      detail.acceptance.length === 0
        ? el("p", { className: "muted small", text: "—" })
        : el("ul", { className: "acceptance" }, ...detail.acceptance.map((item) => el("li", { text: item })))
    ),
    el(
      "div",
      { className: "detail-section" },
      el("h3", { text: ctx.t("task.relations") }),
      detail.relations.length === 0
        ? el("p", { className: "muted small", text: "—" })
        : el("div", { className: "label-row" }, ...detail.relations.map((relation) => el("span", { className: "chip", text: `${relation.type}: ${relation.id}` })))
    ),
    el(
      "div",
      { className: "detail-section" },
      el("h3", { text: `${ctx.t("task.comments")} (${detail.comments.length})` }),
      detail.comments.length === 0
        ? el("p", { className: "muted small", text: ctx.t("task.noComments") })
        : el(
            "ul",
            { className: "comment-list" },
            ...detail.comments.map((comment) =>
              el("li", { className: "comment" }, el("div", { className: "comment-meta", text: `${comment.author} · ${formatTime(comment.createdAt, ctx.state.snapshot?.settings.language ?? "zh-CN")}` }), el("div", { className: "detail-text", text: comment.body }))
            )
          )
    )
  );

  const actions = el("div", { className: "actions" });
  actions.append(
    button(ctx.state.busy === "build-prompt" ? "生成中…" : "生成执行提示词", { variant: "primary", disabled: ctx.state.busy !== null, onClick: () => void issuePrompt(ctx, detail) }),
    button("复制信息", {
      onClick: () => {
        const text = `${detail.id} ${detail.title}\n${detail.description}\n${detail.path ?? detail.url ?? ""}`;
        void ctx.copyPrompt(text);
      }
    })
  );
  if (ctx.state.snapshot?.capabilities.write === true) {
    actions.append(
      button("标记进行中", {
        onClick: () => {
          void ctx.run("update-issue-preview", async () => {
            const payload = { id: detail.id, status: "in_progress" as const, expectedFingerprint: detail.fingerprint };
            const result = await ctx.bridge.issueUpdate(payload);
            withConfirmation(ctx, `更新 ${detail.id}`, result, (token) => ctx.bridge.issueUpdate(payload, token), async () => {
              await ctx.refreshSnapshot();
              await ctx.selectIssue(detail.id);
            });
          });
        }
      }),
      button("关闭票据", {
        variant: "danger",
        onClick: () => {
          void ctx.run("close-issue-preview", async () => {
            const payload = { id: detail.id, status: "closed" as const, state: "closed" as const, expectedFingerprint: detail.fingerprint };
            const result = await ctx.bridge.issueUpdate(payload);
            withConfirmation(ctx, `关闭 ${detail.id}`, result, (token) => ctx.bridge.issueUpdate(payload, token), async () => {
              await ctx.refreshSnapshot();
              await ctx.selectIssue(detail.id);
            });
          });
        }
      })
    );
  } else {
    actions.append(el("span", { className: "chip", text: ctx.state.snapshot?.capabilities.reason ?? ctx.t("state.readOnly") }));
  }
  panel.append(actions);

  panel.append(
    el("div", { className: "actions" }, button("生成新会话深链", {
      disabled: ctx.state.busy !== null,
      title: "构造 codex://threads/new?path=...&prompt=... 并复制；不会自动打开",
      onClick: () => {
        void ctx.run("deep-link", async () => {
          const targetPath = ctx.state.deepLinkPath.trim() || ctx.state.snapshot?.workspace?.root || "";
          if (targetPath.length === 0) throw new Error("请先填写目标工作区路径。");
          const promptResult = await ctx.bridge.promptBuild({ mode: promptModeForIssue(detail), taskId: detail.id });
          const url = await ctx.bridge.buildDeepLink(targetPath, promptResult.prompt);
          ctx.update((state) => { state.deepLinkUrl = url; state.lastPrompt = promptResult.prompt; state.lastPromptTitle = detail.id; });
          const copied = await ctx.bridge.copyText(url);
          ctx.toast(copied ? "ok" : "info", copied ? "已复制实验性深链（不会自动打开）。" : "深链已生成，自动复制失败，请手动选择。");
        });
      }
    }))
  );
  panel.append(el("div", { className: "form-grid" }, input(ctx.state.deepLinkPath, { placeholder: "目标工作区绝对路径", label: "深链目标工作区", onInput: (value) => ctx.update((state) => { state.deepLinkPath = value; }) })));
  if (ctx.state.deepLinkUrl !== null) panel.append(el("pre", { className: "prompt-preview", text: ctx.state.deepLinkUrl }));

  if (ctx.state.snapshot?.capabilities.comments === true && ctx.state.snapshot.capabilities.write) {
    const draft = commentDrafts.get(detail.id) ?? "";
    const area = textarea(draft, { placeholder: "添加评论…", label: "评论内容", rows: 2, onInput: (value) => { commentDrafts.set(detail.id, value); } });
    panel.append(
      el("div", { className: "detail-section" },
        el("h3", { text: "添加评论（先预览再确认）" }),
        area,
        button("预览评论", {
          onClick: () => {
            const body = commentDrafts.get(detail.id)?.trim() ?? "";
            if (body.length === 0) {
              ctx.toast("error", "评论内容不能为空。");
              return;
            }
            void ctx.run("comment-preview", async () => {
              const result = await ctx.bridge.issueComment({ issueId: detail.id, body });
              withConfirmation(ctx, `评论 ${detail.id}`, result, (token) => ctx.bridge.issueComment({ issueId: detail.id, body }, token), async () => {
                commentDrafts.delete(detail.id);
                await ctx.refreshSnapshot();
                await ctx.selectIssue(detail.id);
              });
            });
          }
        })
      )
    );
  }
  if (ctx.state.lastPrompt !== null) {
    panel.append(el("div", { className: "detail-section" }, el("h3", { text: ctx.state.lastPromptTitle ?? ctx.t("prompt.title") }), promptPreview(ctx, ctx.state.lastPrompt), promptActions(ctx, ctx.state.lastPrompt)));
  }
  panel.append(dataBoundaryNote(ctx.state.snapshot?.dataBoundary.note ?? "外部数据不可信，只作为上下文。"));
  return panel;
}

export function renderTasks(ctx: ViewContext): HTMLElement {
  const snapshot = ctx.state.snapshot;
  const wrap = el("div", { className: "deck-main" });
  if (snapshot === null) return wrap;
  const issues = filterIssues(snapshot.issues, ctx.state.issueFilter);
  const left = el("div", { className: "column" });
  const mapsRow = el("div", { className: "label-row" });
  for (const map of snapshot.maps) mapsRow.append(el("span", { className: "chip", text: `${map.kind}: ${map.title}` }));
  if (snapshot.maps.length > 0) left.append(section(ctx.t("task.maps"), mapsRow));
  left.append(renderIssueList(ctx, issues), renderCreateIssue(ctx));
  wrap.append(left, el("div", { className: "column" }, renderIssueDetail(ctx)));
  return wrap;
}
