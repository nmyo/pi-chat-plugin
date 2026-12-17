# 功能清单

Node.js 最低版本为 22.19.0。默认跟随 Pi 的 `pi-node/current/bin/node` 软链接，找不到时从 PATH 查找；可用 PI_NODE 指定绝对路径。切换版本后重启桥接服务即可使用新版本。

本文件是「系统能做什么」的唯一真相源。新增或删减功能时**必须同时更新本文件**，
并让对应测试跟随（见每节的「测试」）。

每条功能都在这里回答四个问题：用户怎么触发、系统做什么、边界在哪、靠什么测试锁住。
只写已经实现并验证过的；计划中的功能不写入，避免清单变成愿望列表。

平台差异只在真正不同的地方标注，其余默认两平台一致。

---

## 本机凭据设置

本机 `/qq`、`/tg` 逐项显示进度、输入框和光标，支持单行粘贴、退格、回车确认和 Esc 取消。AppID 和 Telegram 用户数字 ID 在输入框内可见，AppSecret、Bot token 和微信验证码用 `*` 遮蔽。凭据目录默认在 Pi agent 目录的 `chat-bridge/credentials/`，目录权限 700、文件权限 600；审批门禁拒绝直接读取或修改该目录中的凭据。`/qq`、`/tg`、`/wx` 扩展命令仅供交互式本机终端，不能通过 RPC 平台调用；QQ 和 Telegram 各用一个文件原子替换凭据；从旧格式切换后，仅清理统一目录内未被其他平台引用的旧普通文件。保存后尝试启动或重启对应桥接。测试：`tests/test_credentials.js`、`tests/test_credential_commands.js`、`tests/test_credentials_terminal.js`。用 `pi install` 安装后自动发现扩展；运行中的终端执行 `/reload` 后可使用。凭据扩展重新加载时会刷新服务模板并重新解析 Node 路径，不会自动改写已有服务。Telegram 服务以 Python 运行桥接，通过 `PI_NODE` 和 `PATH` 使用解析到的 Node 启动 Pi。测试：`tests/test_service_manager.js`。隔离安装和 RPC 命令发现测试：`tests/test_pi_package_install.py`。

本机 Pi 终端可用 `/tg start|stop`、`/qq start|stop`、`/wx start|stop` 控制对应 systemd 服务，用 `/tg user` 看哪些账号被允许（QQ 仅管理员，Telegram 加账号写 `user_ids`，微信是一账号一机器人、再扫码即新增，见第 14 节）；首次设置凭据后尝试创建并启动服务，要求系统管理员权限。测试：`tests/test_service_manager.js`。

**审批门禁只在桥接里生效**：桥接启动 Pi 时会设置 `PI_PLATFORM`，门禁据此注册处理器；交互式终端没有该变量，门禁不注册任何处理器，否则在拿不到审批通道的情况下会拦下用户自己的每个工具调用。测试：`tests/test_approval_gate.mjs` 的「registers nothing outside a bridge」。

## 微信桥接

微信桥接通过独立进程、独立会话和 Pi RPC 接收绑定者的私聊文本；支持 `/status`、`/new`、`/model`、`/thinking`、`/name` 和 `/review`，未支持的斜杠命令直接提示，不交给模型。微信暂不支持定时任务，不能回退到其他平台发送；`/status` 使用共享系统状态实现，不调用模型。审批请求通过微信送达，授权回复只处理当前待审批请求。消息游标先于执行保存，崩溃可能丢失未处理消息；暂不支持附件及其他平台完整命令。通过 Pi 本机终端的 `/wx` 扫码绑定：一个微信账号对应一个机器人，每次扫码新增一个账号（新的账号文件、自己的会话目录和状态目录），已有的不动，同一个 `pi-weixin` 进程里一起跑；绑定成功后自动重启已有的微信服务，所有账号短暂断连；扫码失败不写配置、不重启。扫码是后台任务：链接一拿到就显示在输入框上方，命令立刻返回，等待期间终端照常可用，`/wx cancel` 取消。从显示链接起最多等待 10 分钟，超时或微信提前返回链接过期时提示「链接超时未连接」。取消或超时都不写账号。旧的独立扫码入口已停用。多账号的配置形状和删除方式见第 14 节。测试：`tests/test_weixin_bridge.js`、`tests/test_weixin_accounts.js`、`tests/test_weixin_rpc.js`、`tests/test_weixin_login.js`、`tests/test_wx_scan.mjs`。

## 1. 文字对话

**触发**：直接发文字。

**行为**：桥接把文字作为一轮 prompt 交给 Pi 子进程，取回助手回复发回。

**边界**：
- 同一时刻只跑一个任务。任务未结束时新消息收到 `BUSY_TEXT`，不排队。
- Telegram 纯空白消息按没有可处理内容提示，不启动任务。
- 请求失败时丢弃子进程并 `SIGKILL`，下一轮启动新进程。失败不是瞬态：子进程启动时只读一次会话，磁盘修好后它仍会继续失败。Telegram 子进程启动或请求异常时会告知连接断开，并释放忙碌状态。
- 回复失败不静默：`reply()` 重试一次，仍失败记固定分类日志（不记内容）。
- QQ 单条回复上限 1500 字，超过拆条，最多 4 条；截断提示计入第 4 条的上限。主动发送的定时消息限一条，截断时也标注。
- 三端共用 30 分钟任务时限及忙碌、空结果、模型失败、断线、审批回执和过期提示。审批过期拒绝，任务超时停止等待，不保证撤销外部操作。
- **长任务会先说一声，三个平台说同一句**：QQ 没有输入中状态；Telegram 的 typing 和微信的「正在输入」都只在聊天窗口开着时才看得见，锁屏或过几分钟再看一眼，一轮跑几分钟和「服务挂了」仍然分不清。所以一轮 15 秒还没结束就先发一句「收到了，正在跑」，3 分钟再补一句「还在跑」，之后不再发。typing 状态照旧发，两种提示并存。
  - 文案在 `shared/replies.json`（`progress_notice`、`progress_remind`），时间点在 `shared/progress.json`，逻辑在 `shared/progress.js` 和 `shared/progress.py`（两个语言的同一份实现，共用同一张 JSON 用例表）。改一处三平台同时生效。
  - QQ 的提示也要占被动回复名额，所以总条数仍按 4 条算：已经发过提示，长回复就只拆 3 条，保证最后一条不会被平台拒绝。审批提示同理，见第 5 节。
  - 已经发过审批提示就不再发进度提示：那是用户要回答的问题，旁边再插一句会互相打扰。
  - 两个时间点可用 `PI_PROGRESS_MS`、`PI_PROGRESS_REMIND_MS` 覆盖（毫秒），三个平台共用；值写错时回落到共享文件里的默认值，不会因此把提示关掉。

