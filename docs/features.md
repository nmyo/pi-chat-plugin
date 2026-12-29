# 功能清单

安全修订：见 [迁移条件](../HARDENING.md)。Linux 桥接服务仍为 root，Pi 任务必须经 setpriv 切换到平台专用非零 UID/GID，清空附加组、能力边界集、可继承和环境能力，并限制提权。未配置则拒绝执行。验证时应在与生产相同的 systemd 权限下启动任务，确认桥接仍能切换 UID，且任务的 CapInh、CapPrm、CapEff、CapBnd、CapAmb 全为零。附件目录累计预算：Telegram 1 GiB、QQ 10 GiB、微信 10 GiB；不自动删除。微信解绑移入私有 revoked 目录，需另行撤销远端凭据。Telegram 撤权清理待处理附件、尝试结束进程组并复核回复授权。Telegram 和 QQ 维护请求对同一状态目录加非阻塞互斥锁；更新只传状态，不回显子进程输出。

Node.js 最低版本为 22.19.0。默认跟随 Pi 的 `pi-node/current/bin/node` 软链接，找不到时从 PATH 查找；可用 PI_NODE 指定绝对路径。切换版本后重启桥接服务即可使用新版本。

本文件是插件功能的唯一真相源。各节说明当前行为、限制和测试依据。没有特别注明时，附件、文件发送、定时和维护命令限三个平台的私聊；QQ 群聊仅限绑定申请和文字问答。微信的附件和文件发送另见「微信桥接」与第 3 节。操作步骤见[使用指南](usage.md)。

## 术语

- **发起平台**接收用户的任务；**操作**是 Pi 为完成任务执行的具体动作。会话隔离历史和排队状态，worker 限定实际系统权限。
- **模型上下文**是发送给模型的信息，包括提示、历史和工具结果。读取的文件内容也可能进入上下文。**模型身份**指本轮实际使用的 `provider/id`，不是历史回复里提到的名称。
- **命令目录**（`commands.json`）记录桥接和扩展命令。**内置命令路由**（`shared/builtin-commands.json`）决定 Pi 交互命令能否映射到 RPC；没有等价操作时提示改用终端。
- **模型列表**来自 `get_available_models`，编号仅对当次列表有效。端点状态 `trusted` 表示未配置探测地址，`reachable` 表示 TCP 可连，只有 `unreachable` 会阻止切换。可连不代表鉴权成功。

## 本机凭据设置

本机 `/qq`、`/tg` 逐项显示进度、输入框和光标，支持单行粘贴、退格、回车确认和 Esc 取消。AppID 和 Telegram 用户数字 ID 在输入框内可见，AppSecret、Bot token 和微信验证码用 `*` 遮蔽。凭据目录默认在 Pi agent 目录的 `chat-bridge/credentials/`，目录权限 700、文件权限 600；工具保护拒绝直接读取或修改该目录中的凭据。`/qq`、`/tg`、`/wx` 扩展命令仅供交互式本机终端，不能通过 RPC 平台调用；QQ 和 Telegram 各用一个文件原子替换凭据；从旧格式切换后，仅清理统一目录内未被其他平台引用的旧普通文件。保存后尝试启动或重启对应桥接。测试：`tests/test_credentials.js`、`tests/test_credential_commands.js`、`tests/test_credentials_terminal.js`。用 `pi install` 安装后自动发现扩展；运行中的终端执行 `/reload` 后可使用。凭据扩展重新加载时会刷新服务模板并重新解析 Node 路径，不会自动改写已有服务。Telegram 服务以 Python 运行桥接，通过 `PI_NODE` 和 `PATH` 使用解析到的 Node 启动 Pi。测试：`tests/test_service_manager.js`。隔离安装和 RPC 命令发现测试：`tests/test_pi_package_install.py`。

本机 Pi 终端可用 `/tg start|stop`、`/qq start|stop`、`/wx start|stop` 控制对应 systemd 服务，用 `/tg user` 看哪些账号被允许（QQ 仅管理员，Telegram 加账号写 `user_ids`，微信是一账号一机器人、再扫码即新增，见第 14 节）；首次设置凭据后尝试创建并启动服务，要求系统管理员权限。测试：`tests/test_service_manager.js`。

**工具保护仅在桥接生效**：通过 `PI_PLATFORM` 识别桥接，不干预交互式终端。测试：`tests/test_tool_guard.mjs`。

## 微信桥接

微信处理绑定账号的私聊文字和附件（图片、视频、语音、文件，可带附言）。支持 `/stop`、`/status`、`/new`、`/model`、`/thinking` 和 `/name`；未支持的斜杠命令不送模型。大附件先确认再下载，规则与第 3 节相同；单条消息可同时带附言。微信任务可调用 `send_file` 工具把本机文件发回当前聊天（见第 3 节「发送文件」）。不跨平台发送提醒。消息游标在任务执行前保存，进程崩溃时未完成的消息可能丢失。

