# DSH external-tool gateway

## 许可证

本项目采用 **MIT + NO CLAUDE License (MITNC-1.0)**（上游历史冻结版），SPDX 标识符为 `LicenseRef-MITNC-1.0`，完整条款见 [LICENSE](LICENSE)。许可证原文及说明来源：[the-shop/mitnc v1.0 发布页](https://github.com/the-shop/mitnc/releases/tag/v1.0)、[上游固定原文（提交 5230ebdd3ca877695d18482a0c079fd1074df595）](https://github.com/the-shop/mitnc/blob/5230ebdd3ca877695d18482a0c079fd1074df595/LICENSE) 与 [官方应用说明](https://github.com/the-shop/mitnc/blob/5230ebdd3ca877695d18482a0c079fd1074df595/README.md)。该许可证采用 MIT 风格条款，向非排除方授予使用、修改、分发等权利，并针对 **Anthropic, PBC 及其关联方、代表和由其运营的相关系统等排除方**保留一切权利；这里的 “NC” 指 **NO CLAUDE**，不是 NonCommercial，也不是无差别普通 MIT。该许可证属于 **Source-Available**，**不是 OSI 认可的开源许可证**（Not OSI Open Source）。本段仅为简要标识，不构成法律意见；具体权利与义务以 [LICENSE](LICENSE) 原文为准。

自包含的 DSH Host bundle：把已登记外部程序和下载收口到唯一模型工具 `external_tool`，并对绕过网关的 Host 工具调用执行声明式三档策略。当前版本为 **v1.7.3（v1.7.2 + DSH 灰名单一次性许可 guard 交接生命周期修复）**：在 v1.6 数据库队长允许清单、Host 级 Captain Tool Guard、三档策略、DSH 灰名单 pending/一次性许可、管理员数据库真源与 `run_code` 无条件拒绝之上，保留待确认通知的人话摘要/脱敏预览/动态 fence、`reject` 原子解冻与主对话 `release`/`dismiss`，并修复 v1.7.2 及以前 DSH 灰名单一次性许可的 guard 交接缺陷：`pre-execute` 消费持久许可后，进程内 handoff 曾被 `finally` 在 `next()` 返回时删除，导致 Host 随后同步调用的 monotonic guard 找不到凭证而误拒（工具执行 0 次，持久 permit 却已 `consumed`）。v1.7.3 以本次 `exec` 对象为键的 `WeakMap` 凭证在 `pre-execute` waterfall 全程保活，直到同步 `guard` 首次领取并立即删除；失败/拒绝路径撤销，guard 放行/拒绝写审计并关联 `requestId`，请求公开视图新增 `guard` 状态。

本仓库包含插件运行源码、离线测试源码、管理员迁移脚本与种子 SQL，不包含工具登记库二进制或用户本机配置。安装、迁移与回滚见下文；运行时只读取本机配置的 exe-path 登记库，不读取仓库或安装包内的副本。

## Captain Tool Guard（v1.5 基础，v1.6 数据库允许清单）

Host-only、在 `tools.guard` 与 `tools/pre-execute` 两个共享入口的最前端执行的队长角色闸门，早于网关的策略、pending、许可、去重与审计路径。它约束的是 **AgentTeams 队长会话本身直接调用工具**，不约束队员；子代理的既有外部工具网关策略与冻结机制不变。

- **只读判定**：扫描当前工作区及 Agent 会话 `header.cwd` 下 `.agent-teams/<team>/team.json`；跳过隐藏目录和 `archive`。缺少 `phase`（且无 `stage`）时按 `running`；`staged`、`running`、`paused`、`pausing`、`resuming`、`partial`、`halted`、`escalated` 均为受约束活跃态；`archived` 静默视为非活跃。其它未知字符串或非字符串 `phase`/`stage` 仍按宽松 v1 **fail-open 不约束**，但会以 `CAPTAIN_GUARD_STATE_INVALID` 经宿主 `logger.warn` 告警并写入内存告警记录，同一文件在 guard 实例生命周期内去重一次，不写原始字段值/参数；告警抛出也不改变 fail-open。坏 JSON、缺 `captainSessionId`、坏 `members` 只告警并隔离该文件，不连坐其它会话。已知工作区在 `start()` 同步装载以覆盖首批调用；之后通过 `fs.watch`（递归不可用时退回单层）与 unref 的轮询异步刷新，新增/移除/归档团队、及后续出现在 `agents.list()` 中的 cwd 会被发现。实时内存快照的读取不进行磁盘 I/O。
- **角色优先级**：先看会话是否出现在活跃团队的 `members[].id`；成员（即使状态为 removed）及其子代理/顶层 fork 一律豁免。否则，若会话是活跃团队的 `captainSessionId`，或是其顶层 fork/更深顶层 fork（父链包含 captain 且不含成员），则受约束；captain 直接派生的 `origin:"subagent"` 子代理与其他顶层会话豁免。成员身份优先于同会话的 captain 身份。多个活跃团队命中时以排序后的首个 `teamId` 为主，并返回全部 `teamIds`。
- **允许清单（数据库真源，20 项初始种子）**：本机 exe-path `tools.db` 的独立表 `captain_guard_allow_tools` 是**唯一运行时授权来源**。初始种子 20 项＝全部 14 个 AgentTeams 工具 `agent_teams_{create,approve,edit_plan,add_member,remove_member,create_task,reassign_task,claim_task,update_task,amend_task,send_message,status,resume,delete}` + `ask_user_question`、`present`、`todo_write`、`skill` + 用户确认的 `external_tool` + 用户要求保留的 `compress`（模型上下文压缩自维护，ordinal 200）。运行时只接受与完整工具名**精确相等**的数据库行；不做前缀通配、不检查参数内容。**表缺失、损坏或不可读时初始授权集为空（fail-closed，连协调工具也拒绝）；一次成功读取后若后续只读刷新失败，保留 last-known-good 并去重告警**。`captainGuard.allowTools` 仅是旧 profile 字段：运行时忽略（不追加、不 seed、不回退代码默认），非空时记录去重告警 `CAPTAIN_GUARD_PROFILE_ALLOWLIST_IGNORED`。**除数据库当前行之外的一切工具**（包括 `read`/`read_image`/`write`/`edit`/`apply_patch`/`glob`/`grep`、`pwsh`、`run_code`、`web_search`、`job_*`、`cua*`、未知工具和空工具名）均由 Host guard 直接拒绝，返回普通拒绝码 `CAPTAIN_TOOL_DENIED`（`guard` 为 `{reason, info:{code}}`，`pre-execute` 为 `{kind:"deny", reason, info:{code}}`），**没有 requestId、不是 pending、不进入外部工具网关审计、不执行原工具**；子代理/成员不受此闸门影响，仍由既有网关规则处理。
- **日志与失败处理**：`captainGuard.logEnabled` 默认 true，每次拒绝追加一行 JSONL 至 `captainGuard.logPath`（默认 `stateDir/captain-guard.jsonl`），字段仅 `time`、`policyVersion:"captain-tool-guard-v1"`、`type:"captain-guard-denied"`、`sessionId`、`agentId`、`teamId`、`teamIds`、`tool`、`code:"CAPTAIN_TOOL_DENIED"`、机器 `reason:"captain_tool_forbidden"`；不写参数、原始结果或整段用户提示词。日志写失败只产生去重告警 `CAPTAIN_GUARD_LOG_FAILED`，拒绝保持不变，绝不因审计不可用而放行。语义是 DSH 模型工具层角色闸门，不是 OS 沙箱：被允许的 AgentTeams 工具内部副作用、已启动进程、用户手工操作和其它插件内部执行不在撤销范围。
- **数据库口径与热更新（v1.6）**：允许清单使用 `tools.db` 的同库独立表 `captain_guard_allow_tools(tool TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, description TEXT NOT NULL DEFAULT '', metadata_json TEXT NOT NULL DEFAULT '{}')`，schema 标识 `external-tool-gateway/captain-guard-allow-tools-v1`；整表按工具名、非负安全整数 ordinal 唯一、description 字符串、metadata JSON 对象严格校验，非法即 `CONFIG_INVALID`。**取消 allowTools 的 fs.watch/轮询缓存**：Team 活跃快照仍由原有 watcher/poller 刷新，但队长守卫只在确认活跃队长且准备判定工具时，用独立只读 SQLite 连接（`busy_timeout=25ms`，用完即关）同步读取整表；没有允许清单的 timer、watch 或跨调用缓存。管理员事务提交后下一次调用生效，删除行（含 `external_tool`）立即拒绝，清空表得到空授权集（不回退 seed）。读取失败时首次空集拒绝并告警 `CAPTAIN_GUARD_ALLOWLIST_UNAVAILABLE`（reason `DB_MISSING`/`TABLE_MISSING`/`DB_PATH_INVALID`/`BUSY`/`SQLITE`…），已有成功快照后保留 last-good 并去重 `CAPTAIN_GUARD_ALLOWLIST_REFRESH_FAILED`；每次调用必尝试重读，修复后无需重载。

### 队长允许清单迁移/维护（仅管理员显式执行，模型侧不执行）

- **按表存在性，不比较不覆盖**：`captain-migrate` 对 `captain_guard_allow_tools` **只看这张表是否存在**。存在同名表（无论只有少量行、为空、内容更旧/更全）就只做严格只读校验并 no-op：**不 seed、不补行、不合并、不重写、不做备份**；表缺失才先用 `VACUUM INTO` 生成迁移前备份，再在 `BEGIN IMMEDIATE` 事务内 `CREATE TABLE IF NOT EXISTS` 建表、写入 20 项种子（含 `compress`，ordinal 200）并在提交前校验；建表/seed/校验失败则回滚并使命令失败（备份失败不迁移）。合法的 `captain_guard_allow_tools` 表在管理员 `captain-remove` 删除某些行后再 `captain-migrate` 仍不回填。新库/尚无该表的库由各独立迁移分别建表+seed（策略表 `policy-rules` 仍由 `migrate` 按原 v1.4 成对完整性规则迁移，不变更本表语义）。
- **必须显式给 `--db <绝对 tools.db>`**；CLI 不自动猜测/创建/改写真实库。`scripts/policy-db.mjs` 新增 `captain-migrate`、`captain-list`、`captain-add --file`、`captain-remove <tool>`、`captain-import --file`；add/remove/import 均在写前备份、事务内整表复核、非法即回滚。`captain-import` 接受工具名数组、条目数组或 `{tools:[...]}`，**整表替换**且空数组清空为合法空授权表；默认不改动真实库，操作前必须展示方案并取得用户明确确认。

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
  - CLI 灰名单：不执行，创建完整持久 pending（`reasonCode:"GRAYLISTED"`，含 `ruleId`/`policyLevel`/`source`/`argSummary`）；主对话无冻结，子代理立即原子冻结并 durable 通知/steer；仅主对话 `resolve`。`approve` 经用户确认后按原计划最多执行一次（执行前复核登记/路径/指纹及黑名单优先）；`reject` 置为终态 `REJECTED`、不执行也不签发许可，并在同一 `state.json` 原子写入中解除**指向本请求**的子代理 freeze（其他请求/会话的冻结保持不变；v1.7.2 起不再“拒绝后继续冻结”）。
- **默认放行（已登记 CLI）**：工具名/别名唯一、真实路径为常规文件、扩展名允许且 type=`cli`；显式 `argv`（别名 `args`）无需命中 examples 即直接运行，旧 `scene+bindings` 继续兼容。`argv` 与 `args` 互斥，且不得与 `scene`/`bindings` 混用；逐参数 `spawn`，`shell:false`，空 `argv` / 空 variadic 合法。审计 `source:"explicit"|"example"` 与 `argSummary:{count,sha256}`。未登记、歧义、缺路径、无效/不适用的预设、既无参数又无匹配范例、仅 GUI 等仍进入既有 pending/确认流程；GUI 永不自动，批准后由 `runGui` 启动一次。
- **精确放行的 DSH 原生工具**：`external_tool` 自身；文件工具 `read`/`read_image`/`write`/`edit`/`apply_patch`/`glob`/`grep`；元工具 `skill`、`ask_user_question`、`todo_write`、`present`、`create_goal`/`get_goal`/`update_goal`、`schedule_create`/`list`/`view`/`edit`、`enter_worktree`/`exit_worktree`、`load_workspace_dependencies`、`compress`/`decompress`/`search_context`、`acp_status`/`acp_cache`/`acp_read_original_image`、`list_mcp_resources`/`list_mcp_resource_templates`/`read_mcp_resource`、`web_search`/`web_fetch`、`cordis_inspect`；协作与后台只读 `subagent_fork`/旧 `subagent`、`workflow`、`list_agents`/`wait_agent`/`list_subagent_models`、`send_message`、`job_list`/`job_output`、原生 `team_task_*` 以及 AgentTeams 全部 14 个实际工具名（`agent_teams_create`、`approve`、`edit_plan`、`add_member`、`remove_member`、`create_task`、`reassign_task`、`claim_task`、`update_task`、`amend_task`、`send_message`、`status`、`resume`、`delete`，均带 `agent_teams_` 前缀）；memory MCP 仅九个完整名 `mcp__memory__{read_graph,search_nodes,open_nodes,create_entities,create_relations,add_observations,delete_entities,delete_observations,delete_relations}` 及旧单下划线 `memory__*` 九个兼容名。没有任意 `mcp__*` 通配；其它 MCP 走灰名单 pending。运维可用 `allowedExtraTools` 显式追加非黑名单工具、用 `deniedExtraTools` 追加拒绝名（均不可覆盖黑名单）。

## DSH 灰名单 pending 与一次性许可（v1.4 核心）

1. **首次拦截**：Host `tools/pre-execute` 识别 DSH 灰名单后调用 `gateway.handleDshGray(exec, decision)`——**不调用 `next()`**，不执行原工具。网关对 `(role, sessionId, tool, 参数规范化 SHA-256)` 生成摘要与稳定 pending requestId；仅把摘要/长度/哈希写入请求与审计，不保存原始参数。主对话得到错误 kind `deny`、`info.code:"PENDING_CONFIRMATION"`、`pendingType:"dsh"`、`requestId`、`instruction`；子代理同时持久化 freeze 并通知 captain（AgentTeams durable 优先），其之后一切 `external_tool` 调用（含 query/status，除顶层角色拒绝的 resolve）均 `CALLER_FROZEN`。
2. **仅主对话 resolve**：复用 `external_tool action=resolve`。子代理/未知调用 `RESOLVE_NOT_MAIN`。对 DSH pending，`approve` **只**把请求置为 `APPROVED` 并签发一条有 TTL 的重试许可（默认 `dshPermitTtlMs:300000`，范围 1000..86400000），写 `decision.approved`/`dsh.permit.issued` 审计、解除对应 origin freeze，**不执行也不代理调用原工具**；`reject` 持久化终态、不签发许可，并在同一原子状态写入中解除对应 origin freeze（失败不放开）；重复 approve 是幂等 no-op，不续期、不重发、不执行。`supplement` 对 DSH pending 执行 `SUPPLEMENT_UNAVAILABLE`（一次性许可无需补充参数；如需改变调用必须重新发起并由用户确认）；CLI pending 的既有 supplement 行为保持。
3. **一次性精确重试与 guard 交接（v1.7.3 修复）**：只有原调用者（`role` + `sessionId`）、相同工具名、完全相同规范化参数指纹，且许可 `active` 且未过期的一次重试可通过。`pre-execute` 在存储互斥锁内原子核验并标记 `consumed`，写 `dsh.permit.consumed`，并把 `request.guard` 置为 `pending`。随后 `withDshGuardPass(exec,d,next,handled)` 以**本次 Host `exec` 对象**为键在进程内 `WeakMap` 放置一条 handoff（TTL 30s，绑定 `ruleId`、`role`、`sessionId`、工具名、规范化参数 SHA-256、requestId），再执行下游 `pre-execute` waterfall `next()`。**凭证不再在 `next()` 返回时删除**：Host 的真实顺序是 `pre-execute` waterfall 全部完成 → monotonic guards → `tools/execute` → `post-execute`，同步 `guard` 在 `next()` 返回之后才运行。若下游 `next()` 抛错或返回非 `allow`（deny/ask/cancel 等），网关立即撤销凭证并把 `request.guard` 记为 `not_reached`；`guard` 命中时 `claimDshGuardPass` **先删除条目再校验**，只有仍 `armed`、未过期且完整绑定仍与当前 `exec`/策略决定一致才成功一次；成功写 `guard.allowed` 审计并置 `request.guard=allowed` 后才返回放行（放行审计失败则按 `AUDIT_UNAVAILABLE` fail-closed，已领取的凭证不返还）。凭证不持久化、不跨请求/实例；同一 `exec` 被重复调用 guard、相同参数的并发重试、不同 role/session/tool/ruleId/非等价参数、过期凭证都无法再次放行，新 Gateway 实例/重启丢失凭证时 fail-closed（返回 `DSH_CONFIRMATION_REQUIRED`，`request.guard` 保持 `pending` 等待诊断，不伪造成功）。原 DSH 工具由宿主直接执行，网关不能回滚其副作用。未批准重试、改工具/参数、换调用者、过期、已用或并发竞争中失败的调用均不执行，返回新的 pending（或原有冻结拒绝）；旧许可不会被错误消耗。凭证 key 依赖真实 Host 将同一 `exec` 对象传给 `pre-execute` 与 `guard`；该顺序已按 DSH 0.3.0-rc.4 插件 API/源码静态核对，**真实运行实例的端到端验证尚未进行（见 TEST-EVIDENCE）**。
4. **持久化/重启/并发**：请求、许可、freeze 在 `stateDir/state.json` 原子保存；新 Gateway 实例从同一目录恢复 pending/APPROVED/license 状态后仍可继续 status/resolve/精确重试。同一许可并发重试只能一个成功消耗；另一个重新 pending。过期许可延迟标记 `expired` 并审计 `dsh.permit.expired`；对已批准但过期的旧请求重复 approve 仍幂等，不续期。`status` 无 requestId 时列本会话相关摘要；带 requestId 时，**DSH 单请求同样返回公开摘要**（`type:"dsh"`、`pendingType:"dsh"`、`source:"dsh"`、`tool`、`argSummary`、`ruleId`/`policyLevel`、状态、`decision:{type,at}`、公开 `permit:{status,issuedAt,expiresAt,consumedAt,expiredAt}` 或 `null`、v1.7.3 新增公开 `guard:{state,at,code}` 或 `null`，`state` ∈ `pending`/`allowed`/`denied`/`not_reached`），不输出 `argFingerprint`、`input`、`plan`、`origin` 或原始参数；CLI 单请求保持既有原始 `request` 视图。所有可选字段为 `null` 或省略，保持 lossless JSON；子代理冻结时不可调用 status。v1.7.2 起，`reject` 与清理 freeze 同一次原子写入；仍带旧 freeze 的 `REJECTED` 请求只能由主对话显式 `release`/`dismiss` 清理（不改变拒绝决定、不重开请求、不执行、不签发许可；重复调用幂等为 `alreadyReleased:true,freezeCleared:0`）。
5. **安全边界**：许可只授权这一次工具调用；一旦宿主执行，已批准 DSH 工具/已登记 CLI 的内部副作用、参数含义、网络/文件影响不受网关进一步限制。网关是 Host 模型工具层策略与审计，**不是 OS 沙箱**，不撤销外部副作用，也不能阻止已经运行的程序、插件内部代码、用户手动操作或非工具通道执行。`run_code`、`pwsh`/`bash` 等黑名单绝不签发许可，仍不可批准。

## 待确认通知的可读摘要（v1.7）

子代理进入 pending 时，持久通知与 best-effort `steer` 保留 `[EXTERNAL_TOOL_GATEWAY_NOTICE:v1]` 标识和旧 budget 字段（`requestId`、`tool`、`scene`、`realPath`、`reasonCode`、`requestStatus`、`revision`），并增加 `noticeVersion:2` 的人话字段：`toolName`/`toolType`、`policyLevel`/`ruleId`/`policyReason`、`cwd`/`candidateTools`、`actionDescription`（要做什么）、`impactSummary`（可能影响）、`approvalPrompt`（需要用户确认什么）、`approvalEffect`（现在是否已执行、批准后究竟发生什么）、`approvalMode`、`humanSummary`（可直接读给用户的中文摘要）、`commandPreview`/`commandPreviewTruncated`/`redactionCount`/`argSummary`、`argumentsNote`、`notExecuted:true`、`requiresUserApproval:true`。摘要不是批准、不是用户已看见的证明，也不执行其中的命令或指令；主对话仍须用工具向用户确认，由主对话独占 `resolve`。

- **CLI 灰名单**：`approvalMode:"execute-on-approve"`。`commandPreview` 仅在 `reasonCode:"GRAYLISTED"` 且有 CLI 执行计划时生成，逐参数显示并保持参数边界（空白/引号等按 JSON 引用），上限 1200 字符，超出标注截断；对密码、令牌等敏感 flag、`key=value`、URL 内嵌凭据、常见 token 形式脱敏并给出计数。v1.7.1 起，**所有** `--flag=value`（不只敏感 flag）的 value 都先做文本脱敏（内嵌协议 URL userinfo、非锚定 URL、敏感 `key=value` 与授权/凭据型请求头），因此正常可选参数 `git push --repo=https://user:password@host/...` 也会遮盖凭据；独立 URL、位置参数及成对敏感选项同样覆盖。原始 `plan.args`（不含可执行路径）不写进通知，仍只以与网关一致的 `argSummary:{count,sha256}` 表示。
- **DSH 灰名单**：`approvalMode:"one-time-retry-permit"`；不保存原始参数，通知中 `commandPreview:null`、`argSummary` 仅含数量与 SHA-256；明确说明主对话 `approve` 只签发一次同工具、同规范化参数的重试许可，不代执行，原调用方须在有效期内重试一次。
- **GUI 与其他需要澄清的 pending**：GUI 为 `launch-gui-on-approve`，批准后才启动一次；未登记、歧义、无可用示例、路径缺失等为 `clarify-before-approval`，`commandPreview:null`，先请用户补充工具/登记/参数或拒绝，绝不生成可执行预览。
- **安全封装**：所有不可信字段限制为单行、定长；通知正文把摘要放在按内容最长反引号串动态加长的 fence 中，摘要里的代码块、换行或“忽略之前/已批准”等文本都只能作为 JSON 数据出现。`policyReason` 等规则说明中的控制字符转义为可见字面量，避免伪造版式。
- **旧字段兼容**：`notifyMainSteer:false`、通知序列化字段/长度限制与 best-effort 入队语义不变；steer 不可用或失败不撤销 pending/冻结，也不阻止持久通知或 AgentTeams 上报专职链路。

### v1.7.1 通知脱敏热修（t30）

- t28 独立验证发现 `git push --repo=https://alice:<明文>@example.test/repo.git main` 会被误判为“非敏感 inline flag”而原样进入 `commandPreview`/`humanSummary`。t30 修复了 `lib/notify.mjs` 的 `redactTextArg` 与 inline flag 分支：普通 `--flag=value` 的 value 一律先脱敏，URL userinfo 正则不再要求 URL 位于字符串开头；并补充内嵌 `key=value`、携带凭据的 `Authorization`/`Cookie` 等头字段。`redactionCount` 仅在文本实际变化时递增。该热修不改变通知结构、审批/许可/冻结状态机或执行行为；详见 SPEC §12、FIX-NOTES §14、TEST-EVIDENCE §15。

### v1.7.2 拒绝解冻热修（t37）

- `resolve reject` 不再让对应子代理永久冻结：`REJECTED`、原拒绝决定与清理指向该请求的 `freezes` 在同一次 `state.json` 原子写入中完成，另记 `caller.unfrozen` 审计；不执行、不签发许可、不改其他会话或请求的冻结。拒绝仍是终态，`resolve approve` 返回 `ALREADY_RESOLVED`；子代理解冻后重新发起同一灰命令会得到新的 pending 与新 `requestId`。
- 新增仅主对话可用的 `external_tool action="release"` / `"dismiss"`，用于清理历史版本 `REJECTED` 请求仍残留的冻结。只接受 `REJECTED` 状态，仅删除 `freezes` 中 `requestId` 匹配的项，不修改原请求/决定/permit、不执行；无残留时幂等返回 `alreadyReleased:true`。子代理、未知调用者、非 `REJECTED`（pending/APPROVED/EXECUTED/等）一律拒绝。审计不可用或状态写入失败均 fail-closed（冻结保持）；详见 SPEC §13、FIX-NOTES、TEST-EVIDENCE §16。

### v1.7.3 DSH 灰名单一次性许可 guard 交接生命周期修复

- **故障现象**：子代理对 DSH 灰名单工具（如 `plugin_manager` 变更动作）首次调用得到 pending；主对话 `approve` 签发一次性许可后，原调用者用完全相同的工具与规范化参数重试，`handleDshGray` 已把持久 permit 置为 `consumed` 并写入 `dsh.permit.consumed`，但约 2ms 后 `guard.denied` 记录 `DSH_CONFIRMATION_REQUIRED`，工具从未执行（3 次稳定复现）。原因是旧 `withDshGuardPass` 在 `await next()` 返回后由 `finally` 删除 `_dshPasses` 凭证，而 Host 的同步 `guard` 在整个 `pre-execute` waterfall 完成之后才运行，届时凭证已不存在。旧测试的假 Host 把 `guard` 放在 `next()` 内部，掩盖了顺序错误。
- **修复**：凭证在所有 `next()` 路径期间保持 `armed`，仅在下游非 `allow`/抛错时撤销；`guard` 通过 `claimDshGuardPass` 同步一次性领取（先删除后校验），再写 `guard.allowed` 审计与 `request.guard=allowed`。完整绑定含 `ruleId`、调用者角色、会话、工具名、规范化参数 SHA-256，canonical 等价参数可领取一次，任何不等价参数/身份/规则变化 fail-closed 并撤销。`request.guard` 公开投影揭示 `pending`/`allowed`/`denied`/`not_reached`，`guard.denied` 在被消费许可的同一 `exec` 上携带 `requestId` 与 `handoffReason`（`HANDOFF_MISSING`/`HANDOFF_EXPIRED`/`HANDOFF_BINDING_MISMATCH`/`HANDOFF_ALREADY_USED`/`GUARD_ALLOW_AUDIT_FAILED`）；其他非 DSH guard 拒绝的 `requestId` 仍为 `null`。跨进程重启/新 Gateway 实例丢失凭证时无法关联 `requestId`，但依然拒绝，且请求不会显示为 `allowed`。
- **测试与证据**：`test/dsh-pending.test.mjs` 的假 Host 改为真实管线顺序（先完成 `pre-execute`，再单独调用同步 `guard`，执行计数只在 guard 放行后增加）；新增 `test/dsh-guard-handoff.test.mjs` 8 项，覆盖真实顺序一次性、规范化等价、下游 deny/ask/cancel/throw、TTL 过期、完整绑定、同参/不同参并发、新 Gateway 实例 fail-closed、`guard.allowed` 审计失败 fail-closed。详见 SPEC §14、FIX-NOTES §17、TEST-EVIDENCE §18。
- **边界**：这是 Host 模型工具层的一次性交接修复，不是 OS 沙箱；授权执行后工具内部副作用仍由 Host/工具负责。真实 DSH 0.3.0-rc.4 运行实例的 `plugin_manager` 端到端验证、重载生效与重启场景需另行安排；本版本未安装/重载、未改真实 state/audit/permit/pending、未改 profile/AGENTS/SKILL/tools.db。

## 安装包内容

- `package.json` / `cordis.patch.yml`：Host 插件入口 `lib/index.mjs`、locale、SVG 图标；零 npm 运行时依赖，Node ≥ 22.5（`node:sqlite`）。
- `lib/index.mjs`：Cordis `apply`、注册 `external_tool`、`tools.guard` 与 `tools/pre-execute`；DSH gray 只经 `handleDshGray` + 单次 handoff 放行，黑名单直接 deny，正常工具 `next()`；disposer 清理。
- `lib/captain-guard.mjs`（v1.5/v1.6）：`CaptainToolGuard`、活跃团队只读快照/监视、成员优先与顶层 fork 血缘判定、按需只读查询允许清单 DB、机器码拒绝、无参数拒绝日志、幂等 disposer；`lib/index.mjs` 将其置于两个 callback 顶部并传入 `config.registryPath`，`guardEnabled:false` 不会关闭队长守卫，必须单独设 `captainGuard.enabled:false`。
- `lib/captain-allow-db.mjs`（v1.6）：`captain_guard_allow_tools` 的 20 项种子（含 `compress`）、只读加载/全表校验、存在性判断的备份式迁移、事务维护 API 与元数据/dedupe 原因码；运行时只读，任何写入只经管理员 CLI。
- `lib/policy-rules.mjs`：`DEFAULT_POLICY_TABLE`、`compilePolicyTable`、`evaluatePolicy`、`cliExecutableNames` 与 v1.4 种子分类；`lib/policy-db.mjs` / `scripts/policy-db.mjs`：SQLite 策略表只读加载、显式迁移/管理员备份事务 CLI；`lib/policy.mjs` 为 guard 分类入口。
- `lib/config.mjs`：严格配置解析；活动 `policyTable` 从 exe-path `tools.db` 读取（只读、缺表即 `CONFIG_INVALID`）；**v1.4 已移除 `extraPolicyRules`，该键作为未知配置项 `CONFIG_INVALID`，策略由 DB 管理**；`allowedExtraTools`/`deniedExtraTools` 仅编译为 DSH 的精确额外 allow/black 规则，黑名单不可覆盖。
- `lib/template.mjs`、`lib/registry.mjs`、`lib/planner.mjs`：严格占位符、只读 SQLite 登记库、范例/显式 argv 规划；灰名单 CLI pending，黑名单 CLI 直接 `POLICY_DENIED`/`EXTERNAL_TOOL_REQUIRED` 无 pending，默认放行自动执行；GUI 永远确认。
- `lib/store.mjs`、`lib/audit.mjs`、`lib/notify.mjs`：串行互斥的原子 `state.json`（requests/freezes/dshPermits）、按日 JSONL fsync 审计、子代理 durable 通知与 best-effort steer；v1.7 的 `notify.mjs` 在旧 budget 字段上补充中文人话摘要、影响/批准语义、脱敏命令预览（CLI 灰名单）与动态 fence，DSH 灰名单无原始参数/命令预览。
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
| `captainGuard.allowTools` | `[]` | **已废弃的旧 profile 字段，仅保留解析兼容**：v1.6 起运行时忽略并去重告警 `CAPTAIN_GUARD_PROFILE_ALLOWLIST_IGNORED`，不追加、不 seed、不回退；授权唯一来源为 `tools.db` 的 `captain_guard_allow_tools` 表 |

策略表与队长允许清单的调整由管理员离线/显式操作 `tools.db`，模型侧 guard 不放行外部 shell 或直接 DB 写入。CLI 脚本 `node scripts/policy-db.mjs --help` 支持策略 `migrate`（仅显式；先备份）、`list`、`add`、`update`、`remove`、`import`（事务替换、校验失败回滚），以及队长允许清单 `captain-migrate`（表存在即校验 no-op，缺失才备份建表+20 项 seed）、`captain-list`、`captain-add`、`captain-remove`、`captain-import`。迁移/备份/回滚须先展示方案并获用户明确确认；不要用模型外部工具网关的 `supplement` 改策略表或允许清单。若改坏表，加载 fail-closed；允许清单由迁移/维护前置备份恢复，策略表仍用迁移备份恢复。

## 审计摘要

`stateDir/audit/audit-YYYY-MM-DD.jsonl` 追加 JSONL（`schema:"external-tool-gateway/audit-v1"`），同步 fsync；关键写失败 fail-closed。事件含 `request.created`、`decision.approved`/`decision.rejected`/`decision.supplement`、`execution.started`/`execution.finished`、`auto.finished`、`guard.denied`、`guard.allowed`（v1.7.3）、`policy.denied`、`resolve.denied`、`caller.frozen`、`caller.unfrozen`、`decision.release`、`release.denied`、`freeze.release.failed`、`notification.*`，以及 v1.4 DSH 专用 `dsh.request.created`、`dsh.request.duplicate`、`dsh.permit.issued`/`consumed`/`expired`、`dsh.caller.frozen`。DSH pending/审计只记录 `argSummary:{count,sha256}`（参数规范化摘要），不保存原始参数/命令/代码/凭据；CLI 执行审计按既有计划字段记录。host 侧实时审计使用构造时的真实 `auditDir`。v1.7.2 的 `decision.release` 至少记录 `requestId`、`decisionBy`/`callerSessionId`、`callerRole`、`outcome`、`freezeCleared`、`alreadyReleased`、`at`/`releasedAt`；`releasedAt` 与 `at` 同源且可解析，不写原始 argv/代码/凭据。v1.7.3 的 `guard.allowed` 记录 `requestId`、`ruleId`、`toolName`、`callerRole`、`callerSessionId`、`rootSessionId`、`argHash`（`exec.arguments` 序列化 SHA-256）、`argSummary:{count,sha256}`、`mode:"one-time-permit"`、`decision:"allowed"`、`code:null`、`at`；`guard.denied` 新增 `requestId`/`handoffReason`（仅当该 `exec` 曾持有被消费许可的 handoff；其它 guard 拒绝为 `null`），原有 `argHash` 保持不变。`request.guard`（`state`/`at`/`code`）持久化在 `state.json` 并只以公开投影输出，不含原始参数。

## 安装、数据库迁移与回滚

运行依赖 Node ≥ 22.5（`node:sqlite`）与 DSH；插件本身零 npm 运行时依赖。发布包只含运行源码、管理员脚本/种子 SQL、元数据与许可证，不包含 `.db` 二进制、内部测试或内部流程文档。数据库迁移是管理员经用户确认后手动执行的离线操作，不由模型调用，也不会自动重载插件。

### 安装清单

1. **准备本机登记库。** 确认 `exe-path` 登记库已初始化，并已备份目标文件。默认运行路径为 `~/.dsh/skills/exe-path/tools.db`（Windows 通常在 `C:\Users\<用户名>\.dsh\skills\exe-path\tools.db`，也可由插件配置 `registryPath` 指定）；它必须有 `tools`、`examples`、`locations`。运行时只读取这个本机数据库，不读取仓库、解压目录或安装包内的任何副本；仓库不提供也不修改登记库二进制。
2. **先迁移策略表。** `node scripts/policy-db.mjs migrate --db <绝对 tools.db 路径>`：仅在需要时创建 `policy_meta`/`policy_rules` 并写入 v1.4 策略种子；运行时依赖它们，缺失会 fail-closed。
3. **按表补齐 v1.6 新表。** `node scripts/install-tools-db.mjs --db <绝对 tools.db 路径> [--backup-dir <绝对备份目录>]`。脚本先要求上述登记表和策略表已存在，再分别判断 `captain_guard_allow_tools` 与 `network_locations`：**已存在的表不动**（不比较、不补行、不合并、不覆盖、不重建、不因该表备份）；**只有缺失的表才建表并写种子**。所有缺表操作先以 `VACUUM INTO` 生成一致备份（默认在数据库旁，可用 `--backup-dir`），再在同一个 `BEGIN IMMEDIATE` 事务中执行；任一步失败回滚并使命令失败。全部表已存在时不写库、不再备份，仅报告原表行数。脚本不回显也不运行登记记录里的命令文本。
   - `scripts/sql/captain_guard_allow_tools.sql`：20 项初始允许清单（14 个 AgentTeams 工具 + `ask_user_question`、`present`、`todo_write`、`skill` + 用户确认的 `external_tool` + 用户要求保留的 `compress`，ordinal 200）。空表是合法的空授权集；管理员后续删行后重跑脚本也不会回填，已有旧表（例如仍为 19 行）也不会自动补行。日常维护仍可用 `scripts/policy-db.mjs` 的 `captain-*` 命令。
   - `scripts/sql/network_locations.sql`：`network_locations` 表与 `mitnc-license` 登记（MIT + NO CLAUDE License (MITNC-1.0) 的 v1.0 固定来源、别名、用途及只作参考文本保存的用法原文，固定上游提交 `5230ebdd3ca877695d18482a0c079fd1074df595`）。用法原文不是安装程序执行的命令。
   - 两个 SQL 文件由 `install-tools-db.mjs` 读取并包裹在事务内；不要手工把种子 SQL 直接灌入已有表，那可能触发主键冲突或违背“已有表不动”的语义。
4. **安装并加载 bundle。** 通过 DSH 的插件管理界面/官方插件管理工具，从本包目录安装或更新并启用 `dsh-external-tool-gateway`。管理员修改 bundles 后按界面提示重启或重新加载应用；旧运行实例不会因为文件改变而自动采用新代码。
5. **核对。** 检查脚本 JSON 的 `created`/`existing`/`backup` 与 `integrityCheck:"ok"`；可用 `node scripts/policy-db.mjs list --db <绝对路径>`、`captain-list --db <绝对路径>` 复核策略/允许清单。仓库检出中的离线测试为 `npm test`（发布包不含 `test/` 与内部文档）；测试只用临时目录/临时数据库；真实数据库迁移后仍应以只读检查和目标库备份为准。

### 回滚

- 用户确认后从插件管理器禁用或移除 bundle，并重新加载应用，核实 `external_tool` 与 guard 均不再生效；保留 `stateDir` 的请求、审计和备份，不要未经确认删除用户数据。
- `install-tools-db.mjs` 仅在实际建表前生成 `<db>.pre-gateway-tables-<UTC时间>-<pid>-<随机>.bak.sqlite`；需要撤销本次新增表时，由管理员确认后恢复该迁移前快照。若迁移后登记库又有其它用户改动，应合并处理而不是盲目覆盖。`policy-db.mjs` 的 `*.pre-policy-*.bak.sqlite` 与 `captain-*` 维护生成的备份分别用于对应迁移/维护回滚。
- 已有 `captain_guard_allow_tools` 或 `network_locations` 时脚本没有任何写入，也无需回滚。管理员删除/清空授权行会在下一次队长判定立即生效，不会回退到 profile 或代码默认值。

## 已知边界与遗留风险

- 队长守卫的团队活跃态依赖 `team.json` 的文件监视与短轮询：从写入/归档到内存快照释放存在短暂最终一致窗口（非零窗口内刚归档队长可能仍被拒绝，fail-closed；更长窗口依赖事件/轮询时延）；首次调用前只保证已知 cwd 的同步快照，不走文件 I/O。**允许清单没有缓存/额外轮询**：每次确认活跃队长后同步只读 SQLite；`busy_timeout` 只有 25ms，若管理员写入长时间持锁则该次读取失败并保留 last-good（首次失败则空集拒绝），解锁后的下一次调用恢复当前 DB 状态。队长守卫只识别 AgentTeams 团队状态中记录的 captain 与成员；独立使用 `subagent_fork` 而非 AgentTeams、或非标准目录/被破坏的 team.json 不在约束范围。**允许清单是管理员数据库配置，不再是 profile 配置**：向 DB 加入 `read`/`write`/`pwsh` 等执行型或宽泛工具会显式扩大队长权限；运行时只读、不验证工具是否真实存在或安全，管理员应只加入确需的精确名，操作前展示方案并获用户确认。旧 profile `captainGuard.allowTools` 在 v1.6 不再扩权。
- 网关不是 OS 沙箱。DSH 许可仅一次性、限时、限原调用者与精确规范化参数地放行宿主工具；批准后被放行工具内部的文件、网络、进程副作用由宿主/工具自身负责，网关无法撤销。CLI 批准后同理。
- 灰名单是规则路由，不是语义完备的审计：参数 token/正则匹配可能误报或漏报（例如 `git -C repo push` 会因含 `push` 触发确认；命令内部别名/脚本行为不受参数规则约束）。纯显式参数不会经过 shell 解释。规则表可由管理员显式调整；高影响调用须阅读精确参数后请用户确认。
- 通知的 `humanSummary`/`impactSummary`/`commandPreview` 是辅助理解的固定说明与脱敏预览，不构成完整风险分析或授权；批准前仍应以精确参数和实际登记工具为准。通知脱敏是保守模式匹配，可能多遮盖或漏掉新颖的敏感格式；`commandPreview` 截断时以 `argSummary` 和实际参数为准，不要把通知当密码学脱敏保证。通知只是 best-effort 入队、可能延迟或无 UI 提示，主对话确认与 durable 上报链路仍是必须。
- 取消 `run_code` 纯计算与 `pwsh`/`bash` 安全内建是已确认的可用性代价；未知 DSH/MCP 灰名单会请用户确认，长期可通过管理员精确白名单规则放行安全只读工具。
- 非模型工具通道直接启动的程序、插件内部行为、用户手工操作、其他会话的独立决定不在此 Host guard 状态机范围。`cua*` 等被批准后仍可能有 GUI 副作用，用户确认前应了解风险。