**测试**：`tests/test_telegram_gateway.py`（失败丢弃子进程、忙时拒绝、子进程中途退出有说明、空回复说同一句话、日志行混进 stdout 不打断这一轮、typing 状态、长任务提示与审批时静默）、`tests/test_qq_gateway.js`（busy、分块、日志脱敏、长任务提示与 4 条预算、审批时不发提示）、`tests/test_weixin_bridge.js`（授权、审批中断、本地命令、长任务提示）、`tests/test_progress.py`、`tests/test_progress.js`（同一张用例表，两种语言各跑一遍）。

---

## 2. 引用消息

**触发**：Telegram 里回复某条消息再发问题。

**行为**：被引用内容以两行标记带给模型：

```
[回复的消息] 被引用的内容
[我的消息] 你的问题
```

**边界**：
- 只 Telegram 生效。QQ 的 C2C 消息没有引用概念。
- 无引用时**原文原样送出**，不加任何装饰。
- 被引用的是媒体时，附上类型（「一张图片」），**不下载、不猜内容**——下载需用户确认，猜测就是编造。
- 引用媒体 + 提问：媒体被**提升为当前消息的附件**，走第 3 节的确认下载流程。旧版本把它降级成「一张图片」四个字，模型被告知有图却拿不到图。

**测试**：`tests/test_telegram_gateway.py::test_replying_to_a_photo_offers_that_photo_for_download`、`test_a_quoted_photo_is_offered_for_download_not_just_named`、`test_the_quoted_message_reaches_the_model`、`test_a_message_without_a_quote_is_unchanged`。

---

## 3. 附件（图片 / 视频 / 语音 / 文件）

**触发**：发附件，可带附言。QQ 忙碌时确认已有附件会提示稍后再试，并保留尚未过期的附件供重试。

**行为**：**先询问再下载**。桥接回报大小和确认码，用户回复才下载：

```
收到图片（约 1.2 MB）。你的附言：……
回复“处理”下载并分析，或回复“否”不保存。
```

**边界**：
- 确认码 5 分钟有效，单次使用。
- **确认只需要一个词**：`处理` 就够，`否` 拒绝。确认码不显示、也不需要输入——它是桥接内部待处理表的键，让人为了接受自己刚发起的下载去抄八位十六进制，是零安全收益的摩擦。
- **多个文件同时待处理时按发送顺序编号**：回 `处理` 会得到一行清单（`1. 图片、2. 视频`）和「回复“处理 1”到“处理 2”指定哪一个」。数字能数，十六进制只能复制，所以编号是比码更好的答案。绝不猜哪个。
- **确认后面可以直接写要求**：`处理 提取兑换码`，或 `处理 2 提取兑换码`。要求会被单独标注成「我的要求：」交给模型，与随文件发的附言（「你的附言：」）分开——它们是两条不同消息里的话。
- **`否` 与审批的拒绝词重叠**（`否`/`n`/`no`），所以媒体分支必须在审批分支之前认领它；顺序反了会把「拒绝这张图」答成「现在没有待处理的审批」。而拒绝必须真的把待处理条目取走，否则拒绝之后回 `处理` 仍会下载——不生效的决定比没有决定更糟。没有文件在等时回 `处理`/`否` 会明说，不会当成普通任务丢给模型。
- 「处理」后面必须跟空白、分隔符、8 位确认码或行尾，所以「处理一下这个表格」仍然是一个普通任务，不会被当成确认。
- 单文件上限：Telegram **20MB**（Bot API `getFile` 的硬限制），QQ 5GB（走自己的 HTTP 直链）。
- **图片另有 20MB 上限**（`shared/media-prompts.json` 的 `solver_image_mb`），两个平台相同。文件可以大，因为模型只拿到路径；图片不行，桥接会把整张图 base64 塞进一次 RPC 请求。QQ 的 5GB 附件闸若也用在图片上，一张满额图片会分配出约 6.7GB 的字符串并把服务打死。超限时只报一行原因，不编码、不送模型。测试：`tests/test_media.py` 断言 `solver_image_mb` 是 20 且不大于 Telegram 的下载上限；`tests/test_telegram_gateway.py::test_an_image_larger_than_the_solver_cap_is_not_encoded` 与 `tests/test_qq_gateway.js` 的 `img-huge` 段驱动真实处理器，断言超限图片**不进** RPC 请求且回复点名 20MB。

- 超限在**下载前**拒绝，并用上报的大小判断。旧版本先调 `getFile`，靠异常发现超限，于是 20MB～5GB 的文件被正常受理、发确认码、用户回复后才失败。
- 磁盘剩余低于 2GB 拒绝接收。剩余空间按**文件落地的那块盘**算，不是根分区：上传目录可能单独挂载，这时根盘的余量说明不了这次下载装不装得下；两个平台共享上传目录锁，按实际字节限制写盘，查不到容量就拒绝。只用 HTTPS 和独占随机文件，异常中断清理本次文件。测试：`tests/test_telegram_gateway.py::test_the_free_space_check_looks_at_the_downloads_filesystem`（上传盘设为 0 字节、根盘充足时必须拒绝）、`tests/test_qq_gateway.js` 的「一次上传只查一次剩余空间」。
- 附言与文件一起交给模型，不会被丢弃。确认码后的要求同样保留，且与附言分开标注。
- 解析规则只在 `shared/media.py` 的 `parse_confirmation` 写一次，`bridges/qq.js` 的 `parseConfirmation` 是逐字镜像，`tests/test_media.py::test_the_javascript_bridge_splits_the_same_way` 把两边钉在一起。
- 确认提示里显示**附言和引用**，这是下载前最后一次能看到模型将收到什么的机会。