**测试**：`tests/test_weixin_bridge.js`（授权、本地命令、长任务只回复结果）、`tests/test_weixin_media.js`（附件类型、CDN 白名单与解密、确认/拒绝/多附件、上传加密与 video_item）、`tests/test_send_file_extension.mjs`（三端私聊注册发送工具、路径校验与确认）、`tests/test_weixin_rpc.js`（图片透传、发送文件确认、普通交互请求仍取消）。

同一服务可运行多台机器人，绑定与移除见第 14 节。测试：`tests/test_weixin_bridge.js`、`tests/test_weixin_accounts.js`、`tests/test_weixin_rpc.js`、`tests/test_weixin_login.js`、`tests/test_wx_scan.mjs`。

## 1. 文字对话

**触发**：直接发文字。

**行为**：桥接把文字作为一轮 prompt 交给 Pi 子进程，取回助手回复发回。

**边界**：
- Telegram 按用户、QQ 按私聊或群内成员、微信按扫码绑定账号分别管理任务队列和 Pi 子进程。不同会话可在资源上限内并行。排查时可按日志里的 chat（微信为 bot）和 msg 编号查看 turn=queued/start/end，编号仅供本次运行定位。
- 同一会话串行处理，普通文本按到达顺序最多排队 5 条。补充要求作为后续一轮，不改写正在执行的请求。单独发送“停止”“取消”或 `/stop` 中断当前对话并清空该会话队列，不撤销已产生的外部操作。队列只在内存中，维护和模型切换等命令不排队。断线尝试重建子进程，不重放原请求。
- 简单问题直接回答，复杂问题按需展开；纯文本为主，链接、路径、命令尽量独占一行。长消息优先在换行、句末或空格处分段，无法分段时按平台上限切分。
- Telegram 纯空白消息按没有可处理内容提示，不启动任务。
- 请求失败时丢弃子进程并 `SIGKILL`，下一轮启动新进程。失败不是瞬态：子进程启动时只读一次会话，磁盘修好后它仍会继续失败。Telegram 子进程启动或请求异常时会告知连接断开，并释放忙碌状态。
- 回复失败不静默：`reply()` 重试一次，仍失败记固定分类日志（不记内容）。
- QQ 单条回复上限 1500 字，超过拆条，最多 4 条；截断提示计入第 4 条的上限。主动发送的定时消息限一条，截断时也标注。
- 三端共用 30 分钟任务时限（`shared/turn-timeout.json`）及忙碌、空结果、模型失败和断线提示。超时停止等待，不保证撤销外部操作。
- 任务运行中不发送处理中、等待或操作次数等进度提示；排队时仍提示“已收到，轮到这条时会接着处理。”，完成后直接发送结果。
- **网络与额度**：Telegram 按线程复用 HTTPS 连接，长轮询每批最多 20 条，逐条校验授权并推进更新位置。QQ 并发刷新令牌时共用一个请求，失败后可重试。微信先启动模型，350 毫秒内完成的任务不请求输入状态，慢任务的输入提示按账号在后台发送。这些网络操作不额外调用模型；普通消息每轮仍可能产生上下文费用。

**测试**：`tests/test_telegram_gateway.py`（失败丢弃子进程、忙时拒绝、子进程中途退出有说明、空回复说同一句话、日志行混进 stdout 不打断这一轮、typing 状态、长任务只回复结果）、`tests/test_qq_gateway.js`（busy、分块、日志脱敏、长任务不发送进度提示）、`tests/test_weixin_bridge.js`（授权、本地命令、长任务只回复结果）、`tests/test_shared_modules.py`（共享任务时限与已移除的进度提示）。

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
- 引用媒体 + 提问：媒体被**提升为当前消息的附件**，走第 3 节的附件处理流程（小文件直接下载，大文件确认后下载）。旧版本把它降级成「一张图片」四个字，模型被告知有图却拿不到图。

**测试**：`tests/test_telegram_gateway.py::test_replying_to_a_photo_offers_that_photo_for_download`、`test_a_quoted_photo_is_offered_for_download_not_just_named`、`test_the_quoted_message_reaches_the_model`、`test_a_message_without_a_quote_is_unchanged`。

---

## 3. 附件（图片 / 视频 / 语音 / 文件）

**触发**：发附件，可带附言（Telegram、QQ、微信私聊）。QQ 忙碌时确认已有附件会提示稍后再试，并保留尚未过期的附件供重试。

**行为**：小附件直接下载并分析；超过阈值（`shared/media-prompts.json` 的 `confirm_over_mb`，默认 **10MB**）才询问。桥接提示附件类型和大小，用户回复 `y` 确认后才下载：

```
收到图片（约 12.0 MB）。你的附言：……
回复 y 同意下载并分析，或 n 否不保存。
```

