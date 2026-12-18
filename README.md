# dsh-super-agent

DeepSeek Harness 的 **Super Agent** 插件：把普通会话变成 Router，由 Router 把工作拆成任务、派发给独立的 Worker 会话，并在任务结束后收到通知、向用户汇报。

[中文](#中文) | [English](#english)

---

## 中文

### 简介

`dsh-super-agent` 是一个 DeepSeek Harness（DSH）bundle。它在现有 DSH 会话之上增加一套 Router → Worker 协作机制：

- **Router** 是用户直接对话的协调会话。它理解自然语言请求，把需要执行的工作拆成任务，通过 `super_dispatch` 创建 Worker 并持续跟踪。
- **Worker** 是由插件创建的独立 DSH 会话（不是 subagent 子会话），在自己的工作目录中执行一项任务，结束后把最后一条回答作为摘要回传给 Router。
- Router 不会阻塞等待 Worker：派发后 Router 简短回复并结束当前轮次；Worker 完成、失败或被取消时，插件用一条内部通知唤醒 Router，由它向用户汇报结果。

插件由 Host 端入口（`lib/index.js`）和 Web 客户端（`client.js`）组成，并在 `cordis.patch.yml` 中声明 `super-agent-router` 与 `super-agent-worker` 两个 agent preset。Host 端负责 Router 记录与目录、任务持久化、Worker 会话创建、完成通知和 `super_*` / `router_*` 工具；Web 客户端通过受保护的 `/api/super-agent/*` 路由提供管理界面。

### 功能特性

- **原地绑定 Router**：`/router new` 或 Web 会话菜单把当前会话直接设为 Router，不新建会话、不改动其历史与 preset；Router 能力来自按会话索引的插件工具和提示词。
- **独立的工作目录**：每个 Router 的工作目录是 `<工作区根>/<routerId>/`，其中包含 `tmp/` 和 `.superagent/router.json`。工作区根取创建该 Router 的会话的 cwd，不是插件全局设置。
- **独立的 Worker 会话**：Worker 是用 `agents.create` 创建的普通持久化会话，cwd 限定在 Router 目录或其子目录内；它不是 Router 的子会话，因此 Router 轮次结束后仍可继续运行，也便于之后继续发消息。
- **任务持久化与生命周期**：Router 记录、任务和索引保存在 DSH storage domain `super_agent`（v1）中，Host 重启后仍然存在。任务状态包括 `queued`、`running`、`waiting_input`、`done`、`failed`、`cancelled`、`archived`。
- **任务永不删除**：`super_archive` 归档任务并保留记录与 Worker 会话；`super_restore` 恢复同一个 Worker 会话（保留历史）继续执行。
- **自然语言任务引用**：所有任务工具都接受精确 id、唯一 id 前缀、标题片段，以及 `latest` / `running` 等别名；多个匹配时返回候选，不猜测。
- **Router 补充指令生效**：Router 的 `instructions` 字段会在每一步按原样注入 Router 的系统提示词，所以汇报格式、关注范围等长期规则会真正起作用。
- **完成通知与策略**：默认在任务进入终态（完成、失败、取消）时通知 Router；支持 `all`、`attention-only`、`silent` 三种策略、按任务关闭通知和去抖。Router 不在线时会尝试按需恢复其会话，未送达的通知会保留到 Router 再次在线。
- **Worker 模型继承**：Worker 启动时复制 Router 当前有效的模型选择，并在 `super_send` / `super_restore` 投递前重新同步；默认情况下运行中的 Worker 不会中途切换模型，因此 Router 因限流换模型后，重试会使用新模型。Router 的 `syncWorkerModelWhileRunning`（默认 `false`）开启后，Router 切换模型会立即同步到所有存活 Worker（包括正在运行的）。
- **Worker 权限继承**：Worker 启动或恢复时复制 Router 的有效沙箱模式与匹配的审批策略，之后 Router 权限变化也会同步到存活 Worker。
- **权限审批桥接**：Worker 遇到沙箱不允许的工具调用时，请求会被挂起并通知所属 Router；Router 通过 `super_permission` 把真实请求展示给用户，用户批准只对当次操作生效，插件不会自动批准。
- **Router 工具边界**：默认只允许 Router 调用协调工具，并通过全局 `tools.guard()` 拒绝其他工具；`allowDirectExecution` 可按 Router 显式放开。
- **Worker 会话收纳**：Worker 会话标题为 `Worker: <任务标题>`，任务进入终态后自动归档，从侧边栏隐藏；恢复任务时重新取消归档。
- **插件重载不杀 Worker**：Worker agent 归属于 Host 根上下文，插件重载只清理自己的簿记；启动时对账并修复遗漏的结算或归档。
- **Web 管理界面**：提供会话 `⋯` 菜单入口、设置页和主侧边栏入口，支持创建、绑定、编辑、删除 Router，展开查看任务列表与 Worker 在线状态；界面文案提供中英文。
- **无构建步骤**：仓库直接包含可加载的 ESM 代码，没有 `prepare` / 安装脚本，也不依赖提交 `node_modules`。

### 架构与工作方式

#### 目录模型

```text
<Router 会话 cwd>                  # 例如 /data/im
  <routerId>/                      # Router 目录，Router 记录的 routerDir
    tmp/                           # 约定给 Worker 使用的临时目录
    .superagent/
      router.json                  # Router 元数据快照
```

- Router 会话的 cwd 是其工作区根（例如 `/data/im`）；Router 自身目录是 `<工作区根>/<routerId>/`。
- Worker 会话的 cwd 是 `super_dispatch` 的 `subdir` 解析结果：默认就是 Router 目录，或 Router 目录下的一个子目录。DSH 的 `workspace-write` 沙箱根跟随会话 cwd，因此 Worker 的可写范围就是它的工作目录。
- 默认 Router 不能直接调用执行类工具，只能协调 Worker；显式开启 `allowDirectExecution` 后 Router 才像普通会话一样调用执行工具，其 cwd 仍是工作区根。
- `routerId` 同时用作目录名，创建后不可更改：只能由小写字母、数字和连字符组成，不能以连字符开头，最长 64 个字符，保留 `con`、`prn`、`aux`、`nul`、`tmp`、`.superagent`。
- `subdir` 必须是相对路径，解析后必须位于 Router 目录之内；绝对路径或越界路径会被拒绝。

#### Router 与 Worker

- Router 是普通 DSH 会话，插件用 `session_index` 把会话 id 映射到 `routerId`，因此一个会话最多绑定一个 Router。
- 绑定已有会话时保留其 preset；从 Web "创建"页全新创建的 Router 会话使用 `super-agent-router` preset。
- Worker 由插件创建，默认使用 `super-agent-worker` preset。任务的 `agentPreset`、Router 的 `defaults.agentPreset` 可以覆盖默认值。
- Worker 默认继承 Router 当前有效的模型选择（`provider`、`model`、`reasoningEffort`），Router 没有选择时使用 DSH 的全局默认模型；Router 记录中的 `defaults` 支持 `provider`、`model`、`reasoningEffort`，但当前 UI 与命令未暴露这些字段。
- 任务记录以 `routerId` 作为归属键；工具调用以调用方会话解析出的 Router 为准，一个 Router 不能读取或修改另一个 Router 的任务。

#### Router 模型

- Router 切换模型会写入会话的 `model/selection` 事件。插件监听该事件，让 Worker 使用 Router 的新模型，而不是创建 Worker 时固定在 Worker 会话里的旧模型。
- 默认情况下，Worker 只在**新派发**或**重试**时同步 Router 的当前模型：创建 Worker 时继承一次，`super_send` / `super_restore` 投递前再同步一次。正在执行的 Worker 不会被中途切换，因此 Router 因限流换模型后，下一次重试会使用新模型。
- Router 的 `syncWorkerModelWhileRunning`（默认 `false`）开启后，Router 切换模型会立即同步到所有存活 Worker，包括正在运行的 Worker。可通过编辑页复选框、`/router update syncWorkerModelWhileRunning true`、`router_update` 或 `PATCH /api/super-agent/router` 设置。
- 同步通过 `agent.model.select` 写入 Worker 会话的持久化 `model/selection` 事件，因此 Worker 恢复后仍使用同步后的模型。

#### 任务生命周期

```text
queued -> running -> waiting_input -> running
                  \-> done | failed | cancelled | archived
waiting_input     \-> done | failed | cancelled | archived
done/failed/cancelled -> archived
archived -> queued | running   (恢复)
```

Worker 轮次结束时按 `turn/end` 的原因结算任务：

| Worker 轮次结束原因 | 任务状态 |
|---|---|
| `completed` | `done` |
| `error` | `failed` |
| `aborted` | `cancelled` |
| `max-tokens` 或 `blocked` | `waiting_input` |
| 其他原因 | `failed` |

任务进入 `done` / `failed` / `cancelled` / `archived` 后，Worker 会话会被归档；恢复任务会先取消归档，再恢复同一个 Worker 会话。

#### 插件重载与 Host 重启

- Worker agent 创建在 Host 根上下文中，卸载插件 fiber 不会销毁正在运行的 Worker；`dispose()` 只清理审批、通知计时器和本地句柄映射。
- 插件重新激活时，仍存活的 Worker 任务继续运行；如果某个 `running` 任务的 Worker 已空闲且其最后一条 `turn/end` 晚于本次任务更新时间，则补做结算。
- 若任务对应的 Worker 会话确实不存在，则标记为 `failed`，错误信息会同时说明 Host 重启与插件重载两种可能，而不是武断归因。
- 启动时会修复旧数据：为 Worker 会话补标题，并把终态任务的 Worker 会话归档。

### 安装

#### 环境要求

- DeepSeek Harness：`>=0.2.2-rc.5 <0.3.0`（`package.json` 的 `engines.dsh`）。
- Node.js：`>=24`。
- Web GUI 管理界面需要 DSH 的 Web profile（Host 工具与命令不依赖浏览器）。
- DSH 插件安装使用 pnpm。

#### 从 GitHub 安装

在 DSH Web GUI 打开 **插件（Plugins）→ 添加插件**，输入：

```text
github:yi279095547/super-agent
```

安装完成后在插件页启用 `dsh-super-agent`。也可以在 agent 中使用 `plugin_manager` 工具的 `install_bundle`，`target` 填同一个 GitHub 说明符。

命令行方式：

```sh
dsh plugin --profile web add github:yi279095547/super-agent
```

然后在插件的 Web 页面启用 `dsh-super-agent` bundle（或让 `dsh.profile.bundles` 包含它）。

安装时建议固定到具体 commit，避免后续推送改变实际运行的代码：

```sh
dsh plugin --profile web add github:yi279095547/super-agent#<commit-sha>
```

#### 从本地目录安装（开发）

```sh
dsh plugin --profile web add link:/absolute/path/to/dsh-super-agent
```

同样需要在插件页启用该 bundle。仓库源码已经是可运行的 ESM，没有编译步骤；不要提交 `node_modules`。

#### 配置

Host 插件的全局配置位于 profile 的 `cordis.patch.yml`：

```yaml
- id: super-agent
  name: dsh-super-agent
  config:
    notifyDebounceMs: 1500
```

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `notifyDebounceMs` | `1500` | 完成通知的全局默认去抖窗口（毫秒）。Router 级设置可覆盖。 |

每个 Router 还有自己的记录字段：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `routerId` | 随机 UUID | 目录名与稳定标识，创建后不可修改。 |
| `name` | 等于 `routerId` | 显示名称。 |
| `scope` | 空字符串 | 职责范围描述。 |
| `instructions` | 空字符串 | 补充指令，按原样进入 Router 系统提示词。 |
| `notifyMode` | `all` | `all`：所有终态都通知；`attention-only`：只通知失败/取消（不通知 `done`）；`silent`：不通知。 |
| `notifyDebounceMs` | 全局默认值 | Router 级通知去抖，允许 0–600000；通过 `router_update` 工具设置。 |
| `allowDirectExecution` | `false` | 是否允许 Router 直接调用执行类工具。 |
| `syncWorkerModelWhileRunning` | `false` | 是否把 Router 的模型切换立即同步到所有存活 Worker（包括正在运行的）。 |

- Web 的 `sidebarEntry` 设置（`auto` / `show` / `hide`）保存在同一 storage domain 的 global 区域，默认 `auto`。
- Router 的 `workspaceRoot`、`routerDir` 由创建时会话的 cwd 推导，之后不变。

#### 数据存储

- DSH storage domain：`super_agent`，版本 1。表包括 `routers`、`tasks`、`bindings`、`router_index`、`session_index`。当前版本中 `bindings` 与 `router_index` 为预留、未参与消息路由；`session_index` 保存会话到 Router 的索引。
- Worker 会话本身是 DSH 普通会话，由 DSH 持久化。
- 插件不保存任何 API key、token 或凭据；但请注意 `instructions`、任务标题、任务 brief 和结果摘要会进入任务/会话存储。

### 使用手册

#### 创建与绑定 Router

斜杠命令（在当前会话中执行）：

```text
/router new [routerId] [name...]      # 把当前会话原地设为 Router；id 默认随机 UUID
/router list                          # 列出 Router：id、名称、会话 id、目录
/router info                          # 输出当前 Router 记录
/router update <field> <value>        # 修改 name / scope / instructions / notifyMode / allowDirectExecution / syncWorkerModelWhileRunning
```

示例：

```text
/router new work 工作协调
/router new
/router update name 工作总控
/router update scope 研发任务与代码审查
/router update instructions 汇报时先给结论，再列证据；失败必须说明原因。
/router update notifyMode attention-only
/router update allowDirectExecution true
/router update syncWorkerModelWhileRunning true
```

Web 入口：

1. **会话 `⋯` 菜单 → 设置 Router**：把被点击的会话原地绑定为 Router，不新建会话，保留历史与 preset；工作区根就是该会话 cwd。
2. **设置 → Super Agent Router**：列出所有 Router（会话、目录、在线状态、任务数），包含三个标签页：
   - **已有 Router / Routers**：查看与编辑 Router，展开任务列表。
   - **创建 / Create**：在已有工作区下创建新 Router 会话（使用 `super-agent-router` preset）。
   - **绑定已有会话 / Bind existing session**：把已有会话直接设为 Router，不新建会话。
3. **主侧边栏入口**：打开后有三个标签页和"返回会话"操作；入口是否显示由 `sidebarEntry` 控制：
   - `auto`：至少存在一个 Router 时显示（默认）；
   - `show`：始终显示；
   - `hide`：始终隐藏（设置页仍可访问，Router 继续运行）。

Router 卡片上的任务数（`active / total`）可点击展开最近任务，显示标题、状态、摘要/错误、Worker 是否在线；展开期间每 3 秒刷新一次。

创建新 Router 或绑定已有会话时，如果会话是空白的，插件会给它标题（`Router: <name>`）并激活一次，使其出现在侧边栏；已有历史的会话不会被改动。

删除 Router 在编辑页进行（**删除 Router**，需要二次确认）。删除只移除 Router 记录、会话索引、待发送通知和待处理审批，**任务记录、Worker 会话和 Router 目录都会保留**。任务仍然不会被删除，请用 `super_archive` / `super_restore` 管理生命周期。

#### 与 Router 对话

不需要斜杠命令或任务 id。Router 的系统提示词会指导它把自然语言翻译成工具调用，例如：

```text
用户：帮我调研一下 DSH 插件的发布流程，整理成一份报告。
Router：调用 super_dispatch，title="调研 DSH 插件发布流程"，brief="..."，然后简短回复并结束本轮。

用户：看看进度。
Router：调用 super_list（可带 query 或 status 过滤）。

用户：告诉写报告的那个 worker，补上 2025 年的数据，并检查引用。
Router：调用 super_send，taskId="报告"，message="..."，mode="next-step"。

用户：停掉它。
Router：调用 super_cancel，taskId="报告"。

用户：恢复刚才那个任务。
Router：调用 super_restore，taskId="报告"，可选 message="..."。
```

Router 收到 Worker 的完成通知后，会带任务 id、标题和摘要，由 Router 向用户汇总。Router 被明确要求不要编造 Worker 结果；如果任务引用有歧义，它会列出候选并询问用户。

#### 工具参考

以下工具只在 Router 会话中可见：

| 工具 | 参数 | 说明 |
|---|---|---|
| `super_dispatch` | `title`（必填）、`brief`（必填）、`subdir`、`agentPreset`、`notify`、`dedupeKey` | 创建任务并启动 Worker，返回任务视图（含 `taskId`）。`dedupeKey` 匹配到活跃任务时复用而不重复创建。 |
| `super_status` | `taskId`（任务引用，必填） | 读取任务状态、摘要、错误、Worker 会话和待审批信息。 |
| `super_list` | `includeFinished`、`includeArchived`、`status`、`query`、`limit` | 列出当前 Router 的任务。默认只返回活跃任务（`queued`/`running`/`waiting_input`），最多 20 条。 |
| `super_send` | `taskId`、`message`（必填）、`mode` | 向运行中的 Worker 追加指令。`mode` 默认 `next-step`（在下一个步骤边界通过 `agent.steer` 送达，不中断当前步骤/工具批次）；`next-turn` 通过 `agent.followup` 排到当前轮次之后。 |
| `super_cancel` | `taskId` | 取消任务并停止其 Worker，任务进入 `cancelled`。 |
| `super_archive` | `taskId` | 归档任务而不删除；运行中的 Worker 会先被停止，任务记录与 Worker 会话保留。 |
| `super_restore` | `taskId`、`message` | 恢复归档任务或已结束任务；有 Worker 会话时恢复同一个会话（保留历史），可附带一条指令。归档时尚未创建 Worker 的任务会重新排队并创建 Worker。 |
| `super_permission` | `taskId` 或 `approvalId`、`timeoutMs` | 把某个待处理 Worker 权限请求原样展示给用户，并等待用户的一次性决定。默认等待 300000 ms，范围 1000–600000 ms。 |
| `router_info` | 无 | 读取当前 Router 配置（id、名称、范围、指令、默认值、目录、`allowDirectExecution`、`syncWorkerModelWhileRunning`）。 |
| `router_update` | `name`、`scope`、`instructions`、`notifyMode`、`notifyDebounceMs`、`allowDirectExecution`、`syncWorkerModelWhileRunning` | 修改当前 Router；`routerDir` 永远不变。 |

`super_list` 的 `status` 是精确匹配；`query` 对标题和任务 id 做不区分大小写的子串匹配。

#### 任务引用规则

所有任务工具都可以用以下方式引用任务：

- 精确的任务 id（`task_<uuid>`）；
- 唯一的 id 前缀；
- 唯一的标题片段（不区分大小写；先匹配完整标题，再匹配 id 前缀，再匹配标题/id 子串）；
- 别名：`latest` / `last` / `newest`，以及 `最新`、`最近`、`刚刚`；
- 别名：`running` / `active`，以及 `在跑`、`正在运行`、`进行中`、`当前的`、`那个在跑的`（仅在恰好一个活跃任务匹配时生效）。

多个任务匹配时，工具返回 `TASK_AMBIGUOUS` 和候选列表，Router 应当询问用户或使用更精确的引用，而不是猜测。`super_status` 默认也搜索已归档任务；其他任务工具对归档任务的处理见各自的错误提示。

#### 通知

- 任务进入终态后，插件通过 `agent.followup` 向所属 Router 发送一条内部通知（`source.kind = plugin:super-agent`，`form = notice`），通知会按 Router 配置去抖合并。
- `notifyMode = all`：通知 `done`、`failed`、`cancelled`；`attention-only`：只通知非 `done` 的终态；`silent`：不发送完成通知。
- 单个任务可以在 `super_dispatch` 时传 `notify: false` 关闭通知。
- 通知送达后会在任务上记录 `notifiedAt`；恢复任务会清除该字段，使下一次结束可以再次通知。
- Router 离线时，插件会尝试按需恢复 Router 会话再投递；若暂时无法恢复，通知保留，等 Router 下次上线（创建或恢复）时重试。
- Worker 权限请求的通知**不**去抖，会立即唤醒 Router。

#### Worker 会话

- Worker 会话标题为 `Worker: <任务标题>`（标题按 UTF-8 字节截断到约 80 字节），并作为用户重命名固定下来，避免被自动标题覆盖。
- 任务进入终态后，Worker 会话会被归档，不再作为未命名行出现在侧边栏。
- `super_restore` 会先取消归档，再恢复同一个 Worker 会话，保留其历史。
- 插件激活时会为已有 Worker 会话补标题，并归档终态任务对应的 Worker 会话。

#### 直接执行模式

默认 Router 只能协调，不能直接动手。需要让 Router 自己执行小任务时，可以在以下位置打开：

- Web Router 编辑页的 **允许 Router 直接执行任务 / Allow Router to execute tasks directly** 复选框；
- `/router update allowDirectExecution true`；
- `router_update` 工具传 `allowDirectExecution: true`；
- `PATCH /api/super-agent/router` 传 `{ "routerId": "...", "allowDirectExecution": true }`。

打开后，工具限制立即解除，Router 可以像普通会话一样使用 `bash`、文件读写、搜索、Web 等执行工具；Router 的提示词也会切换为"可自行执行，但长任务/并行任务优先交给 Worker"。关闭后恢复白名单限制。该设置对下一个步骤立即生效。

### 权限与安全

#### Router 工具白名单

默认情况下，Router 只能调用以下工具（`lib/router-policy.js` 中的 `ROUTER_ALLOWED_TOOLS`）：

```text
super_dispatch  super_status  super_list  super_send  super_cancel
super_archive   super_restore super_permission
router_info     router_update
ask_user_question  todo_write
```

实现分两层：

1. 对 Router Agent 的当前工具视图调用 `tools.restrict({ allow })`，从模型可见的工具 schema 中隐藏执行类工具；
2. 注册全局 `tools.guard()`，即使调用是通过 PTC、嵌套派发或 Agent 启动后才建立的绑定，任何不在白名单中的工具也会被拒绝，返回中文拒绝原因并提示使用 `super_dispatch`。

两层都实时读取 Router 绑定，因此 `/router new` 对已存在会话的迟到绑定也会立即受到保护；会话解绑或变成 Worker 后限制自动失效。`allowDirectExecution: true` 会同时跳过这两层。

#### Worker 权限继承

Worker 不是 DSH subagent，因此不会自动继承 Router 的权限旋钮。插件在 Worker 启动或恢复时，以及 Router 的 `sandbox/mode` 或 `approval/policy` 事件发生时，把以下策略写入 Worker 会话（`source: delegation`）：

| Router 有效沙箱模式 | Worker 沙箱模式 | Worker 审批策略 |
|---|---|---|
| `danger-full-access` | `danger-full-access` | `never`（不询问） |
| `read-only` | `read-only` | `ask`（需要用户批准） |
| `workspace-write` | `workspace-write` | `ask`（需要用户批准） |
| 未知/无法读取 | 保持不变 | 保持不变 |

这些值是普通的持久化会话事件，所以 Worker 后续轮次和恢复后仍然有效。用户仍然可以在普通 UI 中显式修改某个 Worker 的权限；下一次同步时 Router 的当前权限会再次覆盖它。

#### Worker 权限审批流程

1. Worker 的 `approval/request` 被插件的全局 waterfall 监听器拦截（仅针对属于某个活动任务的 Worker 会话；其他会话和 subagent 交还给 DSH 原有审批路由）。
2. 插件挂起 Worker 请求，记录工具名、`callId`、参数摘要（最多 600 字符）、原因，并立即向所属 Router 发送权限通知；任务视图中同时出现 `pendingApproval`。
3. Router 调用 `super_permission`（传 `taskId` 或 `approvalId`），插件通过 Router 的普通 DSH 审批通道发起一次真实的审批请求。Web GUI 或绑定到 Router 会话的 IM 渠道会显示普通的一次性审批卡片（例如企业微信回复 `批准` / `拒绝`）。
4. 用户决定为 `allowed-once` 或 `rejected`，结果回传给被阻塞的 Worker。插件不会自动批准，Router 模型也不能替用户作答。

细节：

- 同一 Router 同时只展示一个审批卡片，并发的 `super_permission` 调用会排队。
- 挂起的 Worker 审批请求最多保留 1 小时；任务结束、取消、归档、Worker 信号中止、Router 删除或插件卸载时，待处理请求会被撤回。
- 迟到的回答或重复回答不会授予任何权限；审批只对当次操作生效。
- 没有审批通道或用户未给出决定时，Worker 不会获得授权；请求如果仍然待处理会保持待处理，Router 之后可以再次展示。
- 如果任务有多个待处理审批，必须传 `approvalId`，仅传 `taskId` 会返回歧义错误。

#### 其他安全边界

- **所有权隔离**：任务查询与修改都先通过调用方会话解析 Router，并校验任务的 `routerId`；跨 Router 访问返回 `TASK_NOT_FOUND`。
- **目录约束**：`subdir` 不能是绝对路径，解析后必须位于 Router 目录内；不满足时拒绝创建任务。
- **Web 路由**：`/api/super-agent/*` 注册在 `ctx.connection.fetch` 中，由 DSH 强制执行仅所有者可用的浏览器认证以及可信 Host/Origin 校验；插件本身不额外定义认证头。
- **无凭据存储**：插件不读取或写入 token、密码等凭据。安装和运行仍会涉及 DSH 自身、Worker 使用的模型与工具凭据，其安全由 DSH 对应服务负责。
- **无外部网络调用**：插件 Host 端只使用 DSH 本地服务与 storage；不包含自行发起的 HTTP 请求。Worker 是否联网取决于 Worker 可用的工具。
- **安装信任**：从 GitHub 安装会让该包代码在 DSH Host 中运行。请只安装可信源码，并固定 commit。该包没有安装脚本，但仍应像对待任何插件一样进行代码审查。
- **数据保留**：任务 brief、结果摘要、Router `instructions` 会持久化到 DSH 存储和会话中；不要在这些字段中写入密钥或敏感个人信息。

### Web API

浏览器插件使用的受保护路由（全部为精确路径，位于 `/api` 下，由 `ctx.connection.fetch` 处理）：

| 方法与路径 | 作用 |
|---|---|
| `GET /api/super-agent/routers` | 列出 Router、可用工作区和 UI 设置。 |
| `POST /api/super-agent/router` | 创建 Router：传 `workspaceId` 或 `cwd` 在已有工作区下新建会话；传 `sessionId` 绑定已有会话。 |
| `PATCH /api/super-agent/router` | 按 `routerId` 更新 Router 字段。 |
| `DELETE /api/super-agent/router` | 按 `routerId` 删除 Router 绑定，保留任务、Worker 会话与目录。 |
| `GET /api/super-agent/session?sessionId=...` | 在创建/绑定前检查会话是否存在、cwd、preset、是否空白，以及是否已是 Router。 |
| `GET /api/super-agent/sessions` | 列出可绑定的会话（附标题和 Router 标记）。 |
| `GET /api/super-agent/settings` | 读取 `sidebarEntry` 设置。 |
| `PATCH /api/super-agent/settings` | 更新 `sidebarEntry`（`auto` / `show` / `hide`）。 |

错误响应格式为 `{ "error": { "code": "...", "message": "..." } }`，并带 `cache-control: no-store`。

### 已知限制

- 仅支持本地 Worker；没有远程 Worker 后端。
- 插件本身不路由入站聊天消息。需要把某个聊天/渠道绑定到 Router 时，使用该渠道已有的会话绑定机制（例如 dsh-im 中的 `/session <sessionId>`），然后直接与 Router 会话对话。
- 权限审批桥接只针对插件自己创建的 Worker（由任务记录拥有）；普通会话和 subagent 仍走 DSH 原有审批路由。如果某个渠道无法为 Router 会话显示 DSH 审批卡片，流程会失败关闭为"没有决定"，而不是自动批准。
- 任务没有删除操作；归档是终态/退役状态，归档任务仍然可以恢复。
- v1 不为每个 Router 做沙箱级的临时目录硬隔离；`tmp/` 目录按约定创建。`TMPDIR` / `TMP` / `TEMP` 不会注入面向模型的 shell。
- Web 管理界面需要 Web profile 和 `connection` 服务；精简组合下 Host 工具仍可用，但设置页不会出现。
- 创建新 Router 会话依赖 `sessionController`；不提供该服务的部署会返回 `SESSION_CONTROLLER_UNAVAILABLE`。

### 开发与贡献

#### 代码结构

| 路径 | 作用 |
|---|---|
| `lib/index.js` | Host 插件入口：注册工具、命令、路由、审批桥、Router 提示词和启动对账。 |
| `lib/coordinator.js` | 核心协调器：Router/任务记录、Worker 创建与恢复、生命周期、通知、审批状态。 |
| `lib/tools.js` | `super_*` 与 `router_*` 工具定义及参数校验。 |
| `lib/management.js` | Router 创建/绑定/更新/删除的共享逻辑，`/router` 与 Web 路由共用。 |
| `lib/routes.js` | 受保护的 `/api/super-agent/*` Web 路由。 |
| `lib/router-policy.js` | Router 工具白名单与全局守卫。 |
| `lib/permissions.js` | Worker 权限继承。 |
| `lib/dirs.js` | Router/Worker 目录解析与包含性检查。 |
| `lib/store.js` | storage domain `super_agent` 的 Zod schema 定义。 |
| `lib/worker-sessions.js` | Worker 会话标题、归档与取消归档。 |
| `lib/activate.js` | 让空白 Router 会话以空轮次显示在侧边栏。 |
| `lib/turn.js` | `super_send` 的步骤边界与轮次边界投递。 |
| `lib/types.js` | 状态常量、Router id 校验、摘要提取与小工具函数。 |
| `client.js` | Web 客户端：设置页、会话菜单、侧边栏页、审批/任务视图、中英文文案。 |
| `cordis.patch.yml` | 声明 Host 行与两个 agent preset。 |
| `locale/en.json`、`locale/zh.json` | 插件元数据标题与描述。 |
| `test/` | Node 内置测试运行器下的单元与集成测试。 |
| `DESIGN.md` | 设计说明与数据模型。 |

#### 运行测试

```sh
npm test
# 或
node --test test/*.test.mjs
```

测试需要 Node.js >=24，并且能解析 DSH 的 peer 依赖（与运行环境使用同一套 DSH 版本）。仓库不提交 `node_modules`。测试覆盖任务工具、Router 管理、路由、权限策略、审批桥、Worker 会话、插件重载恢复、UI 注册等。

#### 贡献

1. Fork 仓库并从 `main` 创建分支。
2. 修改代码；如改变行为，同时更新 `README.md`、`DESIGN.md` 和相关测试。
3. 用户可见文案保持中英文同步（`client.js` 中的 `zh` / `en` 字典与 `locale/*.json`）。
4. 运行 `npm test`，确保全部通过。
5. 提交 Pull Request，说明动机、行为变化和测试结果。

提交信息建议使用清晰的英文祈使句（例如 `fix: avoid duplicate notices for restored tasks`）。贡献即表示同意以 MIT 许可证发布。

### 许可证

MIT。完整文本见 [LICENSE](./LICENSE)。

---

## English

### Introduction

`dsh-super-agent` is a DeepSeek Harness (DSH) bundle that adds a Router → Worker coordination model on top of ordinary DSH sessions:

- A **Router** is the coordinator session the user talks to. It interprets natural-language requests, splits work into tasks, creates Workers with `super_dispatch`, and tracks them.
- A **Worker** is an independent DSH session created by the plugin (not a subagent child). It executes one task in its own working directory and returns its final answer as the task summary.
- The Router never blocks waiting for a Worker: after dispatching, it replies briefly and ends its turn. When a Worker finishes, fails or is cancelled, the plugin wakes the owning Router with an internal notice so it can report back to the user.

The plugin consists of a Host entry (`lib/index.js`) and a Web client (`client.js`), and declares two agent presets in `cordis.patch.yml`: `super-agent-router` and `super-agent-worker`. The Host owns Router records/directories, task persistence, Worker session creation, completion notifications and the `super_*` / `router_*` tools. The Web client talks to protected `/api/super-agent/*` routes for management UI.

### Features

- **Bind a Router in place**: `/router new` or the Web session menu turns the current session into a Router without creating a replacement session and without changing its history or preset. Router capabilities come from plugin tools and guidance indexed by session.
- **Per-Router work directory**: each Router owns `<workspaceRoot>/<routerId>/`, containing `tmp/` and `.superagent/router.json`. The workspace root is the creating session's cwd, never a plugin-global setting.
- **Independent Worker sessions**: Workers are durable DSH sessions created with `agents.create`, with their cwd confined to the Router directory or a subdirectory. They are not subagent children, so they survive Router turns and can be messaged again later.
- **Durable tasks and lifecycle**: Router records, tasks and indexes live in the DSH storage domain `super_agent` (v1) and survive Host restarts. Task statuses are `queued`, `running`, `waiting_input`, `done`, `failed`, `cancelled` and `archived`.
- **Tasks are never deleted**: `super_archive` keeps the record and the Worker session; `super_restore` resumes the same Worker session with its history.
- **Natural-language task references**: every task tool accepts an exact id, a unique id prefix, a title fragment, and aliases such as `latest` / `running`. Ambiguous references return candidates instead of guessing.
- **Router instructions are applied**: the Router's `instructions` field is injected verbatim into its system prompt at every step, so reporting format and focus rules actually govern behavior.
- **Completion notices and policies**: terminal tasks notify the Router by default; policies are `all`, `attention-only` and `silent`, with per-task opt-out and debouncing. If the Router is offline the plugin tries to resume it; undelivered notices are retried when the Router is live again.
- **Worker model inheritance**: a Worker starts with its Router's current effective model selection and re-syncs before `super_send` / `super_restore` delivery. By default a running Worker keeps its model, so a rate-limited Worker's retry picks up the Router's new model without mid-turn switching. When the Router's `syncWorkerModelWhileRunning` (default `false`) is enabled, Router model switches are mirrored immediately onto every live Worker, including running ones.
- **Worker permission inheritance**: a Worker copies its Router's effective sandbox mode and matching approval policy at start/resume, and later Router permission changes are mirrored onto live Workers.
- **Permission approval bridge**: when a Worker hits a tool operation its sandbox disallows, the request is held and the owning Router is notified. The Router calls `super_permission` to present the exact request to the user; approval is one-shot and never automatic.
- **Router tool boundary**: by default a Router may call only coordination tools, and a global `tools.guard()` rejects other tools. `allowDirectExecution` opts a Router out explicitly.
- **Worker session housekeeping**: Worker sessions are titled `Worker: <task title>` and automatically archived when their task reaches a terminal state (hidden from the sidebar). Restoring a task unarchives the same session.
- **Plugin reloads keep Workers alive**: Worker agents belong to the Host root context; plugin disposal drops only bookkeeping. Activation reconciles missed settlements and repairs session titles/archiving.
- **Web management UI**: session `⋯` menu entry, Settings page and main sidebar entry to create, bind, edit and delete Routers, expand task lists and see Worker liveness. UI strings are available in Chinese and English.
- **No build step**: loadable ESM is checked in; there is no `prepare`/install script and `node_modules` is not committed.

### Architecture and operation

#### Directory model

```text
<Router session cwd>              # e.g. /data/im
  <routerId>/                     # Router directory, the record's routerDir
    tmp/                          # temporary directory provisioned by convention
    .superagent/
      router.json                 # Router metadata snapshot
```

- A Router session's cwd is its workspace root (for example `/data/im`); its own directory is `<workspaceRoot>/<routerId>/`.
- A Worker session's cwd is the resolved `subdir` argument of `super_dispatch`: by default the Router directory, or a subdirectory of it. DSH's `workspace-write` sandbox root follows the session cwd, so a Worker's writable area is its working directory.
- By default a Router cannot call execution tools and only coordinates Workers. With `allowDirectExecution` enabled it can call execution tools like an ordinary session; its cwd is still the workspace root.
- `routerId` doubles as the directory name and cannot change after creation: lowercase letters, digits and hyphens only, no leading hyphen, at most 64 characters; `con`, `prn`, `aux`, `nul`, `tmp` and `.superagent` are reserved.
- `subdir` must be relative and resolve inside the Router directory; absolute or escaping paths are rejected.

#### Router and Worker

- A Router is an ordinary DSH session. The plugin maps session ids to `routerId` in `session_index`, so one session is bound to at most one Router.
- Binding an existing session preserves its preset. A new Router session created from the Web **Create** tab uses the `super-agent-router` preset.
- Workers are created by the plugin and default to the `super-agent-worker` preset. A task's `agentPreset` and the Router's `defaults.agentPreset` can override it.
- Workers inherit the Router's current effective model selection (`provider`, `model`, `reasoningEffort`) by default, falling back to DSH's global default model when the Router has no selection. Router-record `defaults` supports `provider`, `model` and `reasoningEffort`, but the current UI and commands do not expose those fields.
- Tasks are owned by `routerId`. A tool call resolves its Router from the calling session, and a Router cannot read or mutate another Router's tasks.

#### Router model

- A Router model switch writes a `model/selection` event to the Router session. The plugin listens for it so Workers follow the Router's new model instead of staying pinned to the model recorded when they were created.
- By default, a Worker syncs the Router's current model only when it is **newly dispatched** or **retried**: once when created, again before `super_send` / `super_restore` delivery. A Worker in the middle of a turn is not switched, so after a Router switches models because of a rate limit the next retry uses the new model.
- With the Router's `syncWorkerModelWhileRunning` (default `false`) enabled, a Router model switch is mirrored immediately onto every live Worker, including running ones. Set it with the edit-page checkbox, `/router update syncWorkerModelWhileRunning true`, `router_update`, or `PATCH /api/super-agent/router`.
- Syncing calls `agent.model.select`, which records a durable `model/selection` event on the Worker session, so a resumed Worker keeps the synced model.

#### Task lifecycle

```text
queued -> running -> waiting_input -> running
                  \-> done | failed | cancelled | archived
waiting_input     \-> done | failed | cancelled | archived
done/failed/cancelled -> archived
archived -> queued | running   (restore)
```

A Worker turn's `turn/end` reason settles its task:

| Worker turn-end reason | Task status |
|---|---|
| `completed` | `done` |
| `error` | `failed` |
| `aborted` | `cancelled` |
| `max-tokens` or `blocked` | `waiting_input` |
| any other reason | `failed` |

When a task reaches `done`, `failed`, `cancelled` or `archived`, the Worker session is archived. Restoring a task unarchives it first, then resumes the same Worker session.

#### Plugin reloads and Host restarts

- Worker agents are created under the Host root context, so unloading the plugin fiber does not destroy a running Worker; `dispose()` only clears pending approvals, notice timers and local handle maps.
- On reactivation, live Worker tasks keep running. If a `running` task's Worker is idle and its last `turn/end` is newer than the task's update time, the missed settlement is completed.
- If a task's Worker session is genuinely missing, the task is marked `failed`; the error names both a Host restart and a plugin reload as possible causes instead of blaming one.
- Startup repairs old data: Worker sessions get titles, and terminal tasks' Worker sessions are archived.

### Installation

#### Requirements

- DeepSeek Harness: `>=0.2.2-rc.5 <0.3.0` (`engines.dsh` in `package.json`).
- Node.js: `>=24`.
- A DSH Web profile is required for the Web management UI (Host tools and commands do not require a browser).
- DSH plugin installation uses pnpm.

#### Install from GitHub

In the DSH Web GUI, open **Plugins → Add plugin** and enter:

```text
github:yi279095547/super-agent
```

After installation, enable the `dsh-super-agent` bundle on the plugin page. Agents can also use the `plugin_manager` tool with `install_bundle` and the same GitHub specifier as `target`.

From the command line:

```sh
dsh plugin --profile web add github:yi279095547/super-agent
```

Then enable the `dsh-super-agent` bundle in the Web Plugins page (or make `dsh.profile.bundles` include it).

Pin a commit to prevent later pushes from changing the code that runs:

```sh
dsh plugin --profile web add github:yi279095547/super-agent#<commit-sha>
```

#### Install from a local directory (development)

```sh
dsh plugin --profile web add link:/absolute/path/to/dsh-super-agent
```

Enable the bundle on the plugin page as well. The checked-in source is already loadable ESM; there is no compile step. Do not commit `node_modules`.

#### Configuration

Host plugin configuration lives in the profile's `cordis.patch.yml`:

```yaml
- id: super-agent
  name: dsh-super-agent
  config:
    notifyDebounceMs: 1500
```

| Option | Default | Meaning |
|---|---|---|
| `notifyDebounceMs` | `1500` | Global default completion-notice debounce in milliseconds. A Router-level setting can override it. |

Each Router record has its own fields:

| Field | Default | Meaning |
|---|---|---|
| `routerId` | random UUID | Directory name and stable identifier; immutable after creation. |
| `name` | equal to `routerId` | Display name. |
| `scope` | empty string | Domain description. |
| `instructions` | empty string | Extra instructions injected verbatim into the Router system prompt. |
| `notifyMode` | `all` | `all`: notify on every terminal state; `attention-only`: notify only on failure/cancellation (not `done`); `silent`: never notify. |
| `notifyDebounceMs` | global default | Router-level debounce, 0–600000; set with the `router_update` tool. |
| `allowDirectExecution` | `false` | Whether this Router may call execution tools directly. |
| `syncWorkerModelWhileRunning` | `false` | Whether Router model switches are mirrored immediately onto every live Worker, including running ones. |

- The Web `sidebarEntry` setting (`auto` / `show` / `hide`) is stored in the same storage domain's global area; default `auto`.
- A Router's `workspaceRoot` and `routerDir` are derived from the creating session's cwd and never change.

#### Data storage

- DSH storage domain `super_agent`, version 1. Tables: `routers`, `tasks`, `bindings`, `router_index`, `session_index`. In the current version `bindings` and `router_index` are reserved and do not take part in message routing; `session_index` holds the session-to-Router index.
- Worker sessions are ordinary DSH sessions persisted by DSH.
- The plugin stores no API keys, tokens or credentials. Note that `instructions`, task titles, task briefs and result summaries do enter task/session storage.

### Usage

#### Create and bind Routers

Slash commands (run in the current session):

```text
/router new [routerId] [name...]      # bind the current session as a Router in place; random UUID by default
/router list                          # list Routers: id, name, session id, directory
/router info                          # print the current Router record
/router update <field> <value>        # change name / scope / instructions / notifyMode / allowDirectExecution / syncWorkerModelWhileRunning
```

Examples:

```text
/router new work Work coordination
/router new
/router update name Work control
/router update scope Engineering tasks and code review
/router update instructions Lead with the conclusion, then the evidence; failures must explain the cause.
/router update notifyMode attention-only
/router update allowDirectExecution true
/router update syncWorkerModelWhileRunning true
```

Web entry points:

1. **Session `⋯` menu → Router settings**: bind the clicked session as a Router in place. No new session is created; history and preset are preserved, and the workspace root is the clicked session's cwd.
2. **Settings → Super Agent Routers**: lists all Routers (session, directory, live state, task counts) and has three tabs:
   - **Routers**: view and edit Routers, expand task lists.
   - **Create**: create a new Router session under an existing workspace (using the `super-agent-router` preset).
   - **Bind existing session**: bind an existing session as a Router without creating a new session.
3. **Main sidebar entry**: opens a page with the same three tabs and a **Back to session** action. Visibility follows the `sidebarEntry` setting:
   - `auto`: show while at least one Router exists (default);
   - `show`: always show;
   - `hide`: never show (the Settings page still reaches it, and Routers keep running).

The task count (`active / total`) on a Router card is a toggle that expands recent tasks with title, status, summary/error and whether the Worker is live. While expanded, the page refreshes every 3 seconds.

When a new Router is created or an existing session is bound and that session is blank, the plugin titles it (`Router: <name>`) and activates it once so it appears in the sidebar. Sessions with existing history are left untouched.

Delete a Router from its edit page (**Delete Router**, with a confirmation step). Deletion removes only the Router record, session index, pending notices and pending approvals. **Task records, Worker sessions and the Router directory are preserved.** Tasks are still never deleted; use `super_archive` / `super_restore` to manage their lifecycle.

#### Talking to a Router

No slash commands or task ids are required. Router guidance teaches the model to translate natural language into tool calls, for example:

```text
User: Research the DSH plugin publishing flow and write a report.
Router: calls super_dispatch with title="Research DSH plugin publishing flow" and a complete brief, then replies briefly and ends its turn.

User: How is it going?
Router: calls super_list (optionally with query or status).

User: Tell the report worker to add 2025 data and check the citations.
Router: calls super_send with taskId="report", message="...", mode="next-step".

User: Stop it.
Router: calls super_cancel with taskId="report".

User: Bring that task back.
Router: calls super_restore with taskId="report" and an optional message.
```

When a completion notice reaches the Router it includes the task id, title and summary; the Router summarizes it for the user. Router guidance explicitly says not to invent Worker results, and to list matching titles and ask the user when a task reference is ambiguous.

#### Tool reference

These tools are visible only in Router sessions:

| Tool | Parameters | Purpose |
|---|---|---|
| `super_dispatch` | `title` (required), `brief` (required), `subdir`, `agentPreset`, `notify`, `dedupeKey` | Create a task and start a Worker; returns the task view including `taskId`. A `dedupeKey` matching an active task reuses it. |
| `super_status` | `taskId` (task reference, required) | Read status, summary, error, Worker session and pending approval of one task. |
| `super_list` | `includeFinished`, `includeArchived`, `status`, `query`, `limit` | List this Router's tasks. Defaults to active tasks (`queued`/`running`/`waiting_input`), at most 20. |
| `super_send` | `taskId`, `message` (required), `mode` | Append an instruction to a running Worker. `mode` defaults to `next-step` (`agent.steer`, delivered at the next step boundary without interrupting the current step/tool batch); `next-turn` uses `agent.followup` and queues it after the current turn. |
| `super_cancel` | `taskId` | Cancel the task and stop its Worker; the task becomes `cancelled`. |
| `super_archive` | `taskId` | Archive without deleting; a running Worker is stopped, but the task record and Worker session are kept. |
| `super_restore` | `taskId`, `message` | Restore an archived or finished task. With a Worker session, the same session is resumed with its history, optionally with an instruction. A task archived before any Worker started is requeued and gets a new Worker. |
| `super_permission` | `taskId` or `approvalId`, `timeoutMs` | Present a pending Worker permission request to the user exactly as asked and wait for a one-shot decision. Default wait is 300000 ms; range 1000–600000 ms. |
| `router_info` | none | Read the current Router configuration (id, name, scope, instructions, defaults, directory, `allowDirectExecution`, `syncWorkerModelWhileRunning`). |
| `router_update` | `name`, `scope`, `instructions`, `notifyMode`, `notifyDebounceMs`, `allowDirectExecution`, `syncWorkerModelWhileRunning` | Update the current Router; `routerDir` never changes. |

`super_list`'s `status` is an exact match; `query` is a case-insensitive substring match against title and task id.

#### Task references

Every task tool accepts:

- an exact task id (`task_<uuid>`);
- a unique id prefix;
- a unique title fragment (case-insensitive; exact title match first, then id prefix, then title/id substring);
- aliases: `latest` / `last` / `newest`, plus Chinese `最新`, `最近`, `刚刚`;
- aliases: `running` / `active`, plus Chinese `在跑`, `正在运行`, `进行中`, `当前的`, `那个在跑的` (only when exactly one active task matches).

When several tasks match, the tool returns `TASK_AMBIGUOUS` with candidates. The Router should ask the user or use a more specific reference instead of guessing. `super_status` also searches archived tasks by default; other tools handle archived tasks as described by their error messages.

#### Notifications

- When a task reaches a terminal state, the plugin sends an internal notice to the owning Router via `agent.followup` (`source.kind = plugin:super-agent`, `form = notice`); notices are debounced and merged per Router.
- `notifyMode = all`: notify `done`, `failed`, `cancelled`; `attention-only`: notify non-`done` terminal states only; `silent`: no completion notice.
- A single task can opt out with `notify: false` on `super_dispatch`.
- Delivery records `notifiedAt` on the task; restoring a task clears it so the next completion can notify again.
- If the Router is offline, the plugin tries to resume its session to deliver the notice. If that is not possible, the notice stays pending and is retried when the Router becomes live again (created or resumed).
- Worker permission notices are **not** debounced; they wake the Router immediately.

#### Worker sessions

- A Worker session is titled `Worker: <task title>` (truncated to roughly 80 UTF-8 bytes) and pinned as a user rename so automatic titles do not replace it.
- When its task reaches a terminal state, the Worker session is archived and no longer appears as an unnamed row in the sidebar.
- `super_restore` unarchives the session first, then resumes the same Worker session with its history.
- On activation, the plugin fills in titles for existing Worker sessions and archives sessions of terminal tasks.

#### Direct execution mode

By default a Router only coordinates and cannot execute work itself. To let a Router handle small tasks directly, enable it in any of these places:

- the Web Router edit-page checkbox **Allow Router to execute tasks directly**;
- `/router update allowDirectExecution true`;
- the `router_update` tool with `allowDirectExecution: true`;
- `PATCH /api/super-agent/router` with `{ "routerId": "...", "allowDirectExecution": true }`.

When enabled, the tool restriction is lifted immediately and the Router can use execution tools such as `bash`, file read/write, search and Web like an ordinary session. Its prompt also switches to "you may execute directly, but prefer Workers for long-running or parallel work". Disabling it restores the allow-list. The setting takes effect on the next step.

### Permissions and security

#### Router tool allow-list

By default a Router may call only these tools (`ROUTER_ALLOWED_TOOLS` in `lib/router-policy.js`):

```text
super_dispatch  super_status  super_list  super_send  super_cancel
super_archive   super_restore super_permission
router_info     router_update
ask_user_question  todo_write
```

Enforcement has two layers:

1. `tools.restrict({ allow })` on the Router Agent's tool view hides execution tools from the model-visible schema.
2. A global `tools.guard()` rejects any non-allow-listed tool even when the call comes through PTC, nested dispatch, or a binding created after the Agent started. The denial message is Chinese and points to `super_dispatch`.

Both layers read the Router binding live, so a late binding from `/router new` on an existing session is protected immediately; unbinding or becoming a Worker drops the restriction. `allowDirectExecution: true` bypasses both layers.

#### Worker permission inheritance

A Worker is not a DSH subagent, so it does not inherit the Router's permission knobs automatically. At Worker start/resume, and when the Router's `sandbox/mode` or `approval/policy` events fire, the plugin writes the following onto the Worker session (`source: delegation`):

| Router effective sandbox mode | Worker sandbox mode | Worker approval policy |
|---|---|---|
| `danger-full-access` | `danger-full-access` | `never` (no prompts) |
| `read-only` | `read-only` | `ask` (user approval required) |
| `workspace-write` | `workspace-write` | `ask` (user approval required) |
| unknown/unreadable | unchanged | unchanged |

These are ordinary durable session events, so they persist for later turns and after resume. The user can still explicitly change a Worker's permission in the normal UI; the next sync re-applies the Router's current permission.

#### Worker permission approval flow

1. The plugin's global `approval/request` waterfall listener intercepts a Worker's request (only for Worker sessions owned by an active task; other sessions and subagents are delegated to DSH's ordinary approval routing).
2. The plugin holds the Worker request, records the tool name, `callId`, an arguments summary (up to 600 characters) and reason, and immediately notifies the owning Router. The task view also shows `pendingApproval`.
3. The Router calls `super_permission` with `taskId` or `approvalId`. The plugin opens a real approval request through the Router's normal DSH approval channel. The Web GUI or the IM channel bound to the Router shows an ordinary one-shot approval card (for example, Enterprise WeChat users reply `批准` / `拒绝`).
4. The user's decision is `allowed-once` or `rejected`, and the outcome is returned to the blocked Worker. The plugin never auto-approves and the Router model cannot answer on the user's behalf.

Details:

- Only one approval card is presented at a time per Router; concurrent `super_permission` calls queue behind each other.
- A pending Worker approval request is kept for at most 1 hour. It is withdrawn when the task ends, is cancelled or archived, the Worker signal aborts, the Router is removed, or the plugin unloads.
- A late or repeated answer grants nothing; approval applies to that single operation only.
- With no approval channel or no user decision, the Worker receives no grant. If the request is still pending it stays pending, and the Router may present it again later.
- If a task has several pending approvals, pass `approvalId`; passing only `taskId` returns an ambiguity error.

#### Other security boundaries

- **Ownership isolation**: task reads and mutations resolve the Router from the calling session and verify the task's `routerId`; cross-Router access returns `TASK_NOT_FOUND`.
- **Directory containment**: `subdir` cannot be absolute and must resolve inside the Router directory; otherwise task creation is refused.
- **Web routes**: `/api/super-agent/*` is registered in `ctx.connection.fetch`, so DSH enforces its owner-only browser authentication and trusted Host/Origin checks; the plugin defines no extra auth headers.
- **No credential storage**: the plugin does not read or write tokens, passwords or other credentials. Model and tool credentials used by DSH/Workers remain the responsibility of the corresponding DSH services.
- **No outbound network calls**: the Host side of the plugin uses only local DSH services and storage; it contains no HTTP requests of its own. Whether a Worker can reach the network depends on its tools.
- **Install trust**: installing from GitHub runs the package's code in the DSH Host. Install only trusted source and pin a commit. The package has no install scripts, but review it like any other plugin.
- **Data retention**: task briefs, result summaries and Router `instructions` are persisted in DSH storage and sessions. Do not put secrets or sensitive personal data in those fields.

### Web API

Protected routes used by the browser plugin (exact paths below `/api`, handled by `ctx.connection.fetch`):

| Method and path | Purpose |
|---|---|
| `GET /api/super-agent/routers` | List Routers, available workspaces and UI settings. |
| `POST /api/super-agent/router` | Create a Router: pass `workspaceId` or `cwd` to create a new session under a workspace, or `sessionId` to bind an existing session. |
| `PATCH /api/super-agent/router` | Update Router fields by `routerId`. |
| `DELETE /api/super-agent/router` | Delete a Router binding by `routerId`, preserving tasks, Worker sessions and the directory. |
| `GET /api/super-agent/session?sessionId=...` | Inspect a session before creating/binding: existence, cwd, preset, blankness and whether it is already a Router. |
| `GET /api/super-agent/sessions` | List bindable sessions with titles and Router markers. |
| `GET /api/super-agent/settings` | Read `sidebarEntry`. |
| `PATCH /api/super-agent/settings` | Update `sidebarEntry` (`auto` / `show` / `hide`). |

Errors use `{ "error": { "code": "...", "message": "..." } }` with `cache-control: no-store`.

### Limitations

- Local Workers only; remote Worker backends are not implemented.
- The plugin does not route inbound chat messages itself. To bind a chat/channel to a Router, use that channel's existing session-binding mechanism (for example `/session <sessionId>` in dsh-im), then talk to the Router session.
- The approval bridge covers only plugin-owned Workers (owned by a task record). Ordinary sessions and subagents keep DSH's ordinary approval routing. If a channel cannot display DSH approval cards for the Router session, the flow fails closed to "no decision" rather than auto-approving.
- There is no task deletion; archiving is the terminal/retired state and archived tasks stay restorable.
- v1 has no sandbox-level hard temp-dir isolation per Router; `tmp/` is provisioned by convention. `TMPDIR` / `TMP` / `TEMP` are not injected into model-facing shells.
- The Web management UI requires a Web profile and the `connection` service; reduced compositions still get Host tools but not the Settings page.
- Creating a new Router session requires `sessionController`; deployments without it return `SESSION_CONTROLLER_UNAVAILABLE`.

### Development and contributing

#### Repository layout

| Path | Purpose |
|---|---|
| `lib/index.js` | Host entry: registers tools, command, routes, approval bridge, Router prompt and startup reconciliation. |
| `lib/coordinator.js` | Core coordinator: Router/task records, Worker creation/resume, lifecycle, notices, approval state. |
| `lib/tools.js` | `super_*` and `router_*` tool definitions and argument handling. |
| `lib/management.js` | Shared Router create/bind/update/delete logic used by `/router` and Web routes. |
| `lib/routes.js` | Protected `/api/super-agent/*` Web routes. |
| `lib/router-policy.js` | Router tool allow-list and global guard. |
| `lib/permissions.js` | Worker permission inheritance. |
| `lib/dirs.js` | Router/Worker directory resolution and containment checks. |
| `lib/store.js` | Zod schemas for storage domain `super_agent`. |
| `lib/worker-sessions.js` | Worker session titles, archive and unarchive. |
| `lib/activate.js` | Makes a blank Router session visible with an empty turn. |
| `lib/turn.js` | Step-boundary and turn-boundary delivery for `super_send`. |
| `lib/types.js` | Status constants, Router id validation, summary extraction and small helpers. |
| `client.js` | Web client: Settings page, session menu, sidebar page, approval/task views, Chinese/English strings. |
| `cordis.patch.yml` | Declares the Host row and the two agent presets. |
| `locale/en.json`, `locale/zh.json` | Plugin metadata title and description. |
| `test/` | Unit and integration tests using Node's built-in test runner. |
| `DESIGN.md` | Design notes and data model. |

#### Run the tests

```sh
npm test
# or
node --test test/*.test.mjs
```

Tests require Node.js >=24 and resolvable DSH peer dependencies (the same DSH version as the runtime). The repository does not commit `node_modules`. Coverage includes task tools, Router management, routes, permission policy, the approval bridge, Worker sessions, reload recovery and UI registration.

#### Contributing

1. Fork the repository and branch from `main`.
2. Make the change. If behavior changes, update `README.md`, `DESIGN.md` and the relevant tests.
3. Keep user-visible strings in sync between Chinese and English (`zh` / `en` dictionaries in `client.js` and `locale/*.json`).
4. Run `npm test` and make sure everything passes.
5. Open a Pull Request describing the motivation, behavior change and test results.

Prefer clear English imperative commit messages (for example `fix: avoid duplicate notices for restored tasks`). Contributions are accepted under the MIT license.

### License

MIT. See [LICENSE](./LICENSE) for the full text.
