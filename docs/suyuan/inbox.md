# 精简收件箱（Inbox）

## 解决什么问题

上游收件箱有几处和日常用法不合的地方：已读消息会留在列表里占位置；定时任务正常汇报不给主对话挂红点，点进对话看完后收件箱仍长期积压；同一个定时任务跑多次会不断叠新行；多设备之间清掉后不同步；手机端没有鼠标悬停按钮，没法顺手单条划掉。

## 行为规格

1. **只留待处理与未读**：列表里只保留「需要你回应」和未读的普通消息（`info`）。点开阅读页后，退回列表时已读消息立刻清出（阅读页打开期间不跳走）；补齐中文空态。
2. **屏幕露出即标已读**：打开对话时屏幕上已经露出的消息、或长对话里滚过的消息，前端通过 `POST /api/inbox/seen` 报给服务端标已读，不依赖主对话有没有红点；还没滚到的更早积压条目保持未读。用户在该对话发新消息时，服务端也会把之前的未读条目一并清掉。后台标签页、手机被列表或全屏收件箱盖住时不误标。
3. **同定时任务新汇报顶旧**：定时任务写入收件箱时带 `routine:<routineId>` 键与 `messageId`，同一任务来新汇报自动顶掉还没处理的旧行；点条目直接落到那条消息。
4. **后台任务双向已读**：在主对话或后台执行线程任意一边看完，另一边对应的收件箱条目一并标已读。
5. **多设备实时同步**：收件箱变更通过 WebSocket `inbox.changed` 帧立即广播（绕开后台标签页会暂停的动画帧队列），手机与桌面同步清零。
6. **右上角收件箱图标、手机整屏独立页与左滑标完成**：手机与电脑简约模式的列表里，收件箱以圆形图标按钮移到顶栏右上角（有待处理/未读时亮红点、不占一行），不改 `Sidebar.tsx` 通过 Portal 挂入顶栏；手机端点开后整屏覆盖，关掉回机器人列表，只点条目进对话；普通消息行支持左滑直接标完成（避开左缘 44px 右滑返回手势，不作用在「需要你回应」和已完成行）。
7. **明确不做（2026-11-30 夙愿确认）**：条目开头的定时任务名保持原样，不剥离、不改短。

## 模块与接线

所有上游接入点均由 `server/suyuan/wiring.test.ts` 守卫，**零改动** `src/components/Sidebar.tsx` 与 `src/components/ChatView.tsx`。

- **自建模块**：
  - `server/suyuan/inbox-read.ts`：按可视消息集合解析/判定已读（兼容无 `messageId` 的旧行）与后台任务双向已读。
  - `src/suyuan/inbox-unread.ts`：过滤已读项、退出阅读页即清、监听 `suyuan:inbox-changed` 刷新。
  - `src/suyuan/inbox-seen.ts`：监听对话滚动容器（`.glass-scroller`）与消息露出，带防串对话和遮挡守卫。
  - `src/suyuan/inbox-swipe.ts`：手机端 `info` 行左滑标完成手势。
  - `src/suyuan/phone-inbox.ts`：手机整屏独立收件箱页。
- **上游最小接线**：
  - 协议与后端：`packages/phone-protocol/src/wire.ts`（`inbox.changed`）、`server/automation-reports.ts`、`server/host/place-inbox.ts`、`server/host/team-messages.ts`、`server/routes/inbox.ts`、`server/request-auth.ts`、`server/index.ts`。
  - 前端：`src/state/inbox.ts`、`src/state/store.tsx`、`src/suyuan/use-suyuan.ts`。

## 验证覆盖

- 单元测试与守卫：`server/suyuan/inbox-read.suyuan.test.ts`、`src/suyuan/inbox-seen.suyuan.test.ts`、`src/suyuan/inbox-swipe.suyuan.test.ts`、`src/components/inbox/InboxPanel.dom.test.ts`、`server/suyuan/wiring.test.ts`。
- 跨端联调：隔离数据目录与独立端口起服务，双开无头浏览器（手机 390×844 + 桌面 1180×760），验证逐条滚动/打开清零与对端免操作同步。
