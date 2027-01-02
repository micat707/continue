---
title: Kiro 授权与流式面板对齐
aliases:
  - 授权面板对齐
  - PermissionRequestCard 对齐
  - Working 流式条对齐
  - HITL 面板对齐
tags:
  - vscode
  - kiro
  - continue
  - cdp
  - hitl
  - permission
  - 逆向对照
created: 2027-01-02
related:
  - "[[00-总览-MOC]]"
  - "[[13-工具卡片路由与状态模型对比]]"
  - "[[15-子代理与Kiro对齐设计]]"
---

# Kiro 授权与流式面板对齐

> [!abstract] 一句话
> 把 DeepAgent 的 **HITL 授权面板**（文件/命令 Allow-Deny 双阶段）、**Working 流式条** 对齐到 Kiro 实测基准：`.agent-interaction-panel` 同一套面板骨架（call-to-action 紫边选项阶段 → confirm 阶段 Path/Command 下拉 + Apply to）、`executeDenylist` 持久化拒绝记忆、XOR 互斥与 8px 间距。所有值均以 **CDP 实测 + Kiro bundle 双重验证**，Kiro 没有的效果（流式闪烁光标）一并移除。

> [!info] 数据来源
>
> - Kiro 正式版 GUI CSS：`D:\soft\Kiro\resources\app\extensions\kiro.kiro-agent\packages\kiro-ui-agent-chat\dist\style.css`（`.agent-interaction-panel` / `.permission-request*` / `@keyframes thinking`）
> - Kiro 官方文档：`kiro.dev/docs/permissions`（capability 默认 ask 表、命令 pattern 三层、deny 优先级、赋值命令限制）
> - CDP 实测：Kiro 端口 9223 / 我方开发实例 9223→9222，探针脚本见 §7
> - 我们落地代码：`continue/gui/src/components/mainInput/Lump/LumpToolbar/` + `continue/gui/src/kiro-theme.css` + `continue/extensions/vscode/src/deepagents/`

---

## 1. 面板清单与触发方式

> [!tip] 触发提示词速查（官方文档 + 实测验证）
>
> | 面板                | 触发方式                                                                                                     |
> | ------------------- | ------------------------------------------------------------------------------------------------------------ |
> | **Working 流式条**  | 任何 agent 任务执行期间显示，无需特殊提示词                                                                  |
> | **文件授权**（读）  | 读工作区外路径，如 `读取 H:\TestA.txt`                                                                       |
> | **文件授权**（写）  | 写工作区外路径；写 `.git/**`、`.vscode/**`、`.kiro/agents\|hooks\|workflows` **即使有保存规则也 always-ask** |
> | **命令授权**        | 管道复合命令（`Get-ChildItem ...\|Select-Object...`）逐段审批；赋值命令（`$files = ...`）强制 ask            |
> | **Always 按钮隐藏** | 无法推导可保存规则时隐藏 Always——工作区外文件无 workspace scope → Write File 无 Always allow（文档证实实测） |

## 2. 面板骨架：同一套 `.agent-interaction-panel`

Kiro 所有交互面板共用一套骨架，**variant 区分边框颜色**：

```
.agent-interaction-panel                    中性边框 1px rgb(74,70,79)，bg rgb(33,29,37)，radius 6px
  [data-variant="call-to-action"]           边框换紫 rgb(158,97,255)（授权/提问类）
  .agent-interaction-panel-header           紫底 hsl(from border h s l / 0.15)，pad 8px gap 8px
  .agent-interaction-panel-content          pad 8px
  .agent-interaction-panel-bottom-bar       pad 8px，gap 6px 12px，space-between（底部 Cancel/Working）
```

字体族 `"Segoe WPC","Segoe UI"`（= VS Code `--vscode-font-family`），面板需显式设置（否则 computed 落到 system-ui，按钮落到 Arial）。

## 3. 文件授权：选项阶段 → confirm 阶段

### 3.1 选项阶段（`KiroToolPermissionCard.tsx`，新建）

CDP 实测（Read File）：

- header：`Your approval is required to continue: Read File`（紫底，标题 13px 2 行截断）
- 按钮组：**Allow**（primary `rgb(113,56,204)`，57×30，pad 6px 12px）+ **Always allow**（outline severity=default，紫描边——仅 **read 工具**有）│ 1px 分隔线 │ **Deny**（secondary `rgba(255,255,255,.07)`）+ **Always deny**（outline `.2` 白描边）
- **Write File 无 Always allow**（Kiro 实测只有 3 按钮）
- 多请求排队：`N of M` + 左右箭头（`.permission-request-queue`）
- 底部 Cancel：negative outline small，**44×22，11px，pad 2px 4px，color rgba(255,128,128,.75)，border rgba(255,128,128,.094)**
- 面板本体**不显示路径**——路径留在 transcript 工具卡上

### 3.2 confirm 阶段（`PermissionScopeDialog.tsx`）

- **Path 下拉**：全路径 / 父目录 `H:/**` / `**`，**Consolas 11px，pad 4px 24px 4px 6px**
- **Apply to 只有两项**：`All workspaces` / `This session`（默认 This session）——**无 "This workspace"**（工作区外文件隐藏该档）
- 主按钮 label 随 effect 显示 `Always allow` / `Always deny`；secondary Cancel 返回选项阶段；底栏 Cancel 取消整个请求
- 决策语义：approve + scope user/workspace → `addTrustedDir` 持久化；session → `approvedReadPaths`（读）/ `approvedPaths`（写）；**reject → `deniedPaths` 按 trustedDir 整体持久化**（`**` 模式拒绝整棵树）

