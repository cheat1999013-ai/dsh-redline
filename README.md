# DSH 和 DS 机器人的redline批注插件

![Redline 审阅入口示例](docs/images/redline-preview.png)

[简体中文](./README.md) | [English](./README.en.md)

为 DSH Web GUI 提供 Markdown 文档审阅功能。普通 DSH 会话、DS Bot 私聊、群聊共用同一个 host 服务和单独浏览器审阅窗口；审阅窗口打开时固定所选 Session ID。原始文档只读，旁边生成 `<file>.md.redline.json` 数组 sidecar，版本按文档与 sidecar 内容计算（SHA-256 of UTF-8 document bytes + NUL + sidecar bytes）。

## 使用

通过 `present` 交付 `.md` 或 `.markdown` 文件后，聊天回合下方出现 `Review in Redline`；重复路径合并成一张卡片。本回合已有显式交付时，不再混入其他改动文件；普通 DSH 会话在未交付时仍可从本回合的 Markdown 改动生成入口，Bot 私聊则只认显式交付，不将后台工作区改动当成待审文章。点击后打开只显示文档及批注的独立浏览器窗口。选中一段文字填写 comment / question / change request，可保存、处理并单条或批量提交。批注消息发送到点击卡片时的会话，即使原聊天之后切换也不改变目标；群聊的 Session 沿 DS Bot 原生群转发流程工作。群聊卡片通过 `GET /api/dsh-redline/group?sessionId=` 汇总最近一条直接用户消息之后、群成员通过 `deliverables/presented` 提交的文件；此后 Bot 内部的进度/任务转发回合不会把尚未过时的交付清掉。收到新的直接用户消息后，之前的文件会排除；若日志没有直接用户消息时间，则回退到最新群回合开始时间。同一请求内成员多次交付按路径去重。宿主读取已挂载会话事件或空闲成员的持久化日志。客户端只在房间最新回合展示卡片，并会刷新当前报告以发现迟到交付。

页面每 3 秒刷新并检查 sidecar 修订；发送前先把批次文本、固定 Session ID 和 submission ID 保存为 pending，服务端验证当前 pending 后只向该 Session 提交。成功收到 DSH 的 `{accepted:true}` 才标记 sent；失败保留 pending 与同一个 ID 供重试。多窗口同文档只有最后打开的窗口可写，旧窗口只读；关闭最后窗口后恢复先前窗口的写入权。

当前宿主是 Web GUI：审阅卡片在当前 DSH 界面显示可拖动、可调整大小的浮动审阅窗口，拖动标题栏即可在应用内移动，聊天界面仍可操作；其中以同源 iframe 加载审阅页。桌面版使用 `dsh-app://app/api/...` 代理，普通 Web GUI 使用其当前站点的 `/api/...`。浮动审阅窗口由应用全局浮层管理，切换群聊时保持已打开的文档和原会话绑定。关闭浮动窗口时释放文档写入权。群聊卡片只在房间最新回合显示，成员交付按最近一条真实用户消息作为边界，跨后续 Bot relay 更新保留；收到新用户消息后排除上一请求的文件，缺少用户消息时间时回退到最新房间回合开始时间。客户端检测新回合后不沿用旧卡片：即使旧请求仍未完成，也会发起带 `minTurn` 的新查询；较旧的响应不得覆盖新查询缓存。当前回合定期刷新，以发现稍后送达的交付。卡片优先使用 DSH 原生 `deliverables/presented`，仅普通会话且本回合没有交付时回退到 `workspace/changes`；改动摘要仅在所属 Session 活跃且对应接口仍可提供摘要时可读取。私聊和群成员交付共用内部文件过滤：记忆、身份、心跳、技能说明、README/CHANGELOG 及其语言变体，以及 `memory`、`skills`、`logs`、缓存/临时目录、工具内部目录不生成卡片。不按数量截断真正交付的多篇文档。需要审阅的 Bot 文档请通过 `present` 明确交付，并放在非内部目录。

## lq-create 的文章筛选（2026-11-27 候选修改）

`lq-create` 群的 Redline 入口仅汇总作者名为 `lq`、路径位于 `01_成稿` 或 `02_待发布` 下的 `.md` / `.markdown` 文章。`lq-X` 的巡检速览、采集报告、其他成员报告和当前群回合的本地改动不生成入口。服务端返回作者白名单与禁用回合本地文件的策略，客户端据此过滤。其他群及普通会话沿用原行为。此说明描述候选代码；本次测试执行和真实 GUI 加载尚未确认，见验证记录。

## 安装与校验

将仓库克隆到本地后，在 profile 的 `package.json` 增加依赖 `"dsh-redline-session": "link:../redline-session"`（示例为相对 profile 目录的路径，请按实际位置调整），并在 `dsh.profile.bundles` 增加 `dsh-redline-session`。安装完成后 `GET /api/dsh-redline/health` 应返回 `ok: true`。当前 desktop profile 已启用；当前 GUI 刷新后可加载最新客户端卡片。真实安装和群聊绑定的核验见 [VALIDATION.md](./VALIDATION.md)。

`node --test tests/client.test.mjs tests/review.test.mjs tests/review-ui.test.mjs` 检查自动改动与显式交付卡片、审阅页语法、sidecar 兼容格式、修订冲突、文档不变、固定会话投递、重复提交及单文档写入权。宿主依赖 `webServer` 与 `sessionController`，由 DSH Web bundle 提供。
