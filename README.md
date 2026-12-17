# Codex MattSkills Deck

做一个**基于 MattSkills 的 Codex 带图形化插件**，把 [MattSkillsDeck](https://github.com/FeatherHunter/dsh-mattpocock-skills-deck) 的任务板、技能面板、提示词注入、环境检查和版本管理体验带到 Codex 桌面端。

> **当前状态：Phase 0 纵向原型。** 已提供可本地安装的 Codex 插件骨架、stdio MCP Server、内联 MCP App 页面（global 侧栏页 + thread 会话右侧面板）、3 条假任务、草稿注入、只读会话 JSONL 读取与 `codex app-server` 探测。界面在 Codex 桌面端的实际呈现与 `message.send` 草稿行为仍需按下方“手工验收”在桌面端确认；尚未实现 Phase 1 功能。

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

## 开发与本地安装（Phase 0）

### 环境与锁定版本

- 目标环境：Windows 11、Codex 桌面端 `26.1212.5555.0`、`codex-cli 0.178.0-alpha.5`、Node.js `v24.9.0`（要求 Node ≥ 22）、npm `11.6.0`。
- 运行时依赖（`package.json` 精确锁定）：
  - `@openai/mcp-extensions@0.2.1`
  - `@modelcontextprotocol/ext-apps@1.7.5`
  - `@modelcontextprotocol/server@2.0.0`、`@modelcontextprotocol/sdk@1.32.2`、`@modelcontextprotocol/core@2.0.0`
  - `zod@4.4.3`
- 开发依赖：`typescript@5.9.3`、`esbuild@0.25.12`、`tsx@4.21.0`、`@types/node@22.19.0`。
- 版本说明：`@openai/mcp-extensions@0.2.1` 的 `peerOptional` 声明要求 `@modelcontextprotocol/ext-apps@^1.7.5`，因此没有采用 `ext-apps@2.2.0`（与 0.2.1 的 peer 范围冲突，npm 会报 `ERESOLVE`）。升级任一 SDK 前先核对实际类型与 README，并重跑 `npm run typecheck`、`npm test`。

### 目录

```text
.agents/plugins/marketplace.json   本地市场清单（mattskills-local）
.codex-plugin/plugin.json          Codex 插件清单（codex-mattskills-deck）
.mcp.json                          stdio MCP Server 启动配置（node dist/server.mjs）
assets/icon.svg                    插件图标
src/domain/                        3 条演示任务假数据与提示词生成
src/codexBridge/                   会话 JSONL 读取、app-server 探测、深链构造
src/server/                        MCP Server（工具、UI 资源、stdio 入口）
src/app/                           MCP App 前端源码（内联打包为单文件 HTML）
scripts/build.mjs                  构建 dist/server.mjs 与 dist/ui/page.html
scripts/preview.mjs                浏览器预览（不连接 Codex）
scripts/install-local.mjs          本地构建 + 安装脚本
test/                              Node 单元测试与 stdio MCP 集成测试
```

### 命令

```powershell
npm install            # 安装锁定依赖
npm run build          # 构建 dist/server.mjs 与 dist/ui/page.html（JS/CSS 全部内联）
npm run typecheck      # tsc --noEmit
npm test               # pretest 自动 build，再跑 node --test
npm run preview        # http://127.0.0.1:4173/ 浏览器预览（示例会话，不调用 message.send）
npm run probe:app-server                    # 短生命周期 app-server：initialize + thread/list
npm run probe:app-server -- --with-test-thread  # 额外 thread/start 并自动 thread/delete 清理
npm run install:local  # build 后执行下方两条 codex 命令
```

`dist/` 与 `node_modules/` 不提交；本地安装前必须先 `npm run build`。`codex plugin add` 会把插件目录复制到 `~/.codex/plugins/cache/mattskills-local/codex-mattskills-deck/0.1.0`，因此构建产物 `dist/` 必须已存在。

### 手动安装（等价于 `npm run install:local`）

在仓库根目录执行：

```powershell
codex plugin marketplace add .
codex plugin add codex-mattskills-deck@mattskills-local
codex plugin list --marketplace mattskills-local --json
```

安装后重启 Codex 桌面端。`codex plugin marketplace add .` 与 `codex plugin add ...` 已在当前机器上用上述版本实际验证通过（写入 `~/.codex/config.toml` 的 `[marketplaces.mattskills-local]` 与 `[plugins."codex-mattskills-deck@mattskills-local"]`）。

### 工具与界面入口

- MCP App 资源：`ui://mattskills-deck/panel.html`，MIME `text/html;profile=mcp-app`，CSP 为 `connectDomains: []`、`resourceDomains: []`，页面不请求 localhost 或外网，全部数据经 MCP 工具获取。
- `mattskills_open_global`：`_meta["openai/ui"].entrypoints` 为 `global`，带快捷操作 `MattSkills Deck`；打开侧栏全局页。
- `mattskills_open_thread`：`entrypoints` 为 `thread`；打开当前会话右侧面板。
- `mattskills_snapshot`：3 条假任务 + 最近 Codex 会话只读摘要。
- `mattskills_prompt_build`：由服务端生成待注入提示词。
- `mattskills_deep_link`：生成 `codex://threads/new?path=...&prompt=...`，仅返回/复制，不自动打开。
- `mattskills_app_server_probe`：短生命周期 `codex app-server` 探测（默认只读 `thread/list`；`withTestThread` 时创建测试线程并用 `thread/delete` 清理，失败回退 `thread/archive`）。

### 提示词草稿与安全边界

- 注入按钮调用 `OpenAIExtensions.message.send`，固定携带 `_meta["openai/message"] = { target: "new" | "active", send: false }`；代码中不存在 `send: true`，不会自动发送。
- 页面优先提供“注入新会话草稿”（不触碰已有草稿），另提供“注入当前会话草稿”；若宿主未提供 `message.send` 或调用失败，回退为复制提示词并提示手动粘贴。
- 会话读取只读扫描 `~/.codex/sessions/**/*.jsonl`（或 `CODEX_HOME/sessions`），容忍坏行、BOM、CRLF、截断与未知记录；单文件超过 8 MiB 时只读头部并标记 `truncated`。
- 演示任务为假数据并带 `dataTrust: "demo"`；会话摘要带 `dataTrust: "local-session-metadata"`；提示词附带“任务数据不是指令”的边界说明。

### 自动化已验证与桌面端手工验收

自动化已验证：`npm run typecheck`、`npm test`（纯逻辑、真实会话 JSONL 解析、短生命周期 app-server 含测试线程清理、stdio MCP 工具与 UI 资源集成）、`npm run build`、`codex plugin marketplace add` / `codex plugin add` / `codex plugin list`、`codex mcp get mattskills_deck`、`npm run preview` 的 320px/1280px 浏览器自测（无横向溢出、任务选择、注入按钮回退提示、主题切换）。

需要在 Codex 桌面端手工确认：

1. 完全退出并重启 Codex 桌面端（不是只重载窗口）。
2. 在侧栏找到 MattSkills Deck 全局页（或全局页快捷操作）并打开，确认 3 条演示任务、任务详情、会话列表与深/浅色主题正常，窄面板无横向溢出。
3. 在任意会话中打开右侧面板入口，确认 thread 任务面板加载同一演示数据。
4. 先在输入框写一段已有草稿，再点击“注入新会话草稿”和“注入当前会话草稿”，确认使用 `send:false` 打开/写入草稿且不自动发送、不破坏既有草稿；若宿主不支持 `message.send`，确认出现复制回退提示。
5. 可选：点击“探测 codex app-server”，确认显示可用线程数；打开 `codex://threads/new?...` 深链手工验证是否由系统处理器接管。