**边界**：
- 确认有效期 5 分钟，单次使用。单个附件回复 `y`（或 `yes`、`同意`、`是`、`处理`）确认，`n`（或 `否`、`不`、`忽略`、`no`）拒绝，无需抄写内部确认码。
- 多个待处理附件按发送顺序编号。回复 `y` 查看列表，再用 `y 1` 等指定，桥接不会自动选择。
- **确认后面可以直接写要求**：`y 提取兑换码`，或 `y 2 提取兑换码`。要求会被单独标注成「我的要求：」交给模型，与随文件发的附言（「你的附言：」）分开——它们是两条不同消息里的话。
- 有待处理附件时，回复 `n` 会移除待处理条目，之后不能再下载该附件。
- 确认词后面必须跟空白、分隔符、8 位确认码或行尾，所以「处理一下这个表格」仍然是一个普通任务，不会被当成确认。
- 单文件上限：Telegram **20MB**（Bot API `getFile` 的硬限制），QQ 5GB（走自己的 HTTP 直链），微信 5GB（CDN 加密下载）。
- **图片另有 20MB 上限**（`shared/media-prompts.json` 的 `solver_image_mb`），三个平台相同。文件可以大，因为模型只拿到路径；图片不行，桥接会把整张图 base64 塞进一次 RPC 请求。QQ 的 5GB 附件闸若也用在图片上，一张满额图片会分配出约 6.7GB 的字符串并把服务打死。超限时只报一行原因，不编码、不送模型。测试：`tests/test_media.py` 断言 `solver_image_mb` 是 20 且不大于 Telegram 的下载上限；`tests/test_telegram_gateway.py::test_an_image_larger_than_the_solver_cap_is_not_encoded` 与 `tests/test_qq_gateway.js` 的 `img-huge` 段驱动真实处理器，断言超限图片**不进** RPC 请求且回复点名 20MB。
- **视频抽帧**：文件下载后，桥接调用 `shared/video.py`，用 ffmpeg/ffprobe 在整个视频时长内按时间顺序均匀抽帧（短于 `max_frames*interval_seconds` 的视频每 `interval_seconds` 秒抽一帧，更长的视频均匀抽 `max_frames` 帧；默认最多 60 帧、每秒 1 帧、每帧宽度不超过 960，配置在 `shared/media-prompts.json` 的 `video_frames`），没有截断抽帧的总时限，`frame_timeout_seconds` 只是单次 ffmpeg 调用的安全超时。中等时长视频（`batch_max_seconds` 以内）用一次 ffmpeg 批处理解码出全部帧，批处理失败或超时再逐帧定位补抽同一组时间点，仍覆盖完整时长。帧编码为 JPEG 放进 `images`，与图片一样交给模型，整批帧总大小不超过单图 20MB 上限；提示词写入视频时长、分辨率、帧数并让能力判断交给 `[能力]`。ffmpeg/ffprobe 缺失、探测失败、解码失败时，退回只传路径的提示词，明确说明看不到画面且禁止猜测内容，不发送 `images`。抽出的临时帧目录在发送前删除。测试：`tests/test_video.py`（抽帧数量、全时长覆盖、批处理回退、宽度上限、超时、坏帧、缺失工具）、`tests/test_media.py`、`tests/test_media_wiring.py`、`tests/test_telegram_gateway.py::test_video_frames_are_attached_with_metadata_in_the_prompt`、`test_video_without_frames_falls_back_to_path_only_prompt` 与 `tests/test_qq_gateway.js` 的 `vid-take`/`vid-fallback` 段。

- 超限在**下载前**拒绝，并用上报的大小判断。旧版本先调 `getFile`，靠异常发现超限，于是 20MB～5GB 的文件被正常受理、发确认码、用户回复后才失败。
- 磁盘剩余低于 2GB 拒绝接收。剩余空间按**文件落地的那块盘**算，不是根分区：上传目录可能单独挂载，这时根盘的余量说明不了这次下载装不装得下；各平台共享上传目录锁，按实际字节限制写盘，查不到容量就拒绝。只用 HTTPS 和独占随机文件，异常中断清理本次文件。测试：`tests/test_telegram_gateway.py::test_the_free_space_check_looks_at_the_downloads_filesystem`（上传盘设为 0 字节、根盘充足时必须拒绝）、`tests/test_qq_gateway.js` 的「一次上传只查一次剩余空间」。
- 附言与文件一起交给模型，不会被丢弃。确认码后的要求同样保留，且与附言分开标注。
- 解析规则只在 `shared/media.py` 的 `parse_confirmation` 写一次，`bridges/qq.js` 的 `parseConfirmation` 是逐字镜像，`tests/test_media.py::test_the_javascript_bridge_splits_the_same_way` 把两边钉在一起。
- 确认提示里显示**附言和引用**，这是下载前最后一次能看到模型将收到什么的机会。

**图文并存**：Telegram 的 `caption`、QQ 和微信的图文同条消息都保留，不作为互斥分支。

**发送文件（Telegram / QQ / 微信私聊）**：任务可调用 `send_file` 工具发送本机文件（图片、视频、语音、文档等）；参数 `path` 必须是当前任务可读的规范真实普通文件，`caption` 可选。微信桥接加密上传到微信 CDN，视频以 `video_item` 发回当前聊天，其他文件以文件消息发回，单文件上限 2GB；QQ 私聊桥接使用官方分片上传接口，视频（mp4）以 `msg_type=7` 富媒体消息发回，单文件上限 200MB；Telegram 使用 Bot API multipart 上传，视频（mp4 等）走 `sendVideo`、GIF 走 `sendAnimation`、图片走 `sendPhoto`（超过 10MB 降级为 `sendDocument`）、语音/音频按类型发送，其他文件走 `sendDocument`，单文件上限 50MB（Bot API 上传限制），附言随媒体作为 caption 发送（截断到 1024 字符）。微信和 QQ 的 `caption` 先作为文字发出。凭据和保护文件拒绝发送；上传失败或用户拒绝时工具会明确返回未发送，不会伪装成功。工具只在三端私聊注册，QQ 群聊不使用。测试：`tests/test_send_file_extension.mjs`、`tests/test_weixin_media.js`、`tests/test_weixin_rpc.js`、`tests/test_qq_media.js`、`tests/test_qq_gateway.js`、`tests/test_telegram_media.py`、`tests/test_telegram_api.py`、`tests/test_telegram_gateway.py`。