**图文并存**：Telegram 的 `caption`、QQ 的图文同条消息都保留，不作为互斥分支。

**测试**：`tests/test_media.py`（文案与 MIME 嗅探）、`tests/test_media_wiring.py`（两桥接共用文案）、`tests/test_telegram_gateway.py::test_an_oversized_file_is_refused_before_getFile`。

---

## 4. 图片能否进入模型

**触发**：完成第 3 节的下载后。

**行为**：图片以 `{type:'image', data:<base64>, mimeType}` 放进 RPC 的 `images` 字段。

**边界**：
- **取决于模型能力**：`models.json` 里该模型声明 `"input": ["text", "image"]` 才送图。桥接不读凭据文件，判断在 `extensions/session-manager.ts` 里做，每轮把 `[能力]` 写进系统提示词。
- MIME 靠**魔数嗅探**，不信上报类型。QQ 只报 `image` 没有子类型，PNG 被标成 `image/jpeg` 会被拒或读错。
- Pi 自身对超过 2000×2000 或 4.5MB 的图会缩放；**无法缩放时静默丢弃**并留下 `[Image omitted: ...]`。
- 媒体提示词只说「不要编造内容」，能力判断**交给 `[能力]`**。旧版本另写一句「当前模型不一定能读取图片」，与 `[能力]` 直接矛盾，模型据近的那条否认自己能看图。

**测试**：`tests/test_model_capability.mjs`、`tests/test_media.py::test_photo_defers_vision_to_the_capability_line`、`test_image_prompt_never_tells_the_model_it_cannot_see`。

---

## 5. 操作审批

三端私聊通过 /review 查看本人今日统计和最近三条决策。/review on 启用自动规则，/review off 恢复人工审批，二者均解除 /review lock 并清除临时授权。高级命令见 /review help。QQ 群禁用工具。默认开启自动审批，风险分级：L0 固定查询、L1 项目读取与新建、L2 已有项目源码编辑、L3 其他操作、L4 敏感目标。L4 阻止；L2 可咨询本机独立模型，拒绝时阻止，否则遵循任务审批。审批期间重新核对文件版本及参数。账号隔离的审计记录保留 30 天，不保存命令正文。模式及配置见 docs/usage.md 和 docs/deployment.md。测试：`tests/test_review.mjs`。

**任务内审批复用**：自动审查下，标准和开发模式首次需人工确认时，批准即授权本任务后续不同命令和文件操作（包括删除、覆盖），不再重复询问。并发调用共用一次决定。拒绝或超时后，本任务后续需审批的调用直接阻止。任务结束、切换任务、工作目录或审批策略后重新审批。锁定、敏感操作拦截及独立审查拒绝仍有效。复用不计作长期学习的人工批准。`/review` 单列今日复用次数，`/review log` 标记本轮复用。测试：`tests/test_review.mjs`。

**自适应学习**：同一部署的微信、QQ、Telegram 全部用户共用预定义只读查询的学习规则和暂停状态，共同积累人工批准且成功的记录，按任务数和成功次数分为候选、观察、生效；拒绝、连续失败或环境变化暂停，闲置或到期重新积累。/review 展示状态、实际自动批准率与近 7 天动态放行次数。范围与阈值见 docs/usage.md。测试：`tests/test_review.mjs`。

**默认触发**：首次人工批准前，Shell 仅自动放行已学会的查询和固定查询（如 `pwd`、`id -u`、`date`、`df -h`）。

**行为**：Telegram 用按钮，QQ 用文字，微信单独回复 `同意` 或 `y` 批准，`否定` 或 `n` 拒绝，英文不区分大小写。无待审批时快捷回复不交给模型。

**边界**：
- **凭据默认拒绝**：`agent_dir` 下的 `auth.json`/`models.json`/`models-store.json` 一律拒绝，不进审批流程。通配符（`AGENT_DIR + *`）视为提及受保护文件。链式命令一律不安全。
- **审批回复只能消费一次**：连点两次按钮，第二次得到「已经处理过」而不是把同一次决定送两遍。
- 超长操作内容**自动拒绝**而不是截断显示——不能让用户批准看不全的东西。两端都会说明「没法完整显示，已自动拒绝，请拆成几步再来一次」；只拒绝不说话，用户看到的是一个凭空消失的任务。
- 桥接显示不了的交互请求（自由输入框、选择框）**自动跳过并说明**，不让那一轮无限等下去。
- 但**只有真的要人回答的四种请求**（`confirm`、`select`、`input`、`editor`）才算这一类。Pi 还会发 `setWidget`、`setStatus`、`setTitle`、`set_editor_text`，那是不需要回答的双向装饰——按「跳过」处理会在每次网页搜索更新状态栏时提醒用户「有个请求没法显示」，而事实上什么都没被跳过。这份清单在 `shared/approval-protocol.json` 的 `interactive_methods`，两个桥接都读它。
- 5 分钟有效。
- **审批只认发起人**：多个账号时，哪条私聊里发的按钮就只接受那个账号在哪条私聊里点；把按钮转发到别处点，什么都不会发生。
- 这是应用层控制，**不是系统级隔离**。

**数据源**：`shared/approval-protocol.json`（标题、有效期、同意/拒绝词、各平台字数上限、`interactive_methods`：需要人回答的请求方法）。兜底文案在 `extensions/approval-gate.ts`，必须与文件一致。

**测试**：`tests/test_approval_gate.mjs`（调函数，不匹配源码）、`tests/test_approval_protocol.py`（三方读同一文件）、`tests/test_approval.py`；桥接侧的行为在 `tests/test_telegram_gateway.py`（连点两次只批准一次、超长自动拒绝并说明、失效按钮有回应）与 `tests/test_qq_gateway.js`（同样三条）。

---

## 6. 定时消息

**触发**：`/schedule once 10m 内容`，或直接说「10 分钟后提醒我 内容」。

**行为**：写入 systemd timer，到点由桥接自身以 `--notify` 模式发出。

