import { button, el } from "../dom.js";
import { formatTime, sessionStatusLabel } from "../format.js";
import { section } from "./common.js";
import type { ViewContext } from "./context.js";

export function renderWorkRoute(ctx: ViewContext): HTMLElement {
  const panel = section(ctx.t("workroute.title"));
  panel.append(
    button(ctx.t("action.refresh"), {
      disabled: ctx.state.busy !== null,
      onClick: () => void ctx.run("workroute-load", () => ctx.loadWorkRoute())
    })
  );
  const data = ctx.state.workRoute;
  if (data === null) {
    panel.append(el("p", { className: "muted small", text: ctx.t("state.loading") }));
    return panel;
  }
  panel.append(el("p", { className: "muted small", text: `窗口 ${data.windowMinutes} 分钟 · 会话 ${data.totalSessions} · ${data.degraded ? ctx.t("state.degraded") : ctx.t("common.ok")}` }));
  if (data.warnings.length > 0) panel.append(el("p", { className: "diag-result", text: data.warnings.join("；") }));
  if (data.groups.length === 0) {
    panel.append(el("p", { className: "state-box", text: ctx.t("workroute.empty") }));
    return panel;
  }
  for (const group of data.groups) {
    const box = el("div", { className: "workroute-group" });
    box.append(
      el("h3", { className: "detail-title", text: group.cwd ?? "(unknown workspace)" }),
      el("div", { className: "task-item-meta" },
        el("span", { className: "chip", text: `${group.sessionCount} sessions` }),
        el("span", { className: "chip chip-running", text: `${ctx.t("workroute.running")} ${group.running}` }),
        el("span", { className: "chip chip-idle", text: `${ctx.t("workroute.idle")} ${group.idle}` }),
        el("span", { className: "chip chip-ready", text: `${ctx.t("workroute.completed")} ${group.completed}` }),
        el("span", { className: "chip chip-unknown", text: `${ctx.t("workroute.unknown")} ${group.unknown}` }),
        el("span", { className: "muted small", text: `last: ${formatTime(group.lastActivityAt, ctx.state.snapshot?.settings.language ?? "zh-CN")}` })
      )
    );
    const list = el("ul", { className: "comment-list" });
    for (const session of group.sessions) {
      list.append(
        el("li", { className: "comment" },
          el("div", { className: "task-item-meta" },
            el("span", { className: `chip ${session.status === "running" ? "chip-running" : session.status === "completed" ? "chip-ready" : "chip-idle"}`, text: sessionStatusLabel(session.status, ctx.t) }),
            el("span", { className: "detail-id", text: session.sessionId })
          ),
          el("div", { className: "detail-text", text: `last event: ${session.lastActivityType ?? "—"} · turns ${session.completedTurns}/${session.startedTurns} · ${formatTime(session.lastActivityAt, ctx.state.snapshot?.settings.language ?? "zh-CN")}${session.truncated ? " · truncated" : ""}` })
        )
      );
    }
    box.append(list);
    panel.append(box);
  }
  panel.append(el("p", { className: "muted small boundary-note", text: data.dataBoundary.note }));
  return panel;
}
