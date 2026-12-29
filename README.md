# DSH external-tool gateway

## 许可证

本项目采用 **MIT + No Capture License (MITNC-1.1)**，SPDX 标识符为 `LicenseRef-MITNC-1.1`，完整条款见 [LICENSE](LICENSE)。许可证原文及说明来源：[the-shop/mitnc](https://github.com/the-shop/mitnc)。该许可证属于 **Source-Available**，带有额外的使用范围限制，**不是 OSI 认可的开源许可证**（Not OSI Open Source）。本段仅为简要标识，不构成法律意见；具体权利与义务以 [LICENSE](LICENSE) 原文为准。

自包含的 DSH Host bundle：把已登记外部程序和下载收口到唯一模型工具 `external_tool`，并对绕过网关的 Host 工具调用执行声明式三档策略。**当前 workspace 规格为 v1.5.1（t12 的 Host 级 Captain Tool Guard + t16 状态告警小修；v1.4.1 的 CLI/DSH 三档、DSH 灰名单 pending/一次性许可、status lossless、管理员 DB 真源与 v1.1 `run_code` 无条件拒绝保持不变）**。Captain Tool Guard 的 6 项测试已写入源码（共 34 项）；作者会话受旧冻结限制未执行测试或重载，需由未冻结验证员实跑并回填 `docs/TEST-EVIDENCE.md` §11。

> 交付仅包含可安装 bundle、离线测试与文档。实现者不安装/启用/卸载插件，不修改 `~/.dsh`、`AGENTS.md` 或 exe-path skill，不执行真实 FDM 下载。当前运行实例是否加载本次代码由集成者/验证者核对；会话的加载状态不得由作者假设，v1.5 仍需由未冻结验证员实跑验证。

规格与变更：[docs/SPEC.md](docs/SPEC.md)（§9 为 v1.5，覆盖 §7/§8 的历史描述）、[docs/FIX-NOTES.md](docs/FIX-NOTES.md)、[docs/TEST-EVIDENCE.md](docs/TEST-EVIDENCE.md)。

## Captain Tool Guard（v1.5，t12）

Host-only、在 `tools.guard` 与 `tools/pre-execute` 两个共享入口的最前端执行的队长角色闸门，早于网关的策略、pending、许可、去重与审计路径。它约束的是 **AgentTeams 队长会话本身直接调用工具**，不约束队员；子代理的既有外部工具网关策略与冻结机制不变。

- **只读判定**：扫描当前工作区及 Agent 会话 `header.cwd` 下 `.agent-teams/<team>/team.json`；跳过隐藏目录和 `archive`。缺少 `phase`（且无 `stage`）时按 `running`；`staged`、`running`、`paused`、`pausing`、`resuming`、`partial`、`halted`、`escalated` 均为受约束活跃态；`archived` 静默视为非活跃。其它未知字符串或非字符串 `phase`/`stage` 仍按宽松 v1 **fail-open 不约束**，但会以 `CAPTAIN_GUARD_STATE_INVALID` 经宿主 `logger.warn` 告警并写入内存告警记录，同一文件在 guard 实例生命周期内去重一次，不写原始字段值/参数；告警抛出也不改变 fail-open。坏 JSON、缺 `captainSessionId`、坏 `members` 只告警并隔离该文件，不连坐其它会话。已知工作区在 `start()` 同步装载以覆盖首批调用；之后通过 `fs.watch`（递归不可用时退回单层）与 unref 的轮询异步刷新，新增/移除/归档团队、及后续出现在 `agents.list()` 中的 cwd 会被发现。实时内存快照的读取不进行磁盘 I/O。
- **角色优先级**：先看会话是否出现在活跃团队的 `members[].id`；成员（即使状态为 removed）及其子代理/顶层 fork 一律豁免。否则，若会话是活跃团队的 `captainSessionId`，或是其顶层 fork/更深顶层 fork（父链包含 captain 且不含成员），则受约束；captain 直接派生的 `origin:"subagent"` 子代理与其他顶层会话豁免。成员身份优先于同会话的 captain 身份。多个活跃团队命中时以排序后的首个 `teamId` 为主，并返回全部 `teamIds`。
- **允许清单（18 个精确名）**：全部 14 个 AgentTeams 工具 `agent_teams_{create,approve,edit_plan,add_member,remove_member,create_task,reassign_task,claim_task,update_task,amend_task,send_message,status,resume,delete}`，加上 `ask_user_question`、`present`、`todo_write`、`skill`。`captainGuard.allowTools` 仅可追加精确工具名；不按前缀通配、不检查参数内容（放行插件的内部行为由其自身负责）。**其余一切工具**（包括 `read`/`read_image`/`write`/`edit`/`apply_patch`/`glob`/`grep`、`pwsh`、`run_code`、`external_tool`、`web_search`、`job_*`、`cua*`、未知工具和空工具名）均由 Host guard 直接拒绝，返回普通拒绝码 `CAPTAIN_TOOL_DENIED`（`guard` 为 `{reason, info:{code}}`，`pre-execute` 为 `{kind:"deny", reason, info:{code}}`），**没有 requestId、不是 pending、不进入外部工具网关审计、不执行原工具**；子代理/成员不受此闸门影响，仍由既有网关规则处理。
- **日志与失败处理**：`captainGuard.logEnabled` 默认 true，每次拒绝追加一行 JSONL 至 `captainGuard.logPath`（默认 `stateDir/captain-guard.jsonl`），字段仅 `time`、`policyVersion:"captain-tool-guard-v1"`、`type:"captain-guard-denied"`、`sessionId`、`agentId`、`teamId`、`teamIds`、`tool`、`code:"CAPTAIN_TOOL_DENIED"`、机器 `reason:"captain_tool_forbidden"`；不写参数、原始结果或整段用户提示词。日志写失败只产生去重告警 `CAPTAIN_GUARD_LOG_FAILED`，拒绝保持不变，绝不因审计不可用而放行。语义是 DSH 模型工具层角色闸门，不是 OS 沙箱：被允许的 AgentTeams 工具内部副作用、已启动进程、用户手工操作和其它插件内部执行不在撤销范围。

## 三档策略（v1.4）

优先级：**黑名单 > 灰名单 > 默认放行（CLI） / 灰名单（未分类 DSH）**。活动策略只读来自 exe-path `tools.db` 的 `policy_rules` 表（`policy_meta.schema_version = "1"`，规则对象 `schema:"external-tool-gateway/policy-v1"`）；初始种子由 `lib/policy-rules.mjs` 的 `DEFAULT_POLICY_TABLE` 提供，仅管理员显式 `migrate` 写入；运行期不写登记库、不隐式建表或回退默认表，表缺失/损坏/未知字段/非法正则在加载时 `CONFIG_INVALID` fail-closed。

- **黑名单（直接拒绝，无 pending/requestId，仅审计）**
  - `run_code` 及大小写/连字符变体：`RUN_CODE_DISABLED` / `run_code.disabled`；所有调用者、所有源码、所有配置，整类不进入执行。
  - 整个 `pwsh` / `powershell` / `bash` DSH 通道（不再保留只读 cmdlet/内建白名单）。
  - 直接下载器作为已登记 CLI 的调用：`curl`、`wget`、`aria2`、`aria2c`，规则 `black.cli.downloader.direct`；无论显式 `argv` 还是示例预设计划均直接拒绝，不询问。下载请改用已登记的下载工具（如 fdm）。
  - 其它未登记可执行通道兜底：`tool.executable_channel`（可执行 JS/脚本解释器/子进程/shell/Start-Process/Start-BitsTransfer/下载插件名字等，含 camelCase、compact、命名空间后缀）。`node`/`python` 作为**已登记 CLI** 的显式参数执行不在此黑名单内，默认放行（除非命中 CLI 灰规则）。
  - 以上 DSH 黑名单不能被 `allowedExtraTools` 覆盖；`run_code`、`pwsh`、`powershell`、`bash`、可执行通道等危险名字加入额外允许项会 `CONFIG_INVALID`。
- **灰名单**
  - CLI：`git push`；`git remote add/set-url/remove/rename`；`git reset --hard`；`git clean -f` 类；npm/pnpm/yarn publish/unpublish；凭据类（git credential、gh auth/secret、docker/podman login、包管理器登录/令牌、aws/gcloud/az 凭据、kubectl config、ssh-agent/ssh-keygen、vault/op/pass/security 等）。详见 `DEFAULT_POLICY_TABLE` 与 SPEC §8。它们只是路由提示，不是 OS 沙箱；批准前应阅读精确 argv。
  - DSH：`cua*`、`computer*`、`terminal*`、`process*`（含 `cua_run_code`；由 `gray.dsh.computer` 处理，不被通用 `tool.executable_channel` 截成黑名单）；`job_kill`（`gray.dsh.job-kill`；`job_list`/`job_output` 仍放行）；`plugin_manager` 非只读动作（`gray.dsh.plugin-manager-mutation`；`list_plugins`、`list_bundles`、`list_version_exemptions` 放行）；未分类 `mcp__*` 与未知/未来 DSH 工具（`gray.dsh.unclassified`）。工具名为空/仅空白/含 NUL 或非对象参数等畸形调用仍直接拒绝。
  - CLI 灰名单：不执行，创建完整持久 pending（`reasonCode:"GRAYLISTED"`，含 `ruleId`/`policyLevel`/`source`/`argSummary`）；主对话无冻结，子代理立即原子冻结并 durable 通知/steer；仅主对话 `resolve`。`approve` 经用户确认后按原计划最多执行一次（执行前复核登记/路径/指纹及黑名单优先），`reject` 终态但**保留**子代理冻结。
- **默认放行（已登记 CLI）**：工具名/别名唯一、真实路径为常规文件、扩展名允许且 type=`cli`；显式 `argv`（别名 `args`）无需命中 examples 即直接运行，旧 `scene+bindings` 继续兼容。`argv` 与 `args` 互斥，且不得与 `scene`/`bindings` 混用；逐参数 `spawn`，`shell:false`，空 `argv` / 空 variadic 合法。审计 `source:"explicit"|"example"` 与 `argSummary:{count,sha256}`。未登记、歧义、缺路径、无效/不适用的预设、既无参数又无匹配范例、仅 GUI 等仍进入既有 pending/确认流程；GUI 永不自动，批准后由 `runGui` 启动一次。
- **精确放行的 DSH 原生工具**：`external_tool` 自身；文件工具 `read`/`read_image`/`write`/`edit`/`apply_patch`/`glob`/`grep`；元工具 `skill`、`ask_user_question`、`todo_write`、`present`、`create_goal`/`get_goal`/`update_goal`、`schedule_create`/`list`/`view`/`edit`、`enter_worktree`/`exit_worktree`、`load_workspace_dependencies`、`compress`/`decompress`/`search_context`、`acp_status`/`acp_cache`/`acp_read_original_image`、`list_mcp_resources`/`list_mcp_resource_templates`/`read_mcp_resource`、`web_search`/`web_fetch`、`cordis_inspect`；协作与后台只读 `subagent_fork`/旧 `subagent`、`workflow`、`list_agents`/`wait_agent`/`list_subagent_models`、`send_message`、`job_list`/`job_output`、原生 `team_task_*` 以及 AgentTeams 全部 14 个实际工具名（`agent_teams_create`、`approve`、`edit_plan`、`add_member`、`remove_member`、`create_task`、`reassign_task`、`claim_task`、`update_task`、`amend_task`、`send_message`、`status`、`resume`、`delete`，均带 `agent_teams_` 前缀）；memory MCP 仅九个完整名 `mcp__memory__{read_graph,search_nodes,open_nodes,create_entities,create_relations,add_observations,delete_entities,delete_observations,delete_relations}` 及旧单下划线 `memory__*` 九个兼容名。没有任意 `mcp__*` 通配；其它 MCP 走灰名单 pending。运维可用 `allowedExtraTools` 显式追加非黑名单工具、用 `deniedExtraTools` 追加拒绝名（均不可覆盖黑名单）。

## DSH 灰名单 pending 与一次性许可（v1.4 核心）

1. **首次拦截**：Host `tools/pre-execute` 识别 DSH 灰名单后调用 `gateway.handleDshGray(exec, decision)`——**不调用 `next()`**，不执行原工具。网关对 `(role, sessionId, tool, 参数规范化 SHA-256)` 生成摘要与稳定 pending requestId；仅把摘要/长度/哈希写入请求与审计，不保存原始参数。主对话得到错误 kind `deny`、`info.code:"PENDING_CONFIRMATION"`、`pendingType:"dsh"`、`requestId`、`instruction`；子代理同时持久化 freeze 并通知 captain（AgentTeams durable 优先），其之后一切 `external_tool` 调用（含 query/status，除顶层角色拒绝的 resolve）均 `CALLER_FROZEN`。
2. **仅主对话 resolve**：复用 `external_tool action=resolve`。子代理/未知调用 `RESOLVE_NOT_MAIN`。对 DSH pending，`approve` **只**把请求置为 `APPROVED` 并签发一条有 TTL 的重试许可（默认 `dshPermitTtlMs:300000`，范围 1000..86400000），写 `decision.approved`/`dsh.permit.issued` 审计、解除对应 origin freeze，**不执行也不代理调用原工具**；`reject` 持久化终态、不签发许可、不解除冻结；重复 approve 是幂等 no-op，不续期、不重发、不执行。`supplement` 对 DSH pending 执行 `SUPPLEMENT_UNAVAILABLE`（一次性许可无需补充参数；如需改变调用必须重新发起并由用户确认）；CLI pending 的既有 supplement 行为保持。
3. **一次性精确重试**：只有原调用者（`role` + `sessionId`）、相同工具名、完全相同规范化参数指纹，且许可 `active` 且未过期的一次重试可通过。`pre-execute` 在存储互斥锁内原子核验并标记 `consumed`，写 `dsh.permit.consumed`；随后通过同一执行内的短命 handoff token 让同步 `tools.guard` 放行这一次，`guard` 自身也会消费 token，`finally` 清理，不跨请求/实例复用。原 DSH 工具由宿主直接执行，网关不能回滚其副作用。未批准重试、改工具/参数、换调用者、过期、已用或并发竞争中失败的调用均不执行，返回新的 pending（或原有冻结拒绝）；旧许可不会被错误消耗。
4. **持久化/重启/并发**：请求、许可、freeze 在 `stateDir/state.json` 原子保存；新 Gateway 实例从同一目录恢复 pending/APPROVED/license 状态后仍可继续 status/resolve/精确重试。同一许可并发重试只能一个成功消耗；另一个重新 pending。过期许可延迟标记 `expired` 并审计 `dsh.permit.expired`；对已批准但过期的旧请求重复 approve 仍幂等，不续期。`status` 无 requestId 时列本会话相关摘要；带 requestId 时，**DSH 单请求同样返回公开摘要**（`type:"dsh"`、`pendingType:"dsh"`、`source:"dsh"`、`tool`、`argSummary`、`ruleId`/`policyLevel`、状态、`decision:{type,at}`、公开 `permit:{status,issuedAt,expiresAt,consumedAt,expiredAt}` 或 `null`），不输出 `argFingerprint`、`input`、`plan`、`origin` 或原始参数；CLI 单请求保持既有原始 `request` 视图。所有可选字段为 `null` 或省略，保持 lossless JSON；子代理冻结时不可调用 status。
5. **安全边界**：许可只授权这一次工具调用；一旦宿主执行，已批准 DSH 工具/已登记 CLI 的内部副作用、参数含义、网络/文件影响不受网关进一步限制。网关是 Host 模型工具层策略与审计，**不是 OS 沙箱**，不撤销外部副作用，也不能阻止已经运行的程序、插件内部代码、用户手动操作或非工具通道执行。`run_code`、`pwsh`/`bash` 等黑名单绝不签发许可，仍不可批准。

## 安装包内容

- `package.json` / `cordis.patch.yml`：Host 插件入口 `lib/index.mjs`、locale、SVG 图标；零 npm 运行时依赖，Node ≥ 22.5（`node:sqlite`）。
- `lib/index.mjs`：Cordis `apply`、注册 `external_tool`、`tools.guard` 与 `tools/pre-execute`；DSH gray 只经 `handleDshGray` + 单次 handoff 放行，黑名单直接 deny，正常工具 `next()`；disposer 清理。
- `lib/captain-guard.mjs`（v1.5）：`CaptainToolGuard`、活跃团队只读快照/监视、成员优先与顶层 fork 血缘判定、机器码拒绝、无参数拒绝日志、幂等 disposer；`lib/index.mjs` 将其置于两个 callback 顶部，`guardEnabled:false` 不会关闭队长守卫，必须单独设 `captainGuard.enabled:false`。
- `lib/policy-rules.mjs`：`DEFAULT_POLICY_TABLE`、`compilePolicyTable`、`evaluatePolicy`、`cliExecutableNames` 与 v1.4 种子分类；`lib/policy-db.mjs` / `scripts/policy-db.mjs`：SQLite 策略表只读加载、显式迁移/管理员备份事务 CLI；`lib/policy.mjs` 为 guard 分类入口。
- `lib/config.mjs`：严格配置解析；活动 `policyTable` 从 exe-path `tools.db` 读取（只读、缺表即 `CONFIG_INVALID`）；**v1.4 已移除 `extraPolicyRules`，该键作为未知配置项 `CONFIG_INVALID`，策略由 DB 管理**；`allowedExtraTools`/`deniedExtraTools` 仅编译为 DSH 的精确额外 allow/black 规则，黑名单不可覆盖。
- `lib/template.mjs`、`lib/registry.mjs`、`lib/planner.mjs`：严格占位符、只读 SQLite 登记库、范例/显式 argv 规划；灰名单 CLI pending，黑名单 CLI 直接 `POLICY_DENIED`/`EXTERNAL_TOOL_REQUIRED` 无 pending，默认放行自动执行；GUI 永远确认。
- `lib/store.mjs`、`lib/audit.mjs`、`lib/notify.mjs`：串行互斥的原子 `state.json`（requests/freezes/dshPermits）、按日 JSONL fsync 审计、子代理 durable 通知与 best-effort steer。
- `lib/gateway.mjs`：action 分发、身份/冻结、CLI pending/supplement/approve/reject、DSH gray pending、一次性许可签发/核验/消费/过期、状态摘要、托管执行。
- `lib/runner.mjs`：`shell:false` 逐参数 spawn、环境白名单/脱敏、进程组、超时、输出上限。

## 配置

`apply(ctx, rawConfig)` 仅接受以下键；未知键、非绝对/设备路径、越界值抛 `CONFIG_INVALID`。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `registryPath` | `~/.dsh/skills/exe-path/tools.db` | 只读登记库；必须已有 `policy_meta`/`policy_rules`，不自动建表或回退 |
| `stateDir` | `~/.dsh/logs/external-tool-gateway` | `state.json`、备份与 `audit/` 根 |
| `guardEnabled` | `true` | 安装 Host guard/pre-execute；关闭须同步更新全局约束后再重载 |
| `dshPermitTtlMs` | `300000` | DSH 灰名单一次性重试许可有效期；1000..86400000，测试可配小值 |
| `defaultTimeoutMs` | `300000` | 默认执行超时；1000..1800000 |
| `maxTimeoutMs` | `1800000` | 单次 timeoutMs 上限；不得小于默认值 |
| `maxOutputBytes` | `1048576` | 单路输出保留上限；1024..16777216 |
| `killGraceMs` | `1500` | 超时终止宽限 |
| `allowedExecutableExtensions` | `[".exe", ".com"]` | 登记/执行 CLI 允许扩展名（非空） |
| `notifyMainSteer` | `true` | 主会话 best-effort steer 开关；durable 通知不受影响 |
| `allowedExtraTools` | `[]` | 仅额外 DSH 允许项；危险/可执行家族拒绝，不能覆盖已有黑/灰规则 |
| `deniedExtraTools` | `[]` | 额外 DSH 黑名单；不得包含 `external_tool` |
| `captainGuard.enabled` | `true` | v1.5：独立开启 Host 级队长工具闸门；关闭它不会关闭普通网关，反之 `guardEnabled:false` 也不会关闭它 |
| `captainGuard.logEnabled` | `true` | 写拒绝 JSONL；写失败只告警不放松拒绝 |
| `captainGuard.stateDir` | `".agent-teams"` | 相对 cwd 的团队状态目录名（或绝对本地路径）；只读取，不写入团队状态 |
| `captainGuard.logPath` | `stateDir/captain-guard.jsonl` | 可设绝对/相对本地路径（相对 `baseDir`），拒绝 `\0`/设备路径 |
| `captainGuard.allowTools` | `[]` | 在默认 18 项上追加精确允许的工具名；不按前缀通配，无参数检查 |

策略表调整由管理员离线/显式编辑 `tools.db`，模型侧 guard 不放行外部 shell 或直接 DB 写入。CLI 脚本 `node scripts/policy-db.mjs --help` 支持 `migrate`（仅显式；先备份）、`list`、`add`、`update`、`remove`、`import`（事务替换、校验失败回滚）。迁移/备份/回滚须先展示方案并获用户明确确认；不要用模型外部工具网关的 `supplement` 改策略表。若改坏表，加载 fail-closed，管理员用迁移备份恢复。

## 审计摘要

`stateDir/audit/audit-YYYY-MM-DD.jsonl` 追加 JSONL（`schema:"external-tool-gateway/audit-v1"`），同步 fsync；关键写失败 fail-closed。事件含 `request.created`、`decision.approved`/`decision.rejected`/`decision.supplement`、`execution.started`/`execution.finished`、`auto.finished`、`guard.denied`、`policy.denied`、`resolve.denied`、`caller.frozen`、`notification.*`，以及 v1.4 DSH 专用 `dsh.request.created`、`dsh.request.duplicate`、`dsh.permit.issued`/`consumed`/`expired`、`dsh.caller.frozen`。DSH pending/审计只记录 `argSummary:{count,sha256}`（参数规范化摘要），不保存原始参数/命令/代码/凭据；CLI 执行审计按既有计划字段记录。host 侧实时审计使用构造时的真实 `auditDir`。

## 安装/重载、验证与回滚（集成者执行，本实现未执行）

1. 先展示方案获用户确认；本包在桌面 profile 中为 workspace link。修改 workspace 后不会自动热重载：由用户从 DSH 桌面 UI 停用再启用/重装该 bundle 或重启应用以加载新代码；模型侧不在本次任务中修改 profile、不调用 `plugin_manager` 变更、不重启。
2. 由未冻结验证员运行离线测试：`npm test --prefix external-tool-gateway`（或经 `external_tool` 用已登记 node 显式 argv；本轮静态共 **34** 项＝旧 28 项 + `test/captain-guard.test.mjs` 6 项，见 `docs/TEST-EVIDENCE.md` §11）；使用临时登记库、临时 stateDir/audit、本地 Node stub CLI 与临时团队目录，不联网、不实际操作 FDM。测试使用 `test/helpers.mjs` 的临时策略 DB 迁移，不触碰真实 `~/.dsh` 数据。
3. 真实运行实例验收由新验证员覆盖：策略表真实加载/拒绝、CLI 三档与显式 argv、DSH `cua_run_code`/`job_kill`/`plugin_manager` 变更/未知工具首次 pending、主对话 status/resolve、子代理冻结/上报/仅主批准、相同重试一次成功、二次/改参/换人/过期重新 pending、reject 无许可，以及 `pwsh`/`bash`/`run_code`/curl 等黑名单无 pending。
4. 回滚：优先用户确认后从插件管理器禁用/移除 bundle，核实 `external_tool` 与 guard 均不再生效；保留 state/审计/策略备份。若新策略表需要回退，由管理员经确认用迁移备份恢复；不得自动覆盖登记库后续用户改动。

## 已知边界与遗留风险

- 全量测试/真实运行实例复验由未冻结验证员执行；作者未自行运行测试或重载；在拿到真实通过记录前不得宣称 v1.5/v1.4.1 已验收生效。队长守卫的团队活跃态依赖 `team.json` 的文件监视与短轮询：从写入/归档到内存快照释放存在短暂最终一致窗口（非零窗口内刚归档队长可能仍被拒绝，fail-closed；更长窗口依赖事件/轮询时延）；首次调用前只保证已知 cwd 的同步快照，不走文件 I/O。队长守卫只识别 AgentTeams 团队状态中记录的 captain 与成员；独立使用 `subagent_fork` 而非 AgentTeams、或非标准目录/被破坏的 team.json 不在约束范围。允许的 AgentTeams 工具不做参数内容审查；`captainGuard.allowTools` 不应加入执行型工具，否则会按管理员配置放行队长使用它们。
- 网关不是 OS 沙箱。DSH 许可仅一次性、限时、限原调用者与精确规范化参数地放行宿主工具；批准后被放行工具内部的文件、网络、进程副作用由宿主/工具自身负责，网关无法撤销。CLI 批准后同理。
- 灰名单是规则路由，不是语义完备的审计：参数 token/正则匹配可能误报或漏报（例如 `git -C repo push` 会因含 `push` 触发确认；命令内部别名/脚本行为不受参数规则约束）。纯显式参数不会经过 shell 解释。规则表可由管理员显式调整；高影响调用须阅读精确参数后请用户确认。
- 取消 `run_code` 纯计算与 `pwsh`/`bash` 安全内建是已确认的可用性代价；未知 DSH/MCP 灰名单会请用户确认，长期可通过管理员精确白名单规则放行安全只读工具。
- 非模型工具通道直接启动的程序、插件内部行为、用户手工操作、其他会话的独立决定不在此 Host guard 状态机范围。`cua*` 等被批准后仍可能有 GUI 副作用，用户确认前应了解风险。