## 4. 命令授权：Always 双按钮 + 命令 confirm 阶段

实测（管道命令 `$files = Get-ChildItem ... | Measure-Object ...`）：

- 命令面板 **5 按钮齐全**：Allow + Always allow（紫描边）│ Deny + Always deny + 底部 Cancel——与我们 Batch 1 版本的差异是补了两个 Always
- header 显示完整命令（可多行），command 预览区（`.permission-request-resource-text`）Consolas 等宽、2 行截断 + More…/Less
- **命令 confirm 阶段**（官方文档 + 实测）：
  - `Command` 下拉三层：精确命令 `Get-ChildItem H:\` / 子命令 `Get-ChildItem H:\ *` / 命令 `Get-ChildItem *`
  - Apply to **三档**（含 This workspace）——与文件的两档不同
- 赋值类命令（`export` / `$env:X = "1"`）：永远 ask，confirm 下拉**只给精确命令无 `*`**（按钮本身仍显示）

### 后端语义（`extensions/vscode/src/deepagents/`）

| 决策                      | 落地                                                                                                                                                                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allow / Deny（无 Always） | 仅本次生效，不记忆                                                                                                                                                                                                                       |
| Always allow              | `sessionPolicy.executeAllowlist`（会话内存）+ scope user/workspace 时 `addExecuteRule` 写 `.king/settings.json`；匹配走 `isSafeAllowlistedCommand`（前缀/首词/`/regex/`，含 shell 元字符守卫）                                           |
| Always deny               | 新增 `executeDenylist`：`isDeniedCommand`（前缀/首词/正则，**无元字符限制**——`rm` 必须匹配 `rm -rf x`）；`resolveExecuteAction` **deny 先于 allow 判定**（文档："a matching deny rule wins in every row"）；匹配命令不再弹卡、后端硬阻断 |

## 5. Working 流式条（Batch 3 重做）

CDP 实测（Kiro 流式期间）：

```text
.agent-interaction-panel            ← 无 data-variant！中性边框，546×40
  .agent-interaction-panel-bottom-bar   pad 8px，gap 6px 12px，space-between，align center
    <div> > .thinking-text "Working"    13px，::after 三点轮播（@keyframes thinking 1.5s linear）
    .agent-interaction-panel-actions > Cancel   outline/negative/small，44×22，11px
