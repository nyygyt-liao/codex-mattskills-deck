import { button, el, input, select, textarea } from "../dom.js";
import { formatTime, parsePathList, sessionStatusLabel } from "../format.js";
import { section } from "./common.js";
import type { ViewContext } from "./context.js";

const ADVANCED_READ = [
  { value: "diagnose", label: "仓库诊断" },
  { value: "conflict_status", label: "冲突/操作状态" },
  { value: "stash_list", label: "Stash 列表" },
  { value: "submodule_status", label: "子模块状态" },
  { value: "undo_list", label: "撤销点列表" }
];
const ADVANCED_PLAN = [
  { value: "stash_push", label: "Stash 暂存" },
  { value: "stash_apply", label: "Stash 应用" },
  { value: "stash_pop", label: "Stash 弹出" },
  { value: "stash_drop", label: "Stash 删除（危险）" },
  { value: "rebase_start", label: "Rebase 开始（危险）" },
  { value: "rebase_continue", label: "Rebase 继续" },
  { value: "rebase_skip", label: "Rebase 跳过" },
  { value: "rebase_abort", label: "Rebase 中止" },
  { value: "resolve_conflict", label: "标记冲突已解决" },
  { value: "conflict_continue", label: "继续冲突操作" },
  { value: "conflict_abort", label: "中止冲突操作" },
  { value: "submodule_update", label: "更新子模块" },
  { value: "undo_restore", label: "恢复撤销点（危险）" },
  { value: "migrate_export", label: "导出历史补丁（受控）" }
];

function gitWorkspace(ctx: ViewContext): string | null {
  return ctx.state.snapshot?.workspace?.root ?? null;
}

