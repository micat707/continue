---
title: 子代理与 Kiro 对齐设计
aliases:
  - 子代理对齐 Kiro
  - invoke_sub_agent 对齐设计
  - Subagent 对齐设计
  - 子代理流式与回传协议
tags:
  - vscode
  - kiro
  - continue
  - deepagents
  - subagent
  - 子代理
  - spec-workflow
  - 逆向对照
created: 2027-01-01
related:
  - "[[00-总览-MOC]]"
  - "[[13-工具卡片路由与状态模型对比]]"
  - "[[14-会话与文件变更存储对齐Kiro的优化方案]]"
  - "[[12-Kiro的ACP工具与扩展方法清单]]"
---

# 子代理与 Kiro 对齐设计

> [!abstract] 一句话
> 把 `invoke_sub_agent` 从「一个普通的嵌套任务工具」做成 **Kiro 同构的子代理体系**：6 个 Kiro presets（含 specOnly）+ 三条上下文注入通道（steering / fileTree / contextFiles+specTask）+ `subagent_response` 回传契约（含 handoff files）+ 分阶段 `preset` 替换系统提示词 + 子代理工具卡 **实时流式嵌套** 渲染（`agentSubtaskId` 分组、HITL/提问卡嵌进父卡、完成态保持展开）。Kiro 专属能力（introspect / prework / 阶段按钮 / specTask 平台解析）做**等价降级**而非假装支持。

> [!info] 数据来源
>
> - Kiro 正式版 bundle：`D:\soft\Kiro\resources\app\extensions\kiro.kiro-agent\dist\extension.js`（`invoke_sub_agent` 描述、presets 常量、`fTt` 上下文组装、`Xh` 阶段模板、`N$u`/`P$u`/`O$u` orchestrator 提示词）
> - Kiro GUI：`packages\kiro-ui-agent-chat\dist\assets\mermaid-*.js`（`SubtaskToolCall` / `Z0e` / `groupEntriesBySubtask`）
> - 我们落地代码：`continue/extensions/vscode/src/deepagents/` + `deepagentsjs/libs/deepagents/src/middleware/subagents.ts` + `continue/gui/src/pages/gui/ToolCallDiv/`
> - CDP 实测：`_subtask_check.js` / `_cards_dump.js` / `_cards_ours_check.js`（样式基准对齐）

---

## 1. 总览：三段式结构

```mermaid
flowchart TB
    subgraph Parent["父代理（主模型）"]
        T["invoke_sub_agent<br/>name / prompt / preset / contextFiles / specTask"]
    end

    subgraph Host["扩展宿主（DeepAgentLLM + 中间件）"]
        M1["contextFileResolver / specTaskResolver"]
        M2["steeringProvider + fileTreeProvider"]
        M3["SubagentResponseMiddleware<br/>subagent_response + &lt;response_requirement&gt;"]
        M4["SubagentPresetMiddleware<br/>preset → 系统提示词替换"]
    end

    subgraph Child["子代理（isolated 状态）"]
        C1["工具池（defaultTools，无主代理对话历史）"]
        C2["subagent_response(response, files)"]
    end

    T --> M1 --> M2 --> M4 --> Child
    C2 -->|"response + handoff files 内联"| Parent

    subgraph GUI["GUI 流式渲染"]
        G1["父卡 _meta.kiro.kind = agent-subtask<br/>SubtaskToolCall"]
        G2["子卡 _meta.kiro.agentSubtaskId = 父卡 id<br/>递归分组"]
        G3["pendingApproval / user_input 卡<br/>带 tag 嵌入父卡内"]
        G1 --> G2
        G1 --> G3
    end
```

对应 Kiro 的实现层次：

| 层           | Kiro                                                                                   | 我们                                                                                           |
| ------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 工具定义     | `invoke_sub_agent`（`name / prompt / explanation / preset / contextFiles / specTask`） | `deepagents` 生成的 task tool，描述模板逐字对齐 `getTaskToolDescription`，输入 schema 同名同义 |
| 子代理清单   | 5 个常规 preset + `specOnly` 的 spec 子代理 + 三阶段工作流子代理                       | `KIRO_SUBAGENTS`（`kiroSubagents.ts`）                                                         |
| 上下文注入   | `fTt`：`steering` + `fileTree` + `contextFiles` + `specTask`                           | `steeringProvider` / `fileTreeProvider` / `contextFileResolver` / `specTaskResolver`           |
| 回传         | `subagent_response` + `<response_requirement>`，handoff files 展开进父工具结果         | `SubagentResponseMiddleware` + `extractSubagentResponseProtocol` + `buildHandoffFilesSection`  |
| 阶段化提示词 | agent `presets` map + `(a && e.presets?.[a]) ?? e.prompt`                              | `SubAgent.presets` + `SubagentPresetMiddleware`（`presetSystemPrompt` state 通道）             |
| 运行与流式   | 子会话独立运行，嵌套事件带 origin                                                      | `runSubagentProducer` 并发流式 + `agentSubtaskId` 打标                                         |

