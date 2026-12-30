---
title: 会话与文件变更存储对齐 Kiro 的优化方案
aliases:
  - 会话存储重构
  - changedFiles 快照化
  - .king 目录统一
  - BRAND_DIR_NAME
  - messages.jsonl
  - snapshots 内容寻址
tags:
  - vscode
  - kiro
  - continue
  - 会话存储
  - diff
  - 快照
  - 内容寻址
  - 重构记录
created: 2026-12-30
related:
  - "[[10-Kiro从Continue到自研的演变对照]]"
  - "[[05-Continue的Diff生成与渲染]]"
  - "[[13-工具卡片路由与状态模型对比]]"
  - "[[00-总览-MOC]]"
---

# 会话与文件变更存储对齐 Kiro 的优化方案

> [!abstract] 一句话
> 把 Continue 的「会话正文内联在 `<sessionId>.json` + changedFiles 内嵌整份内容 + 额外 diffSnapshots」三处重复存储，重构为 Kiro 式的「`<workspaceHash>/sess_<sessionId>/{messages.jsonl, changedFiles.json, snapshots/}`」：正文按 JSONL 分行、文件变更按内容 sha256 寻址去重、diff 直接复用快照；全局根统一切到 `~/.king`，所有目录引用收敛到单一常量 `BRAND_DIR_NAME`。历史数据不迁移。

> [!info] 背景与动机
> 围绕「按 workspace 查会话 → 按 sessionId 查文件变更 → 存储体积/IPC/内存开销 → Kiro 对照实现」的连续分析，确认 Kiro 用「内容寻址快照 + URI 引用」而非整包 JSON，且不做 gzip 压缩、靠 sha256 内容去重控体积。本笔记记录最终落地方案与关键取舍。

---

## 1. Kiro 的存储模型（对照基线）

Kiro 路径 `~/.kiro/sessions/<workspaceHash>/sess_<sessionId>/`：

| 文件                                    | 作用                                                                                                                                                             |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session.json`                          | 会话元数据（`SQ` schema：`id`/`title`/`agentMode`/`workspacePaths`/`createdAt`/`lastModifiedAt`/`modelId`/`status`…），是会话存在性锚点，缺它则会话无法定位/加载 |
| `messages.jsonl`                        | 会话消息正文，每行一个 JSON 事件；工具结果里带 `kiro-snapshot-v2://sess_<id>:<snapshotId>/?originalPath=...` 引用                                                |
| `snapshots/<snapshotId>/<originalPath>` | 整份文件明文 + `.hash`（全文 sha256），按内容 hash 去重；diff 两边直接引用这里，**没有单独的 diffSnapshots**                                                     |
| `.kiro/session-index/<hash>.jsonl`      | 全局索引，记录 `sessionId → bucket`                                                                                                                              |

关键事实：

- `<workspaceHash>` = `Pu(workspacePaths)` = `sha256(归一化路径数组排序后 `\0` 拼接).hex.slice(0,16)`，空数组为 `_global`。与 Continue 的 `getWorkspaceHash`（单 workspace 字符串归一化）算法不同，两边 hash 值不可互套。
- `snapshotId` = `randomUUID().slice(0,8)`，随机 ID 不反推，靠 `messages.jsonl` 里的 URI 引用定位；URI 省略了 `~/.kiro/sessions/<hash>` 前缀，读时经 `resolveSnapshotUri` 补上（workspace hash 来自 `sessionLocations` 索引或现算）。
- diff 本身（行级 patch）谁都不存，两边整文件内容交给 VS Code `vscode.diff` 实时算；Kiro 全局只有 1 处 `vscode.diff` 调用，diff tab 重载/重启可恢复靠的是两边为真实 `file:` URI。
- 相对 Continue：Kiro 靠「传引用、按需读、内容去重」，而非压缩；没有 gzip/brotli。

> [!note] 增量发布游标（非遥测）
> `publish.cursor`（`byteOffset:seq`）是 `ActivityLogPublisher` 把 `messages.jsonl` 增量 POST 到 `runtime.<region>.kiro.dev/agents/activity` 的断点续传游标——属于会话活动流云端同步，独立于 `agentTelemetry`（OTLP 遥测，有 `telemetryEnabled` 开关可关）。无 UI 开关，仅 `us-east-1`/`us-west-2` 白名单内发布；关闭遥测不会停掉它。Continue 无此机制，纯本地。

---

## 2. Continue 原状与痛点