```

改动（`Chat.tsx` + `kiro-theme.css`）：

- 原 `.kiro-stream-bar`（脉冲点 + 红描边"停止"）整体删除 → `agent-interaction-panel kiro-working-panel` + `thinking-text` + `kiro-button` Cancel；取消 handler（含 apply 全量中止）原样保留
- Kiro 原版动画照搬：`.thinking-text[data-is-thinking="true"]::after` content 动画（`""→"."→".."→"..."`）
- **间距 = 共享面板的 8px**（实测 panelBottom 893 → inputTop 901）；曾设 `margin-bottom: 0` 导致贴死输入框，已删

### XOR 互斥（关键坑）

> [!warning] 授权卡与 Working 条必须互斥
> Chat.tsx 用 `hasPendingConfirmation` 隐藏 Working 条，但 **DeepAgent HITL 中断（deepAgentInterrupt）不产生 toolCallState**，该 JS 条件挡不住——CDP 实测两者同现，卡片盖住 Working 条上部、底部露出一条（用户截图红框）。Batch 3 曾误删旧的 `:has()` 互斥规则，已恢复：
>
> ```css
> .kiro-lump-slot:has(.agent-interaction-panel[data-variant="call-to-action"])
>   .kiro-working-panel {
>   display: none;
> }
> ```
>
> 规则同时覆盖 PermissionScopeDialog / UserInputCard（同为 call-to-action）。

## 6. 移除 Kiro 没有的效果：流式闪烁光标

`.continue-streaming > *:last-child::after`（7px 实心块 + 1.06s 闪烁）——注释声称 "Mirrors Kiro"，但三方验证 **Kiro 根本没有**：

1. Kiro CSS bundle：`caret` 全是 workflow 树箭头列，`blink` 只有吉祥物眼睛动画；`.kiro-streaming-text` 仅代码块/间距样式
2. Kiro JS bundle：`streamdown=caret` / `streaming-cursor` 等光标注入逻辑 0 命中
3. CDP live：流式文本尾部无光标元素

整个块（主规则 + 例外规则 + keyframes）删除，留注释防"对齐"回来。

## 7. CDP 验证方法与脚本（`.codebuddy/shell/`）

| 脚本                                                                     | 用途                                                                                                                                  |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `_start_dev_cdp.bat`                                                     | 标准开发实例启动固化（9222 + 日志落盘）；启动前必须先杀旧实例，否则单实例转发导致 9222 起不来                                         |
| `_ours_eval.js`                                                          | 我方 webview 任意 context 求值（不依赖 Kiro 的 `.chat-input-content` 定位）                                                           |
| `_ours_panel_dump.js`                                                    | 抓我方授权面板全层级 computed style（对比 Kiro 基准）                                                                                 |
| `_gap_measure.js`                                                        | Working 条 → 输入框间距（`SIDE=kiro/ours` 双侧复用）                                                                                  |
| `_kiro_eval.js` / `_kiro_click.js` / `_kiro_send.js` / `_kiro_panels.js` | Kiro 侧；`_kiro_click.js` 已兼容我方面板 context                                                                                      |
| `_send_msg.js`                                                           | 向我方输入框发消息；**回车前校验编辑器内容必须是目标文本**（防把旧草稿误发——发生过的事故）；`SEND_VIA=page` 走顶层 workbench Input 域 |

验证流程：改 GUI（vite 热更新即时生效）→ `_ours_panel_dump.js` 抓 computed style → 与 Kiro 基准逐项比对 → 交互流（Allow → confirm → 提交 → 二次触发免卡）用 `_kiro_click.js` + llm.log（`~/.king/logs/llm.log`）双重确认。

## 8. 代码位置

| 主题                                          | 文件                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 文件授权选项卡（新建）                        | `gui/src/components/mainInput/Lump/LumpToolbar/KiroToolPermissionCard.tsx`                                    |
| 命令授权卡                                    | `gui/src/components/mainInput/Lump/LumpToolbar/KiroPermissionRequestCard.tsx`                                 |
| confirm 阶段对话框                            | `gui/src/components/mainInput/Lump/LumpToolbar/PermissionScopeDialog.tsx`                                     |
| HITL 中断 hook（队列决策/openAlways）         | `gui/src/components/mainInput/Lump/LumpToolbar/DeepAgentHitlToolbar.tsx`                                      |
| 面板渲染阶梯                                  | `gui/src/components/mainInput/Lump/LumpToolbar/LumpToolbar.tsx`                                               |
| HITL 状态 store（模块级，跨导航存活）         | `gui/src/util/hitlPendingStore.ts`                                                                            |
| Working 条渲染                                | `gui/src/pages/gui/Chat.tsx`（aboveInput 槽）                                                                 |
| 面板全部样式                                  | `gui/src/kiro-theme.css`（`.agent-interaction-panel*` / `.permission-request*` / `@keyframes kiro-thinking`） |
| 命令 deny/allow 匹配                          | `extensions/vscode/src/deepagents/permissions.ts`                                                             |
| `.king/settings.json` 读写 + `addExecuteRule` | `extensions/vscode/src/deepagents/permissionStore.ts`                                                         |
| 决策折叠进权限记忆                            | `extensions/vscode/src/deepagents/DeepAgentLLM.ts`（decisions.forEach）                                       |
| 协议类型（commandPattern）                    | `extensions/vscode/src/deepagents/hitlBridge.ts`                                                              |

## 9. 教训

1. **删共享 CSS 规则前先读它注释里的场景**：旧 XOR 规则注释明说了 HITL 中断不走 toolCallState，Batch 3 重做时误删导致回归，靠用户截图 + CDP 才抓到。
2. **"Mirrors Kiro" 的注释可能是臆断**：流式光标挂着 "Mirrors Kiro" 注释存活了很久，bundle 双重扫描才发现 Kiro 没有——对齐类效果要在 bundle 里找到真实出处才保留。
3. **共享样式不要轻易 override**：Working 条 `margin-bottom: 0` 破坏了面板体系的一致间距，Kiro 实测就是共享 8px。
4. **CDP 自动输入必须带内容校验**：Input 域事件在工作台焦点不在 webview 时整体丢失，"清空+插入无效却回车"会误发用户草稿。

---

## 10. Kiro 面板总清单与对齐状态（roadmap）

> [!info] 清单来源
> ① `kiro-ui-agent-chat/dist/style.css` 全量类族扫描（`kiro-*` / `agent-*` / `permission-*` / `workflow-*` 等前缀族统计）；② 官方文档（`kiro.dev/docs/permissions`、`/docs/chat`）；③ CDP live DOM 抓取。
> 状态标记：✅ 已对齐（有 CDP 实测基准）｜🟡 部分对齐（功能/近似实现存在，样式或行为未逐项比对）｜❌ 未做。

### A. 聊天流内交互面板（agent-interaction-panel 体系，HITL 核心）

| #   | 面板                                                              | Kiro 依据                                     | 状态 | 备注                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------- | --------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A1  | 文件授权选项卡（Allow/Always/Deny/Cancel + 队列）                 | `permission-request*` + CDP live              | ✅   | read 才有 Always allow；Write 无                                                                                                                                                                                                                                                                                                                                               |
| A2  | 命令授权选项卡（5 按钮 + 命令预览）                               | `permission-request-resource*` + CDP live     | ✅   | 管道逐段审批                                                                                                                                                                                                                                                                                                                                                                   |
| A3  | confirm 阶段（Path/Command 下拉 + Apply to）                      | 官方文档 + CDP live                           | ✅   | 文件两档 / 命令三档 Apply to                                                                                                                                                                                                                                                                                                                                                   |
| A4  | Working 流式条（thinking 动画）                                   | `.agent-interaction-panel`（无 variant）+ CDP | ✅   | 含 XOR 互斥、8px 间距                                                                                                                                                                                                                                                                                                                                                          |
| A5  | UserInputCard 提问卡（多问题/多选）                               | `kiro-user-input-*`                           | ✅   | 前序批次                                                                                                                                                                                                                                                                                                                                                                       |
| A6  | Supervised 文件列表卡（逐文件 Accept/Reject）                     | `ReviewChangesCard` + `kiro-supervised-*`     | ✅   | 前序批次                                                                                                                                                                                                                                                                                                                                                                       |
| A7  | 嵌套 workflow 授权队列（子代理 HITL 顶层渲染）                    | store 切片 `nestedPermissionQueue`            | 🟡   | 双通道已实现，样式未 CDP 逐项比对                                                                                                                                                                                                                                                                                                                                              |
| A8  | Elicitation 动态表单（`kiro-elicitation-input/select/btn`）       | style.css 类族                                | ❌   | MCP elicitation / 结构化表单提问                                                                                                                                                                                                                                                                                                                                               |
| A9  | Rating scale 量表输入（`kiro-rating-scale-input`）                | style.css 类族                                | ❌   | 1-5 分评价类输入                                                                                                                                                                                                                                                                                                                                                               |
| A10 | Inline feedback（编辑后行内反馈 textarea/disclosure/hint）        | `kiro-inline-feedback-*`                      | ❌   | diff 应用后的追问反馈                                                                                                                                                                                                                                                                                                                                                          |
| A11 | Analysis question（分析提问选项 `kiro-analysis-question-option`） | style.css 类族                                | ❌   | 与 user_input 的差异待逆向                                                                                                                                                                                                                                                                                                                                                     |
| A12 | Workflow 停止确认对话框（`kiro-workflow-stop-dialog-*`）          | bundle JS `ConfirmStopDialog` + CSS           | ✅   | 原生 `<dialog>` 照搬 + **端到端三路已验**：运行态命令点 Working Cancel 弹框（逐字文案）；点弹框 Cancel 任务继续、再点 Cancel→`Stop workflow` 真中止（`code_run.log` `textProducer stops: signal aborted`、`llm.log` terminated）；纯文本流式点 Cancel 不弹框直接停。修复：DeepAgent 命令不走 Redux toolCallState，改用 `executeProgressStore.hasRunningExecuteProgress()` 判定 |
| A13 | Snackbar 通知条（`kiro-snackbar-container/-expand`）              | style.css 类族                                | ❌   | **bundle 实证为 dead CSS**：`kiro-snackbar` 在 Kiro 全部 bundle JS 中零引用（仅 style.css 有规则），非实际启用面板，不凭空造                                                                                                                                                                                                                                                   |
| A14 | Workflow notification（`kiro-workflow-notification`）             | style.css 类族                                | ❌   | workflow 状态通知条                                                                                                                                                                                                                                                                                                                                                            |

### B. transcript 工具卡

| #   | 面板                                         | Kiro 依据                                  | 状态 | 备注                                               |
| --- | -------------------------------------------- | ------------------------------------------ | ---- | -------------------------------------------------- |
| B1  | Run Command 卡 + 实时输出                    | `tool-call-view` + `kiro-terminal-content` | ✅   | 13 号笔记                                          |
| B2  | Read/Write/Edit File 卡                      | `tool-call-view` + outcome icons           | ✅   | 13 号笔记                                          |
| B3  | 子代理卡（实时流式嵌套）                     | `SubtaskToolCall`                          | ✅   | 15 号笔记                                          |
| B4  | agent-outcome 变更卡（文件标签/行列摘要）    | `agent-outcome*` + `_cards_dump` 基准      | ✅   | 前序 CDP 对齐                                      |
| B5  | Create Artifact 卡                           | `kiro-artifact-inline-button` + 截图实证   | ✅   | 我们有对应卡                                       |
| B6  | Spec Workflow 卡（阶段按钮/任务列表）        | `spec*` 类族                               | 🟡   | 有 `SpecWorkflowCard`，Kiro 的 spec 视图形态未比对 |
| B7  | Inline diff（行内绿/红高亮）                 | `kiro-inline-diff-line*`                   | ✅   | 5 号笔记（Diff 全链路）                            |
| B8  | Todo list 卡（`kiro-todo-list-item/-check`） | style.css 类族                             | ❌   | 任务清单卡；我们无此工具/卡                        |
| B9  | Browser tool reveal                          | `kiro-browser-tool-reveal`                 | ❌   | 无浏览器工具                                       |
| B10 | Code preview body                            | `kiro-code-preview-body`                   | ❌   | 代码预览卡                                         |

### C. 输入区组件

| #   | 面板                                                                          | Kiro 依据                                           | 状态 | 备注                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ----------------------------------------------------------------------------- | --------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| C1  | 输入框（`chat-input-wrapper/content`，focus 紫边）                            | CDP live                                            | ✅   | 前序对齐（GradientBorder 收敛为单边框）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| C2  | 权限模式菜单（Supervised / Accept file changes / Approve for me / Autopilot） | `chat-input-popup-*` + 官方文档 + bundle 枚举       | ✅   | **两档已落地并端到端三路已验**（Supervised / Autopilot，bundle 枚举 `Autopilot\|Supervised`）：UI 控件按 Kiro `resolveControlKind`（2 档→toggle）统一为 D8 的 `kiro-toggle-switch` Autopilot 开关、localStorage 持久化、挂载时同步后端 `setPermissionMode`；正向 autopilot 下 `delete_file` 免卡直行且文件真删（verdict allow）、反向 Supervised 同操作弹 `Delete File` 卡且 Deny 后文件保留、边界 autopilot 下 `execute_pwsh` 仍弹命令授权卡（execute 永不因模式放行）；修复 `toolArgPaths` 漏 `targetFile` 导致的授权绕过；**Approve for me（LLM trust classifier）未做，按官方语义留空不伪造** |
| C3  | Split send（主发送 + chevron 次选菜单 `kiro-split-send*`）                    | style.css 类族                                      | ❌   | 主发送按钮已按 Kiro 9223 对齐：位于输入文本行右端（`chat-input-top-row` / `.kiro-input-top-row`，与 EditorContent 同行，24x24 `data-variant=submit` + `codicon-arrow-up`，enabled `#7138cc` / disabled `rgba(255,255,255,0.07)` / hover `#8e47ff`、radius 8px、title `Send prompt (Enter)`，真实点击发送与窄窗口不溢出已验）；面板最小宽度对齐 Kiro `AuxiliaryBarPart.minimumWidth=336`（vscode fork `auxiliaryBarPart.ts`，原版 170），配合输入行/工具行 flex 收缩 + 模型名省略号，拖窄到 324px 停驻时发送箭头、Autopilot 开关、模型选择器均在面板内；chevron 次选菜单未做                       |     |
| C4  | 模型面板（`kiro-model-panel-*` / `kiro-model-selector-popup`）                | 9223 live DOM/CSS（`style.css` 63 条规则）          | ✅   | 2027-01-02 `ModelSelect.tsx` 改造 + 端到端三路已验：popup 420x392、bg `rgb(40,36,46)`、border `1px rgb(74,70,79)`、radius 6px、header 30px（`Model` 11px/600 + `Filter models` 搜索框 21px）、option 40px（check 13px + name 11px/600、选中 `rgb(53,47,61)`）逐项对齐；正向搜索过滤 4→1 + 真实点击切换模型（按钮文本变更，再切回恢复）；反向无匹配 `No matching models` + 点选项/外部关闭；边界当前选中项 `data-selected=true` 带 check。保留我方 `Add Chat model`/配置/快捷键入口（`kiro-model-panel-settings`）；Kiro 的 `Auto` 选模、`1x Credit` 费率、effort 下拉属其平台概念，不伪造         |
| C5  | Agent selector（`kiro-agent-selector-trigger`）                               | style.css 类族                                      | ❌   | 自定义 agent 切换                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| C6  | Context usage indicator（21x21 环形进度 + 阈值分级）                          | bundle `bke`/`fke`/`H8={80,95}` + 9223 live DOM/CSS | ✅   | 2027-01-02 已对齐并端到端三路已验：DOM/CSS 逐项复现（wrapper/indicator 21x21、padding 4px、svg 13x13 旋转 -90°、r=6、dasharray 37.69911184307752、track `rgba(255,255,255,0.7)`/0.7、normal progress `rgba(128,255,181,0.75)`）；正向真实消息后 `15% context used`、`aria-valuenow=14.8357`、`dashoffset=32.10618`；反向空会话 `context-usage-indicator-empty` + `Context usage unavailable`；边界 80%/95% 三档颜色绿/黄/红与警告三角。hover tooltip 保留我方 Compact/New session（Kiro 分项 breakdown 需 conversation/MCP/steering 数据，暂降级）                                                |
| C6b | Context picker / document strip                                               | `context-picker-*` / `kiro-document-strip-*`        | 🟡   | 我们有上下文 chips，形态/文档条未比对                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| C7  | 吉祥物 kiro-face（待机眨眼/思考动画）                                         | `kiro-face*`                                        | ✅   | CSS 眼睛动画已搬                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C8  | Search bar / keybinding 提示                                                  | `kiro-search-bar` / `kiro-keybinding`               | 🟡   | Search bar 已随 D5 对齐并验：32px 高、pad `6px 8px 6px 32px`、radius 8px、bg `rgb(40,36,46)`、放大镜绝对定位，过滤功能通过；`kiro-keybinding` 提示未做                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### D. 会话 / 侧栏面板