---

## 2. 子代理清单（`KIRO_SUBAGENTS`）

`description` 全部逐字取自 Kiro 正式版 `invoke_sub_agent` 工具描述（`kiro_tools.txt`），`systemPrompt` 用我们实际暴露的工具写等价提示词。

| name                                  | 定位                                 | mode     | specOnly | 备注                                                                        |
| ------------------------------------- | ------------------------------------ | -------- | -------- | --------------------------------------------------------------------------- |
| `context-gatherer`                    | 只读代码调查                         | isolated | 否       | 严禁写文件；返回带 `file:line` 的分析                                       |
| `custom-agent-creator`                | 生成自定义 agent 配置                | isolated | 否       | 写配置文档，不跑任意命令                                                    |
| `general-task-execution`              | 通用全工具执行                       | isolated | 否       | Kiro 的 general-purpose 等价物                                              |
| `introspect`                          | Kiro 产品问答                        | isolated | 否       | 用 `web_fetch`/`web_search` 查官方文档；非 Kiro 问题拒答                    |
| `semantic_reviewer`                   | 行为/叙述式代码审查                  | isolated | 否       | 产出 review 文档 + APPROVE / REQUEST_CHANGES 结论                           |
| `spec-task-execution`                 | spec 任务执行（可写代码/跑测试）     | isolated | **是**   | 禁 `taskUpdate`；读 requirements/design/tasks(.config)；报 `file:line` 结果 |
| `feature-requirements-first-workflow` | Requirements → Design → Tasks 三阶段 | isolated | 否       | `presets = { requirements, design, tasks }`；无 preset 时按提示词推断阶段   |

要点：

- `specOnly` 的 `spec-task-execution` **不出现在普通 `Available agents` 描述里**（`buildTaskToolDescription` 过滤 `specOnly`），只在 execution/orchestrator 阶段被 `SPEC_ORCHESTRATOR_PROMPT` 显式点名使用。
- 所有子代理 `mode: "isolated"`：只有自己的 `[HumanMessage(effectivePrompt)]`，不继承父对话历史；`general-purpose`（deepagents 内置）不在此列（`generalPurposeAgent` 关闭，描述表由 `KIRO_SUBAGENTS` 决定）。
- 三阶段子代理的 `presets` 来自 `kiroWorkflowPresets.ts`：按 Kiro 的 `Xh` 模板拼装（`ADDITIONAL_INSTRUCTIONS` + `WF_GOAL` + `<workflow-definition>` 阶段块 + `DOC_WRITE_RULES` + `USER_INPUT_GUIDANCE` + `EXECUTION_INSTRUCTIONS`），阶段内容移植自 Kiro 叶子常量（`Rju/wQe/tTt/EFr/T8`、`Oju/Pju/vDi/oTT/wDi`、`yju/hju/wju/gju/Eju/vju`、`x8`、`CDi`、`z$`）。

---

## 3. 上下文注入通道（对应 Kiro `fTt`）

注入顺序（从外到内约束子代理）：

```
[fileTree 快照]                 ← 最长 16000 字符，超长截断
  └─ <included_steering>        ← 最多 10 篇、每篇 ≤ 8000 字符
       └─ <specTask taskId=..>  ← spec 任务上下文（tasks.md 解析）
            └─ <contextFile path=..>  ← contextFiles 逐文件切片
                 └─ 委派 prompt（prompt 参数）
```