**边界**：
- 自然语言转 `/schedule` **必须含「提醒我」**（或「提醒一下」「通知我」「告诉我」），否则当作普通任务，避免把「10 分钟后开会」误当提醒。QQ 正在执行任务时拒绝新提醒，不覆盖忙碌状态。
- 定时消息不能用被动回复接口（`msg_id` 已过期），QQ 走主动发送 `notifyActive`，需要机器人有主动消息权限。
- 发送失败要报错。正文与收件人写入私有 JSON，通过 systemd `LoadCredential` 读取，不在单元里展开。只有机器人身份未变、明确指定且仍获准的账号能收到提醒；无地址的旧提醒须重新创建。

**测试**：`tests/test_session_commands.mjs`（`/schedule` 的 handler：参数校验、真的写出 unit 文件、日报用 `OnCalendar`、一次性用偏移）、`tests/test_schedule_cleanup.mjs`、`tests/test_notify.py`、`tests/test_telegram_api.py`、`tests/test_qq_gateway.js`（提醒路由）。

这一项抓到过的真实问题：`extensions/session-manager.ts` 调用了 `writeFile` 和 `mkdir` 却没 import，异常被「创建定时任务失败。」的 catch 吞掉——**每一次 `/schedule` 都必然失败**，而单元测试只检查拼出来的 unit 文本，从不调用 handler，所以一直是绿的。

---

## 7. 模型切换

**触发**：`/model`（不写参数列出现有模型，写编号或 `provider/id` 切换）。

**行为**：桥接向 Pi 子进程发两条 RPC 命令 `get_available_models` 和 `set_model`，切换触发 `model_select` 钩子写入 `model-state.json`，下一轮生效。

**边界**：
- 不用 Pi 自带的 `/model`：那是交互模式的选择器，RPC 下不可用；扩展也不再注册 `/aimodel`，否则会与内置 `/model` 撞名。
- 模型列表由 Pi 回答，桥接不缓存第二份，否则 Pi 侧新增模型后列表会过时。
- 状态文件是唯一真相源，桥接按它传 `--provider`/`--model`。
- 切换前按 `PI_MODEL_ENDPOINTS` 判定端点：`unreachable` 直接拒绝，因为切换只记录选择，不可达的 provider 要到下一轮才炸。判定规则与扩展里的 `probeProvider` 同一套，两边都测。
- 任务运行中拒绝切换（`BUSY_TEXT`），否则正在等的那条回答会在换模型后回来。
- 切换后历史里旧的模型名会过时；`prototypes/purge_stale_model_claims.py` 负责清理这些声明（追加式修正，不改写旧行）。

**测试**：`tests/test_model_command.py`（`/model` 的列表、编号、`provider/id`、非法参数、不可达拒绝、切换失败，以及两种语言实现输出一致）、`tests/test_telegram_gateway.py`、`tests/test_qq_gateway.js`、`tests/test_weixin_bridge.js`、`tests/test_weixin_rpc.js`（命令不进模型、忙时拒绝、经 RPC 切换）、`tests/test_model_switch.py`、`tests/test_model_capability.mjs`、`tests/test_purge_stale_model_claims.py`、`tests/test_purge_projection.mjs`。

同一处 import 缺失也让 `recordModel` 静默失败：在 Pi 内用 `/model` 或 Ctrl+P 切换后，选择没有写进 `model-state.json`，下次启动又回到旧模型。`recordModel` 的 catch 现在把原因写进 stderr，用户看到的仍是普通提示。

---

## 8. Pi 内置命令的路由

**触发**：聊天里发 Pi 终端自带的斜杠命令——只有 `/thinking`、`/name` 两个接了，其余全部回一句「只能在本机 Pi 终端里用，聊天里做不到」。

**行为**：`shared/builtin-commands.json` 给 Pi 的每个内置命令一个决定。
- 有等价 RPC 且聊天里用得上的，桥接直接调：`/thinking` → `get_available_thinking_levels` + `set_thinking_level`、`/name` → `get_state` / `set_session_name`。
- 其余（`/session`、`/clone`、`/export`、`/compact`、`/tree`、`/fork`、`/resume`、`/copy`、`/login`、`/quit`……），回那句终端提示。改之前 `/thinking` 这类命令回的是「没有这个命令」——用户以为没这个功能，其实只是没接上。
- `/session`、`/clone`、`/export`、`/compact` 是 RPC 都支持的，但有意不接：聊天窗口只有一块屏，会话概况、复制分支、导出文件都在主机终端更顺手，压缩还要花掉一整轮模型调用。接上只要几行，所以靠测试拦住——见下面 `tests/test_pi_builtin_commands.mjs`。

**约束**：
- 路由决定只有一份：`shared/builtin-commands.json`。`lib/builtin_command.py`（Telegram）和 `lib/builtin-command.js`（QQ/微信）都读它，两个语言的每一句由 `tests/test_builtin_command.py` 逐条比对。
- 表必须等于已安装 Pi 的内置命令集，多一条少一条都让 `tests/test_pi_builtin_commands.mjs` 失败：Pi 升级新增命令时必须表态「路由」还是「只能终端用」。
- 这些命令不进 `commands.json`。进了就成 `KNOWN_COMMANDS`，QQ 会把它当 Pi 扩展命令转发给子进程，于是 `/thinking` 变成一句普通任务。
- `/thinking` 的等级先在本端对照 `get_available_thinking_levels` 校验。子进程会把未知等级夹到最近的一档（`_clampThinkingLevel`），不校验就是静默改档。
- 路由里的每一条都是读状态或短写，没有一条跑模型回合，所以都用桥接通用的命令等待（60 秒）。哪天接上要跑模型的命令，得先给它单独的等待，否则超时会丢掉正在干活的子进程。
- 任务运行中一律拒绝（`BUSY_TEXT`），包括 `/thinking` 这种只读的：一次只服务一个等待，两条命令同时读子进程会读到对方的 `response` 行。规则统一，用户不用记哪个能发。
- `/help` 追加这两条，否则没人会想到聊天里能发 `/thinking`；只能在终端用的不列。