| #   | 面板                                                    | Kiro 依据                                                            | 状态 | 备注                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------- | -------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Est. Credits / Elapsed time footer                      | CDP tail + MessageFooter                                             | ✅   | 已有                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| D2  | Checkpoint bar（Checkpoint/Restore 快照回滚）           | `kiro-checkpoint-bar` + CDP live                                     | ✅   | 已落地：每条 user 消息顶部 bar（DOM/CSS 照搬 Kiro）+ `revertFromCheckpoint` 后端命令（`clearSessionChangedFilesFromTurn` 按 turnId 批量 undone）；**端到端三路已验**：turnId=8 写 `_kiro_e2e_probe2.txt` → Restore 后 `reverted.content=1`、磁盘文件删除、changedFiles 层 `undone:true`；边界经会话变更条「重做全部」确认弹窗写回文件                                                                                                                                                                                                                                                                                                                                                                                  |
| D3  | 会话变更条（N file changed / View / Revert）            | `session-changes-bottom-bar`                                         | ✅   | 前序对齐                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| D4  | Session details 侧栏（runs/artifacts/费用明细）         | `kiro-session-details-*` / `kiro-runs-load-more`                     | ❌   | **产品决策**：面板级新视图                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| D5  | 会话历史列表（`session-history-item*`）                 | 9223 live DOM/CSS（`session-manager-root` / `session-history-item`） | ✅   | 2027-01-02 CDP 逐项比对 + 端到端三路已验：row 50px（gap 12px、pad 6px 12px）、icon 16x16、indicator 6x6 圆形、title 13px、date 11px/60%、搜索框 32px（pad 6px 8px 6px 32px、radius 8px、bg rgb(40,36,46)）、section title 16px 全部与 Kiro 一致；正向过滤 16→2 行 + 真实点击会话行切换会话（面板关闭、目标 tab 激活，再切回恢复）、反向无匹配显示 `No matching sessions`、边界 Back to chat 关闭面板；Delete 按钮删会话已实测（备份→删除→还原）：磁盘 `sess_<id>` 目录与 `sessions.json` 索引同步移除、UI 行与 tab 同步消失、点 Delete 不触发行点击（`LIST-CLICK` 计数不变即 `stopPropagation` 生效）；测试中发现删除会话不关 tab 的真实 bug 并修复（`redux/thunks/session.ts` 调 `removeTab`）                        |
| D6  | Tabs（`tab-bar-item*`）                                 | 9223 live DOM/CSS（`style.css` `.tab-bar-item*`）                    | ✅   | 2027-01-02 已对齐并三路已验：tab 35px 高、120..180px 宽、gap 4px、padding-inline 4px、inactiveForeground `rgb(147,143,155)`、1px 右分隔线 + active 1px 顶线、6x6 圆形 indicator（ml 4px / mr 12px）、20x20 close 按钮；正向真实点击 tab 切换会话（`data-active` 随之切换，再点回恢复）+ active close `opacity:1`；反向非 active close `opacity:0`；边界真实鼠标 hover 非 active tab 后其 close `opacity:0→1`（`_hover_xy.js`）。背景色沿用 `--vscode-tab-inactiveBackground` token（与 Kiro 同 token，主题值不同）；close 按钮真删除标签未实测（会改用户标签状态）                                                                                                                                                     |
| D7  | Copy message button（Copy message + More options 菜单） | `kiro-copy-message-button` + 9223 live DOM/CSS                       | ✅   | 2027-01-02 已对齐并端到端三路已验：footer 右侧 19x19 tertiary 图标按钮（gap 4px、padding 4px、icon 11px、`rgb(193,190,198)`，逐项与 Kiro 一致）+ 3 项菜单（`Copy Message as Markdown` / `Copy Conversation ID` / `Copy Request IDs`）；正向真实点击验证剪贴板写入该条消息 Markdown、会话 UUID（`42bec4bb-...`）、不同 footer 各自绑定对应消息；反向点菜单外关闭且不改剪贴板；`Copy Request IDs` 因我们的 PromptLog 无 requestId 而 disabled（降级说明，不伪造）                                                                                                                                                                                                                                                        |
| D8  | Toggle switch + coachmark（开关+新手引导）              | bundle live `kiro-toggle-switch`（`mermaid-*.js` 8 处）              | ✅   | 2027-01-02 已对齐并三路已验：Kiro 2 档 `autonomyLevels` 对应 `Autopilot` toggle（`resolveControlKind` 2 档→toggle、≥3 档→dropdown），DOM/CSS 逐项复现 wrap（padding 4px / gap 4px / radius 6px / font 11px）+ input 28x16（radius 8px、off `rgb(40,36,46)`、on `--vscode-button-background`）+ tooltip 逐字（`Autopilot ON: Kiro will make changes on your behalf.` / `OFF: ...ask for approval...`）；正向真实点击切 Autopilot（checked + 紫色 + localStorage `autopilot` + tooltip ON）、反向点回 Supervised（OFF + 灰底）、边界刷新 webview 后持久化且挂载同步 `setPermissionMode`。off 圆点 `rgb(255,255,255)`、hover `rgba(255,255,255,0.1)` 与 Kiro 一致。C2 权限控件已统一为此 toggle，后端三路行为沿用 C2 验证 |
| D9  | 通用对话框（`kiro-dialog-content`）                     | style.css 类族                                                       | ❌   | **bundle 实证为 dead CSS**：`kiro-dialog-content` 在 Kiro 全部 bundle JS 中零引用；实际对话框是 `kiro-workflow-stop-dialog`（A12 ✅）与 `ConfirmDialog`（D2/D5 已用），无需另造                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### E. Workflow / Spec 视图