| 通道                  | 提供者                                        | 解析来源                                                                     | 降级策略                                                                                 |
| --------------------- | --------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `steeringProvider`    | `createSteeringProvider`（`DeepAgentLLM.ts`） | `~/.king/steering/*.md`（全局）+ 各 workspace mount 的 `.king/steering/*.md` | 目录缺失直接跳过；异常吞掉不阻塞委派                                                     |
| `fileTreeProvider`    | `getSessionFileTree(mounts[0].realPath)`      | 主挂载的会话文件树快照（Kiro `pTt` 等价）                                    | 无 mount 返回空串；异常吞掉                                                              |
| `contextFileResolver` | `createKiroContextFileResolver`               | `kiroPathToReal` → 读文件 → 按 `startLine/endLine`（1-based 闭区间）切片     | 无 resolver / 读失败 → `<contextFile path="..">[error: ...]</contextFile>`，不假装读到了 |
| `specTaskResolver`    | `createSpecTaskResolver`（`specTools.ts`）    | 解析 tasks.md 里 `taskId` 对应任务与依赖                                     | 找不到任务 **抛错**（`Task "..." not found`），与 Kiro 的 `specTask` 校验语义一致        |

> [!warning] 虚拟路径解析（`kiroPathToReal`）
> 工具侧（`fs_write` 等）使用虚拟挂载路径 `/.king/...`；`contextFiles` / `specTask` / `create_artifact.sourcePath` 也常是虚拟路径。`kiroPathToReal` **必须先按 workspace mounts 解析 `/` 开头虚拟路径，再判断 `path.isAbsolute`**——Windows 上 `path.isAbsolute("/foo")` 为 true，曾把 `/.king/specs/.../design.md` 解析成 `D:\.king\specs\...`，导致 `create_artifact` 报 `ENOENT` 并杀掉整个回合。UNC `//server/share` 与盘符 `C:/...` 仍按真实路径处理。

---

## 4. 回传协议：`subagent_response` + handoff files

Kiro 约定：子代理必须调用 `subagent_response` 作为最终动作，否则父代理看不到结果。我们以中间件形式落地在 `deepagents` 库（`middleware/subagents.ts`）：

- **工具与强制尾注**：每个声明式子代理的 tool pool 追加 `subagent_response({ response, files })`；系统提示词追加 `<response_requirement>` 块（文案沿用 Kiro：「You MUST use the subagent_response tool to communicate your final result back to the parent agent」）。
- **结果提取**：`extractSubagentResponseProtocol` 倒序扫描子代理最终消息，取最后一个 `subagent_response` 调用的参数；存在则**优先作为父工具结果**（`response` 文本），否则回退到「最后一条非空 AIMessage 文本」（旧子代理/不守协议的模型不破）。
- **handoff files**：`files` 里每个 `path`（可带 1-based 行区间）由父侧 `buildHandoffFilesSection` 通过 `contextFileResolver` 读回并内联为 `<file path="...">内容</file>`，拼在响应之后；**父编排者直接看到文件内容而不是路径**（Kiro `readHandoffFiles` + `withAdditionalToolUses` 的等价物）。安全上限：最多 8 个文件、每文件 300 行 / 20000 字符、超出的文件尾注 `dropped N more`。
- `preset` 运行同样保留回传契约：`SubagentPresetMiddleware` 替换系统提示词时**重新追加** `<response_requirement>`（`appendSubagentResponseRequirement`），避免阶段提示词把协议覆盖掉。

---

## 5. preset 语义：一次调用的提示词替换

对齐 Kiro `fTt` 的 `(a && e.presets?.[a]) ?? e.prompt`：

1. 父代理传 `preset: "design"` 等；
2. 只有**声明式子代理**且 `spec.presets[preset]` 存在才生效（未知/缺省 → 回落 `systemPrompt`，不报错）；
3. 运行器把选中的 `systemPrompt` 写入子代理状态 `presetSystemPrompt`；
4. `SubagentPresetMiddleware.wrapModelCall` 看到该 state 时，用替换后的系统消息重发模型请求（并带 `<response_requirement>`）；
5. 阶段本身是**无状态**的：进度存在产出文档（`requirements.md`/`design.md`/`tasks.md`）和父对话里，子代理不维护内部阶段机。

`feature-requirements-first-workflow` 的阶段收尾（Kiro 里是"点 UI 按钮进入下一阶段"）改编为：**本阶段结束即停止**，由父编排者再次 `invoke_sub_agent`（带下一个 `preset`）推进。`prework` 工具 Kiro 有我们没有 → 阶段提示词里退化为「先做 inline 分析」；`.kiro` 一律换成 `${BRAND_DIR_NAME}`（`.king`）；`userInput` → `user_input`。

