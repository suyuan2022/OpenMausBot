# OpenMausBot · suyuan-v2 分叉说明与状态

> **接手先跑**：`node scripts/suyuan/status.mjs`（离线加 `--offline`）。线上版本、bot 模型分布、虚拟机主开关、远端分支、工作区脏状态与最近提交均由脚本现查，**本文件不抄动态数字**。
>
> **长期维护与扩容规则（防膨胀、防过时）**：
> 1. **小改写一行，大改拆文档**：普通改动在「保留的能力」加 1 短行（写清“为什么留 + 上游去向”，单行不超过 260 字）；涉及超过 3 条规则或跨 3 个以上模块的大特性，规格拆到 `docs/suyuan/<主题>.md`，表格「主要位置」列只放该文档链接。
> 2. **短命项带日期，长周期不催办**：只有「等夙愿真机确认」「近期要做」每条必须用 `[YYYY-MM-DD]` 标日期（超 14 天、缺日期或日期无效由 `status.mjs` 提醒）；其余长期小节只统计条数，不催办。
> 3. **退场留一行墓碑**：交还上游或刻意删掉的能力，从「保留的能力」挪进「已定论与退场记录」留一句原因，防后续重造。
> 4. **跨处分工**：日常使用现象、夜巡自动发现的 bug 与生效追踪全放 `~/suyuanos/04 进化实验室/dogfood/OpenMausBot.md`；本页只管仓库改动索引、红线、上线待验与拍板结论；`~/Documents/omb-wt/待办.md` 已于 2026-11-13 停用归档。

## 保留的能力

自建代码隔离在 `server/suyuan/`、`shared/suyuan/`、`src/suyuan/`、`scripts/suyuan/` 与 `public/suyuan-push-sw.js`，所有上游接入点由 `server/suyuan/wiring.test.ts` 守卫。开发与隔离验证纪律见 [`CLAUDE.md`](./CLAUDE.md)。

