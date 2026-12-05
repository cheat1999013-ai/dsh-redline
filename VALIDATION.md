# 验证记录（2026-11-08）

- Bundle `dsh-redline-session` 已在 desktop profile 安装并启用；插件行 `include:ui-redline-session` 的 `fiberPhase` 为 `active`。
- `GET http://127.0.0.1:62873/api/dsh-redline/health` 返回 HTTP 200，`{"ok":true,"plugin":"dsh-redline-session","windows":0}`。
- 通过真实 HTTP API 在 Chief 私聊 Session 打开 README.md 审阅窗口：open 成功、绑定 Session ID 一致、识别为 `bot`、document 成功读取，并关闭窗口。
- 通过真实 HTTP API 在 IT-create 群聊的 Chief 成员 Session 打开同一文档：open 成功、绑定 Session ID 一致、识别为 `group` 且 roomId 与群组匹配，并关闭窗口。
- 真实 HTTP API 的独立审阅页返回 HTTP 200，内容包含待发送批次控件；请求结束后关闭窗口 ticket。
- 客户端审阅卡片使用应用内 React portal 浮动窗口；拖动标题栏通过 pointer capture 更新位置并限制在应用视口内，背景仍可交互，窗口可调整大小。嵌入的同源 iframe 使用 `/api/dsh-redline/window?ticket=...`，桌面版通过 `dsh-app://app` 代理到当前 Host。关闭浮动窗口会发送 `/api/dsh-redline/close` 释放写入权；不调用 `window.open` 或系统浏览器。
- 宿主 `dsh-app://app/api/...` 代理逻辑已核对；真实 HTTP 审阅页返回 200，`X-Frame-Options` 为空，CSP 没有 `frame-ancestors` 限制，`connect-src 'self'` 允许 iframe 同源 API 请求。插件实例重新启用后，私聊与群聊各自通过真实 HTTP API 打开并读取审阅页，均返回 200，绑定 Session ID 与群组识别正确。
- `node --test --test-reporter=spec tests/client.test.mjs tests/review.test.mjs tests/review-ui.test.mjs`：32 项通过。新增群组回合边界交付、旧回合过滤及旧请求未完成时仍取得新回合报告的竞态覆盖。
- 当前 Redline 0.1.7 候选验证（2026-11-25）：群聊成员文件由最近一条直接用户消息起算，跨内部 relay 回合保留，新的直接用户消息重置范围；旧日志缺失用户消息时间时回退到最新群回合。完整门禁 `node --test --test-reporter=spec tests/client.test.mjs tests/review.test.mjs tests/review-ui.test.mjs`：33/33 通过；5 个 JS 文件 `node --check` 通过。新增回归先复现 0.1.6 将当前用户请求之后的交付误滤掉，再通过。
- 0.1.7 临时 ad-hoc 验证：在本机临时目录创建验证脚本，运行 3 项聚焦测试，断言新用户请求边界保留对应文件、可见群 Session 正确、下一条请求排除旧交付；3/3 通过，退出码 0；临时脚本已清理。该临时验证补充专项信号，不替代上方完整 33 项测试。
- 0.1.7 包归档 `dsh-redline-session-0.1.7.tgz`：8 个归档文件逐字节匹配源码，SHA-256 `266ff6ea096b0678a9643aba1c6677dc114a8453c1918f194b7d57fc9c07c7b6`。桌面进程仍在执行 Bot 工作，尚未重载，也未声称桌面可见验收通过。
- 0.1.6 包归档 `dsh-redline-session-0.1.6.tgz`：8 个归档文件逐字节匹配候选源，SHA-256 `38379ebb37bc4524e9c310f8b10b23652e4d6a092c9b20d292f1382cf0b3f7a3`。桌面 profile 的插件路径是指向工作区的 junction，`package.json`、`lib/client.js`、`lib/index.js` 哈希与候选一致；运行进程尚未重载修改，桌面端可见卡片及批注交互仍未验收。
- 0.1.7 独立只读审查：审查服务端新请求边界及新增回归，未发现具体可达缺陷；独立全量运行三份测试，33/33 通过。归档哈希复核一致。审查范围不含桌面 0.1.7 重载与可视交互；依赖真实 Host 事件具备时间戳，其他群路由仍需在重载后验收。

## 2026-11-28 lq-create 作者与文章过滤：回归通过，重启后服务策略已核实