**测试**：`tests/test_builtin_command.py`（分类、两条路由、终端专用的整组一次断言、两种语言逐句一致）、`tests/test_pi_builtin_commands.mjs`（与已安装 Pi 的内置表对齐，并逐条断言 `/compact`、`/session`、`/clone`、`/export` 仍是 `null` 且两种语言的库都不调对应 RPC）、`tests/test_telegram_gateway.py`、`tests/test_qq_gateway.js`、`tests/test_weixin_bridge.js`、`tests/test_weixin_rpc.js`（命令的 `response` 结束等待，且不被当成子进程死掉）。

---

## 9. 会话管理

| 命令 | 行为 | 边界 |
| --- | --- | --- |
| `/new` | 开新会话 | 模型保留 |
| `/reload` | 只重建 Pi 子进程 | 任务运行中拒绝（`BUSY_TEXT`）；服务、socket、任务状态都保留 |
| `/update` | 更新 Pi 本体和全部插件，然后重启当前平台的服务 | 任务运行中拒绝（`BUSY_TEXT`）；`/update keep` 只更新不重启；更新失败不重启；多账号时名单里所有人都能用 |
| `/restart` | 重启服务 | 两平台都实现；`/reload` 解决不了才用；多账号时名单里所有人都能用 |

**为什么 `/reload` 需要内部忙检查**：QQ 的本地命令可在任务期间调用；`/reload` 自身检查忙碌状态，避免中途替换子进程。发送给 Pi 的命令则占用任务槽，忙碌时拒绝，防止覆盖正在等待的回复。

**为什么需要 `/reload`**：子进程启动时只读一次会话，磁盘上修好的内容对它不可见。

**测试**：`tests/test_session_commands.mjs`（`/new` 必须经 `ctx.newSession` 且确认从新上下文发出）、`tests/test_telegram_gateway.py::test_reload_replaces_the_child_without_restarting_the_service`、`tests/test_qq_gateway.js`（reload、忙时拒绝）。

### 空闲时子进程会退出

**行为**：一轮结束后开始计时，`shared/child-lifecycle.json` 的 `idle_ms`（默认 30 分钟，`PI_CHILD_IDLE_MS` 可按服务覆盖）内没有新消息，就把 Pi 子进程结束掉；下一条消息照常拉起新的。

**为什么**：子进程只在有消息要答时有用，闲着的时候只是 Pi 运行时占着内存（实测峰值几十到一百多 MB），而三个桥接共用同一台机器。这和 `/reload` 的 discard 是同一个动作，不是新机制。

**边界**：只在轮次结束后计时，所以正在跑的任务不会被中途掐断；会话在磁盘上，新子进程接着同一个会话。定时提醒是 systemd timer，不在子进程里，因此不受影响。QQ 与微信是 `setTimeout`，Telegram 没有额外线程——调度器在轮询循环里顺带看一眼（半分钟粒度足够）。

**阈值只有一处**：`shared/child-lifecycle.json` 是值，`PI_CHILD_IDLE_MS` 的解析各语言各只有一处（`shared/child-lifecycle.js`、`shared/child_lifecycle.py`）；写错的值（`0`、负数、`30min`、空串）回落到共享值，不会被当成「立刻结束」。

**测试**：`tests/test_qq_gateway.js`、`tests/test_weixin_rpc.js`、`tests/test_telegram_gateway.py::test_an_idle_child_is_stopped_and_the_next_message_starts_a_new_one`，三个都断言「超时后子进程真的被杀」且「下一条消息是新子进程」；`tests/child_idle_cases.json` 一张表，`tests/test_child_idle.js` 与 `tests/test_child_idle.py` 各跑一遍，钉住两种语言对覆盖值的判定一致。

### `/update` 为什么必须重启

桥接每次启动子进程时自动发现 Pi：先查 `PATH`，再查 `<agent 目录>/bin/pi`（`pi install` 把启动器放在这里，systemd 服务的默认 `PATH` 看不到它），也可以用 `pi-defaults.json` 的 `node` + `cli` 覆盖。启动后的进程仍运行旧版本，所以 `/update` 后要重启。

不重写更新逻辑：`shared/update.py` 只做三件 `pi update` 自己不知道的事——用哪个安装（读启动器同一份 `pi-defaults.json`）、npm 前缀是什么（从 `cli` 路径往上找 `node_modules`）、以及更新后要重启（这件事属于桥接，要先把消息 ack 掉再让服务消失）。

**桥接跑的 Pi 不能自更新**：`/opt/pi-telegram/runtime` 不是全局 npm 安装，`pi update` 会直接报「cannot self-update this installation」并退出 1。`shared/update.py` 因此注入 `PI_SELF_UPDATE_COMMAND`（`npm install --prefix <prefix> {installSpec}`），这是 Pi 文档给出的覆盖路径。

**更新失败不重启**：没装上就没有陈旧版本，重启只丢对话。超时与失败分开说——写错的路径和卡住的 registry 需要不同的下一步。如果更新开始提示发送失败，两平台均不启动更新，并释放忙碌状态；发送恢复后可继续接收任务。`tests/test_telegram_gateway.py` 与 `tests/test_qq_gateway.js` 分别覆盖这一失败路径。

---

## 10. 连接状态与状态查看

**触发**：`/start`、`/status`。

**行为**：`/start` 返回连接状态并说明后续命令都以主机 root 权限执行；`/status` 返回系统负载、内存、硬盘。

**边界**：两平台共用 `shared/status.py`，数字和措辞一致。

主机上可用 `status-check.sh` 只读查看三平台 systemd 服务的运行和启用状态；它不验证消息往返。

**测试**：`tests/test_shared_modules.py`、`tests/test_cli.py`、`tests/test_telegram_gateway.py`（`/start` 与 `/help` 不启动 Pi）、`tests/test_status_check.py`（三平台服务状态及只读查询）。

---

## 11. 命令目录

**数据源**：`commands.json`。

**约束**：
- 两个桥接的 `KNOWN_COMMANDS` 和 `/help` 文本都从这一个文件派生，不各自重抄。
- 某个桥接实际实现的命令，必须在该文件里声明支持该平台，否则它不会出现在 `/help` 里，用户以为没有这个功能。
- 帮助与菜单文本不得硬编码在桥接源码里。
- 命令名不得占用 Pi 内置斜杠命令（`/new`、`/model`、`/compact`、`/reload`、`/resume`……）。Pi 的内置命令表由 `lib/pi-commands.js` 从已安装的 Pi 读出来核对：同名的只能是与内置能力等价的三个——`/new`、`/model` 走 RPC 直调 Pi（`new_session`、`get_available_models` + `set_model`），`/reload` 换子进程重读会话（Pi 的 `/reload` 只重载同一子进程内的扩展，语义不同）。其余命令若与内置撞名，检查失败。
- Pi 的其余内置命令由第 8 节的路由表处理，不进本目录：本目录的命令是桥接或扩展实现的，路由表里的命令是 Pi 实现的。