| 维度      | 原状                                                                                                                                                      |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 全局根    | `~/.continue`（`CONTINUE_GLOBAL_DIR` 可覆盖）                                                                                                             |
| 会话正文  | `~/.continue/sessions/<workspaceHash>/<sessionId>.json`，`Session` 内联 `history` + `title`/`workspaceDirectory`                                          |
| 列表索引  | per-workspace `sessions.json`（`BaseSessionMetadata[]`）+ 顶层 master `sessions.json`；打开 workspace 只读这一个索引，标题/时间都在里面，无需打开会话正文 |
| 文件变更  | `globalStorageUri/changedFiles/<sessionId>.json`，`turns` 每 turn 存整份 `beforeContent`/`afterContent`，顶层 `originalContent`/`newContent` 与首尾重复   |
| diff 快照 | `globalStorageUri/diffSnapshots/<sha256(filepath\0side\0content).slice(0,16)>/`，打开 diff 时另写一份，无清理机制                                         |

痛点：

- **磁盘乘性膨胀**：单文件改 T 轮占 `(2T+2)×S`（含顶层冗余与相邻 turn 的 `after[i] == before[i+1]` 重复）；实测本机 17 个 session 共 74KB（当前小），但大文件×多轮会显著放大。
- **扩展侧内存常驻**：`changedFilesBySession` 是模块级 Map，`ensureSessionLoaded` 一次性全量装入且无淘汰；gzip 只省磁盘不省内存。
- **IPC 全量传输**：`getSessionChangedFiles` 把整包内容传给 GUI，与会话数/轮数线性相关。
- **重复存储**：changedFiles 内联内容 + diffSnapshots 存了两遍。

> [!info] 已评估但未单独采用的过渡方案
>
> - 三阶段「去冗余 → gzip(`.json.gz`) → 按需/按文件 IPC」：风险低、对 GUI 透明，但不治扩展侧内存，且最终仍要引入独立快照文件。
> - 全局内容寻址 + GC：跨 session 去重更省，但孤儿快照需引用计数/mark-and-sweep，复杂度高。
> - 最终选择按 Kiro 会话内目录结构一次性重构（历史数据不迁移），对齐彻底且删会话连带清理、零 GC。

---

## 3. 新目录结构与落地改动

```
~/.king/sessions/<workspaceHash>/
  sessions.json                       # per-workspace 元数据索引（保留，含 mode/chatModelTitle/usage）
  sess_<sessionId>/
    messages.jsonl                    # 每行一个 ChatHistoryItem
    changedFiles.json                 # 文件变更索引，只存 beforeHash/afterHash/undone，不含正文
    snapshots/<sha256>                # 整份文件明文，内容寻址去重，diff 直接复用
```

### 逐文件改动表