---

## 6. spec 工作流控制面（generation / execution）

控制面在 `specWorkflow.ts` + `kiroSubagents.ts`，**默认聊天路径不做意图分类**（曾有过分类器把推理泄漏进聊天且每轮多花一次 LLM 调用）：

| 控制工具                          | 作用               | 触发的模式   |
| --------------------------------- | ------------------ | ------------ |
| `start_spec_workflow({ reason })` | 进入 spec 生成流程 | `generation` |
| `run_spec_tasks({})`              | 切换到任务执行编排 | `execution`  |

- **generation 模式（主代理只读）**：`GENERATION_BLOCKED_TOOLS` 在 middleware 里屏蔽 `execute_pwsh / control_pwsh_process / fs_write / fs_append / append_lines / str_replace / delete_file / create_artifact / create_hook`。写文件/建目录全部交给 `feature-requirements-first-workflow` 子代理（`fs_write` 自动创建父目录，子代理无需 `mkdir`）。这同时解决「主代理跑 `mkdir`→ 工具卡没有 `agentSubtaskId` → 被顶层渲染」的 UI 越级问题（Kiro 从不出现）。
- **execution 模式（orchestrator）**：系统提示词切到 `SPEC_ORCHESTRATOR_PROMPT`（Kiro `N$u = header + P$u + O$u` 的移植：header + `KIRO_RUN_ALL_PROMPT` 运行全部 + `KIRO_SINGLE_TASK_PROMPT` 单任务），工具白名单 `SPEC_ORCHESTRATOR_TOOLS = [taskList, taskGet, taskUpdate, invoke_sub_agent, read_file, read_files, file_search, grep_search, list_directory]`（Kiro 工具名在我们的工具集里做等价映射），**禁止 orchestrator 自己写代码/跑测试**，实现工作全部委派 `spec-task-execution`。
- orchestrator 规则要点（逐字移植）：先 `taskList` 取汇总 → `taskUpdate(status='queued')` 批量排队 → 循环 `taskList(status='ready')` → 对每个 ready 任务分别 `taskUpdate(status='in_progress')` 并等结果（**不要与 `invoke_sub_agent` 同轮发出**）→ 同轮**最多 5 个**并发 `invoke_sub_agent(name='spec-task-execution', specTask={taskId, tasksFilePath})` → 成功 `taskUpdate(status='completed')`，失败停止上报；检测用户 stop 意图（STOP/cancel/…）则不再派发；**bugfix 特殊流程**：Task 1 的「bug condition exploration test」预期失败才是成功，意外通过要用 `user_input` 给出 "Continue anyway / Re-investigate" 选项并等待。
- `specOnly` 工具（`taskList/taskGet/taskUpdate`）在普通聊天模式隐藏，进入 spec 模式后才放开。

---

## 7. 运行期流式与 GUI 嵌套渲染（对齐 Kiro `SubtaskToolCall`）

这是"对齐"里最容易被忽略的一半：**子代理执行过程中**子工具卡就要实时嵌进父卡，而不是等子代理跑完事后回放。

### 7.1 事件与打标模型

| 概念 | 约定                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------- |
| 父卡 | `invoke_sub_agent` 的 toolCall 携带 `_meta.kiro.kind = "agent-subtask"`                                                         |
| 子卡 | 子代理内部每次工具调用都作为**独立扁平 toolCall** 发出，带 `_meta.kiro.agentSubtaskId = 父卡 toolCallId`                        |
| 分组 | GUI `groupEntriesBySubtask` 把带 tag 的卡拉出扁平列表，只有无 tag 的卡是 root；`SubtaskToolCall` 递归渲染（支持多层子代理嵌套） |

### 7.2 `DeepAgentLLM.ts` 的关键改造