| #   | 面板                                                        | Kiro 依据                                       | 状态 | 备注                |
| --- | ----------------------------------------------------------- | ----------------------------------------------- | ---- | ------------------- |
| E1  | Workflow step tree（执行步骤树：icon/label/badge/duration） | `kiro-workflow-step-*`（27 条规则，最大族之一） | ❌   | spec 执行的可视化树 |
| E2  | Workflow run disclosure（run 折叠面板）                     | `kiro-workflow-run-disclosure-*`                | ❌   | 多 run 折叠展示     |
| E3  | Workflow plan update（计划更新条）                          | `kiro-workflow-plan-update`                     | ❌   | 计划变更通知        |
| E4  | Workflow picker（`kiro-workflow-picker-list`）              | style.css 类族                                  | ❌   | workflow 选择器     |
| E5  | Powers output（`kiro-powers-output`）                       | style.css 类族                                  | ❌   | powers 概念未引入   |

### 建议对齐顺序

1. **低成本高价值**：D2 Checkpoint bar（存储已备）+ C2 权限模式菜单（至少 Supervised/Autopilot 两档）+ A12 停止确认对话框
2. **随功能引入再做**：A8-A11（elicitation/rating/inline-feedback 需要 agent 工具侧先支持）、B8 todo 卡、E 组 workflow 视图（依赖 workflow 机制）
3. **产品决策项**：D4 session details、C3-C5（模型面板/agent 选择器）
4. **机会型实测**：A7 嵌套授权队列样式比对（子代理任务时顺带）