**测试**：`tests/test_media.py`（文案与 MIME 嗅探）、`tests/test_media_wiring.py`（两桥接共用文案与视频抽帧接线）、`tests/test_video.py`（抽帧与回退）、`tests/test_telegram_gateway.py::test_an_oversized_file_is_refused_before_getFile`。

---

## 4. 图片和视频帧能否进入模型

**触发**：完成第 3 节的下载后。

**行为**：图片和视频抽出的帧都以 `{type:'image', data:<base64>, mimeType}` 放进 RPC 的 `images` 字段。

**边界**：
- **取决于模型能力**：`models.json` 里该模型声明 `"input": ["text", "image"]` 才送图。桥接不读凭据文件，判断在 `extensions/session-manager.mjs` 里做，每轮把 `[能力]` 写进系统提示词。
- MIME 靠**魔数嗅探**，不信上报类型。QQ 只报 `image` 没有子类型，PNG 被标成 `image/jpeg` 会被拒或读错。
- Pi 自身对超过 2000×2000 或 4.5MB 的图会缩放；**无法缩放时静默丢弃**并留下 `[Image omitted: ...]`。
- 媒体提示词只说「不要编造内容」，能力判断**交给 `[能力]`**。旧版本另写一句「当前模型不一定能读取图片」，与 `[能力]` 直接矛盾，模型据近的那条否认自己能看图。视频帧同理：支持图片输入的模型能看帧，只接受文字的模型不会收到帧（桥接仍会送达 `images` 字段，由 Pi 按模型能力处理；提示词告知模型以 `[能力]` 为准）。

**测试**：`tests/test_model_capability.mjs`、`tests/test_media.py::test_photo_defers_vision_to_the_capability_line`、`test_image_prompt_never_tells_the_model_it_cannot_see`、`test_video_with_frames_uses_metadata_and_defers_vision`。

---

## 5. 工具执行与凭据保护

授权私聊任务直接执行命令、编辑和删除文件，权限为平台执行账号。QQ 群聊禁用工具和扩展。账号授权、群绑定和附件处理独立于工具执行。

`extensions/tool-guard.mjs` 拦截直接访问 Pi 和平台凭据、敏感路径及环境转储的请求，禁止绕过工具处理器的直接 Shell 入口。这是应用层保护，不是系统隔离。无法显示的交互式 RPC 请求会被取消，单向通知不需要答复。

测试：`tests/test_tool_guard.mjs`、`tests/test_qq_gateway.js`、`tests/test_telegram_gateway.py`、`tests/test_weixin_rpc.js`。

---

## 6. 定时消息

**触发**：`/schedule once 10m 内容`，或直接说「10 分钟后提醒我 内容」。

**行为**：扩展尝试创建 systemd timer，到点由发送入口投递。低权限 worker 通常无法写系统单元，需单独验证部署是否支持；不要为此给任务账号提权。

**边界**：
- 自然语言转 `/schedule` **必须含「提醒我」**（或「提醒一下」「通知我」「告诉我」），否则当作普通任务，避免把「10 分钟后开会」误当提醒。QQ 正在执行任务时拒绝新提醒，不覆盖忙碌状态。
- 定时消息不能用被动回复接口（`msg_id` 已过期），QQ 走主动发送 `notifyActive`，需要机器人有主动消息权限。
- 发送失败要报错。正文与收件人写入私有 JSON，通过 systemd `LoadCredential` 读取，不在单元里展开。只有机器人身份未变、明确指定且仍获准的账号能收到提醒；无地址的旧提醒须重新创建。

**测试**：`tests/test_session_commands.mjs`（`/schedule` 的 handler：参数校验、真的写出 unit 文件、日报用 `OnCalendar`、一次性用偏移）、`tests/test_schedule_cleanup.mjs`、`tests/test_notify.py`、`tests/test_telegram_api.py`、`tests/test_qq_gateway.js`（提醒路由）。

---

## 7. 模型切换

**触发**：`/model`（不写参数列出现有模型，写编号或 `provider/id` 切换）。

**行为**：桥接向 Pi 子进程发两条 RPC 命令 `get_available_models` 和 `set_model`，切换触发 `model_select` 钩子写入 `model-state.json`，下一轮生效。