export function renderGit(ctx: ViewContext): HTMLElement {
  const wrap = el("div", { className: "stack" });
  const git = ctx.state.git;
  const workspace = gitWorkspace(ctx);
  const header = section(ctx.t("git.title"));
  header.append(
    el("div", { className: "actions" },
      button(ctx.t("action.refresh"), { disabled: ctx.state.busy !== null || workspace === null, onClick: () => void ctx.run("git-load", () => ctx.loadGit()) }),
      el("span", { className: "muted small", text: workspace ?? ctx.t("state.unbound") })
    )
  );
  if (workspace === null) {
    header.append(el("p", { className: "state-box", text: "未绑定工作区：请先设置工作区路径或从已绑定工作区打开。" }));
    wrap.append(header);
    return wrap;
  }
  const status = git.status;
  if (status === null) {
    header.append(el("p", { className: "muted small", text: ctx.t("state.loading") }));
  } else {
    header.append(
      el("div", { className: "task-item-meta" },
        el("span", { className: `chip ${status.clean ? "chip-ready" : "chip-in_progress"}`, text: status.clean ? ctx.t("git.clean") : ctx.t("git.dirty") }),
        el("span", { className: "chip", text: status.detached ? "detached HEAD" : `branch: ${status.branch ?? "?"}` }),
        el("span", { className: "chip", text: `ahead ${status.ahead} / behind ${status.behind}` }),
        status.upstream === null ? null : el("span", { className: "chip", text: `upstream: ${status.upstream}` })
      ),
      el("p", { className: "muted small", text: `状态指纹：${status.fingerprint.slice(0, 16)}…` })
    );
    const list = el("ul", { className: "comment-list" });
    for (const file of status.files) {
      list.append(el("li", { className: "comment" }, el("span", { className: "detail-id", text: `${file.index}${file.worktree} ${file.kind}` }), el("div", { className: "detail-text", text: file.origPath ? `${file.origPath} → ${file.path}` : file.path })));
    }
    header.append(status.files.length === 0 ? el("p", { className: "muted small", text: ctx.t("git.clean") }) : list);
  }
  wrap.append(header);

  const actionPanel = section(`${ctx.t("git.plan")} / 基础写操作`);
  const actionForm = el("div", { className: "form-grid" });
  actionForm.append(
    select(git.action, [
      { value: "stage", label: "stage 暂存" },
      { value: "unstage", label: "unstage 取消暂存" },
      { value: "commit", label: "commit 提交" },
      { value: "fetch", label: "fetch 获取" },
      { value: "pull", label: "pull 拉取" },
      { value: "push", label: "push 推送（不强制）" }
    ], { label: "Git 操作", onInput: (value) => ctx.update((state) => { state.git.action = value as typeof git.action; state.git.plan = null; state.git.execution = null; }) }),
    input(git.paths, { placeholder: "路径（逗号或换行分隔）", label: "操作路径", onInput: (value) => ctx.update((state) => { state.git.paths = value; }) }),
    textarea(git.message, { placeholder: "commit 信息", label: "提交信息", rows: 2, onInput: (value) => ctx.update((state) => { state.git.message = value; }) }),
    input(git.remote, { placeholder: "remote（可选）", label: "remote", onInput: (value) => ctx.update((state) => { state.git.remote = value; }) }),
    input(git.branch, { placeholder: "branch（可选）", label: "branch", onInput: (value) => ctx.update((state) => { state.git.branch = value; }) })
  );
  actionPanel.append(
    actionForm,
    el("p", { className: "muted small", text: "写操作先生成计划（目标、影响范围、状态指纹、过期时间），确认执行时校验状态未变化；不提供 force / skip hooks。" }),
    button(ctx.t("action.plan"), {
      variant: "primary",
      disabled: ctx.state.busy !== null,
      onClick: () => {
        void ctx.run("git-plan", async () => {
          const result = await ctx.bridge.gitAction({
            workspacePath: workspace,
            action: git.action,
            mode: "plan",
            ...(git.action === "stage" || git.action === "unstage" ? { paths: parsePathList(git.paths) } : {}),
            ...(git.action === "commit" ? { message: git.message } : {}),
            ...(git.remote.trim().length > 0 && ["fetch", "pull", "push"].includes(git.action) ? { remote: git.remote.trim() } : {}),
            ...(git.branch.trim().length > 0 && ["pull", "push"].includes(git.action) ? { branch: git.branch.trim() } : {})
          });
          if (typeof result.confirmationToken !== "string") throw new Error("Plan did not return a confirmation token.");
          ctx.update((state) => { state.git.plan = result as unknown as typeof state.git.plan; state.git.execution = null; });
        });
      }
    })
  );
  if (git.plan !== null) {
    actionPanel.append(
      el("div", { className: "state-box" },
        el("strong", { text: git.plan.summary }),
        el("span", { text: `风险：${git.plan.danger} · 过期：${formatTime(git.plan.expiresAt, ctx.state.snapshot?.settings.language ?? "zh-CN")} · 参数：git ${git.plan.args.join(" ")}` }),
        el("span", { className: "muted small", text: `状态指纹：${git.plan.stateFingerprint.slice(0, 16)}…` }),
        el("ul", { className: "acceptance" }, ...git.plan.impact.map((impact) => el("li", { text: impact })))
      ),
      button(ctx.t("action.execute"), {
        variant: "danger",
        disabled: ctx.state.busy !== null,
        attrs: { "data-action": "git-execute-plan" },
        onClick: () => {
          const plan = git.plan;
          if (plan === null) return;
          void ctx.run("git-execute", async () => {
            const result = await ctx.bridge.gitAction({ workspacePath: workspace, action: plan.action, mode: "execute", confirmationToken: plan.confirmationToken });
            ctx.update((state) => { state.git.execution = result as unknown as typeof state.git.execution; state.git.plan = null; });
            const execution = result as unknown as { ok?: boolean; summary?: string };
            ctx.toast(execution.ok === true ? "ok" : "error", execution.summary ?? (execution.ok === true ? "已执行" : "执行失败"));
            await ctx.loadGit();
          });
        }
      })
    );
  }
  if (git.execution !== null) {
    actionPanel.append(el("p", { className: `diag-result`, text: `${git.execution.summary}${git.execution.output ? `\n${git.execution.output}` : ""}` }));
  }
  wrap.append(actionPanel);

  const diffPanel = section(ctx.t("git.diff"));
  diffPanel.append(
    el("div", { className: "actions" },
      button("working", { variant: git.diffScope === "working" ? "primary" : "default", onClick: () => { ctx.update((state) => { state.git.diffScope = "working"; }); void ctx.run("git-diff", async () => { const diff = await ctx.bridge.gitDiff("working"); ctx.update((state) => { state.git.diff = diff.truncated ? `${diff.patch}\n[truncated]` : diff.patch; }); }); } }),
      button("staged", { variant: git.diffScope === "staged" ? "primary" : "default", onClick: () => { ctx.update((state) => { state.git.diffScope = "staged"; }); void ctx.run("git-diff", async () => { const diff = await ctx.bridge.gitDiff("staged"); ctx.update((state) => { state.git.diff = diff.truncated ? `${diff.patch}\n[truncated]` : diff.patch; }); }); } })
    ),
    el("pre", { className: "prompt-preview", text: git.diff ?? "—" })
  );
  wrap.append(diffPanel);

  const historyPanel = section(`${ctx.t("git.log")} / ${ctx.t("git.branches")} / ${ctx.t("git.worktrees")}`);
  const logList = el("ul", { className: "comment-list" });
  for (const entry of git.log ?? []) {
    logList.append(el("li", { className: "comment" }, el("span", { className: "detail-id", text: `${entry.shortHash} · ${entry.author} · ${formatTime(entry.date, ctx.state.snapshot?.settings.language ?? "zh-CN")}` }), el("div", { className: "detail-text", text: entry.subject })));
  }
  historyPanel.append(el("h3", { text: ctx.t("git.log") }), git.log === null || git.log.length === 0 ? el("p", { className: "muted small", text: "—" }) : logList);
  const worktreeList = el("ul", { className: "comment-list" });
  for (const item of git.worktrees ?? []) {
    worktreeList.append(el("li", { className: "comment" }, el("div", { className: "detail-text", text: `${item.branch ?? "(detached)"} · ${item.path}` })));
  }
  historyPanel.append(el("h3", { text: ctx.t("git.worktrees") }), git.worktrees === null || git.worktrees.length === 0 ? el("p", { className: "muted small", text: "—" }) : worktreeList);
  wrap.append(historyPanel);

  const advancedPanel = section(ctx.t("git.advanced"));
  advancedPanel.append(
    el("div", { className: "form-grid" },
      select(ADVANCED_READ.some((item) => item.value === git.advancedAction) || ADVANCED_PLAN.some((item) => item.value === git.advancedAction) ? git.advancedAction : "diagnose",
        [...ADVANCED_READ.map((item) => ({ ...item, label: `只读：${item.label}` })), ...ADVANCED_PLAN],
        { label: "高级 Git 操作", onInput: (value) => ctx.update((state) => { state.git.advancedAction = value; state.git.advancedPlan = null; state.git.advancedResult = null; }) }),
      input(git.advancedRef, { placeholder: "ref / branch / 目标（如 main）", label: "高级 Git ref", onInput: (value) => ctx.update((state) => { state.git.advancedRef = value; }) }),
      input(git.advancedIndex, { placeholder: "stash index / export count（可选数字）", label: "数字参数", onInput: (value) => ctx.update((state) => { state.git.advancedIndex = value; }) }),
      input(git.advancedAck, { placeholder: "危险操作确认词（如 stash_drop / rebase_start / undo_restore）", label: "危险操作确认词", onInput: (value) => ctx.update((state) => { state.git.advancedAck = value; }) }),
      input(git.paths, { placeholder: "冲突解决路径（可选）", label: "高级路径参数", onInput: (value) => ctx.update((state) => { state.git.paths = value; }) })
    ),
    el("p", { className: "muted small", text: "stash drop / undo restore / rebase start 等危险操作需要二次确认词，并经计划令牌与状态指纹校验。" }),
    el("div", { className: "actions" },
      button("执行只读检查 / 生成高级计划", {
        variant: "primary",
        disabled: ctx.state.busy !== null,
        onClick: () => {
          void ctx.run("git-advanced", async () => {
            const selected = git.advancedAction;
            const readOnly = ADVANCED_READ.some((item) => item.value === selected);
            const payload: Record<string, unknown> = {
              workspacePath: workspace,
              action: selected,
              ...(git.advancedRef.trim().length > 0 ? { ref: git.advancedRef.trim() } : {}),
              ...(git.advancedIndex.trim().length > 0 && /^\d+$/.test(git.advancedIndex.trim()) ? { index: Number.parseInt(git.advancedIndex.trim(), 10) } : {}),
              ...(git.advancedAck.trim().length > 0 ? { explicitAck: git.advancedAck.trim() } : {}),
              ...(parsePathList(git.paths).length > 0 ? { paths: parsePathList(git.paths) } : {})
            };
            const result = await ctx.bridge.gitAdvanced({ ...payload, ...(readOnly ? { mode: "run" } : { mode: "plan" }) });
            if (readOnly) {
              ctx.update((state) => { state.git.advancedResult = result; state.git.advancedPlan = null; });
            } else {
              if (typeof result.confirmationToken !== "string") throw new Error("高级 Git 计划未返回确认令牌。");
              ctx.update((state) => { state.git.advancedPlan = result as unknown as typeof state.git.advancedPlan; state.git.advancedResult = null; });
            }
          });
        }
      })
    )
  );
  if (git.advancedPlan !== null) {
    advancedPanel.append(
      el("div", { className: "state-box" },
        el("strong", { text: git.advancedPlan.summary }),
        el("span", { text: `风险：${git.advancedPlan.danger} · 过期：${formatTime(git.advancedPlan.expiresAt, ctx.state.snapshot?.settings.language ?? "zh-CN")}` }),
        el("ul", { className: "acceptance" }, ...git.advancedPlan.impact.map((impact) => el("li", { text: impact })))
      ),
      button("确认执行高级计划", {
        variant: "danger",
        disabled: ctx.state.busy !== null,
        onClick: () => {
          const plan = git.advancedPlan;
          if (plan === null) return;
          void ctx.run("git-advanced-execute", async () => {
            const result = await ctx.bridge.gitAdvanced({ workspacePath: workspace, action: git.advancedAction, mode: "execute", confirmationToken: plan.confirmationToken });
            ctx.update((state) => { state.git.advancedResult = result; state.git.advancedPlan = null; });
            const execution = result as { ok?: boolean; summary?: string };
            ctx.toast(execution.ok === true ? "ok" : "error", execution.summary ?? "已执行");
            await ctx.loadGit();
          });
        }
      })
    );
  }
  if (git.advancedResult !== null) {
    advancedPanel.append(el("pre", { className: "prompt-preview", text: JSON.stringify(git.advancedResult, null, 2) }));
  }
  wrap.append(advancedPanel);
  return wrap;
}