1. **不阻塞**：`toolProducer` 看到 `invoke_sub_agent` 时**读完 correlation 就 `continue`**，不再 `await call.output`（否则要等子代理整个跑完）。
2. **并发 producer**：`runSubagentProducer()` 与 `textProducer` / `toolProducer` 一起进 `Promise.all`，子代理消息流到达即转成带 `agentSubtaskId` 的 toolCall / toolResult 实时入队。
3. **correlation 表**：`subagentInvocations`（`modelCallId / structuredId / subName`）优先用 `sub.cause.tool_call_id`，拿不到时回退表；`pendingSubagentResults` 是惰性 fallback——只有子代理流始终没给 handle 时才去 await 父工具输出，保证父卡一定收尾 `done`。
4. **HITL 嵌卡**：审批挂起（LangGraph interrupt）只出现在主 run、不带归属。`collect()` 正在 await 某个子工具时置 `activeSubagentCardId`，`emitHitlToolCards` 发出的 pending 卡带 `_meta.kiro.pendingApproval` + `agentSubtaskId`；随后真卡到达按 `name + 全部参数指纹`（`toolCardIdsByFingerprint`）复用同一 id，并重发带 tag 的事件，GUI in-place 合并避免双卡。
5. **子代理 `user_input`**：和审批同理，子代理提问的 toolCall chunk 到不了 GUI。提问通过 `setUserInputCardEmitter` 按 `requestId` 立刻在 GUI 挂唯一 id 的 eager 卡（`deepagent-user_input-<requestId>`，**禁止按参数指纹去重**，否则连续同参问题会挂到已答完的旧卡上）；id 进 `userInputCardIds` FIFO，后续 collect 识别 `user_input` 时轮询等这个 id 并重发带 `agentSubtaskId` 的同 id 事件，GUI `streamUpdate` 原地合并（保留 `pendingApproval`）。
6. **工具名修复**：`createToolNameTransformer` 从 `tool-started`（`on_tool_start`）取权威工具名修复流式名损坏的 `run.toolCalls` / `sub.toolCalls`。
7. **子代理结果展示**：子代理最终 `subagent_response` 的 `response` 优先作为 `reasoning`/`final`（`__subagentV2` 结构），GUI 拆出 `reasoning` 与 `final`（`final` 用 `.agent-message` Markdown 块渲染）。

### 7.3 GUI 组件（CDP 实测对齐的约定）

`SubtaskToolCall.tsx`（Kiro `SubtaskToolCall` / `Z0e` 的等价物）：

- summary：状态图标（运行中 `codicon-loading`，完成 `codicon-eye`）+ 标题 `Sub-agent: <name>`，**无 chevron**（点击 summary 任意位置切换详情显隐）。
- 详情 `.agent-outcome-details.subtask-entries` 是按时间顺序的流：**prompt → 子工具分组（`GroupedToolCallHeader` "Running N tools" + `.collapsible-content > .tool-call-group-content` 递归列表）→ reasoning → final（`.agent-message` Markdown）**。无 Task/Thinking/Result 标签。
- 展开策略：`running` 时自动**打开**详情与工具组；**只 auto-open 不 auto-collapse**——Kiro 实测完成态卡仍保持展开（子工具明细可见），用户手动 toggle 后不再接管。
- 样式结构踩坑（CDP 基准）：`.collapsible-content`（padding 4px 8px 0）与 `.tool-call-group-content`（flex column gap 4px）**必须分属两层**，合在一层会互相覆盖。
- 嵌套子代理（父卡本身也带 `agentSubtaskId`）靠 `allGroups.get(childId)` 递归取孙辈；`user_input` 子卡直接渲染 `UserInputCard`，其它走 `GenericToolCallCard`（Kiro DefaultToolCall 形状 + 文件标签 + 内联 diff）。

---

## 8. Kiro 能力差异与降级说明

| Kiro 能力                                    | 我们的等价处理                                                                                      |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `introspect` 专用知识源                      | 用我们有 `web_fetch`/`web_search` 查 kiro.dev 官方文档；提示词限定只答 Kiro 自身问题                |
| `specTask` 平台解析                          | 本地 `createSpecTaskResolver` 解析 tasks.md（任务 + 依赖），找不到任务抛错让父代理修正参数          |
| `prework` 工具                               | 不暴露，阶段提示词里退化为先做 inline 分析                                                          |
| 阶段切换按钮（UI 驱动下一阶段）              | 阶段结束即停；由父编排者再次 `invoke_sub_agent(preset=...)` 推进                                    |
| `taskList/taskGet/taskUpdate`（Kiro 工具名） | 我们的 `task_list`/`task_get`/`task_update`，orchestrator 工具集里做等价映射                        |
| `.kiro/` 路径                                | 一律 `${BRAND_DIR_NAME}`（`.king`），提示词里显式禁止 `.kiro`                                       |
| `spec-task-execution` 在普通对话可见性       | `specOnly` 过滤：不在普通 `Available agents` 列表，仅 orchestrator 提示词点名使用                   |
| fork 模式子代理                              | 结构化参数仍支持 `mode: "fork"`（`FORKED_CONTEXT_KEY` / 状态过滤），当前 Kiro presets 全部 isolated |