| 模块 | 为什么留（解决什么问题） | 主要位置 | 上游去向 |
|---|---|---|---|
| 分叉运维、守卫与更新源 | 增量 CI、自动发包、零中断部署（装完顺手重开 MacBook 上的 MausBot Safari，11-26 他说 Cmd+Q 关不掉）、隔离真机测试；更新检测指本 fork | `.github/workflows/suyuan-*.yml`、`scripts/suyuan/`、`wiring.test.ts`、`update-check.ts` | 仅自用 |
| 自建网页推送（Web Push） | 闭源 iOS App 无法自托管推送；Safari PWA 收通知，撤销设备时退订 | `public/suyuan-push-sw.js`、`server/suyuan/web-push*.ts`、`src/suyuan/*web-push*` | 可问上游 |
| 关闭投机预总结 | 默认 `OMB_WARM_SUMMARY=0`，防抢跑折叠丢上下文，其余交上游原生 | `server/suyuan/register.ts` | 仅自用 |
| ACP 额外目录穿透 | 让 Antigravity 等非 Claude 引擎读工作区与共用技能并隔离会话键 | `server/suyuan/acp-extra-dirs.ts` | 候选提 PR |
| 禁用 Antigravity 内置搜索 | 在 `session/new`/`load`/`resume` 一律禁 `search_web`（保留 `run_workflow`），防慢搜绕开 `web-tools` | `server/suyuan/antigravity-disabled-tools.ts` | 仅自用 |
| 附件缓存与接入小修 | 单人模式图片/头像长缓存 + SW 1GB 本地缓存池省带宽；Codex 别名；`screenMcpServers`；热重载 | `server/suyuan/attachment-cache.ts`、`public/suyuan-push-sw.js`、`codex-official-alias.ts`、`config-reload*.ts` | 缓存候选提 PR |
| Claude 5.6 | 上游清单没有 5.6：排在 5.5 前（`sonnet` 档随之用 5.6），下载的新清单也补上；Claude Code 2.1.325 不认识 5.6，由我们把单次输出上限提回 12.8 万（12-22 他定不升级它） | `server/suyuan/claude-5-6.ts` | 上游和 Claude Code 都认识后删 |
| 自动化汇报与触发增强 | 定时/派活首轮立即汇报与恢复；纯文本免模型提醒、`check_first`、`run_with` | `server/suyuan/automation-report-turns.ts`、`plain-reminder.ts`、`check-first.ts`、`run-with.ts` | 仅自用 |
| 停轮、中文喊停与切模型 | 喊停不连坐队友；中文停手口令防抢答；派活单次指定 `model_selection` | `server/suyuan/stop-turn-only.ts`、`chinese-stop.ts`、`handoff-model.ts` | 仅自用 |
| Chief 只读队友对话 | Chief（荔枝）用 `team_threads` / `team_thread_read` 只读队友进展 | `server/suyuan/chief-read-*.ts`、`thread-facts.ts` | 仅自用 |
| 瘦身版「一个 bot 一个家」 | 保持 1 bot 1 家门面与未读逻辑，且零改动 `Sidebar.tsx` / `ChatView.tsx` | `server/suyuan/home.ts`、`src/suyuan/home.ts` | 仅自用 |
| 精简收件箱（Inbox） | 只留待处理与未读；屏幕露出即清、同定时任务新顶旧、多设备实时同步、手机右上角图标按钮、整屏页与左滑标完成、后台双向已读与中文空态 | [docs/suyuan/inbox.md](docs/suyuan/inbox.md) | 仅自用 |
| 手机排版与表格稳定 | 宽排气泡、表格稳定与独立整宽卡片、防撑宽、未读分割线即时标记；往上翻时上方图片加载变高不再把画面挤走（11-26） | `src/suyuan/wide-replies.css`、`steady-tables.css`、`table-plate.ts`、`divider-seen.ts`、`steady-images.ts` | `steady-tables` 候选提 PR |
| 手机手势与控件开关 | 键盘贴合、右滑返回（11-26 放宽：左边 44 像素内起手、斜 60° 内都算）、禁整页缩放、默认隐藏语音钮与任务步骤卡片（可开） | `src/suyuan/keyboard-fit.*`、`swipe-back.ts`、`no-zoom.*`、`voice-button.ts`、`skill-burger.*` | 仅自用 |
| 手机列表（11-25 他点名要回） | 置顶和主控并排成方块、长按出菜单；按最新消息排；时间写昨天/星期/日期；干活不挂点、只剩未读绿点；行尾不挂模型；手机端上次点开的会话不变灰底 | `src/suyuan/hero-pins.ts`、`HeroTiles.tsx`、`phone-tiles.css`、`list-order.ts`、`list-clock.ts`、`quiet-dots.ts`、`quiet-rows.css` | 仅自用 |
| 打开快、落在最新 | 电脑重开先盖上次画面再无缝接上；点通知直接开那个对话，不先经过上次的；打开对话一律落在最新一条；从干活的 bot 切过来不带「工作中」行淡出（11-26） | `src/suyuan/boot.ts`、`last-frame.ts`、`push-resume.ts`、`open-at-latest.ts`、`TurnPresence.tsx` | 仅自用 |
| 手机冷启动直达首页、一次往返 | 12-03 他问重开为什么进上次对话还卡很久：手机落在列表且先出上次的列表，启动并行拉列表不再拉第二遍，列表瘦身，打开对话一次请求填满屏 | [`docs/suyuan/phone-cold-start.md`](./docs/suyuan/phone-cold-start.md) | 仅自用 |
| 简洁聊天显示 | 英文过程句不显示（11-15 定保留；按轮判断，群聊同样，附件、置顶、链接表格留着）；中文标点贴星号的加粗补成加粗；干活只剩一组点（含形状头像）；群聊名居中浮起；一家一对话下不出现顶栏「+」、收件箱不写「在 主对话标题」 | `src/suyuan/quiet-english.ts`、`cjk-strong.ts`、`quiet-status.css`、`home.ts`、`even-sides.ts`；小补丁见 `wiring.test.ts` | `cjk-strong` 候选提 PR |
| 收掉几处多余 | 聊天顶上「之前的消息」卡片和压缩摘要卡片（含「开个新对话」）不再出现，压缩照常；输入框旁的上下文用量仪表盘按钮在手机与电脑端均隐藏（11-26 手机、12-01 电脑圈出要去掉） | `src/suyuan/no-clutter.css` | 仅自用 |
| 中文语言包补齐 | 界面不再冒英文；统一叫法（机器人、主控机器人、对话、定时任务、列表、任务步骤卡） | `src/locales/zh.json`、`src/suyuan/zh-complete.suyuan.test.ts` | 候选提 PR |
| Gemini 思考过滤与断连重试 | Antigravity 机器人写进回复的英文思考只留正文（同 v1，只在服务端存回复时处理，别的机器人和共用的显示过滤不碰）；Argon 不给高档思考；Antigravity 临时断连或 502 等 1.5 秒重试一次，已动手、已出字或服务端说明了原因的不重发，证书错误不算临时 | `shared/suyuan/thought-leak.ts`、`server/suyuan/argon-thinking.ts`、`acp-resilience.ts` | 仅自用 |
| 补发历史不带旧图 | 新开会话补发历史时，旧图只写成「他在这条发过图、文件在这、要看自己打开」，不再塞进这一轮（上游会重新附上，真 Claude 实测图旁写明「旧图」仍会当成刚发的）；bot 重新打开他发过的图不再当回图挂出（11-27 荔枝把昨天的图当成刚发的，还让他重发） | `server/suyuan/replay-images.ts` | 候选提 PR |
| 网页提速与顺滑度优化 | 压缩缓存、SW 缓壳/脚本/1GB 图片、首绘前贴皮肤消黑闪、去滚动遮罩+14px 轻顶边、视窗滤隐身工具行防白屏跳底漏段、首屏分流瘦身与不等品牌应答 | `http-compress.ts`、`slim-tail.ts`、`smooth-scroll.css`、`fast-hydrate.ts`、`brand-soon.ts`、`index.html` | 压缩与滚动稳定候选提 PR |
| 飞书式原生语音转文字 | 点麦克风切出「左键盘 + 中右宽条『按住 说话』」底栏，按住深蓝气泡实时出字、上滑取消、松手二遍整理确认后点 ✓ 发送（留语音模式，填入输入框切回键盘）；优先火山豆包流式 2.0 + 热词自学习与撤销 | `server/suyuan/volc-asr.ts`、`asr-vocab.ts`、`tingwu-asr.ts`、`src/suyuan/FeishuVoice.tsx` | 仅自用 |
| 回复中默认停止并发送 | 不支持中途插话的 1:1 引擎（如 Antigravity）在回复中发消息默认走 `restart` 自动停轮并发送，等待上轮收尾期间不再闪出「停止并发送」灰条，消息直接留聊天中；Ctrl/⌘ 或发送下拉仍可切排队 | `src/suyuan/follow-up.ts`、`server/steer-queue.ts` | 仅自用 |
| 公网配对默认关闭与开窗 | 公网配对入口默认 403 拒绝（已登录态零影响），需绑新设备时仅本机开限时窗口（默认 5 分钟自动关） | `server/suyuan/public-pairing-gate.ts`、`scripts/suyuan/public-pairing.sh` | 仅自用 |
| 自动任务免打扰与防空推 | 自动任务与失败通知 00:00–10:00 攒到 10 点统一发，等队友中间轮不单独推手机，进度句粘 NOTHING NEW 判安静并剥开头进度句 | `server/suyuan/automation-quiet-hours.ts`、`automation-report-turns.ts` | 仅自用 |
| 显式分段多气泡独立入库 | 约定独立行 `<<<SPLIT>>>` 服务端拆多条独立消息（覆盖定时任务投递与 1:1 聊天，限 8 条防刷屏，代码块与群聊不误拆），整轮仅 1 次推送/收件箱指首条，后续定时气泡隐抬头紧凑叠排、流式藏标记无重影 | [docs/suyuan/multi-bubble-split.md](docs/suyuan/multi-bubble-split.md) | 仅自用 |
| 续接防历史泛滥与全引擎预算守卫 | 修压缩后断层把上千条旧消息当未读回灌的 2 轮死循环，给未读补发设硬上限并自愈旧游标；ACP 媒体链接只扫最新用户消息防旧图重挂；全引擎按上限先裁历史与召回保最新提问不被截断 | `server/suyuan/unseen-prompt-guard.ts`、`delta-context.ts`、`resume-plan.ts`、`acp/core.ts` | 候选提 PR |

