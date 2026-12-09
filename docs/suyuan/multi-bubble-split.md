# 显式分段标记与多气泡独立入库（Multi-Bubble Split）

## 目标与适用范围

解决长回复与定时任务（如 10:00 晨间开场）整坨文字密密麻麻的问题：不靠硬压字数删信息，而是通过显式分段标记 `<<<SPLIT>>>`（单独占一行）在服务端拆成多条真实独立的 `Message` 入库，让每条气泡都能单独引用回复，同时保持整轮只推 1 次手机通知。

## 核心规则

1. **解析边界（`shared/suyuan/multi-bubble.ts`）**：
   - 仅当 `<<<SPLIT>>>` 单独占一行（忽略行首尾空白、大小写不敏感）且**不在围栏代码块（`` ``` `` / `~~~`）内**时触发拆分；行内反引号引用、普通短回复、Markdown 分隔线 `---` 均不误拆。
   - 保留每条气泡内完整 Markdown（加粗、列表、链接、缩进），丢弃首尾或连续标记产生的空段；单轮最多拆 `MAX_MULTI_BUBBLES = 8` 条，超出部分自动以 `\n\n` 并回最后一条，不丢内容。
2. **分场景落盘（`server/suyuan/multi-bubble.ts`、`server/index.ts`、`server/automation-reports.ts`）**：
   - **普通 1:1 对话**：`pushAssistantText` 经 `persistAssistantText` 拆成多条真实 `Message` 写入 `messages.db`，共用同一 `turnId` / `itemId`，`lastReply` 记录去标后的完整可读预览，整轮只在 `turn.completed` 触发 **1 次**推送，且记录首条气泡 ID 供收件箱定位。
   - **定时任务**：隐藏执行线程保留原始单条消息不拆（避免破坏 `extractTurnReport` 仅取 `turnTerminal` 的语义和 `brief` JSON 提取）；在 `automationReports.write()` 投递到主对话时统一拆条，首条携带附件与任务抬头，第 2..N 条标 `automation.continued = true` 且保留完整 `routineId`/`runId`/`executionThreadId`/`scheduledFor` 元数据（保证 `newestAutomationLines` 上下文裁剪与重启幂等去重正常）；整轮只发 **1 次**推送与收件箱记录（`messageId` 指向首条气泡）。
   - **群聊**：剥离代码块外的 `<<<SPLIT>>>` 为段落空行并按单条入库，避免触发 `roomTurnFolds` 把非 `turnTerminal` 的前序气泡折叠进「已工作」芯片。
3. **前端呈现与流式（零改动 `ChatView.tsx` / `Sidebar.tsx`）**：
   - `src/components/RoutineRunCard.tsx`：`AutomationCaption` 对 `line.continued` 返回 `null`，仅首条展示 `⚡ <任务名>` 抬头。
   - `src/components/chat-bubble.ts`：`simpleRowLayout` 为同一次定时任务轮次的连续文本气泡建立独立分组（`automation:<runId>:<turnId>`），使第 2..N 条紧凑叠排（4px 间距与连贯圆角），且不与前后普通气泡粘连。
   - `src/state/live-reply.ts`：`liveReplyText` 流式隐藏完整与半截 `<<<SPLIT>>>`（代码块内保留），落盘时多条气泡共享 `itemId` 直接替换流式占位，无重影。
   - `src/suyuan/quiet-english.ts`：与终态回复共享 `(turnId, itemId)` 的前序拆条气泡不被误判为英文过程句隐藏。
