# Codex MattSkills Deck

做一个**基于 MattSkills 的 Codex 带图形化插件**，把 [MattSkillsDeck](https://github.com/FeatherHunter/dsh-mattpocock-skills-deck) 的任务板、技能面板、提示词注入、环境检查和版本管理体验带到 Codex 桌面端。

> **当前状态：规格与方案阶段，尚未开始实现，也还没有可安装版本。**

## 项目定位

- **面向 Codex 桌面端**：以 Codex 原生插件、MCP Server 和 MCP Apps 为载体提供图形界面。
- **基于 MattSkills**：复用 MattSkills 的技能体系与工作流，优先兼容已有的 `~/.agents/skills`。
- **图形化而非纯命令行**：在 Codex 中使用任务板、票据详情、地图、技能面板和侧栏状态区完成日常操作。
- **开放协作**：仓库公开，欢迎通过 Issue 和 Pull Request 参与讨论与实现。

## 计划能力

- 任务板：探索地图、实施地图、Issue 列表、票据详情与评论。
- 技能面板：查看 MattSkills 技能说明并注入提示词。
- 快捷工作流：选择探索/实施流程，向当前或新会话发送提示词草稿。
- 多后端：优先支持仓库 Markdown 与 GitHub，再扩展 GitLab。
- 环境检查与初始化向导。
- 基础 Git 版本管理：改动、历史、worktree、提交、拉取与推送。
- WorkRoute 与多会话状态展示。

## 技术方向

```text
Codex Desktop
  ├─ Codex 插件清单与本地市场
  ├─ MCP App 图形界面（侧栏全局页 / 会话侧面板 / 内联卡片）
  └─ stdio MCP Server（Node.js / TypeScript）
       ├─ 复用 MattSkillsDeck 的跟踪器、Git 与配置逻辑
       ├─ Codex 桥接层（提示词草稿、深链、app-server、会话文件）
       └─ 插件本地数据目录
```

前端按 Codex MCP Apps 的方式实现，不直接嵌入 DSH 前端，也不依赖修改 Codex 安装文件。

## 文档

- [规格 Issue #1](https://github.com/nyygyt-liao/codex-mattskills-deck/issues/1)：项目目标、功能范围、架构、验收标准与阶段计划

## 参与协作

仓库当前处于公开设计和实现准备阶段。欢迎提交 Issue 讨论需求、补充边界条件，或在规格明确后提交 Pull Request。

正式开源许可证将在实现开始前确定并补充到仓库中。