## 硬红线与仓库外依赖

- **代码与验证红线**：**绝不改动** `src/components/Sidebar.tsx` 与 `src/components/ChatView.tsx`；严禁验证时碰生产 `lizhi-vm:8799` 与 `~/.openmausbot`；严禁在文档或日志输出密钥/token。
- **回滚不动的仓库外依赖与迁移**（`deploy-vm.sh --rollback` 只换程序不动配置；旧版回退包 `0.1.149-suyuan.65` 与 `suyuan-v1-archive` 作兜底；新增一次性迁移或补丁按“日期 + 位置 + 目的 + 备份/版本”追加）：
  - **2026-11-13，Claude 会话保留**：虚拟机 `~/.claude/settings.json` 设 `cleanupPeriodDays: 3650`（防默认 30 天删旧会话影响回搜原文；备份 `settings.json.bak-20261113-keep-sessions`）。
  - **2026-11-24，`lcu` 非 Claude 补丁**：虚拟机 `~/.local/share/lcu/current/adapters/claude.mjs`（当前 `lcu 0.13.5-7d17e28f4418`）打了 `fallbackNonClaudeContext`，供 Antigravity 调 `lcu`；升级 `lcu` 时复核。
  - **2026-11-24，群聊路由迁入原生配置**：原 `suyuan-room-router.json` 参数已迁入 `config.json` 的 `decider`（备份 `config.json.bak-20261124-suyuan-v2`）。
  - **2026-11-26，深度研究头像**：表情「思考」在菱形这类头像上一直显示成三个点，改回默认（备份 `bots.json.bak-20261126-deep-research-face`）；虚拟机加 `~/.openmausbot-releases/desk-app-host`（内容 `macbook`），删掉即停用装完重开。
  - **2026-11-26，北京中转机隧道保活**：`bj-relay` 加 `/etc/ssh/sshd_config.d/60-tunnel-keepalive.conf`（ClientAliveInterval 15×3），防虚拟机断线后死会话占住 18799/18813 致 `bot.tokenic.cn` 打不开；撤销删该文件后 `systemctl reload ssh`。
  - **2026-12-01，豆包流式 2.0 语音凭证**：虚拟机 `~/.config/bean-inbox/volc-asr.json`（权限 `0600`，不入库），供飞书式语音转文字连火山豆包流式 2.0；删掉即自动回退通义听悟。
  - **2026-12-03，固定测试环境 `test.bot.tokenic.cn`**：DNSPod 加 A 记录指 `82.157.117.245`，`bj-relay` 配 Nginx+Certbot，虚拟机常驻 `com.lizhi.omb-test-serve`/`com.lizhi.omb-test-bj-relay`（`~/.openmausbot-test`，禁用定时任务与推送）；`scripts/suyuan/deploy-test.sh` 一键同步。