**测试**：`tests/test_command_catalog.py`（含「实现了却没声明」的检查）、`tests/test_pi_builtin_commands.mjs`（读 Pi 的内置命令表，只允许三个已声明的同名命令）、`tests/test_extension_wiring.mjs`、`tests/test_update.py`（`/update` 的目标安装、注入的 npm 前缀、失败/超时/无输出的判定）。

---

## 12. 回复词

**约束**：用户看到的文字说清「发生了什么」+「下一步做什么」，不出现内部概念（`Pi 进程`、`getFile` 等）。

**数据源**：`shared/replies.json`（两平台在**同一情景**下的每一句话：忙、空回复、后端断开、拒绝、媒体过期、未知命令、审批结论……）、`shared/media-prompts.json`（媒体）、`shared/approval-protocol.json`（审批）、`commands.json`（帮助）。

**一条规矩**：一句话只能有一个家。同一情景两平台都说话，就写进 `shared/replies.json` 由两种语言各自读；各写一份的结果是「Telegram 说 A、QQ 说 B」，而这种分歧只有用户同时用两个平台才会发现。2026-12 清出过 13 条重复字面量，其中一条是**空回复**：Telegram 走发送层的兜底文案，QQ 自己有一句，同一个「模型没吐字」在两端口径不同。

**测试**：`tests/test_reply_wording.py`——用户可见文字里不得出现内部术语（`Pi 进程`、`getFile`、`RPC`），每个失败消息必须带下一步动作（「再发一次试试」「压缩后重发」「先清理一下」）。断言从数据文件读取，不重抄字面量——重抄的字面量是第二处定义，改了会静默过期。

这一项抓到过的真实问题：QQ 的「这次没答上来」不带下一步，而 Telegram 带；两个下载失败消息只说失败、不说重发；审批内容过长时 Telegram 一个字都不说（QQ 会说明）。

**测试**：`tests/test_reply_wording.py::test_the_shared_replies_are_not_retyped_in_either_bridge` 逐条断言 `shared/replies.json` 里的句子没有在任一桥接里被重抄一遍——单源不是靠人记得，是靠一条会红的测试。

---

## 13. 给 agent 的配置接口

面向「由 agent 部署这台机器」的场景。三条命令都不提问、可重复执行、带 `--json`，退出码只有 0（没问题）和 1（有问题）。

| 命令 | 作用 | 边界 |
|---|---|---|
| `doctor --json` | 逐项报告就绪状态 | `ok` 表示没有任何失败；`blocking_ok` 表示能启动；`needs_human` 点名必须由人处理的项。不打印凭据内容 |
| `init --json` | 探测本机路径写配置骨架 | 不覆盖已有文件（除非 `--force`）；不生成任何凭据值，`user_id` 写 0 当占位 |
| `selftest --json` | 真启动桥接并观察几秒；默认包含已配置的微信 | 只证明「进程能起来」，不证明端到端收发；跑完不留进程。微信锁存在时不启动第二个实例并报告未验证；确认服务停止及锁状态后再测。桥接启动依赖系统 `flock`，可自动恢复 PID 不存在的残留锁，但 PID 存在或锁内容无效时保守拒绝启动 |

`--platform telegram|qq|weixin` 可限定范围。**必须找人的三件事**：申请凭据（BotFather / QQ 开放平台）、填写凭据值、决定授权白名单——`needs_human` 会精确点名。Telegram 与 QQ 的白名单、微信的多账号（一个微信账号一个机器人）见第 14 节。

对应测试：`tests/test_cli_agent.py`（19 项，驱动真实 CLI 子进程）、`tests/test_agent_setup_doc.py`（13 项，把 `docs/agent-setup.md` 的承诺与真实输出比对，含 `package.json` 的 `pi.extensions` 清单）、`tests/test_startup_config.py`（7 项，未配置主机给一行提示而不是栈追踪）。

抓到过的真实问题：

- `check` 在安装包里执行 `check.sh`，而该文件不在发布白名单，安装后直接 `cannot open`。改成：检出跑测试套件，安装包跑真实安装自检。
- `doctor` 的 `ok` 只统计阻断项，凭据缺失时报 `ok: true`，agent 会告诉用户「配好了」而首条消息必失败。改为 `ok` 要求全部通过，另给 `blocking_ok`。
- `options.platforms || Object.keys(...)`：空数组是真值，导致凭据检查整个被跳过。已修。
- 未配置主机上两个桥接原本抛 Node/Python 原始异常或栈追踪。改为一行提示 + 退出码 1。

## 14. 多个账号

两个平台一种形状，微信是另一种，因为平台本身不一样：

- **Telegram**：主用户和 telegram.user_ids 中的额外账号可用。
- **QQ**：仅凭据里的 owner 可私聊和接收提醒。旧 user_ids 不再授权，不受理申请。群内 @机器人 发送“申请绑定”，群内返回群标识，审批码仅私聊管理员。管理员用 /groups 查申请和绑定、/bind 审批码 批准、/unbind 群标识 解除。申请沿用 shared/access.json 的有效期、条数和速率限制，重启失效。配置目录加锁后复核凭据并原子写入，实时生效；内联配置只读。也可在本机配置群绑定，按机器人、管理员和群标识复核 GROUP_AT_MESSAGE_CREATE，群内所有成员均可 @ 机器人提问。历史按群和成员隔离，群任务合计最多并发两条，给管理员私聊保留一个位置。群内只支持文字问答和申请绑定，其他命令仅管理员私聊使用。/groupmodel 群标识 [编号或服务商/模型或default] 查看、单独设置或恢复群默认模型，下次提问按需重启该成员的空闲子进程，不写共享模型。群内回复发回原群，独立会话，禁用工具及扩展，详见部署文档第 3 节。
- **微信：一个账号对应一个机器人。** 重复扫码不新增绑定；历史重复项须先人工核对，不能按同一个 ID 模糊删除。扫码拿到的 token 和 owner 就是那个微信账号本身，机器人没有「还可以回答别人」这一层；而且一个 `state_dir` 上的锁只允许一个桥接进程（锁文件就在那台机器人的状态目录里），所以两台机器人也不能挤进同一个状态目录。于是微信的配置是一份账号列表 `weixin.accounts: [{account_file, session_dir, state_dir}, …]`，一个桥接进程里跑几台机器人，每台自己的会话目录、状态目录、游标和锁。**`weixin.user_ids` 不再存在**：写了它桥接直接报错，提示改用 `/wx` 再扫码——两块重叠的「谁可以说话」只会让人以为不扫码也能放人进来。