**边界**：
- 不用 Pi 自带的 `/model`：那是交互模式的选择器，RPC 下不可用；扩展也不再注册 `/aimodel`，否则会与内置 `/model` 撞名。
- 模型列表由 Pi 回答，桥接不缓存第二份，否则 Pi 侧新增模型后列表会过时。
- 启动器读取配置的模型状态；任务环境的 `PI_MODEL_STATE_FILE` 指向 worker 的 `agent_dir/model-state.json`。二者可能不同，切换后应核实重启是否保留。
- 切换前按 `PI_MODEL_ENDPOINTS` 判定端点：`unreachable` 直接拒绝，因为切换只记录选择，不可达的 provider 要到下一轮才炸。判定规则与扩展里的 `probeProvider` 同一套，两边都测。
- 任务运行中拒绝切换（`BUSY_TEXT`），否则正在等的那条回答会在换模型后回来。
- 切换后历史里旧的模型名会过时；`prototypes/purge_stale_model_claims.py` 负责清理这些声明（追加式修正，不改写旧行）。

**测试**：`tests/test_model_command.py`（`/model` 的列表、编号、`provider/id`、非法参数、不可达拒绝、切换失败，以及两种语言实现输出一致）、`tests/test_telegram_gateway.py`、`tests/test_qq_gateway.js`、`tests/test_weixin_bridge.js`、`tests/test_weixin_rpc.js`（命令不进模型、忙时拒绝、经 RPC 切换）、`tests/test_model_switch.py`、`tests/test_model_capability.mjs`、`tests/test_purge_stale_model_claims.py`、`tests/test_purge_projection.mjs`。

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
| `/stop` | 停止当前任务并清空排队消息 | 三端都支持；任务运行中生效 |
| `/new` | 开新会话 | 模型保留 |
| `/reload` | 只重建 Pi 子进程 | 任务运行中拒绝（`BUSY_TEXT`）；服务、socket、任务状态都保留 |
| `/update` | 更新 Pi 本体和全部插件，然后重启当前平台的服务 | 任务运行中拒绝（`BUSY_TEXT`）；`/update keep` 只更新不重启；更新失败不重启；仅私聊主用户可用 |
| `/restart` | 重启服务 | 两平台都实现；`/reload` 解决不了才用；仅私聊主用户可用 |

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

**更新失败不自动重启**，聊天中不回传原始输出。如果更新开始提示发送失败，两平台均不启动更新，并释放忙碌状态；发送恢复后可继续接收任务。`tests/test_telegram_gateway.py` 与 `tests/test_qq_gateway.js` 分别覆盖这一失败路径。

---

## 10. 连接状态与状态查看

**触发**：`/start`、`/status`。

**行为**：`/start` 返回连接状态并说明后续命令都以平台执行账号权限执行；`/status` 返回系统负载、内存、硬盘。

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

**数据源**：`shared/replies.json`（两平台在**同一情景**下的每一句话：忙、空回复、后端断开、拒绝、媒体过期、未知命令……）、`shared/media-prompts.json`（媒体）、`commands.json`（帮助）。

**一条规矩**：一句话只能有一个家。同一情景两平台都说话，就写进 `shared/replies.json` 由两种语言各自读；各写一份的结果是「Telegram 说 A、QQ 说 B」，而这种分歧只有用户同时用两个平台才会发现。2026-12 清出过 13 条重复字面量，其中一条是**空回复**：Telegram 走发送层的兜底文案，QQ 自己有一句，同一个「模型没吐字」在两端口径不同。

**测试**：`tests/test_reply_wording.py`——用户可见文字里不得出现内部术语（`Pi 进程`、`getFile`、`RPC`），每个失败消息必须带下一步动作（「再发一次试试」「压缩后重发」「先清理一下」）。断言从数据文件读取，不重抄字面量——重抄的字面量是第二处定义，改了会静默过期。

这一项抓到过的真实问题：QQ 的「这次没答上来」不带下一步，而 Telegram 带；两个下载失败消息只说失败、不说重发。

**测试**：`tests/test_reply_wording.py::test_the_shared_replies_are_not_retyped_in_either_bridge` 逐条断言 `shared/replies.json` 里的句子没有在任一桥接里被重抄一遍——单源不是靠人记得，是靠一条会红的测试。

---

## 13. 给 agent 的配置接口

面向「由 agent 部署这台机器」的场景。三条命令都不提问、可重复执行、带 `--json`，退出码只有 0（没问题）和 1（有问题）。

| 命令 | 作用 | 边界 |
|---|---|---|
| `doctor --json` | 检查配置 | `ok` 表示没有失败，`blocking_ok` 表示未发现阻断项，并不保证任务能运行 |
| `init --json` | 生成配置骨架 | 默认不覆盖已有文件，不生成真实凭据 |
| `selftest --json` | 真启动桥接并观察几秒；默认包含已配置的微信 | 只证明「进程能起来」，不证明端到端收发；跑完不留进程。微信锁存在时不启动第二个实例并报告未验证；确认服务停止及锁状态后再测。桥接启动依赖系统 `flock`，可自动恢复 PID 不存在的残留锁，但 PID 存在或锁内容无效时保守拒绝启动 |