## 上游同步与跳过清单

- **同步节奏**：每 1–2 周手工合一次 `upstream/main`（底座版本与同步日期见 `status.mjs`）。
- **待定给上游提 PR 的通用修复**：`acp-extra-dirs`、`steady-tables.css`、`attachment-cache`（开不开由夙愿定）。
- **合上游时明确跳过 / 不拿的项**（决定跳过某条上游改动时，记清特征与原因，防下次误合）：
  - **聊天内展示压缩过程卡片**（如旧上游 `a5cf727f6` 类改动）：夙愿不要在聊天流里看到压缩过程提示卡片。
  - **补发历史时把旧图作为图片重新附上**（上游 `extractReplayImages`，测试「sends an earlier image as native pixels again」）：我们改成只留文件路径，上游再改这块时保留我们的做法，改过的上游测试照我们的预期合。
- **合上游时的中文包**：`zh.json` 冲突以我们的译文和叫法为准，键顺序跟 `en.json`；上游新加的键当场补译，`zh-complete` 测试钉住不缺键。

## 等夙愿真机确认

- `[2026-12-03]` **正式服上线后日常复核**：确认正式服上 Antigravity 回复中发消息触发默认停止并发送不再闪「停止并发送」灰条、后续发版时 iPhone 主屏幕 App 自动切新版、以及 1 GB 本地图片缓存长期使用的稳定性。