**行为**（Telegram、QQ 私聊）：
- Telegram 私聊仅主用户可用 /users 查看有效名单、/deluser 用户ID 撤权。不能删除主用户；写入成功立即生效，待审批操作自动拒绝，保留历史。通过 /allow 新增的用户也可审批本人会话中的操作，不能跨会话审批。
- 仅 Telegram：未授权私聊回复“没有权限”，不启动 Pi、不下载附件、不转发原文。凭据中的主用户收到申请人 ID，用 `/allow 申请码` 或 `/deny 申请码` 决定是否添加。每码仅用一次，5 分钟内每个 ID 提醒一次，每个平台最多 20 条待处理，审批后释放名额。每 10 秒最多受理 4 条，超限时静默忽略。重启后旧码失效。
- 包括单人部署，每个账号一条 Pi 子进程，会话目录是 `session_dir/<id>`：共用同一个目录时 `--continue` 会续到别人刚写的会话。会话目录名不合法时用 ID 的摘要，不把两个 ID 归一成同一个目录。
- 忙碌状态、待处理附件、审批按钮、进度提示、输入中指示全部按会话隔离。一个人跑长任务时，另一个人照常提问，不会再收到「上一个任务还没结束」。
- 附件待处理也是每会话一份：「处理」只下载自己这个会话里收到的文件，别人的码不认。
- 定时提醒回到创建它的会话（使用创建时的账号）；送到的是平台账号本身（`PI_CHAT_ID`），不是会话目录名——目录名在不合法的 id 上是个摘要，发给摘要等于发丢。`/update`、`/restart` 影响整台机器的服务，所有获准用户都能重启或更新。
- 子进程上限 3 个：到上限时结束最久没用的**空闲**子进程，正在跑的不动；正好在处理这条消息的那个进程永远不动。空闲的子进程本来也会自己退出（见第 9 节）。上限是内存保护，不是排队，所以第 4 个人照样有回答。
- Telegram 只认 `from.id == chat.id`，微信过滤 `group_id`。

**行为**（微信，逐条仍有，但主语是「这台机器人」）：
- 每台机器人只回答扫码那个账号，别人的消息不处理、只在 journal 留一行 `忽略未授权账号 <id>`。想让第二个人用，只能再扫一次码——那是另一台机器人，有自己的一份会话目录和游标，两边的对话不会混。
- 每台机器人一个 Pi 子进程上限、一份忙碌状态、一份待处理附件、一套审批按钮，和第 9 节的空闲退出一致；一台在跑长任务不影响另一台。
- 桥接启动时先把所有账号都打开成功（读到 owner、建好两个目录、拿到锁）才开始收消息；任何一个账号的文件坏了就整体退出 1，不会带着半套配置跑。

**添加与移除**：都在 Pi 本机终端里做，不在聊天里——放谁进来决定谁能以 root 身份驾驶这台机器，不该是聊天窗口里能按的按钮。三个平台的命令形状一样，只是平台前缀不同。

- **Telegram 加账号**：主用户批准后，`lib/access.py` 校验当前主用户并原子更新 `platforms.json` 的 `user_ids`，写入成功后立即放行后续消息。内联配置需手动修改并重启。
- **微信加机器人也没有子命令**：再发一次 `/wx` 扫码，扫完就把新账号追加进 `weixin.accounts`（新账号的文件名每次不同，不覆盖正在跑的那台），提示里会说现在共几台。扫码不占终端：链接挂在输入框上方，命令立刻返回，等待中仍可继续使用 Pi；`/wx cancel` 取消，取消、超时、二维码过期都不写账号文件，同一时间只等一个码（等待中再发 `/wx` 只提示，不另申请）。
- `/qq deluser <ID>` 仅清理旧记录，无需重启。`/tg deluser <ID>`：从名单里删掉并重启；不在名单里的 ID 如实说没东西可删、不重启；凭据里配置的账号不在名单里，删它等于换人，直接拒绝并说明要改凭据。
- `/wx deluser <账号ID>`：删掉的是一整台机器人（账号条目连着它的两个目录），只留文件本身，提示里给出文件路径以便再扫或归档；不在已绑定账号里的 ID 不重启；**最后一台不能删**——删完服务就没有机器人可跑。
- `/tg user`、`/qq user` 列出当前名单和凭据里的账号，`/wx user` 列出已绑定的微信账号（几台机器人、各自的账号 ID）；都不做改动，也不需要管理员权限。
- 不带子命令时：`/tg` 问 token 和账号，`/qq` 只问 AppID 和 AppSecret，临时连接网关后显示 5 分钟有效的一次性配对指令。仅匹配私聊原文，自动获取发送者 OpenID，本机确认后绑定唯一管理员。Esc、超时、连接失败或拒绝确认均不写入凭据。测试：`tests/test_credential_args.mjs`。`/wx` 出扫码链接（后台等待，`/wx cancel` 收摊）。`deluser` 少了 ID 或多了参数时给出用法，不改文件。
- 旧写法 `userdel` / `list` 仍被接受，效果相同——改名不该让已经形成习惯的人撞墙。
- 账号格式不对时提示用对应平台的 `user` 命令查看名单，通过独立可信渠道核实身份，不改文件；`user_ids` / `weixin.accounts` 格式不对时直接报错，不改文件。
- 没有 `/adduser`，主用户只能处理现有申请，不能通过申请码指定其他账号。