| 文件                                                    | 改动                                                                                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/util/constants.ts`                                | 新增唯一真相源 `export const BRAND_DIR_NAME = ".king"`                                                                                                                                                                    |
| `core/util/paths.ts`                                    | 全局根默认 `~/.king`；新增 `getSessionDirName`（`sess_` 前缀）、`getSessionFolderPath`、`getSessionMessagesPath`、`getSessionSnapshotsFolderPath`、`findSessionFolderPath`；`findSessionFilePath` 改指向 `messages.jsonl` |
| `core/index.d.ts`                                       | `BaseSessionMetadata` 增加可选 `mode`/`chatModelTitle`/`usage`                                                                                                                                                            |
| `core/util/history.ts`                                  | `save` 写 JSONL、`load` 逐行读回并从索引补元数据、`delete` 删整个 `sess_<id>` 目录（连带 snapshots + changedFiles.json）                                                                                                  |
| `core/protocol/ideWebview.ts`                           | `showEditDiff` 增加可选 `sessionId`                                                                                                                                                                                       |
| `extensions/vscode/src/deepagents/changedFilesStore.ts` | 重写为内容寻址：索引只存 hash，正文写 `sess_<id>/snapshots/<sha256>`，`getSnapshotsRoot`/`indexFileFor` 按 `findSessionFolderPath` 或当前 workspace 定位，避免目录分裂                                                    |
| `extensions/vscode/src/deepagents/DeepAgentLLM.ts`      | `setChangedFilesRoot` 透传 `workspaceDir`                                                                                                                                                                                 |
| `extensions/vscode/src/extension/VsCodeMessenger.ts`    | `showEditDiff` 复用 snapshots 的真实 `file:` URI，`getSessionChangedFiles` 不变                                                                                                                                           |
| `extensions/vscode/src/commands.ts`                     | 移除 diffSnapshotStore 初始化，传入 `workspaceFolders[0]`                                                                                                                                                                 |
| `extensions/vscode/src/deepagents/diffSnapshotStore.ts` | **删除**                                                                                                                                                                                                                  |
| `gui/src/pages/gui/SessionChangesSummary.tsx`           | `openFileDiff` 传 `sessionId`                                                                                                                                                                                             |
| `extensions/cli/src/session.ts`                         | 默认根 `.king`、JSONL 解析、`clearSession` 删目录、`findMostRecentSessionFile` 扫 `messages.jsonl`                                                                                                                        |

### 常量统一（`BRAND_DIR_NAME`）

原先 `.king` 是散落在 4 个包十余处的字符串字面量，且 `gui/src/util/brand.ts` 的 `BRAND_WORKSPACE_DIR = ".micat"` 与之不一致。现已全部收敛：

- 唯一真相源 `core/util/constants.ts` 的 `BRAND_DIR_NAME = ".king"`；
- `paths.ts`、`loadSteeringRules.ts`、`getSystemMessageWithRules.ts`、`micatFileTree.ts`、`workspaceBackend.ts`、`VsCodeMessenger.ts`、`permissionStore.ts`、CLI `session.ts`、GUI 各 feature 页面全部引用它；
- `brand.ts` re-export `BRAND_DIR_NAME`，`BRAND_WORKSPACE_DIR` 保留为 `@deprecated` 别名。

> [!tip] 命名取舍
> 常量名从 `KING_DIR_NAME` → `BRAND_WORKSPACE_DIR` → 最终定 `BRAND_DIR_NAME`：表达「品牌专属目录」用途、与具体字符串解耦，且对 `~/.king`（全局）和 `<repo>/.king`（workspace）两处都无歧义。以后改目录名只需改 `core/util/constants.ts` 一行。

---

## 4. 设计要点与取舍

1. **元数据不单独建 `session.json`**：按决策保留 per-workspace `sessions.json` 索引（不照搬 Kiro 的 `session.json`，避免职责重叠）；`load` 靠 `_findMetadata` 扫所有索引补 `title`/`workspaceDirectory`/`mode`/`chatModelTitle`/`usage`。GUI 会话列表本来就读 `sessions.json`，无需打开会话正文。
2. **内容寻址天然去冗余 + 去重**：`sha256(content)` 命名使相邻 turn 的 `after[i] == before[i+1]`、顶层与 turns 首尾重复自动合并为同一文件，省略 Kiro 的 `.hash` 扫描查重；索引只存 hash，无正文。
3. **取消 diffSnapshots**：diff 两边来自 `snapshots/<sha256>` 的真实 `file:` URI，既消掉「内联 JSON + diffSnapshots」重复存储，又保留 VS Code diff tab 重启恢复能力。
4. **零 GC**：快照挂在 `sess_<id>/` 内，删会话 `rm -rf` 连带清理 `messages.jsonl` + `snapshots/` + `changedFiles.json`，无需跨 session 引用计数。
5. **目录归属一致性**：`changedFilesStore` 的 `getSnapshotsRoot`/`indexFileFor` 优先 `findSessionFolderPath` 扫描，找不到时用激活时传入的 `workspaceFolders[0]` 按同一 `getWorkspaceHash` 创建，避免「正文在 A hash、快照在 `_global`」的错配。
6. **内存治理未做**：`changedFilesBySession` 仍常驻全量内存（load 时把 hash 还原成完整内容），gzip/去冗余都不治扩展侧内存；若后续会话变大，需单独加 LRU 淘汰或按需读盘。

---

## 5. 验证与注意事项

- 测试：`core/util/history.test.ts`（18）、`core/util/history_layout.vitest.ts`（按新布局更新，4）、`extensions/vscode/src/deepagents/changedFilesStore.vitest.ts`（新增，验证内容寻址/去重/索引无正文）全部通过。
- 类型检查：core/gui/vscode 扩展本次改动文件零新增错误（仅既有 `tools/registry.ts`、`shellIntegration` 等报错）。
- 历史数据不迁移：原 `~/.continue` 下的配置、会话、以及旧 `~/.micat` feature 目录不会自动带过去，需要手动迁移或重新配置 。
- `migrateLegacyLayout` 仍保留但未触发（新根为空），可后续清理。
- 修改 `core/util/paths.ts` 后用户已开启 watch 自动转译生效；GUI 走 vite 热更新；未启动开发实例。

---

#vscode #continue #kiro #会话存储 #diff #快照 #重构记录