`--platform telegram|qq|weixin` 可限定范围。**必须找人的三件事**：申请凭据（BotFather / QQ 开放平台）、填写凭据值、决定授权白名单——`needs_human` 会精确点名。Telegram 与 QQ 的白名单、微信的多账号（一个微信账号一个机器人）见第 14 节。

完整契约与验收步骤见[接入手册](agent-setup.md)。对应测试：`tests/test_cli_agent.py`、`tests/test_agent_setup_doc.py`、`tests/test_startup_config.py`。

## 14. 多个账号

两个平台一种形状，微信是另一种，因为平台本身不一样：

- **Telegram**：主用户和 telegram.user_ids 中的额外账号可用。
- **QQ**：仅凭据里的 owner 可私聊和接收提醒。旧 user_ids 不再授权，不受理申请。群内 @机器人 发送“申请绑定”，群内返回群标识，审批码仅私聊管理员。管理员用 /groups 查申请和绑定、/bind 审批码 批准、/unbind 群标识 解除。申请沿用 shared/access.json 的有效期、条数和速率限制，重启失效。配置目录加锁后复核凭据并原子写入，实时生效；内联配置只读。也可在本机配置群绑定，按机器人、管理员和群标识复核 GROUP_AT_MESSAGE_CREATE，群内所有成员均可 @ 机器人提问。历史按群和成员隔离，群任务合计最多并发两条，给管理员私聊保留一个位置。群内只支持文字问答和申请绑定，其他命令仅管理员私聊使用。/groupmodel 群标识 [编号或服务商/模型或default] 查看、单独设置或恢复群默认模型，下次提问按需重启该成员的空闲子进程，不写共享模型。群内回复发回原群，独立会话，禁用工具及扩展，详见部署文档第 3 节。
- **微信：一个账号对应一个机器人。** 重复扫码不新增绑定；历史重复项须先人工核对，不能按同一个 ID 模糊删除。扫码拿到的 token 和 owner 就是那个微信账号本身，机器人没有「还可以回答别人」这一层；而且一个 `state_dir` 上的锁只允许一个桥接进程（锁文件就在那台机器人的状态目录里），所以两台机器人也不能挤进同一个状态目录。于是微信的配置是一份账号列表 `weixin.accounts: [{account_file, session_dir, state_dir}, …]`，一个桥接进程里跑几台机器人，每台自己的会话目录、状态目录、游标和锁。**`weixin.user_ids` 不再存在**：写了它桥接直接报错，提示改用 `/wx` 再扫码——两块重叠的「谁可以说话」只会让人以为不扫码也能放人进来。

**行为**（Telegram、QQ 私聊）：
- Telegram 私聊仅主用户可用 /users 查看有效名单、/deluser 用户ID 撤权。不能删除主用户；写入成功立即生效，保留历史，不回滚已执行的操作。
- 仅 Telegram：未授权私聊回复“没有权限”，不启动 Pi、不下载附件、不转发原文。凭据中的主用户收到申请人 ID，用 `/allow 申请码` 或 `/deny 申请码` 决定是否添加。每码仅用一次，5 分钟内每个 ID 提醒一次，每个平台最多 20 条待处理，审批后释放名额。每 10 秒最多受理 4 条，超限时静默忽略。重启后旧码失效。
- 包括单人部署，每个账号一条 Pi 子进程，会话目录是 `session_dir/<id>`：共用同一个目录时 `--continue` 会续到别人刚写的会话。桥接会把不适合作目录名的 ID 转为摘要。启动时用户标识缺失或非法则拒绝续聊。微信在每个机器人目录下再按绑定用户分目录，升级后不自动续接旧目录里的历史，原文件保留。
- 忙碌状态、待处理附件、输入中指示全部按会话隔离。Telegram 的 `/new`、`/reload`、`/model` 和需要 Pi 响应的内置命令只占用发起人的会话，不阻塞其他用户收消息。一个人跑长任务时，另一个人照常提问，不会再收到「上一个任务还没结束」。
- 附件待处理也是每会话一份：「处理」只下载自己这个会话里收到的文件，别人的码不认。
- 定时提醒回到创建它的会话（使用创建时的账号）；送到的是平台账号本身（`PI_CHAT_ID`），不是会话目录名——目录名在不合法的 id 上是个摘要，发给摘要等于发丢。只有私聊主用户能更新和重启。重启针对当前平台，更新的共享安装可能影响其他平台。
- 子进程上限 3 个：到上限时结束最久没用的**空闲**子进程，正在跑的不动；正好在处理这条消息的那个进程永远不动。空闲的子进程本来也会自己退出（见第 9 节）。上限是内存保护，不是排队，所以第 4 个人照样有回答。
- Telegram 只认 `from.id == chat.id`，微信过滤 `group_id`。

**行为**（微信，逐条仍有，但主语是「这台机器人」）：
- 每台机器人只回答扫码那个账号，其他账号的消息只记录过滤原因，不回复。微信诊断日志按启动时的配置序号 `bot` 和本次运行内的消息序号 `msg` 关联接收、过滤、路由及分段发送结果。`send=accepted` 只表示接口未报错，不代表客户端已收到。失败时仅附可用的数字错误码，不记录原始 ID、正文或凭据。想让第二个人用，只能再扫一次码——那是另一台机器人，有自己的一份会话目录和游标，两边的对话不会混。
- 每台机器人独立管理 Pi 子进程、会话和忙碌状态，不支持附件。
- 桥接启动时先把所有账号都打开成功（读到 owner、建好两个目录、拿到锁）才开始收消息；任何一个账号的文件坏了就整体退出 1，不会带着半套配置跑。