**边界**：只有 Telegram 主用户能批准或拒绝新账号。所有获准用户都能以 root 执行任务，务必先核实身份。Telegram 名单格式错误（不是正整数列表）时桥接一行提示后退出 1，不会悄悄丢掉那条 ID；`weixin.accounts` 里写坏的条目会点名是第几个账号的哪个字段。两处格式错误都另有 `doctor` 检查（阻断项，两台机器人共用 `state_dir` 也算错）。配置字段见 `docs/deployment.md` 第 3 节。

**测试**：`tests/test_telegram_multi.py`（别人忙时不受影响、各自一个子进程和一份会话目录、陌生人被拒、主用户批准或拒绝、过期或重放无效、任何被允许的账号都能重启或更新、按钮跨会话无效、附件待处理不跨会话、到上限只淘汰最久没用的空闲子进程）、`tests/test_qq_gateway.js`（旧名单不授权、群绑定撤销、管理员私聊与群聊隔离、群内拒绝审批）、`tests/test_weixin_bridge.js`（扫码那个账号被回复、别人不处理且报告 ID、审批只对提问的会话生效）、`tests/test_weixin_accounts.js`（旧单账号布局仍是一台机器人、`weixin.user_ids` 被拒、坏条目点名第几个账号的哪个字段、两台机器人的目录与游标不会共用、一个桥接进程里开两台各自的锁、同一个状态目录的第二台被拒、一台读失败不影响另一台且不丢游标）、`tests/test_credential_args.mjs`（终端上打错子命令给出用法而不是去问凭据、空参数仍去问凭据/扫码）、`tests/test_wx_scan.mjs`（扫码等待期间命令已经返回、链接进 widget、等待中不重复申请二维码、`/wx cancel` 打断轮询且不写账号、扫码成功才登记并重启）、`tests/test_chat_state.js`（ID 到目录名的映射、群标识匹配、只淘汰空闲会话）、`tests/test_whitelist_commands.js`（三个平台的 deluser/user 走同一套解析：写盘后重启、凭据里的账号与不在名单里的不重启、拒绝非法 ID 且不改文件、非 root 不能删但能看、`adduser` 只给用法、旧写法仍认；微信删的是一整台机器人、最后一台被拒、`/wx user` 列账号而不是名单）、`tests/test_credential_commands.js`（名单从文件读、删除时落盘后权限与其他字段不变、凭据里的账号来自凭据文件、删掉后桥接不再回复）、`tests/test_pi_launch.py`（会话目录按 chat 拆开，非数字的 chat 值也认，路径形状仍被忽略）、`tests/test_schedule_cleanup.mjs`（提醒送到账号本身而不是会话目录名，非数字 id 不交给 notify.py）、`tests/test_notify.py`（`--chat` 路由与格式错误退出 2）、`tests/test_startup_config.py`（名单格式错给一行提示）。

## 数据保留与清理

自定义 `PI_BRIDGE_UPLOADS_DIR` 同样参与清理和备份排除。可配置定时运行 `shared/retention.py`，默认清理超过 30 天的上传文件和回收站普通文件；`PI_RETENTION_DAYS` 可调整期限。正常会话历史、符号链接和更深层的上传目录不在清理范围内。备份排除模式通过 `--exclude-patterns` 从同一清理目录清单派生。部署方法见 `docs/deployment.md`，测试见 `tests/test_retention.py`。

## 尚未实现（明确不在清单内）

写在这里是为了不再被反复问起，也避免有人以为坏了：

- 视频抽帧、音频转写：没有该能力，提示词明确禁止描述其内容。
- QQ 的引用消息：平台无此概念。
- 系统级隔离：审批是应用层控制，批准的命令不受进一步限制。
- 远程推送：本机部署，未配置远端。

---

## 测试能覆盖到哪，覆盖不到哪

不要看到测试全部通过就以为线上路径被验过。真实的边界是：

| 层次 | 怎么验 | 在 `check.sh` 里吗 |
| --- | --- | --- |
| 纯逻辑（解析、文案、状态文件） | 单元测试，无网络 | 是 |
| 桥接与扩展的行为 | 用桩替代平台和子进程，调用真实代码 | 是 |
| 真实 Pi RPC + 真实模型 + 真实审批 | `python3 -m unittest tests.test_rpc_gate`（4 项，实际起 `cli.js --mode rpc`） | **否**，需要模型与网络，手动跑 |
| 真实 Telegram / QQ / 微信收发 | 只能在真机上人工验证 | 否 |

已知缺口，登记在此以免被当成「已覆盖」：

- **QQ 的 `/restart` 与 `/update` 的 systemctl 调用没有真机自动化**：它们会 `systemctl restart` 自己所在的线上服务，在测试里跑等于重启生产。行为用桩验证（`tests/test_qq_gateway.js`、`tests/test_telegram_gateway.py`），真实的 systemd 路径只能人工验一次。
- **`/update` 真的跑 npm 没有自动化测试**：`shared/update.py` 的判定与注入用桩覆盖（`tests/test_update.py`），实际安装一次版本要人工验。
- **线上收发没有自动化**：图片链路、引用、审批按钮的真实往返靠人工。已知的两个确定性 bug（引用图片未被提升、20MB 上限）就是人工发现的。第二个人真的用起来（私聊、忙碌互不影响、提醒落在自己的会话）也只能人工验一次。
- **`/update`、`/restart` 的平等放行只有桩验证**：真实 systemd 路径和上面一样，靠人工。
- **`test_rpc_gate` 不在 CI**：它是唯一端到端抓住「扩展在真 Pi 里不工作」的测试，值得在改动 `approval-gate.ts` 或 `pi-launch.js` 后手动跑一次。

---

## 维护规则

1. **增删功能必须改本文件**，与代码同一个提交。
2. 每节的「测试」列出的文件必须真实存在且包含该行为的用例；`check.sh` 通过是本文件可信的前提。
3. 行为变化（不只是措辞）要同时更新边界描述；只改措辞时更新对应数据文件即可。
4. 本文件不写实现细节（哪个函数、哪一行），那是 `AGENTS.md` 和源码注释的职责。