- 用户要求：本群仅显示 lq 的文章 Redline，排除 lq-X 的全部文件。无需用户逐篇指定文章。
- 服务端 `lib/index.js` 按群名限定作者 lq，并将文章限定为 `01_成稿` / `02_待发布` 内的 Markdown 文件；返回 `allowOwnFiles: false` 与 `allowedAuthors: ['lq']`。客户端 `lib/client.js` 在取得策略前不显示本回合文件，即使没有 sessions store 也取得策略，并二次过滤成员作者。
- 前一阶段完整回归已通过 37/37：`node --test --test-reporter=spec tests/client.test.mjs tests/review.test.mjs tests/review-ui.test.mjs`。覆盖采集成员、本回合报告、lq 文章保留、目录/扩展名/Windows 路径、其他群原行为及缺少 sessions store 的策略分支。本轮没有重复运行已完成的测试；旧版 33/33 不是本次结论。
- 前一阶段插件重载两次遇到 `atomic-write: timed out waiting for the writer lock`；当时未确认新代码载入，没有强拆锁或修改 ACL。
- 本轮会话已重启。通过只读 HTTP 工具请求当前 Host 的 `/api/dsh-redline/group`，使用 lq-create 的 room ID 并带 `refresh=1`，得到 HTTP 200：`{"kind":"group","roomId":"session-68f9329f-b29b-49b8-af23-b286a6758985","roomName":"lq-create","allowOwnFiles":false,"allowedAuthors":["lq"],"latestTurn":5026,"members":[]}`。这证明本次后端策略已实际加载；该次返回没有可展示的成员交付，不把空列表当作 lq 文章已在界面显示的证据。
- 本轮 curl 命令仍在工作区准备阶段被 `CouldNotAutoloadMatchingModule`（`Get-Acl` / `Microsoft.PowerShell.Security`）拦住，工具返回 `COMMAND_FAILED; effects: none; retry: never`；上述 HTTP 200 来自独立只读 HTTP 工具，不是 curl 的结果。没有重试该命令或改动权限。
- GUI 可视核验仍待完成：当前根页面要求认证，且没有可用浏览器控制/DOM/截图能力。本轮未见真实卡片渲染、未操作文章窗口，也未发送测试批注。服务策略核验与 37 项回归不替代实际客户端显示/交互验收。


## 本次：旧文档卡片残留与刷新中断修复

- 修复范围仅为客户端报告刷新链路：同一 Session 的缓存更新会通知已挂载卡片；观察到新回合时立即撤下旧回合成员文档卡片；最新回合在后端延迟或临时请求失败时每 5 秒继续强制刷新，旧回合停止轮询。不改原 MD、批注文件、群作者策略或已打开审阅窗口的会话绑定。
- 新增 3 项回归先在旧代码上运行，3/3 失败，分别复现跨回合旧卡片未通知、延迟交付超过原重试次数后漏刷、临时失败超过原重试次数后不恢复。修复后运行三份完整测试：40/40 通过；断言延迟出现的新卡片实际向 open 接口发送 new.md 路径，而非 old.md。
- 6 个 JS/MJS 文件通过 node --check，review.html 内嵌脚本解析由完整测试覆盖。未修改 lib/index.js、lib/storage.js 或 lib/review.html。
- 当前 desktop profile 的 dsh-redline-session 是指向本目录的 junction；修复前运行中后端 health 返回 200，lq-create 策略生效，最新请求边界后无符合策略的新文章时 members 为空，因此不能用历史文章冒充本次新交付。
- 桌面只读观察已成功，且精确读取输入框为空；前台 Ctrl+R 已由驱动确认送达，但这不证明客户端模块已重载。后续窗口最小化，无法继续确认真实新文章卡片与批注窗口；没有重启宿主、没有发送测试消息或批注，真实界面端到端验收仍待窗口恢复并加载修复后完成。

## 继续验收：运行中宿主与桌面审阅

- 当前宿主 `/plugins/events` 发布 Redline 客户端 revision `2d5ef0035550`，对应客户端资源返回 HTTP 200，并包含磁盘上完整的修复版 `lib/client.js`。此检查证明宿主已发布新版，不单独用于证明桌面渲染进程执行了哪个 revision。
- 真实桌面 `AI漫剧` 群的三个 Redline 卡片与当时群接口返回的 Markdown 文件一致。点击 `ep01_shots_v2.md` 后，浮窗标题和文档路径均对应所选文件；另通过真实审阅 API 验证正文和磁盘原文一致，且绑定正确的群成员会话。测试浮窗已关闭，健康接口确认 `windows: 0`。
- `lq-create` 最新检查为第 6154 回合，接口返回 `members: []`，未发现该回合符合作者及目录规则的文章。因此尚未用该群的新文章在真实桌面复现并确认跨回合换卡；三项自动回归已覆盖该刷新行为。未发送消息或批注，也未重启宿主。


## Bot 大量 Markdown 误识别修复

- 原因：客户端把本回合显式交付与整个工作区的 Markdown 改动合并，内部文件仅按四个固定文件名排除。
- 现在显式交付优先；已有交付（包括非 Markdown 交付）时不再追加无关改动。Bot 私聊只展示显式交付的可审阅文档，不查询工作区改动；普通会话无显式交付时保留改动回退，群成员交付继续使用原请求边界。
- 私聊与群成员共用内部路径和文件名过滤，涵盖记忆、身份、心跳、技能、语言变体、日志、缓存及临时目录。不按数量截断多篇真正交付；文档若放在这些内部目录，即使显式交付也不生成卡片。
- 新增 6 项回归先在旧代码上运行，6/6 失败；修复后另补 4 项边界检查，完整三份测试 50/50 通过，6 个 JS/MJS 文件通过 node --check，git diff --check 通过。包含 Bot 80 个改动不生成卡片、迟到显式交付撤下原改动候选、私聊当前及历史 segment 的类型识别、群成员多篇文章不截断和 Windows 路径过滤。
- 只读抽查 4 个 Bot 的最近 128 个日志压缩帧：lq-operation 样本有连续多轮 workspace/changes 而无对应显式交付；此抽查不用于断言所有 Bot 都存在相同情况。抽查仅统计交付与改动事件，未输出消息正文；未发送测试消息或批注。
- 当前 desktop profile 的依赖仍是指向本源码目录的 junction。检查时未发现 DeepSeek Harness 进程，原端口健康请求连接失败；本次未启动宿主、未验证新版真实 Bot 界面加载。未修改 lib/index.js、lib/storage.js 或 lib/review.html。