**添加与移除**：本机 Pi 终端管理凭据和绑定；Telegram 主用户还可在私聊中审批申请、用 `/users` 查看名单、用 `/deluser` 撤权。获准用户不因此获得 root 权限。

- **Telegram 加账号**：主用户批准后，`lib/access.py` 校验当前主用户并原子更新 `platforms.json` 的 `user_ids`，写入成功后立即放行后续消息。内联配置需手动修改并重启。
- **微信加机器人也没有子命令**：再发一次 `/wx` 扫码，扫完就把新账号追加进 `weixin.accounts`（新账号的文件名每次不同，不覆盖正在跑的那台），提示里会说现在共几台。扫码不占终端：链接挂在输入框上方，命令立刻返回，等待中仍可继续使用 Pi；`/wx cancel` 取消，取消、超时、二维码过期都不写账号文件，同一时间只等一个码（等待中再发 `/wx` 只提示，不另申请）。
- `/qq deluser <ID>` 仅清理旧记录，无需重启。`/tg deluser <ID>`：从名单里删掉并重启；不在名单里的 ID 如实说没东西可删、不重启；凭据里配置的账号不在名单里，删它等于换人，直接拒绝并说明要改凭据。
- `/wx deluser <账号ID>` 移除绑定，将账号文件移入桥接 agent 的 `chat-bridge/revoked`，不等于令牌失效。需核实服务重启及平台撤权；最后一台不能移除。
- `/tg user`、`/qq user` 列出当前名单和凭据里的账号，`/wx user` 列出已绑定的微信账号（几台机器人、各自的账号 ID）；都不做改动，也不需要管理员权限。
- 不带子命令时：`/tg` 问 token 和账号，`/qq` 只问 AppID 和 AppSecret，临时连接网关后显示 5 分钟有效的一次性配对指令。仅匹配私聊原文，自动获取发送者 OpenID，本机确认后绑定唯一管理员。Esc、超时、连接失败或拒绝确认均不写入凭据。测试：`tests/test_credential_args.mjs`。`/wx` 出扫码链接（后台等待，`/wx cancel` 收摊）。`deluser` 少了 ID 或多了参数时给出用法，不改文件。
- 旧写法 `userdel` / `list` 仍被接受，效果相同——改名不该让已经形成习惯的人撞墙。
- 账号格式不对时提示用对应平台的 `user` 命令查看名单，通过独立可信渠道核实身份，不改文件；`user_ids` / `weixin.accounts` 格式不对时直接报错，不改文件。
- 没有 `/adduser`，主用户只能处理现有申请，不能通过申请码指定其他账号。

**边界**：只有 Telegram 主用户能批准或拒绝新账号。同平台获准用户共享执行账号，务必先核实身份。Telegram 名单格式错误（不是正整数列表）时桥接一行提示后退出 1，不会悄悄丢掉那条 ID；`weixin.accounts` 里写坏的条目会点名是第几个账号的哪个字段。两处格式错误都另有 `doctor` 检查（阻断项，两台机器人共用 `state_dir` 也算错）。配置字段见 `docs/deployment.md` 第 3 节。

**测试**：`tests/test_telegram_multi.py`（别人忙时不受影响、各自一个子进程和一份会话目录、陌生人被拒、主用户批准或拒绝、过期或重放无效、访客不能重启或更新、附件待处理不跨会话、到上限只淘汰最久没用的空闲子进程）、`tests/test_qq_gateway.js`（旧名单不授权、群绑定撤销、管理员私聊与群聊隔离、群内拒绝交互请求）、`tests/test_weixin_bridge.js`（扫码那个账号被回复、其他账号被过滤）、`tests/test_weixin_accounts.js`（旧单账号布局仍是一台机器人、`weixin.user_ids` 被拒、坏条目点名第几个账号的哪个字段、两台机器人的目录与游标不会共用、一个桥接进程里开两台各自的锁、同一个状态目录的第二台被拒、一台读失败不影响另一台且不丢游标）、`tests/test_credential_args.mjs`（终端上打错子命令给出用法而不是去问凭据、空参数仍去问凭据/扫码）、`tests/test_wx_scan.mjs`（扫码等待期间命令已经返回、链接进 widget、等待中不重复申请二维码、`/wx cancel` 打断轮询且不写账号、扫码成功才登记并重启）、`tests/test_chat_state.js`（ID 到目录名的映射、群标识匹配、只淘汰空闲会话）、`tests/test_whitelist_commands.js`（三个平台的 deluser/user 走同一套解析：写盘后重启、凭据里的账号与不在名单里的不重启、拒绝非法 ID 且不改文件、非 root 不能删但能看、`adduser` 只给用法、旧写法仍认；微信删的是一整台机器人、最后一台被拒、`/wx user` 列账号而不是名单）、`tests/test_credential_commands.js`（名单从文件读、删除时落盘后权限与其他字段不变、凭据里的账号来自凭据文件、删掉后桥接不再回复）、`tests/test_pi_launch.py`（会话目录按 chat 拆开，非数字的 chat 值也认，拒绝路径形状的标识）、`tests/test_schedule_cleanup.mjs`（提醒送到账号本身而不是会话目录名，非数字 id 不交给 notify.py）、`tests/test_notify.py`（`--chat` 路由与格式错误退出 2）、`tests/test_startup_config.py`（名单格式错给一行提示）。