---

## 11. 面板复现方法论（对齐任意面板的标准工作流）

> [!important] 核心原则：先从官方资料找触发提示词，再 CDP 比对——不要瞎猜提示词
> 一个面板对不对得上，前提是**两边都能被触发出来**。触发方式的来源优先级：

### 第 1 步：官方文档找触发条件（最可靠）

用 web_search / web_fetch 检索 Kiro 官方资料，重点页面：

| 页面                                          | 能拿到什么                                                                                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `kiro.dev/docs/permissions`                   | capability 默认 ask/allow 表（哪些操作**必然弹卡**）、命令 pattern 三层、赋值命令限制、untrusted 行为、Always 按钮隐藏逻辑、链式命令逐段审批 |
| `kiro.dev/docs/chat` / `/docs/chat/autopilot` | 权限模式三档（Supervised / Accept file changes / Approve for me）语义                                                                        |
| `kiro.dev/blog/*`                             | 新功能发布公告（如 Approve for me 的 trust classifier 行为）                                                                                 |

已验证的产出示例（都是这么推出来的）：

| 提示词                                             | 触发的面板             | 依据                       |
| -------------------------------------------------- | ---------------------- | -------------------------- |
| `读取 H:\TestA.txt`                                | 文件授权选项卡         | fs_read 工作区外默认 ask   |
| 管道复合命令 `Get-ChildItem ...\|Select-Object...` | 命令授权卡（逐段）     | 链式命令每个子命令单独审批 |
| `$files = Get-ChildItem ...`                       | 命令授权卡（赋值变体） | 赋值命令永远 ask           |
| 任意流式任务                                       | Working 条             | 无需特殊提示词             |

