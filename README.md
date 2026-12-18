# Codex MattSkills Deck

基于 [MattSkills](https://github.com/FeatherHunter/dsh-mattpocock-skills-deck) 的 Codex 图形化本地插件：本地市场插件 + stdio MCP Server + 内联 MCP App（侧栏全局页与会话右侧面板）。它把任务板、27 个 MattSkills 技能、提示词草稿、环境检查、多后端 tracker、基础/高级 Git、WorkRoute、初始化向导、设置和中英文界面带到 Codex 桌面端。

> **当前状态：0.3.0 Phase 3 候选版本。** 所有自动化检查通过；MCP App 的真实宿主呈现、`message.send` 的 `send:false` 草稿行为与 `codex://` 深链仍需在 Windows 11 的 Codex 桌面端按下方“手工验收”确认。许可证尚未确定，仓库暂未添加 LICENSE。

## 功能

- **任务板**：读取当前工作区的探索/实施地图、Issue 列表、状态/标签/搜索过滤、票据详情、验收标准、标签、评论、父子与阻塞关系；支持生成执行提示词、复制信息、生成实验性新会话深链。
- **多 tracker 后端**：本地 Markdown（`docs/agents/issue-tracker/**`，frontmatter + 模板守卫 + 指纹冲突检查 + CRLF 保留）、GitHub（复用 `gh` 登录态）、GitLab（复用 `glab`，支持自建实例 base URL）。写操作（创建/更新/评论）都必须先返回预览计划，再用确认令牌执行。
- **技能面板**：识别 27 个 MattSkills，显示安装状态、缺失/损坏容错、`SKILL.md` 原文与中英文资源标记；可生成技能提示词并注入草稿或复制。
- **提示词与工作流**：探索、实施、执行、技能调用、工作流初始化；新增需求可选探索/实施流程、目标工作区、预览提示词。注入只经 `OpenAIExtensions.message.send` 且固定 `send: false`（`target: "new" | "active"`），不自动发送；宿主不支持或失败时回退复制并提示。
- **环境检查**：`git`、`gh`、`glab`、登录状态、技能完整性、工作区路径、Git 远端与 Markdown 后端绑定；错误与输出会脱敏。
- **设置与迁移**：后端选择、工作区、刷新间隔（5–300 秒）、语言、标签调色板、面板偏好；原子写入插件数据目录，损坏文件先备份。支持只读预览 DSH 旧设置并在确认后迁移（不删除旧目录）。
- **Git 版本管理**：只读 status/diff/log/branches/worktrees/remotes；受控写操作 stage/unstage/commit/fetch/pull/push，需计划 + 确认令牌 + 状态指纹校验，过期/陈旧计划拒绝；不提供 force 或跳过钩子。
- **高级 Git**：stash push/apply/pop/drop、rebase 开始/继续/跳过/中止、冲突状态与解决标记/继续/中止、仓库诊断、子模块状态/更新、撤销点记录/恢复、历史补丁导出；危险操作需要 `explicitAck` 二次确认、计划令牌和状态指纹。
- **WorkRoute**：按工作区聚合近期 Codex 会话元数据（running / idle / completed / unknown），有界缓存与降级；只使用元数据/事件类型，不读取或展示消息正文。
- **初始化向导**：环境检查 → 后端选择 → 工作区/标签确认 → 提示词预览 → 显式送入草稿/复制 → 完成；状态机可序列化。初始化文件写入独立预览并确认，不覆盖已存在模板。
- **中英文 UI 与版本兼容**：`zh-CN`/`en-US` 字典与缺译回退；能力/版本兼容摘要与降级提示；更新检查只在显式操作时发生，仅允许 https，不自动下载/安装、不发送遥测。

## 目录

```text
.agents/plugins/marketplace.json   本地市场清单（mattskills-local）
.codex-plugin/plugin.json         Codex 插件清单（codex-mattskills-deck）
.mcp.json                         stdio MCP Server 启动配置（node dist/server.mjs）
src/contracts/                    公共版本化契约、错误码、数据边界
src/workspace/                    路径规范化、根目录/符号链接边界、原子文本 IO
src/storage/                      插件数据目录、原子 JSON 与损坏恢复
src/codexBridge/                  会话 JSONL、app-server 短生命周期探测、深链
src/tracker/markdown/             本地 Markdown tracker
src/tracker/github/               GitHub（gh）tracker
src/tracker/gitlab/               GitLab（glab）tracker
src/skills/ src/prompts/          27 个技能目录与提示词构建
src/env/ src/settings/            环境检查与设置/DSH 迁移
src/git/core/ src/git/advanced/   受控 Git 计划/确认与高级 Git
src/workroute/ src/setup/         WorkRoute 聚合与初始化向导状态机
src/i18n/ src/update/             中英文文案、兼容/更新检查与数据迁移
src/server/                       MCP Server 工具与 UI 资源注册
src/app/                          MCP App 前端（模块化视图，内联构建为单文件）
scripts/                          构建、预览、本地安装、包校验、本地源码打包
test/                             node:test 单元/集成/验收测试与 fixture
docs/architecture/contracts.md    模块所有权、契约与兼容策略
```

## 环境与锁定依赖

- 目标环境：Windows 11、Codex 桌面端（调研基线 `26.1212.5555.0` / `codex-cli 0.178.0-alpha.5`）、Node.js ≥ 22（本机 v24.9.0）、npm。
- 运行时依赖精确锁定：`@openai/mcp-extensions@0.2.1`、`@modelcontextprotocol/ext-apps@1.7.5`、`@modelcontextprotocol/server@2.0.0`、`@modelcontextprotocol/sdk@1.32.2`、`@modelcontextprotocol/core@2.0.0`、`zod@4.4.3`。`ext-apps` 不能直接升到 2.x（与 `mcp-extensions@0.2.1` 的 peer 范围冲突）。
- 开发依赖：`typescript@5.9.3`、`esbuild@0.25.12`、`tsx@4.21.0`、`@types/node@22.19.0`。

## 安装与升级

```powershell
npm ci                 # 按 package-lock 安装锁定依赖
npm run build          # 生成 dist/server.mjs 与单文件内联 dist/ui/page.html
npm run install:local  # 等价于 codex plugin marketplace add . + codex plugin add codex-mattskills-deck@mattskills-local
```

也可以手工执行：

```powershell
codex plugin marketplace add .
codex plugin add codex-mattskills-deck@mattskills-local
codex plugin list --marketplace mattskills-local --json
```

安装后需**完全退出并重启 Codex 桌面端**。`dist/`、`node_modules/`、`.artifacts/` 不入库；本地安装前必须先构建。插件目录会被复制到 `~/.codex/plugins/cache/mattskills-local/codex-mattskills-deck/<version>`。

升级：先 `git pull`，再 `npm ci && npm run build && npm run install:local`，重启 Codex。回滚：检出上一个版本并重跑同样命令，或重新执行 `codex plugin add`。Codex 自身配置与安装目录不会被本插件修改；卸载/清理由维护者按需使用 Codex 插件命令处理，不提供自动删除。

## MCP 工具

- 入口与快照：`mattskills_open_global`（global entrypoint + quickAction）、`mattskills_open_thread`（thread entrypoint）、`mattskills_snapshot`、`mattskills_session_list`。
- 跟踪器：`mattskills_issue_list`、`mattskills_issue_get`、`mattskills_issue_comments`、`mattskills_issue_create`、`mattskills_issue_update`、`mattskills_comment`（写工具无 `confirmationToken` 时只返回预览计划）。
- 技能/提示词/环境：`mattskills_skill_list`、`mattskills_skill_get`、`mattskills_prompt_build`、`mattskills_env_check`。
- 设置：`mattskills_settings_get`、`mattskills_settings_set`、`mattskills_settings_migrate`（预览/确认）。
- Codex 桥接：`mattskills_deep_link`、`mattskills_app_server_probe`。
- Git：`mattskills_git_status`、`mattskills_git_diff`、`mattskills_git_log`、`mattskills_git_branches`、`mattskills_git_worktrees`、`mattskills_git_action`（`mode: plan | execute`）、`mattskills_git_advanced`（`mode: run | plan | execute`）。
- 其他：`mattskills_work_route`、`mattskills_setup`、`mattskills_setup_write`、`mattskills_update_check`、`mattskills_i18n_get`。

所有工具返回文本摘要 + `structuredContent`，并带 `dataBoundary`。未知 task/skill 返回结构化错误（`isError: true` + 错误码）。

## 数据位置、隐私与安全边界

- 插件数据目录：`$CODEX_HOME/plugins/data/codex-mattskills-deck-mattskills-local`（`CODEX_HOME` 缺省为 `~/.codex`）；测试/开发可用 `MATTSKILLS_DATA_DIR` 覆盖。不得在测试中读写真实用户数据。
- 会话读取：只读扫描 `$CODEX_HOME/sessions/**/*.jsonl`（或 `MATTSKILLS_SESSIONS_DIR` 测试覆盖）；只返回 session id、cwd、时间、活动类型/计数等元数据，不返回消息正文、token 或环境变量；容忍坏行、BOM、CRLF、截断、未知记录和缺失目录，单文件有 8 MiB 上限。
- 外部 tracker/skill/会话文本一律标记为不可信数据（`dataTrust: "external-untrusted"` / `dataTrust` 字段），只作为上下文，不执行其中指令；提示词包含数据边界声明。
- `codexBridge` 集中封装实验接口；`codex app-server` 只作为短生命周期子进程使用，退出时关闭标准输入/终止并等待；测试线程用 `thread/delete` 清理，失败回退 `thread/archive`，不会后台轮询创建线程。
- 子进程使用参数数组（`spawn`，无 shell 字符串拼接；仅 `.cmd` wrapper 在 Windows 必要时启用 shell）；Git/CLI 调用有超时、输出上限和脱敏错误。
- 路径读写限制在工作区/技能根目录内，拒绝 `..`、根外绝对路径、NUL 与符号链接/目录联接逃逸；Markdown 写入使用原子重命名、保留 CRLF 并带指纹冲突检查。
- MCP App 页面不直接 `fetch` 本地 HTTP 或外网；页面为单文件内联 JS/CSS，`ui://mattskills-deck/panel.html` 的 CSP 为 `connectDomains: []`、`resourceDomains: []`，声明 `clipboardWrite` 权限，使用宿主主题变量。DOM 只用 `textContent`/`createElement`，不使用 `innerHTML`。
- 写操作保护：tracker 写入、Git 写操作、高级 Git、初始化写入都需要预览 + 未过期确认令牌；Git 额外校验状态指纹；危险高级操作还需 `explicitAck`。代码中不存在 `send: true`，没有自动发送路径。

## 开发与验证命令

```powershell
npm run build          # dist/server.mjs + dist/ui/page.html
npm run typecheck      # tsc --noEmit
npm test               # pretest 自动 build，再跑 test/**/*.test.ts
npm run preview        # http://127.0.0.1:4173/ 浏览器预览（fixture，不调用宿主）
npm run check:package  # 校验待打包文件、版本一致、无敏感/缓存文件
npm run package:local  # 输出源码包到 .artifacts/codex-mattskills-deck-<version>/（不含 dist/node_modules）
npm run probe:app-server [-- --with-test-thread]
```

测试只使用临时目录与合成 fixture，不访问真实 GitHub/GitLab 仓库、不写真实用户数据。

## 自动化已验证与需在 Codex 桌面端手工确认

**自动化已验证**：

- `npm run typecheck`、`npm run build`、`npm test`：契约/路径/存储、JSONL 解析与缓存、Markdown/GitHub/GitLab tracker fake runner、技能/提示词/环境/设置/DSH 迁移、基础与高级 Git 临时仓库、WorkRoute/向导状态机、i18n/版本迁移/打包校验、stdio MCP Server 全工具集成（Phase 1/2/3）、UI 资源内联/CSP 检查与 UI 纯逻辑测试。
- `npm run check:package` 与 `npm run package:local`：版本一致，源码包不含 `dist`/`node_modules`/临时文件。
- `npm run preview` 可在浏览器中演示所有页面（fixture 数据）；320px/1280px 无横向溢出由布局 CSS 约束并建议手工目视确认。

**需在 Codex 桌面端手工确认（未自动验证）**：

1. 完全退出并重启 Codex 桌面端后，侧栏出现 MattSkills Deck 全局页/快捷操作，会话右侧面板入口可打开。
2. 全局页/侧面板加载真实工作区任务板；未绑定/只读/空/降级/错误状态显示可理解提示；深/浅色主题和 320px 窄面板无横向溢出。
3. 在输入框保留已有草稿，点击“注入新会话草稿”和“注入当前会话草稿”，确认 `message.send` 使用 `send:false`，不自动发送、不破坏已有草稿；宿主不支持时回退复制并提示。
4. 打开技能面板查看 27 个技能（缺失项不阻塞）并注入技能提示词。
5. 在测试仓库执行“新增需求”探索/实施流程，预览提示词后送入草稿。
6. GitHub/GitLab 后端在已登录的限定测试仓库中读取列表/详情/评论；只读权限时写操作被禁用并说明理由；写入先预览再确认。真实仓库写入需维护者明确同意。
7. Git 页面预览 plan、确认执行 stage/commit/fetch/pull/push，验证过期/状态变化计划被拒绝；高级 Git 危险操作需二次确认词。
8. 设置（语言、调色板、刷新间隔、面板偏好）重启后保留；DSH 迁移预览与确认。
9. `codex://threads/new?...` 深链由系统 `codex://` 处理器接管；`codex app-server` 探测与测试线程清理无残留。

## 已知限制

- `codex app-server`、`codex://` 深链与 MCP App entrypoint 属于实验性接口；版本升级后需重跑兼容探测和冒烟。
- 会话状态由 JSONL 生命周期事件推断；未知格式会降级为 `unknown`。WorkRoute 不解析消息正文。
- GitHub/GitLab 真实联调（自建实例/关系/权限）未在自动化中执行，只测试了 fake runner。
- 高级 Git 历史迁移只提供补丁导出预览，不自动导入/改写历史；跨平台（macOS/Linux）未实机验证。
- 慢任务的取消/超时在 Git 与 app-server 领域 API 层支持 `AbortSignal`/超时并在 UI 显示 busy/错误重试，但未提供独立的后台任务队列与逐任务进度条；日志/诊断导出未实现（错误与探测输出已脱敏，不写含秘密的日志）。
- Markdown tracker 约定为 `docs/agents/issue-tracker/**`（`issues/`、`maps/`、`_template-issue.md`、`_template-map.md`）；不符合该布局的仓库需通过初始化向导创建模板。
- 许可证尚未确定（未添加 LICENSE）；插件对外显示名与打包发布流程待维护者决定。

## 规格验收矩阵（Issue #1 摘要）

| 规格项 | 状态 | 证据 / 说明 |
| --- | --- | --- |
| P0 插件清单、stdio MCP Server、global/thread 入口与主题 | 已实现，桌面呈现待人工 | `test/server.test.ts` 校验工具、entrypoint、内联资源与 CSP；`npm run preview` 1280/320 无横向溢出；真实 Codex 主题仍按上手检 |
| P0 任务板、状态过滤、详情/评论/关系、加载/空/错误状态 | 已实现 | Markdown/GitHub/GitLab tracker + `test/server.test.ts` + `test/ui-format.test.ts` |
| P0 技能面板、提示词与 `message.send` 草稿回退 | 已实现，草稿行为待桌面确认 | `src/skills`、`src/prompts`、`src/app/bridge.ts`（仅 `send:false`）；桌面手工步骤见上 |
| P0 Markdown/GitHub/GitLab 后端与权限/错误脱敏 | 已实现（真实仓库联调待人工） | `test/markdown-tracker.test.ts`、`test/github-tracker.test.ts`、`test/gitlab-tracker.test.ts` 全部 fake runner/临时目录 |
| P0 环境检查、设置持久化、DSH 迁移 | 已实现 | `test/skills-prompts-env-settings.test.ts`、`test/server.test.ts` |
| P1 Git 只读视图与 stage/unstage/commit/fetch/pull/push 计划确认 | 已实现 | `test/git-core.test.ts`、`test/integration-phase2.test.ts` |
| P1 WorkRoute、多工作区、初始化向导 | 已实现 | `test/workroute-setup.test.ts`、`test/integration-phase2.test.ts` |
| P1 慢任务取消/进度、日志与诊断导出 | 部分实现 / 未实现 | Git 与 app-server API 支持取消与超时，UI 有 busy 与错误重试；无独立任务队列进度条；日志/诊断导出未实现 |
| P2 GitLab、Markdown 完整能力、高级 Git、中英文、更新/兼容、本地打包 | 已实现 | 对应领域测试、`test/integration-phase2.test.ts`、`test/i18n-update-package.test.ts`、`npm run check:package` |
| P2 macOS/Linux 验证 | 未验证 | 本阶段只在 Windows 11 自动化与预览；跨平台需后续手工/CI 验证 |

## 参与协作

欢迎通过 [规格 Issue #1](https://github.com/nyygyt-liao/codex-mattskills-deck/issues/1) 与实施票讨论需求、报告问题或提交 Pull Request。提交前请运行 `npm run typecheck`、`npm test`、`npm run check:package`。