## 15. 模型配置同步

**行为**：终端 Pi 的 `models.json` 更新后，可同步到每个平台 worker 的 `agent_dir/models.json`，并把仍指向已不存在模型的 `model-state.json` 改为当前 provider 的首个模型；正常的模型状态文件不改写。适用于终端 Pi 与聊天桥接使用不同系统账号、各自 agent 目录的隔离部署。同步由 root 管理的 systemd oneshot 服务加 path 单元触发，写入前校验终端配置恰好一个 `api=openai-completions` 且 `baseUrl=https://主机/v1` 的 provider、非空且不重复的模型 id、非空 apiKey，以及每个已配置平台的非 root worker uid/gid、存在且不是符号链接的规范绝对 `agent_dir`。校验失败时退出非零且不写入目标文件。`models.json` 以 0600 原子替换并保留目标属主；成功后提交已配置平台服务的异步重启，可额外指定需要一起重启的单元。部署示例与环境变量见 `docs/deployment.md` 第 5 节。

**边界**：默认模式会把上游 provider 配置（包括 apiKey）复制到各 worker 可读的 `models.json`；仅应在确认 worker 已隔离且接受该风险时使用。存在本地模型代理时应设置 `PI_MODEL_SYNC_RELAY_URL`（例如 `http://127.0.0.1:18763/v1`），worker 只会得到代理地址和占位 key，上游密钥留在 root 可读的源配置中。同步服务以 root 运行，源文件和环境必须由 root 控制，不能指向 worker 可写路径；它不负责启动模型代理，也不替代聊天里的模型切换命令。未部署同步单元时不会自动同步。

**测试**：`tests/test_model_sync.py`（relay 与非 relay 同步、状态修复、缺失与损坏状态、输入与 worker 配置校验、systemctl 异步重启调用、失败返回码与输出不泄露密钥）、`tests/test_features_doc.py`、`tests/test_package_zip.py`。

## 数据保留与清理

自定义 `PI_BRIDGE_UPLOADS_DIR` 同样参与清理和备份排除。可配置定时运行 `shared/retention.py`，默认清理超过 30 天的上传文件和回收站普通文件；`PI_RETENTION_DAYS` 可调整期限。正常会话历史、符号链接和更深层的上传目录不在清理范围内。备份排除模式通过 `--exclude-patterns` 从同一清理目录清单派生。部署方法见 `docs/deployment.md`，测试见 `tests/test_retention.py`。

## 尚未实现（明确不在清单内）

写在这里是为了不再被反复问起，也避免有人以为坏了：

- 音频转写：没有该能力，提示词明确禁止猜测或复述其内容。
- QQ 引用消息解析和微信提醒。
- 同平台用户之间的系统级隔离。不同会话仍共享平台 worker 的权限。

---

## 测试能覆盖到哪，覆盖不到哪

不要看到测试全部通过就以为线上路径被验过。真实的边界是：

| 层次 | 怎么验 | 在 `check.sh` 里吗 |
| --- | --- | --- |
| 纯逻辑（解析、文案、状态文件） | 单元测试，无网络 | 是 |
| 桥接与扩展的行为 | 用桩替代平台和子进程，调用真实代码 | 是 |
| 真实 Telegram / QQ / 微信收发 | 只能在真机上人工验证 | 否 |

已知缺口，登记在此以免被当成「已覆盖」：

- **QQ 的 `/restart` 与 `/update` 的 systemctl 调用没有真机自动化**：它们会 `systemctl restart` 自己所在的线上服务，在测试里跑等于重启生产。行为用桩验证（`tests/test_qq_gateway.js`、`tests/test_telegram_gateway.py`），真实的 systemd 路径只能人工验一次。
- **`/update` 真的跑 npm 没有自动化测试**：`shared/update.py` 的判定与注入用桩覆盖（`tests/test_update.py`），实际安装一次版本要人工验。
- **线上收发没有自动化**：图片链路、引用的真实往返靠人工。已知的两个确定性 bug（引用图片未被提升、20MB 上限）就是人工发现的。第二个人真的用起来（私聊、忙碌互不影响、提醒落在自己的会话）也只能人工验一次。

---

## 维护规则

1. **增删功能必须改本文件**，与代码同一个提交。
2. 每节的「测试」列出的文件必须真实存在且包含该行为的用例；`check.sh` 通过是本文件可信的前提。
3. 行为变化（不只是措辞）要同时更新边界描述；只改措辞时更新对应数据文件即可。
4. 本文件不写实现细节（哪个函数、哪一行），实现细节见源码及注释。
