export type TaskStatus = "ready" | "in_progress" | "blocked";

export type TaskKind = "explore" | "implement" | "issue";

export type PromptMode = "explore" | "implement" | "execute";

export interface TaskComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
}

export interface DemoTask {
  id: string;
  kind: TaskKind;
  title: string;
  summary: string;
  description: string;
  status: TaskStatus;
  labels: string[];
  acceptance: string[];
  comments: TaskComment[];
  defaultMode: PromptMode;
  /** Fake task data shipped with the Phase 0 prototype. */
  dataTrust: "demo";
}

export const DEMO_TASKS: readonly DemoTask[] = [
  {
    id: "MST-101",
    kind: "explore",
    title: "探索：梳理工作区与近期会话状态",
    summary: "梳理当前仓库结构、Codex 插件安装状态和最近会话的活动状态。",
    description:
      "这是 Phase 0 的演示任务。目标是用只读方式检查工作区：确认插件清单、本地市场、MCP Server 构建产物，以及最近会话 JSONL 的 cwd 与活动状态。不要修改任何文件，只输出发现与风险。",
    status: "in_progress",
    labels: ["demo", "exploration", "read-only"],
    acceptance: [
      "列出工作区顶层结构与本阶段相关文件",
      "读取最近会话的 session id、cwd 与最近活动",
      "给出后续实施建议，不产生任何写入"
    ],
    comments: [
      {
        id: "c-1",
        author: "demo-reviewer",
        body: "这是演示评论：先只读确认现状，再进入实现。",
        createdAt: "2026-12-17T02:00:00.000Z"
      }
    ],
    defaultMode: "explore",
    dataTrust: "demo"
  },
  {
    id: "MST-102",
    kind: "implement",
    title: "实施：为演示任务板补齐快照刷新",
    summary: "让任务板在加载与刷新时通过 MCP 工具获取演示快照，并保持加载/空/错误状态。",
    description:
      "这是 Phase 0 的演示任务。实现任务板的快照刷新按钮和状态提示：加载中、成功、空数据、失败可重试。所有数据都通过 MCP 工具获取，页面本身不直接请求本地网络。",
    status: "ready",
    labels: ["demo", "implementation", "ui"],
    acceptance: [
      "快照工具返回 3 条演示任务与会话摘要",
      "界面提供刷新按钮与加载、空、错误状态",
      "窄面板（约 320px）下不出现横向滚动"
    ],
    comments: [
      {
        id: "c-2",
        author: "demo-reviewer",
        body: "演示评论：优先保持界面只读，不做任何仓库写入。",
        createdAt: "2026-12-17T02:20:00.000Z"
      },
      {
        id: "c-3",
        author: "demo-planner",
        body: "演示评论：完成后请给出自动化验证与桌面端手工验收的区分。",
        createdAt: "2026-12-17T02:30:00.000Z"
      }
    ],
    defaultMode: "implement",
    dataTrust: "demo"
  },
  {
    id: "MST-103",
    kind: "issue",
    title: "Issue：窄侧栏中任务详情出现横向溢出",
    summary: "在 320px 宽度的会话右侧面板中，长标签与代码片段会把详情区撑宽。",
    description:
      "这是 Phase 0 的演示任务。复现窄面板下的横向溢出问题，并验证长标题、长标签与中文文本的换行策略。当前仅记录问题，不修改 Phase 1 的任务板数据。",
    status: "blocked",
    labels: ["demo", "issue", "layout", "blocked"],
    acceptance: [
      "320px 宽度下页面无横向滚动条",
      "长标签和长标题可换行或截断并保留 title 提示",
      "键盘可聚焦所有可交互按钮"
    ],
    comments: [
      {
        id: "c-4",
        author: "demo-triage",
        body: "演示评论：等待 Phase 1 的真实任务板布局完成后一起回归。",
        createdAt: "2026-12-17T02:40:00.000Z"
      }
    ],
    defaultMode: "execute",
    dataTrust: "demo"
  }
];

export function listDemoTasks(): readonly DemoTask[] {
  return DEMO_TASKS;
}

export function getDemoTask(id: string): DemoTask | undefined {
  return DEMO_TASKS.find((task) => task.id === id);
}

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  ready: "可接",
  in_progress: "进行中",
  blocked: "阻塞"
};
