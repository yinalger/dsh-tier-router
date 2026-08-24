# dsh-tier-router — 分层模型路由 for DeepSeek Harness

[![version](https://img.shields.io/badge/version-0.5.1-blue.svg)](CHANGELOG.md)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![dsh-plugin](https://img.shields.io/badge/dsh-plugin-ready-4B32C3)](https://github.com/topics/dsh-plugin)

按任务难度分层路由模型：**强档（默认 deepseek-v4-pro）负责规划、架构和评审**，
**弱档（默认 deepseek-v4-flash）负责日常实现**。插件同时提供每档回退链、按任务强度
选择思考等级、确定性安全守卫、按 provider 的峰谷调度和有界角色化编排。路由方式参考
Claude Code 的 advisor 与计划/执行工作流，并通过 DeepSeek Harness 的 agent、command、
tool、settings 和生命周期 API 实现。

[English](README.md) · 中文

## 工作原理

```mermaid
flowchart LR
    subgraph main["主会话（header 驱动）"]
      U["用户消息"] --> IN["agent/inbox/inserted"]
      IN -->|"auto 模式"| HW["写入 session request/header"]
      PM["plan/mode 翻转"] --> HW
      HW --> API["api-proxy 选择层"]
      API --> STEP["每步模型 = header 档位"]
    end
    subgraph child["子代理（首步前预留路由）"]
      W["tier_worker"] -->|"agentOptions + tier descriptor"| C["一次性 child"]
      D["tier_delegate"] -->|"稳定 child ID + route policy"| CC["continuable child"]
      C --> STEP2["子代理模型步骤"]
      CC --> STEP2
    end
    G["tools/pre-execute 守卫"] -.->|"弱档 + 高危模式"| DENY["deny + 升级提示"]
    E["agent/error 连续失败"] -.->|"阈值内"| ESC["临时强档（TTL）"]
```

```mermaid
sequenceDiagram
    participant U as 用户
    participant S as 会话（主代理）
    participant A as 强档 v4-pro
    participant C as 弱档 v4-flash
    U->>S: /tier plan（进入计划模式）
    S->>S: 写 header → strong
    S->>A: 规划 / 架构 / 设计方案
    U->>S: 批准计划，退出计划模式
    S->>S: 写 header → cheap
    S->>C: 日常编码实现
    S->>A: tier_advisor（困难决策）/ tier_review（收尾评审）
    Note over S,C: 高危操作（rm -rf / 凭据文件）被守卫拦截，要求先切强档
```

## 功能

- **自动分层路由（auto 模式，opusplan 式）**：进入计划模式时步骤跑强档，执行步骤跑弱档。
  在 agent loop 构建首个或恢复后的请求前，路由器会同步 agent 的模型 options 与持久化
  `request/header`；后续切换会保留 `maxTokens` 等无关请求配置。
- **按会话隔离（per-session）**：`/tier strong|cheap|auto|delegated|off` 只影响当前会话，
  **进程内其他会话保持自己的档位**（全局默认 `auto`）。`delegated` 模式下主会话保持模型
  选择器的选项，只有子代理使用分层路由；`/tier auto` 仍是显式的本会话覆盖。不想被管理的
  会话发一次 `/tier off` 即可退出。
- **按需咨询（advisor 式）**：`/advisor <问题>` 命令 + `tier_advisor` 工具，把一个问题
  加已有证据交给强档模型，返回建议 / 证据 / 风险 / 验收条件；实现仍由当前档执行。
- **评审阶段**：`tier_review` 工具 + `/tier review <焦点>`，强档模型对变更与验证结果
  给出 `APPROVE / NEEDS-CHANGES / BLOCKED` 及分级问题清单。
- **失败自动升级**：同一会话在窗口内连续出错（默认 60s 内 2 次）自动临时切到强档
  （默认 180s），TTL 过期自动回落；`off` 会话不参与。
- **每档回退链**：每个 tier 都有有序回退链。主模型不可用（未知模型、配额、限流、
  凭据缺失/失效、server/transport 错误或任意 >= 500）时，路由器在受支持的
  request-error 边界切换到下一项并重试同一步。移除全部条目即可关闭回退。回退状态按
  agent 与 tier 分开记录，TTL（默认 5 分钟，`state.fallbackTtlMs`）后回到主模型，
  且计划模式切换不会把弱档回退链误解释为强档回退链。
- **可配置双档（持久化）**：`/tier set <strong|cheap> <provider> <model> [effort]` 或
  `tier_configure` 工具可修改任意已注册 provider / model、让强档跟随会话模型选择，并配置
  有序回退链。配置持久化于 `tier-router` settings 命名空间，传 `sessionOnly: true` 可只改内存。
- **WebUI 设置页**：Tier routing 页面可配置 provider、模型、思考强度、跟随会话、回退链、
  路由模式、子代理策略和 DeepSeek 高峰调度；可用时使用实时模型目录，目录不可用时保留自定义路由。
- **按 Provider 的峰谷调度**：可选地在模型请求前等待高峰结束。默认 provider 列表为
  `deepseek-official`，也可在 WebUI 中加入跟随同一价格的中转站精确 ID。每一步按实际 provider 判断，
  因此 fallback 到不匹配的 provider 后不会暂停。默认只作用于 Tier 接管的会话，也可改为所有匹配
  provider 的 Tier 会话。`/tier peak inherit|on|off` 通过 session event log 持久化当前对话覆盖。
- **高危升级门（确定性守卫）**：当执行档为弱档时，`tools/pre-execute` 拦截高危工具调用，
  要求先切到强档再执行，不依赖模型自觉。守卫规则（纯逻辑 `lib/pure.js`，单元测试覆盖）：
  - `rm -rf` 全拼写：合并参数（`-rf`）、拆分参数（`-r -f`）、大小写（`-R`）、长参数
    （`--recursive --force`）、前缀命令（`sudo rm -rf`、`busybox rm`）；
  - 破坏性命令：`mkfs`、`dd if=`、`sudo`、`shutdown/reboot/halt`、`git push --force/-f`、
    `git clean -f*`、`find ... -delete` / `find ... -exec rm`、`python -c` 里的
    `shutil.rmtree` / `os.remove`、`curl|sh`、`wget|sh`、`chmod` 到 `.ssh`、`chown`；
  - 敏感路径：`.env`（`.env.example/.template` 白名单例外）、`credentials`/`secrets`
    常见扩展名、`.ssh/`、`id_rsa` 等私钥（大小写不敏感）、`.pem`、`.key`；
  - 散文不误伤：`echo rm -rf`、`grep sudo` 之类不触发（锚定命令位置）。
- **subagent 分层**：`tier_worker` 按档派发子代理（`agentOptions` 注入模型），支持
  `outputSchema`（结构化结果）、`toolFilter`（限制子代理工具）、`maxDepth`（深度上限）、
  `persona`（子代理人格）、`background`（jobs 后台执行）。
- **角色化并行委派**：`tier_delegate` 以 `explorer`、`implementer`、`analyst`、`verifier`
  运行彼此独立、可继续的 child，并显式声明模型档位、作用域、验收条件、并发预算和生命周期控制。
  参考来源、角色边界、任务契约与确定性安全模型见[编排设计](#编排设计)。
- **难度升级规则注入**：向系统提示词注入升级门（歧义未消、架构 / 安全 / 数据完整性、
  两次失败、收尾高风险等条件），模型在决策点调用 `tier_advisor` / `tier_review`。

## 编排设计

`tier_delegate` 采用 manager-style 编排：父代理拆分任务，把彼此独立且有边界的任务包交给
专用 child，并负责汇总证据和最终决策。child 不继续委派，也不会以对等代理方式共同协商计划。

### 参考设计

本设计吸收以下代理系统的通用原则，但不复制其运行时模型：

| 参考 | 采用的思路 | 本项目的适配 |
| --- | --- | --- |
| [OpenAI Agents orchestration](https://developers.openai.com/api/docs/guides/agents/orchestration) | manager 统筹 worker、显式 handoff | 父代理始终保留所有权；child 返回证据，而不是接管对话 |
| [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) | 聚焦的角色指令和受限工具集 | tool filter 之外还有确定性 pre-execute 守卫，不只依赖提示词服从 |
| [CrewAI effective agents](https://docs.crewai.com/en/guides/agents/crafting-effective-agents) | 区分角色、目标、工作方法和预期输出 | 每个角色固定工作步骤、停止条件和证据化输出契约 |

### 设计原则

1. **只委派独立工作。** 在支持 DAG 调度前拒绝任务依赖；请求批次和已有活动批次中重叠的写入范围都会被拒绝。
2. **使用足够且成本最低的档位。** 事实探索和有界实现默认 `cheap`；复杂分析和独立验证默认 `strong`。
3. **显式声明权限。** 每个任务包声明目标、角色、可选 `readScope`、implementer `writeScope`、验收条件、token 预算和超时。
4. **实现与验证分离。** verifier 把上游摘要视为待验证声明，独立检查受影响范围和已有验证证据。
5. **在提示词之外执行策略。** 角色工具 allowlist、本地路径 scope、writer 冲突准入、冷恢复拒绝和生命周期所有权都是确定性运行时检查。
6. **父代理对结果负责。** child 报告只是父代理的证据，不代表自动合并、自动批准或最终用户结论。

### 角色矩阵

| 角色 | 默认档位 | 主要职责 | 文件权限 | 必须返回 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| `explorer` | `cheap` | 映射文件、入口、调用方、状态变化、测试和配置事实 | 只读；声明时受本地 `readScope` 限制 | 事实、`path:line` 证据、受影响组件、未知项和后续建议 | 父代理决策前需要建立代码事实地图 |
| `implementer` | `cheap` | 按项目既有模式完成一个有界变更 | 仅在 `writeScope` 内 `write`/`edit`；可读 `readScope + writeScope` | 变更文件、行为变化、实际验证、失败检查、剩余工作和回滚风险 | 变更可独立完成且写入范围不重叠 |
| `analyst` | `strong` | 解释根因，或评估设计方案与取舍 | 只读；声明时受本地 `readScope` 限制 | 假设、支持/反对证据、替代方案、建议和未解决风险 | 问题需要推理，而不只是查找文件 |
| `verifier` | `strong` | 独立判断声明和验收条件是否有证据支持 | 只读；不能执行 shell；检查代码与已有验证证据 | `pass`、`pass-with-risk`、`fail` 或 `blocked`，以及发现和必修项 | 实现声明需要独立的收尾检查 |

### 任务契约与安全边界

任务包示例：

```json
{
  "id": "verify-auth",
  "role": "verifier",
  "task": "检查认证回归修复",
  "readScope": ["lib/auth/**", "tests/auth/**"],
  "acceptance": ["确认失败路径已有覆盖", "列出未验证声明"],
  "maxTokens": 16000,
  "timeoutMs": 900000
}
```

- 省略 `readScope` 时为兼容性保留全工作区本地读取；`readScope: []` 禁止本地读取。
- implementer 的有效读取范围包含 `writeScope`；只有 implementer 拥有 `write` 和 `edit`。
- 本地 `read`、`grep`、`glob` 和图片路径都会检查 scope；拒绝父目录穿透、符号链接和 Windows junction 穿透。
- HTTP(S) 图片和持久化上传图片引用属于本地 `readScope` 之外的外部输入；`file:` URL 和畸形附件字符串仍按本地输入处理。
- 角色 child 不能使用 shell、未知工具、`tier_route` 或 `tier_escalate_effort`；verifier 只能检查已有命令/测试证据，不能声称自己运行过。
- 缺失、损坏或无法恢复的 child descriptor 会 fail-closed，父代理必须用有效角色和 scope 重新派发。
- `tier_batch_status` 查看生命周期和 fallback；`tier_batch_cancel` 只能取消调用父代理自己拥有的任务。

### 功能范围

**当前可用**

- 角色/任务契约、四个内建角色、continuable child、有界并行准入和稳定 child ID。
- writer 冲突检查、batch 生命周期、状态/取消工具、并发/token/超时预算和 fallback 诊断。
- 确定性路径/工具守卫、child 冷恢复 fail-closed 和 provider 感知调度。

**当前未包含**

- 自动任务依赖图、跨进程 batch 恢复、child 横向通信和版本化 artifact 交换。
- Git worktree/集成自动化、Council 评议、自定义角色、自动角色/tier 选择和历史成本/成功率估算。

## 峰谷调度

峰谷调度在每个模型 step 之前重新判断，而不是永久绑定到某个对话。因此 fallback 切换实际
provider 后，当前对话可以自动进入或退出峰谷等待。

### 判定顺序

1. 全局峰谷调度必须已启用，并且当前时间处于已配置的高峰窗口。
2. 当前 step 的实际 provider 必须精确命中 `peakScheduleProviders`。
3. `/tier peak off` 对当前对话禁用等待；`/tier peak on` 对 provider 合格的当前对话启用等待。
4. 使用 `inherit` 时，`peakScheduleScope=routed` 要求会话已由 Tier Router 接管；`providers` 接受所有 provider 匹配的 Tier 会话。

会话覆盖保存为 `tier/peak-schedule` event，恢复对话后仍然有效。处于闲时窗口时，所有会话
都会直接继续。

### 会话矩阵

下表假设 `deepseek-official` 已加入 `peakScheduleProviders`，并且除明确设置会话覆盖的行外，
使用默认 `routed` 范围。

| 会话类型 | 实际 provider | 是否等待 |
| --- | --- | --- |
| `tier auto/strong/cheap` | `deepseek-official` | 是 |
| `tier auto/strong/cheap` | 其他 provider | 否 |
| `tier off` | `deepseek-official` | 否 |
| delegated main | `deepseek-official` | 否 |
| `tier_worker` / delegate child | `deepseek-official` | 是 |
| 手动选择 DeepSeek、未被 Tier Router 接管 | `deepseek-official` | 否 |
| 任意会话执行 `/tier peak on` | `deepseek-official` | 是 |
| 任意会话执行 `/tier peak off` | 任意 provider | 否 |

### 配置方式

- WebUI 配置全局开关、`routed | providers` 范围、精确 provider ID、行为、时区和高峰窗口。
- provider ID 使用精确匹配；只有遵循相同价格时段的中转站才应加入列表。
- `/tier peak status` 查看当前对话的覆盖模式和适用状态。
- `/tier peak inherit|on|off` 只修改当前对话。

## 安装

> **作用域说明**：`dsh-tier-router` 的路由能力仍属于 **agent 层**：工具、斜杠命令、
> 提示词段落和监听器只在会话选择 `tiered` 时挂载。profile bundle 的 host 侧现在只
> 负责一件事：DSH 启动时把包内 `tiered` preset 同步到发现根目录。

```sh
# 1. 安装到 profile。下次启动 DSH 时，host bundle 会把包内 tiered preset
#    自动同步到 ~/.dsh/.agent-presets。
dsh plugin --profile web add dsh-tier-router

# 本地开发同样使用该安装路径：
dsh plugin --profile web add .

# 2. 重启 DSH，在新会话的预设选择器中选择 “tiered”
#    （或在 agent-presets 中设为默认）。不需要手动拷贝 preset。
```

卸载：执行 `dsh plugin --profile web remove dsh-tier-router`；下次启动 DSH 后不再更新
`tiered` preset。仅在不再需要时，单独删除 `~/.dsh/.agent-presets/tiered`。

安装已实测：包能从 profile store 正确解析；仓库自带的 `agent-presets/tiered`
preset（standard 副本 + `- id: tier-routing / name: dsh-tier-router` 行）通过
`agentPresets.standingKeyFor` 挂载校验；模块加载冒烟通过；`npm pack` 内容干净
（lib + patch + preset + README/LICENSE）。

### 安装后验收清单

1. **重启 DSH**：先杀掉 LISTEN 在 web 端口的进程（`lsof -tiTCP:<端口> -sTCP:LISTEN | xargs kill -9`），再启动。
2. **新开一个会话**——已存在的会话保留创建时的 preset（设计如此）。
3. 运行 `/tier status`，必须看到：
   - `config persisted: yes (tier-router settings namespace)`
   - 两个 tier 各自的 provider/model/effort
   - `diag:` 行为非空的实时计数器
4. 该会话里必须能调用 `tier_status` / `tier_route` / `tier_configure` /
   `tier_advisor` / `tier_review` / `tier_worker` / `tier_delegate` /
   `tier_batch_status` / `tier_batch_cancel` 等工具。
5. 廉价档执行期间，高危命令（如 `rm -rf`、`sudo …`）必须被守卫拒绝并给出升级提示。
6. `/tier set strong <provider> <model> [effort]` 必须回复 `Saved to
   tier-router settings.` 且重启后仍然生效。

如果 `/tier status` 不可用：说明该会话的 preset 里缺 `tier-routing` 行（见"安装"），
或该会话创建于切换默认 preset 之前。

## 使用

### 斜杠命令（在输入框直接输入，只作用于当前会话）

```
/advisor <决策问题>                          # 强档模型一次咨询
/tier status                                # 查看路由状态、升级状态与诊断计数器
/tier strong | cheap                        # 本会话强制走某档（可选持久化为会话默认）
/tier auto                                  # 本会话恢复自动（计划模式→强档，执行→弱档）
/tier delegated                             # 主会话保持模型选择器，仅对子代理分层
/tier off                                   # 本会话关闭路由并恢复默认模型（不影响其他会话）
/tier plan                                  # auto + 进入计划模式，并立即应用强档 header
/tier models                                # 列出已注册 provider 与其模型
/tier set <strong|cheap> <provider> <model> [effort]
/tier subagent <inherit|cheap|strong>       # 子代理全局档位策略
/tier peak <status|inherit|on|off>             # 查看或覆盖本会话峰谷调度
/tier review <评审焦点>                       # 强档模型评审
```

示例输出（`/tier status`）：

```
Tiered model routing
  mode: global=auto, this session=auto (per-session via /tier strong|cheap|auto|delegated|off; escalate: 2 errors / 60s window -> 180s strong)
  strong: deepseek-official/deepseek-v4-pro (max)
  cheap:  deepseek-official/deepseek-v4-flash (medium)
  subagents: inherit
  diag: requestSteps=42 guardChecks=31 guardDenies=3 headerWrites=4 errorsSeen=0 escalations=0
  session default: deepseek-official/deepseek-v4-pro (max)
  providers: deepseek-official, opencode-go, minimax
```

### 模型工具（由模型在需要时调用）

| 工具 | 用途 |
| --- | --- |
| `tier_advisor` | 强档咨询：一个问题 + 证据 → 建议 / 风险 / 验收条件 |
| `tier_review` | 强档评审：变更集 + 验证结果 → 判定与分级问题 |
| `tier_route` | 设置**本会话**档位（strong/cheap/auto/delegated/off，可选持久化） |
| `tier_configure` | 重配任意档位的 provider/model/effort 与 subagent 策略 |
| `tier_worker` | 按档派发一次性子代理执行有界任务包；支持 outputSchema / toolFilter / maxDepth / persona |
| `tier_delegate` | 创建角色化、可继续子代理的受跟踪批次；应用准入、token 与超时预算 |
| `tier_batch_status` | 查看调用方拥有的 batch/node 生命周期、路由、时间、摘要、错误和 fallback 次数 |
| `tier_batch_cancel` | 取消排队节点，或异步中断调用方拥有的运行中 child |
| `tier_status` | 只读诊断：全局与本会话档位、升级状态、监听器计数器、生效档位 |

## 配置

运行时配置（无需重启）：

```sh
/tier set strong deepseek-official deepseek-v4-pro max
/tier set cheap deepseek-official deepseek-v4-flash medium
```

`/tier set` 与 `tier_configure` 会把双档配置持久化到 `tier-router` settings 命名空间
（重启不丢；`sessionOnly: true` 可只改内存）。`tier_route strong|cheap|delegated` 只影响当前会话
且默认不持久化，传 `persist: true` 才写入会话默认模型（`agent-default-model`）。
失败自动升级参数（阈值 / 窗口 / 时长）当前为内建常量，后续版本可配置化。

## 测试

```sh
npm test        # node:test — 122 个用例：路由、子代理安全、守卫、回退、高峰调度、编排、打包与 runtime smoke 覆盖
npm run check   # 语法检查入口及所有 lib runtime/adapter 模块
```

会话内严格多轮实测（动态插件形态）记录：

| 项目 | 结果 |
| --- | --- |
| 主会话每步路由（持久日志证据） | ✅ `request/header` 事件显示从 pro 切到 flash |
| 守卫矩阵（auto/strong/off） | ✅ auto 拒 / strong 放行 / off 放行并恢复默认档 / 恢复 auto 拒 |
| 守卫加固（拆分参数、前缀 rm、散文、.env 白名单、大小写） | ✅ 7/7 实测通过 |
| 工具正向 | ✅ advisor/review 真调强档；route 四种模式；configure 改档；worker 在 spawn 与 fork 两个 provider 上完成 |
| worker 新参数 | ✅ outputSchema 结构化结果、toolFilter 限制工具、maxDepth 拒绝超限、非法 filter 干净报错 |
| 工具反向用例 | ✅ 非法 provider 拒绝、非法 subagent provider 报错 |
| subagent 分层 | ✅ 弱档跑 flash、强档跑 pro（子代理日志与返回值证实） |
| 失败升级事件路径 | ✅ `agent/error` 真实触发、计数器自增、off 模式正确跳过 |
| 生命周期 | ✅ stop 后守卫与工具消失；重新 run 全部恢复且守卫生效 |
| 持久化 | ✅ `agent-default-model` 写入成功 |
| 跨回合监听器存活 | ✅ 诊断计数器跨回合持续自增 |

## FAQ

**Q: 为什么我另一个会话的模型被自动切换了？**
早期版本是进程级全局模式。v0.3.0 起 `/tier` 命令只作用于**当前会话**，
其他会话默认 `auto` 且互不影响；不想被管理的会话输入 `/tier off` 即可退出。

**Q: 切换档位后没有立刻生效？**
档位切换在步骤构建前写入会话 header，从**下一步**开始生效（一步延迟）。

**Q: 想用订阅渠道的模型（如 OpenCode Go / MiniMax）？**
先 `/tier models` 确认 provider 已注册、模型已配置，再
`/tier set cheap opencode-go deepseek-v4-flash`。pi-ai 类 provider 必须在
settings.yaml 中声明 `baseURL`/`api`/`models`，否则任何模型 id 都会被拒绝。

**Q: 高危操作被拦了怎么办？**
守卫的提示会告诉你：先 `tier_route` 切到 `strong`（或 `/tier strong`）再重试——
拦截本身就是为了避免弱档模型直接执行破坏性操作。

**Q: 装完 bundle 后 `/tier` 不出现？**
本插件是 agent 层插件：必须是你所用会话的 agent preset 里的一行（见"安装"）。
只作为 host bundle 行安装不会激活任何东西——agent 层服务（tools/commands/
systemPrompt）在 host 根作用域不可达，因此本包**故意不带 host 插入行**。加入
preset 行后重启 `dsh web` 并新开会话，用 `/tier status` 验证。（动态插件形态是
进程内临时实例，重启即消失。）

## 已知限制

- 档位切换从下一步生效（header 在步骤构建前写入）。
- 子代理全局档位策略（`/tier subagent`）是进程级的；worker 的单次派发档位始终优先。
- 失败自动升级的完整"失败→自愈"现场序列在会话内已验证事件路径与单元逻辑，端到端
  现场触发建议按 FAQ 操作验证。

## 许可

MIT