---

## 9. 文件索引

| 主题                                                                                                                 | 文件                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| 子代理 presets / orchestrator 提示词与工具白名单 / `kiroPathToReal` / contextFiles resolver                          | `continue/extensions/vscode/src/deepagents/kiroSubagents.ts`                                                                     |
| 三阶段 `feature-requirements-first-workflow` 提示词（Kiro 叶子常量移植）                                             | `continue/extensions/vscode/src/deepagents/kiroWorkflowPresets.ts`                                                               |
| spec 控制面：`SpecWorkflowController`、`start_spec_workflow`/`run_spec_tasks`、只读屏蔽、generation 提示词           | `continue/extensions/vscode/src/deepagents/specWorkflow.ts`                                                                      |
| `specTaskResolver`（tasks.md 任务上下文解析）                                                                        | `continue/extensions/vscode/src/deepagents/specTools.ts`                                                                         |
| 运行器接线：`subagents` / resolvers / steering / fileTree / 流式 producers / 嵌套打标 / eager 卡                     | `continue/extensions/vscode/src/deepagents/DeepAgentLLM.ts`（另见 `DeepAgentChatPanel.ts` 的独立面板接入）                       |
| 库侧：`invoke_sub_agent` 描述与 schema、上下文组装、`subagent_response` 回传与 handoff、preset 中间件、specOnly 过滤 | `deepagentsjs/libs/deepagents/src/middleware/subagents.ts`（选项类型见 `src/types.ts`）                                          |
| GUI：分组、父/子卡组件、样式                                                                                         | `gui/src/pages/gui/ToolCallDiv/subtaskGrouping.ts`、`SubtaskToolCall.tsx`、`SubagentCard.tsx`、`FunctionSpecificToolCallDiv.tsx` |
| 配套：artifact（`create_artifact` 写入文档并推送 GUI）                                                               | `extensions/vscode/src/deepagents/artifactStore.ts`、`kiroExtraTools.ts`                                                         |

---

## 10. 验证与排查

- **CDP 基准**：`_subtask_check.js` 构造子任务卡（summary + `.subtask-entries` + 工具组）对 Kiro `.subtask-entries`（column / gap 6px / `font-family: unset`）量 computed style；`_cards_dump.js`（9223 抓 Kiro）与 `_cards_ours_check.js`（9222 抓我们）对比通用卡。
- **LLM 轨迹**：`~/.king/logs/llm.log`，每条头带 `[ws=...] [sid=...]`，用于确认 `invoke_sub_agent` 入参（`preset`/`contextFiles`/`specTask`）、`subagent_response` 是否被调用、子代理内 `fs_write`/`create_artifact` 路径。
- **典型问题与排查结论**：
  - `[DeepAgent interrupted: ENOENT ... copyfile ...]` → `create_artifact.sourcePath` 用了虚拟路径却走到 `kiroPathToReal` 的 `isAbsolute` 分支（已修复）；且 `create_artifact` 落盘异常现在返回工具错误 `Artifact creation failed: ... (resolved sourcePath: ...)`，不再打断整个回合。
  - 子任务运行中工具卡跑到顶层 → `invoke_sub_agent` 被 `await call.output` 阻塞 / `runSubagentProducer` 启动太晚，或子卡没带 `agentSubtaskId`。
  - 主代理 `Run Command(mkdir)` 显示在顶层 → generation 模式未屏蔽 execute / 模型写了 `.kiro`；见 `GENERATION_BLOCKED_TOOLS` 与 `SPEC_GENERATION_PROMPT`。
  - 审批面板与子任务卡并存异常 → 双事件通道：审批在顶层，pending 工具卡须带 `agentSubtaskId` 嵌父卡，collect 需按指纹复用 hitl 卡 id。

---

## 11. 相关文档

- [[13-工具卡片路由与状态模型对比]]：工具卡片按 id 寻址 vs 按工具名 switch 的背景
- [[14-会话与文件变更存储对齐Kiro的优化方案]]：spec/会话存储与 `BRAND_DIR_NAME` 统一
- [[12-Kiro的ACP工具与扩展方法清单]]：Kiro 工具分层与 `_kiro/*` 方法