### 第 2 步：bundle 佐证

- CSS 类族扫描（§10 清单就是这么来的）：确认面板存在、拿到颜色/动画/伪元素细节
- JS 搜索光标/动画/事件注入：**证伪 Kiro 没有的效果**（流式光标就是这么确认删除的）

### 第 3 步：CDP live 触发 Kiro（9223）

- 提示词经 `_kiro_send.js` 发送，**高频轮询** `_kiro_panels.js` / `_gap_measure.js`
- ⚠️ 面板存在时间短（任务跑完即消失），必须轮询不能只抓一次；简单任务 1-2s 内可能就结束，选耗时任务或提高轮询频率

### 第 4 步：我方复现比对（9222）

- 同提示词经 `_send_msg.js`（回车前有内容校验，防误发草稿；聚焦失败勿反复重试——失败说明工作台焦点不在 webview）
- `_ours_panel_dump.js` 抓我方面板 computed style，与 Kiro 基准**逐项**比对
- 交互流验证：提交决策 → 同路径/同命令二次触发应免卡（llm.log 确认直行）→ Deny 路径应硬阻断

### 第 5 步：更新 §10 清单状态

对齐完成后把 §10 对应项的状态改 ✅，并补上实测基准值（按钮尺寸/颜色/间距），供后续回归比对。

### 第 6 步（强制）：端到端验证功能行为，不能只验 DOM 样式

> [!warning] 2027-01 D2/A12/C2 批次教训
> 只做了 CDP 渲染/样式/菜单交互验证就标完成，后端行为（Restore 真回滚磁盘、Stop 真中止、
> autopilot 真免卡、deny 真优先）全部未验——**「长得像」≠「用得对」**。

| 检查                | 做法                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| 真实触发 agent turn | 受控提示词走完整流程；发前备份输入框草稿、测后恢复；聚焦失败先 `_open_panel.js`                                                                |
| 后端确实生效        | 查 `code_run.log` / `~/.king/logs/llm.log` 的命令处理与工具结果，不能只看前端 React state/localStorage                                         |
| 正向 + 反向 + 边界  | 正向（autopilot 免卡、Restore 回退磁盘）／反向（Supervised 仍弹卡、deny 仍阻断、纯文本点 Cancel 不弹框）／边界（回滚后 Redo、切模式免 reload） |
| 状态闭环            | 三路都过才把 §10 从 🟡 升 ✅ 并注明「端到端已验证」；未过则修 bug 重跑，不带未验行为提交                                                       |
| HMR 自查            | `read_lints` + 确认最后一次热更新后 `code_run.log` 无 `ReferenceError`（HMR 分批的瞬时报错须以恢复后实测为准）                                 |

### 2027-01-02 实测批次：D2 / C2 / A12 三路验证闭环 + 顺带修复的 3 个真实 bug

| 项            | 正向                                                                                                                                       | 反向                                                  | 边界                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------- |
| D2 Checkpoint | turnId=8 写文件 → Restore `reverted.content=1`、磁盘删除                                                                                   | 已 restored 的 bar 按钮 disabled                      | 会话变更条「重做全部」确认弹窗写回                                    |
| C2 权限模式   | autopilot 下 `delete_file` 免卡直行、文件真删（`shouldInterrupt` verdict `allow`）                                                         | Supervised 同操作弹 `Delete File` 卡、Deny 后文件保留 | autopilot 下 `execute_pwsh` 仍弹命令授权卡（execute 永不因模式放行）  |
| A12 停止确认  | 运行态命令点 Working Cancel 弹原生 `Stop workflow?`，`Stop workflow` 真中止（`signal aborted` + llm.log terminated）；弹框 `Cancel` 则继续 | 纯文本流式点 Cancel 不弹框、直接停                    | 授权确认期间 Working bar 隐藏（`!hasPendingConfirmation`），无 Cancel |

E2E 过程中**暴露并修复的真实功能 bug**（均非样式问题，光验 DOM 永远发现不了）：