## 近期要做

- `[2026-11-25]` **iPhone 语音输入回来黑屏**：模拟器已复现（回来时系统打开一个空窗口），方案见 [`docs/suyuan/ios-blackscreen.md`](docs/suyuan/ios-blackscreen.md)；等真机 R1–R3 和语音识别 A1/A2 拍板。

## 碰到再说与长期专题

- **聊天流待买/待办卡片体验**：已在 T3 线程「OpenMausBot 交互与待办体验优化」待聊；定稿后若跨模块则拆到 `docs/suyuan/`。
- **记忆写入分层（未设计）**：bot 学到的偏好目前一律写进 `aboutMe`，规矩类如何分流到 `everyBotRules` 待设计。
- **部署失败自动回滚真机演练**：目前只用假命令测过，后续有隔离演练窗口时补一次。
- **本机测试有几条本来就红**（2026-11-27 起，在 `dd3555ee7` 上同样红）：`server/drivers/claude.test.ts` 4 条（MacBook 自己的 `~/.claude` 设置串进测试）、`server/index.test.ts`「parks the turn at the wait ceiling」；碰到先在基线提交上跑一次再判断。
- **日常低频现象观察**：跨 bot 记忆不同步、排队文案、非 Claude 的 `run_with: haiku` 等现象统一归口 `~/suyuanos/04 进化实验室/dogfood/OpenMausBot.md`，碰到升级到线再进本页「近期要做」。

## 已定论与退场记录

- **手机重开盖上次对话的静止画面（2026-12-03 退场）**：真机上这张点不动的画面挡 3.5 到 4 秒，掀开时滚动位置还会跳。窄窗口不再保存和显示它，改为先出上次的机器人列表（真状态，可点可滑）；宽窗口保留。
- **补发旧图旁加出处说明（2026-11-27 退场）**：`.73` 在每张旧图前紧挨一句「来自哪条旧消息、不是这次发的」，真 Claude 实测 3 次仍 1 次当成刚发的，`.74` 改为不带图、只留文件路径。别再用旁注的办法修。
- **聊天顶栏保持无底色（2026-11-26 定）**：做过实色底加细线（Gemini 第 4 组 A），他看对比图说要现在这样：顶上没底色、内容从名字后面穿过去渐淡。他嫌「虚化」的是绿色原生 App 的磨砂顶栏，不是网页版。
- **不做改名对外分发（2026-11-24 定调）**：T3 线程「老板个人助理私教定位与方案评估」已给出结论——不走删 `enterprise/` 改名对外维护发行版，本改造版只自用与演示；私教走定制服务。
- **Antigravity 中途发消息进队列（2026-11-19 定维持现状；2026-12-02 前端改为默认停止并发送）**：谷歌 ACP 桥未暴露中途插话接口，底层维持现状，前端发消息默认改走 `followUp: "restart"` 自动停轮并发送。
- **v2 退场 — 群聊路由与自建压缩栈**：`room-router`（改用原生 `decider`）、`steady-prompt` / `native-compact` / `compact-volatile`（改用原生压缩 + `OMB_WARM_SUMMARY=0`）。
- **v2 退场 — 重度界面与消息流魔改**：`Sidebar.tsx` / `ChatView.tsx` 补丁、`tray-at-finger`、`relay`、`BackgroundRunBar`、`PassedOnFrom`。11-25 与 12-01 他先后要回置顶方块、`last-frame`、`quiet-english`、`quiet-status` 与手机右上角 `PhoneInboxButton`，均不改那两个文件重新接回（见上表）。
- **v2 退场 — 后台与收件箱重补丁**：`recent-work`、`waiting-on`、`self-thread`、`relay-gate`、`idle-archive`（收件箱只保留轻量的已读离开与整屏页）。