1. **`delete_file` 授权绕过**（`DeepAgentLLM.ts` / `DeepAgentChatPanel.ts`）：`shouldInterrupt` 只认 `file_path`/`path`，而 `delete_file` 实际参数名是 `targetFile`（`fs_write` 用 `filepath`），导致 `effectiveAction` 从未被调用、Supervised 下工作区内删除直接放行。新增 `toolArgPaths()` 统一提取 `paths`/`file_path`/`path`/`filepath`/`targetFile`，并同步修复审批持久化路径提取。
2. **运行态命令点 Cancel 不弹确认框**（`Chat.tsx` / `executeProgressStore.ts`）：`hasRunningToolCall` 依赖 Redux `toolCallState.status === "calling"`，但 DeepAgent 命令走 `deepagentExecuteProgress` 独立 store，不进 Redux → 判定为纯文本直接停止。新增 `hasRunningExecuteProgress()` 并入确认条件。
3. **刷新后 UI/后端权限模式不一致**（`PermissionModeMenu.tsx`）：localStorage 持久化 `autopilot` 但后端模块级变量重载后回落 `supervised`。挂载时 `useEffect` 主动同步 `setPermissionMode`。
4. **会话列表 active 行错位**（`SessionListPanel.tsx` / `TurnNavigator.tsx`）：``className={`kiro-session-list-row${isActive ? "active" : ""}`}`` 少空格，active 行 class 变成 `kiro-session-list-rowactive`，丢掉 flex/padding 使内容顶到 x=0、行高撑到 91px（谁是当前会话就错位哪行）。补空格后恢复；同类拼错在 `TurnNavigator.tsx` 一并修复。教训：class 拼接一律用 `` `base ${cond ? "x" : ""}` ``，并用 `_session_list.js`（`ok:false` 检测 class 拼错）回归。

CDP 操作坑补充：`_send_ours.js` 报 `NO FOCUSED CHAT WEBVIEW` 且 webview `visibilityState=hidden` 时，不是定位错 iframe，而是 Electron 窗口未激活——先用 Win32 `SetForegroundWindow` 激活 `[Extension Development Host]` 窗口再发；通用真实点击脚本 `_click_text.js "文本"` 可复用于授权卡/确认弹窗。

### 2027-01-02 辅助栏快拖右缘偏离：本质归因与升级决策依据

现象：快速拖动辅助栏 sash 时，右侧偶发露出一条空白带（内容右缘落后于物理边缘），拖得越快越明显；Kiro、CodeBuddy 同代底座亦有不同程度表现。

已对齐 Kiro 的应用层实现（保留）：

- `vscode/src/vs/workbench/browser/parts/auxiliarybar/auxiliaryBarPart.ts`：Kiro 主题不设 `sideBar.border`，我方用户设置 `"sideBar.border": "#00000000"` 是全透明但 truthy 色，会占 1px 透明边框使 iframe 偏移 1px。新增 `getBorderColor()` 用 `Color.Format.CSS.parse()` + `isTransparent()` 把透明色视为无边框，与 Kiro `border-width:0` 对齐。
- `continue/gui/src/kiro-theme.css`：`.kiro-code-block` 对齐 Kiro bundle 的 `contentVisibility:"auto", containIntrinsicSize:"auto 200px"`；`.kiro-chat-scroll > *` 加 `contain: layout style`（无 placeholder 高度跳变）。

CDP 实证（`_essence_probe.js` / `_resize_event_probe.js`，同口径 300px / 4ms×40 步）：

- 几何层完全一致：两边 `iframe.right == aux.right`（maxGap=0），输入区相对 webview 右缘内缩恒定（Kiro 8px / 我方 17px）。偏差全部来自 webview `innerWidth` 落后 `aux.width`（OOPIF 跨进程 IPC 固有延迟，2~3 帧）。
- 同口径滞后：Kiro `maxLag 23px / avg 3.6px`，我方 `maxLag 98~143px / avg 19~24px`。
- **A/B 证伪「DOM 规模/重排慢」**：我方 `display:none` 隐藏整个消息列表仍 `128px / 19.9px`（无改善）；Kiro 注入 1400 节点（总 5927）仍 `22px / 2.6px`（无恶化）。iframe 挂载属性、容器链 CSS、`--enable-features` 两边亦几乎逐字一致。
- **本质 = resize 派发颗粒度**：主窗口拖动节奏两边相同（aux 变化 Kiro 11 次 / 我方 10 次），但 webview 收到 resize 为 Kiro 50 次（~43Hz、每步 ~7px） vs 我方 10 次（~17Hz、每步 ~30px）。偏差像素 = 每帧位移 × 固有延迟帧数，Kiro 把尺寸变化切碎平滑推进，把同样的 2~3 帧延迟摊薄到肉眼无感。`webviewElement.ts:430` iframe 为纯 `width:100%` 无 JS 尺寸同步，故该颗粒度由 Chromium OOPIF 视觉属性同步管线决定，非 workbench 源码。
- **版本归因**：Kiro Electron 44.4.3 / Chrome 152 / V8 15.2；我方 Electron 42.7.0 / Chrome 148 / V8 14.8。唯一系统性差异是底座新两代。

降级说明与决策：应用层无法改变 IPC 派发颗粒度；升级 Electron 42→44 对症、大概率可把滞后收敛到 Kiro 量级（~20px 瞬时、非归零，Kiro 自身仍有 23px），但属换底座级别重投入（Node ABI / 原生模块 / 工作台回归），列为独立升级项，不为单一视觉细节单独启动。

---

#kiro #cdp #permission #hitl #对齐
