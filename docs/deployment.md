# 安装与部署

面向首次部署。日常用法见 [usage.md](usage.md)。

## 前置条件

- Linux，使用 systemd 管理进程
- Python 3.9+
- Node.js >= 22.19.0，优先使用 Pi 的 `pi-node/current/bin/node`，其次查找 PATH。
- 一个可用的 Pi 安装（`@earendil-works/pi-coding-agent`），且已配置好模型和凭据
- 按所选平台准备：Telegram bot token，QQ 官方机器人的 AppID/Secret，或可扫码绑定的微信账号。

Pi 的模型凭据由 Pi 自己管理，桥接不读取也不保存，只传递路径。

## 能否交给 agent 自主配置

可以交给 agent，条件是它用下面这套命令，而不是自己读文档猜。这四条命令不提问、可重复执行、带 `--json`，退出码只有 0（没问题）和 1（有问题）。

```bash
BRIDGE=<包根目录>                                    # 源码检出目录
node "$BRIDGE/bridges/cli.js" doctor   # 逐项报告就绪状态；加 --json 给机器读
node "$BRIDGE/bridges/cli.js" init     # 探测本机路径，写出两份配置骨架；不覆盖已有文件
node "$BRIDGE/bridges/cli.js" selftest # 真的启动每个已配置的桥接，几秒内退出即算失败
```

`pi install` 只注册扩展，不会给 shell 加命令，所以一律用上面的 `node` 形式。短命令 `pi-chat-bridge ...` 只在把这个目录 `npm link` 或把本地打包的 tarball `npm install -g` 之后才存在；包没有发布到 npm。

**agent 的工作流**（每一步都能自己判断成败）：

1. `node "$BRIDGE/bridges/cli.js" init --json` —— 写出空的可选启动覆盖配置和平台配置骨架（后者权限 0600）。启动参数运行时自动发现；已存在的文件不覆盖，要覆盖得显式 `--force`。
2. `node "$BRIDGE/bridges/cli.js" doctor --json` —— 读 `failed` 数组逐条修。每条失败都带 `fix` 字段说明下一步。
3. 改 `platforms.json`、装 systemd unit、`systemctl enable --now`。
4. `node "$BRIDGE/bridges/cli.js" selftest --json` —— 这一步才真的验证「能跑」：它会启动桥接等几秒，如果几秒内就退出，说明配置或凭据有问题，`stderr` 字段里带着桥接自己说的原因。
5. 跑通后 `doctor` 返回 `ok: true`，`failed` 为空。

**必须停下来找人的三件事**，`doctor --json` 的 `needs_human` 字段会精确点名：

- **拿凭据**：Telegram 要找 @BotFather 建 bot 拿 token；QQ 要去官方开放平台建应用拿 AppID/Secret，在本机 `/qq` 填写这两项后，临时连接 QQ 网关。用管理员 QQ 在 5 分钟内私聊机器人发送终端显示的整行配对指令，回到终端确认，自动获取 OpenID。不要转发配对码。若重新绑定正在运行的机器人，先执行 `/qq stop`，取消后用 `/qq start` 恢复旧配置；微信由用户在本机 Pi 终端用 `/wx` 扫码绑定。
- **填凭据本身**：由人在 Pi 本机终端使用 `/tg`、`/qq` 或 `/wx` 设置；不要将凭据放进对话、命令行参数或日志。
- **定授权白名单**：`user_id` / owner openid 决定谁能用这个机器人。填错等于开放给陌生人，这是安全决定，要人确认。

**`sudo`**：如果 agent 不是 root 且没有免密 sudo，写 `/etc` 和装 unit 会失败。这不是它能绕过的，需要人给权限或代跑。

**结论**：agent 能自己完成「除凭据外全部就绪」，并且能自己证明做到了——`doctor` 全绿、`selftest` 通过。到了凭据这一步它会停，把 `needs_human` 里的项交给用户。想让它一路跑完，需要事先把凭据写进约定路径并明确授权；即便如此，也应该让人来填值，而不是让 agent 生成或转述。

### 为什么 `ok` 不等于「能启动」

`doctor --json` 返回两个字段：`ok` 表示**没有任何一项失败**，`blocking_ok` 表示**没有阻断启动的问题**。凭据缺失属于阻断项，所以两者都是 false。分开是因为凭据可以由人后补，而「文件缺了」只能重装——agent 需要区分「等人」和「自己修」。

`selftest` 补的是另一类缺口：文件检查全过、但 token 被平台拒绝。那种情况只有真启动才能发现。

## 1. 安装包

先按 README 克隆仓库，再用 `pi install .` 注册本机凭据命令。桥接 CLI 本身不需要额外安装，直接用 `node "$BRIDGE/bridges/cli.js"` 调用。

下文假设包就是克隆目录 `$BRIDGE`。

### 从 zip 安装

不装 git 也可以：每次推送到 `main`，`.github/workflows/package.yml` 会调用 `scripts/package.sh` 打一个 zip 并发布到常驻的 `latest` Release 上；打 `v*` 标签时同一个包挂到同名 Release 上，两个互不覆盖。在仓库的 Releases 页面点开对应 Release 下载，或者：

```bash
gh release download latest --pattern '*latest.zip*'
```

仓库是私有的，下载 Release 附件同样要凭据（浏览器已登录，或 `gh auth login`）；匿名请求那个下载地址会得到 404，不是包坏了。

`latest` 里只保留最新一次构建，每次两个文件：带版本与短提交的那个（对得上具体推送），和固定文件名的 `pi-chat-plugin-latest.zip`；各配一个 `.sha256`。同一个包也在该次运行页面的 Artifacts 里，但那需要登录、90 天后过期，不适合拿来当下载地址。

```bash
sha256sum -c pi-chat-plugin-<版本>-<提交>.zip.sha256   # 可选：先核对
python3 -m zipfile -e pi-chat-plugin-<版本>-<提交>.zip /opt
BRIDGE=/opt/pi-chat-plugin
```

解压用 `unzip` 会保留可执行位，`python3 -m zipfile -e` 不会（它只写文件内容），所以从这种解压方式装出来的目录里，脚本要用 `sh "$BRIDGE/check.sh"` 调用，别直接 `./check.sh`。zip 内部记录的模式是 0755。

压缩包顶层目录固定是 `pi-chat-plugin/`，内容是那个提交里已跟踪的全部文件（含 `check.sh` 与 `tests/`），所以解压后照样能跑 `./check.sh`。文件名带版本号和短提交：版本号可能连着几个提交不变，只靠版本号分不清是哪一次推送。

workflow 用 `git clone` 而不是 `actions/checkout`：这个仓库是 sha256 对象格式，checkout 会先在 sha1 仓库里 `git init` 再 fetch，报 `mismatched algorithms: client sha1; server sha256`；`git clone` 由 git 自己协商对象格式。凭据走 `GIT_ASKPASS`，不进 URL 也不进命令行参数。

本地打同一个包：`sh scripts/package.sh [输出目录]`（默认 `dist/`，已忽略提交），再用 `python3 scripts/verify-archive.py <目录>` 校验——CI 的这两步就是这两个脚本，本地跑一遍等于跑了 CI 的打包和校验。它们和 CI 用的是同一份代码，`git archive HEAD` 打包，工作区里未提交的改动不会进去。

### 发版：版本号只有一处

版本号在 `package.json` 的 `version`，由发版的人改；tag 只是它的镜像。tag 与版本号不一致时 CI 直接失败（`scripts/check-release-tag.sh`），因为否则会发出「Release 叫 `v1.1.0`、包里编着 `1.0.0`」的包，而下载的人只看得到文件名和 Release 标题。

发版流程：

```bash
# 1. 改 package.json 的 version，比如 1.1.0，提交并推送
# 2. 同名 tag
git tag -a v1.1.0 -m 'v1.1.0'
git push origin v1.1.0
```

推 tag 时 CI 先校验 tag 名（去掉 `v` 前缀）与 `package.json` 的 `version` 逐字相同，再打包并附到同名 Release。推到 `main` 不改版本号：几个提交共用一个版本号是正常的，包名里带短提交号用来区分，`latest` Release 只保留最新一次构建。

## 2. Pi 启动参数

桥接启动时先查服务环境的 `PATH`，再查 `<agent 目录>/bin/pi`，用这个启动器拉起 RPC 子进程；工作目录是当前用户主目录，agent 目录是 Pi 的 agent 目录，默认模型由 Pi 选择，无需手动设置启动参数。高级部署可用 `pi-defaults.json` 或平台配置的 `common` 覆盖自动值。

## 3. 平台凭据

凭据由 Pi 本机终端命令存放在 agent 目录的 `chat-bridge/credentials/`，`platforms.json` 只记录路径。用 `/tg`、`/qq` 输入凭据或 `/wx` 扫码；输入以星号遮蔽。保存后尝试准备配置并启动或重启对应桥接。微信每次扫码都是新增一个机器人（新的账号文件、自己的会话目录和状态目录），已有的账号不受影响，新账号在服务重启后开始收消息。

`platforms.json`：

```bash
sudo install -m 600 /dev/null /etc/pi-chat-bridge/platforms.json
```

```json
{
  "telegram": {
    "credentials_file": "/root/.pi/agent/chat-bridge/credentials/telegram-credentials.json",
    "session_dir": "/var/lib/pi-chat-bridge/sessions"
  },
  "qq": {
    "credentials_file": "/root/.pi/agent/chat-bridge/credentials/qq-credentials.json",
    "session_dir": "/var/lib/pi-chat-bridge/qq-sessions"
  },
  "weixin": {
    "account_file": "/root/.pi/agent/chat-bridge/credentials/weixin-account.json",
    "session_dir": "/var/lib/pi-chat-bridge/weixin-sessions",
    "state_dir": "/var/lib/pi-chat-bridge/weixin"
  },
  "common": {}
}
```

- Telegram 以凭据中的数字 ID 为主用户，可通过 /allow、/deny 审批私聊申请；额外账号写入 telegram.user_ids（正整数数组）。所有获准账号均可执行 root 任务、更新和重启，授权前务必独立核实身份。
- QQ 仅凭据中的 owner 可以私聊及接收提醒。升级后旧 qq.user_ids 不再授权，不删除旧记录和会话；其他人创建的提醒不再发送。群聊见下文。
- **微信没有名单，只有账号**：一个微信账号对应一个机器人（扫码拿到的就是那个账号的 token 和 owner），所以加一个机器人就是再发一次 `/wx` 扫码，配置随之变成账号列表，每个账号一条、各有自己的两个目录：

  ```json
  "weixin": {
    "accounts": [
      {"account_file": "/root/.pi/agent/chat-bridge/credentials/weixin-1a2b.json",
       "session_dir": "/var/lib/pi-chat-bridge/weixin-sessions/weixin-1a2b",
       "state_dir": "/var/lib/pi-chat-bridge/weixin/weixin-1a2b"},
      {"account_file": "/root/.pi/agent/chat-bridge/credentials/weixin-3c4d.json",
       "session_dir": "/var/lib/pi-chat-bridge/weixin-sessions/weixin-3c4d",
       "state_dir": "/var/lib/pi-chat-bridge/weixin/weixin-3c4d"}
    ]
  }
  ```

  只有一个机器人的旧写法（顶层 `account_file` / `session_dir` / `state_dir`）仍然有效，被当作唯一那个账号，不必手改。`weixin.user_ids` 已经取消：写了它桥接会报错并提示改用 `/wx` 再扫码。两台机器人**不能共用 `state_dir`**（游标和进程锁都会打架），`doctor` 把重复路径判为阻断项。`/wx user` 列已绑定的账号，`/wx deluser <账号ID>` 删掉一台（账号文件保留，路径会打印出来），最后一台不能删。
- Telegram 的 user_ids 必须是正整数列表；doctor 同时检查微信账号与 QQ 群绑定格式。

### QQ 群聊

在 QQ 开放平台开通群聊事件及群消息回复权限，邀请机器人入群。推荐群内 @机器人 发送“申请绑定”，管理员私聊 /groups 核实群标识后用 /bind 审批码 批准，/unbind 群标识 解除。命令原子更新配置，无需重启；QQ 不允许主动消息时用 /groups 查询。PI_BRIDGE_CONFIG 为只读，须手工更新并重启。

手动配置：在 platforms.json 的 qq 段添加如下字段（示例均为占位符），重启 pi-qq 后由管理员 @ 机器人测试：

```json
{"groups": [{"appid":"APP_ID","owner":"PRIVATE_OPENID","group_openid":"GROUP_OPENID"}]}
```

appid 和 owner 须匹配当前凭据。group_openid 为 GROUP_AT_MESSAGE_CREATE 事件中的群标识，不是群号。核实后再绑定，群内所有成员都可 @ 机器人并消耗模型额度。每群一条；未配置、重复或格式错误时群聊关闭，私聊不受影响。不同群、不同成员的历史分别放在 session_dir/.groups 下。群内只接受文字问答和申请绑定。群聊问答公开回复，管理员私聊 /groupmodel 群标识 编号 设置该群的模型（保存在绑定的 model 字段中）；内联配置只读。群聊中，不加载主机工具和私聊扩展。删除绑定后拒收该群新消息，不撤回已执行的任务。
- 各平台的 `session_dir` 必须不同，否则会共用一个会话历史。微信的 `account_file` 由 `/wx` 扫码后写入配置；示例文件名不要求手工创建。
- `common` 可覆盖 `pi-defaults.json` 的同名键，用于按部署调整而不改文件。

创建状态目录：

```bash
sudo install -d -m 700 /var/lib/pi-chat-bridge
sudo install -d -m 700 /var/lib/pi-chat-bridge/sessions
sudo install -d -m 700 /var/lib/pi-chat-bridge/qq-sessions
```

### 可选：私聊工具审查

platforms.json 顶层可加以下字段，三个平台共用。省略时默认开启自动审批，不启用独立模型。下例显式设置 observe 为 true，改用观察模式。project 必须指向已有、非主目录、非根目录的真实项目路径。未配置时不匹配项目规则。

    "review": {"observe": true, "project": "/srv/my-project", "reviewer": {"port": 8080, "model": "local-review"}}

不使用 AI 时省略 reviewer。仅配置可信本机服务：向 127.0.0.1 指定端口的 /v1/chat/completions 发送任务文本、相对路径及编辑内容，不附带 Pi 凭据。敏感信息检测不能保证识别所有秘密。超时（15 秒）、异常或未配置转人工。AI 同意不能取代人工确认。

observe 是没有个人设置时的默认值。私聊 /review on 或 /review off 的选择按账号持久化，优先于此默认值。开启自动审查时，标准和开发模式首次人工批准会授权同一任务后续操作（包括删除和覆盖），任务级授权不跨用户、不持久化。首次批准前，标准模式额外放行固定查询及满足学习门槛的只读查询，临时开发模式还允许新建普通项目源码；AI 拒绝会阻止编辑。个人模式和审计日志在状态目录的 bridge-review 下按平台和账号隔离，目录 700，文件 600，按 UTC 日期保留最近 30 天，访问时清理。配置或记录不可用时阻止工具调用。长期自动审批学习状态由所有平台和用户共用，保存在 bridge-review/shared-rules/mode.json，使用目录锁和原子替换，不读取旧个人学习记录，只记录有限的规则标识、环境摘要、计数、时间和最多三个随机任务 ID，不保存原文。没有额外服务或模型调用。仅识别可信系统程序，发现自定义 Shell 或命令前缀时回退人工。此机制不隔离已获批准的进程。

## 4. 首次运行

先前台跑一次，确认能看到日志再交给 systemd：

```bash
sudo python3 "$BRIDGE/bridges/telegram.py"
```

正常输出类似：

```
机器人服务已启动。
```

发一条 `/status` 给机器人。能收到系统负载说明配置正确。

然后 Ctrl-C，用同样方式验证 QQ：

```bash
sudo node "$BRIDGE/bridges/qq.js"
```

看到 `QQ gateway ready` 即连接成功。

## 5. systemd

两个平台各一个单元，互不依赖——一个挂了另一个照常工作。

`/etc/systemd/system/pi-telegram.service`：

```ini
[Unit]
Description=Pi Telegram bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/you
ExecStart=/usr/bin/python3 /path/to/pi-chat-bridge/bridges/telegram.py
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

`/etc/systemd/system/pi-qq.service`：

```ini
[Unit]
Description=Pi QQ bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/you
ExecStart=/usr/bin/node /path/to/pi-chat-bridge/bridges/qq.js
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

将 `ExecStart` 中的路径替换为本机解释器和插件的实际路径。

### 建议再加的加固项

上面的模板能跑起来，但下面三项让它在无人值守时更安全。都在 `[Service]` 或 `[Unit]` 里加：

```ini
[Unit]
# 凭据缺失时直接不启动，而不是每 5 秒崩一次、日志刷满
# 如需 ConditionPathExists，使用该平台配置里实际的凭据文件路径

[Service]
# 子进程默认 022，会把会话文件写成组/其他可读；0077 保证只本人可读
UMask=0077
# 只有异常退出才重启；配置错误时反复重启没有意义，交给 ConditionPathExists 挡
Restart=on-failure
RestartSec=5
```

`Restart=always` 与 `Restart=on-failure` 的取舍：桥接正常收到 `SIGTERM` 退出时（`systemctl stop`）
两者都不重启；区别在 `SIGKILL` 或崩溃——QQ 侧用了 `always`，因为它有过被平台踢下线后
自愈的诉求。两条路都可行，选一个并在自己的部署里保持一致即可。

### 内存上限（长期运行）

QQ 桥一天重连十几次、进程长期存活，没有上限时内存增长只会以整机 swap 的形式暴露。用 drop-in 给
QQ 单元加线，不动单元本体：

```ini
# /etc/systemd/system/pi-qq.service.d/memory.conf
[Service]
MemoryHigh=240M
MemoryMax=360M
```

`MemoryHigh` 是回收/换出线，过线 systemd 只压内存，**不会**杀进程；只有 `MemoryMax` 才会 OOM-kill，
再由 `Restart=always` 拉起。取值贴观测值：本机原来的 180M 线在 19 小时运行里被顶到 181.8M、
swap 峰值 79.6M（swap 峰值高本身就说明线压得太紧），所以调到 240M/360M。主机只有 967M 内存且
三个桥共用，`MemoryMax` 不宜超过整机一半。

两条容易被忽略的归属：这个数字是 **cgroup 合计**，包含桥接 `spawn` 出来的 Pi 子进程；一次带图的
任务会把图片 base64 编码进一条 RPC 请求，峰值也在桥接自己身上。所以 `MemoryMax` 要按「桥接 +
一个 Pi 子进程 + 一次带图任务」来留余量——压得太紧会被 OOM-kill，而 OOM-kill 发生在回合中间时，
用户看到的就是「没有回复」。峰值到底归谁，看 `systemctl status` 的 cgroup 子树和 `memory.peak`，
别直接当成泄漏。

空闲的 Pi 子进程现在会自己退出（`shared/child-lifecycle.json`，默认 30 分钟，`PI_CHILD_IDLE_MS`
按服务覆盖）：常驻内存的主体就是它，闲着的时候没必要留。下一条消息照常拉起新的，代价是那一轮
多几秒启动。所以 cgroup 的常态应该贴着桥接自己（几十 MB），只有跑任务的几分钟才会看到峰值。

改完不必重启服务：

```bash
sudo systemctl daemon-reload
sudo systemctl set-property --runtime pi-qq.service MemoryHigh=240M MemoryMax=360M
systemctl show pi-qq.service -p MemoryHigh -p MemoryMax      # 确认生效
```

`--runtime` 只改运行中的 cgroup，重启后以 drop-in 为准；两者取值要保持一致。

### 直接跑脚本（不经 `cli.js`）

`cli.js` 只是 `spawn` 对应桥接并转发退出码，所以下面这种 `ExecStart` 与经 `cli.js` 等价：

```ini
ExecStart=/usr/bin/python3 -u /opt/pi-chat-bridge/bridges/telegram.py
ExecStart=/usr/bin/node /opt/pi-chat-bridge/bridges/qq.js
ExecStart=/usr/bin/node /opt/pi-chat-bridge/bridges/weixin.js
```

`-u` 让 Python 不缓冲，`journalctl` 才能及时看到输出。这种做法少一层进程，
代价是 `WorkingDirectory` 与 `pi-defaults.json` 的位置要自己摆对（`cli.js` 会 `cd` 到包根目录）。

启用：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pi-telegram pi-qq
```

**先手动跑通再 enable**，否则开机自启会把配置错误变成反复重启。

## 6. 验证

```bash
systemctl is-active pi-telegram pi-qq
journalctl -u pi-telegram -n 20 --no-pager
```

所部署的平台都要实际发送消息并确认回复，不能用服务 active 代替消息往返验证。微信还应验证 `/status` 与所需审批；扫码前停止微信服务，避免重复轮询。

离线检查（不联网、不动服务）：

```bash
cd "$BRIDGE" && ./check.sh
```

## 6.1 定时消息的前提

`/schedule` 由 systemd timer 承载，需要桥接进程有写 `/etc/systemd/system` 和调用 `systemctl` 的权限。以 root 运行时不需额外配置；非 root 需授予相应权限，否则 `/schedule` 会报「当前平台缺少发送入口」。

`/schedule once` 创建的单元**触发后自行删除**：发送成功后由该单元的 `ExecStartPost` 停掉 timer 并删掉两个 `.service`/`.timer` 文件。删文件但不 `systemctl stop` 会留下 `not-found ... active` 的幽灵条目，所以两步都要做；`--no-block` 是因为这个 stop 是从被停的单元内部发起的。`/schedule daily` 不会自删——它本来就要反复触发，删除请手动 `systemctl disable --now <单元名>`。

## 6.2 保留期清理

两个目录只增不减，各有一个保留期（默认 30 天，`PI_RETENTION_DAYS` 可改）：

- `<state>/uploads/<平台>/` — 下载的附件。只为当次对话服务，过期即无用。
- 会话目录下的 `.trash/` — 在 Pi 终端里删掉的会话，留着是为了可恢复，不是归档。

会话 `.jsonl` **不在清理范围**：那是历史记录，按时间删除和丢数据没有区别。要删会话请显式操作。

清理只删普通文件，不删目录，不跟随符号链接，也不进入 `uploads/<平台>/` 再下一层。文件在遍历和删除之间消失（另一个进程也在清）不会中断本轮。

手动跑一次：

```bash
python3 "$BRIDGE/shared/retention.py"
```

它会打印删了什么，以及没东西可删；无人值守的运行必须留下可查的证据。

做成每日任务：

```ini
# /etc/systemd/system/pi-cleanup.service
[Unit]
Description=Remove expired Pi attachments and trashed sessions

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/pi-chat-bridge/shared/retention.py
```

```ini
# /etc/systemd/system/pi-cleanup.timer
[Unit]
Description=Daily Pi retention sweep

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pi-cleanup.timer
```

计时器不跑也不影响正确性：附件和回收站只是占磁盘，不会被读回。

### 单一真相源

哪些内容可丢弃只由 `shared/retention.py` 的 `SWEPT_DIRS` 说了算。**备份脚本不得自己再列一份排除名单**，而应向它索取：

```bash
# TARGETS 是相对于 / 的 Bash 路径数组；使用与服务相同的 PI_BRIDGE_UPLOADS_DIR。
patterns=$(python3 "$BRIDGE/shared/retention.py" --exclude-patterns) || exit 1
[[ -n $patterns ]] || exit 1
EXCLUDES=()
while IFS= read -r pattern; do
  [[ -n $pattern ]] || exit 1
  EXCLUDES+=("--exclude=$pattern")
done <<< "$patterns"
tar -czf "$OUT" "${EXCLUDES[@]}" -C / -- "${TARGETS[@]}"
```

这曾是一处真缺陷：备份按目录名打包（`qq-sessions` 整个收下），把 `.trash/` 一起带进了每个快照，而同一批文件正是保留期会删的。两份名单方向相反，彼此不知道，也没人会去对。从声明派生就不会再打架。

索取失败时必须**拒绝备份**，不能回退成「不排除」：那会静默把回收站和附件塞进快照。同理，`--exclude-patterns` 返回空也要拒绝。

## 7. 升级

- 需要 util-linux 的 `/usr/bin/flock` 和 systemd 的 `/usr/bin/busctl`（结构化核对服务启动参数），提醒需要 systemd 247+。提醒目录由服务用户持有，权限 700。旧提醒可能在单元中含有私聊内容，请先核对、停用并重新创建；不要直接转发单元。无收件人的旧提醒和旧式 QQ 环境变量提醒不再发送。
- Telegram、QQ 即使只有主用户，也改用 `session_dir/<id>`；原平铺会话保留，不自动续接或迁移。配置文件模式下每条消息复核名单，撤权不终止已经运行的命令。内联配置变更必须重启。
- 新生成服务使用固定 PATH。已有单元不会自动覆盖，请核查解释器和 PATH，必要时用 drop-in 调整；重启后检查服务。自定义上传路径要给清理和备份任务传入同一规范绝对路径。

```bash
cd <包目录> && git pull --ff-only
sudo systemctl restart pi-telegram pi-qq pi-weixin
```

`platforms.json` 和状态目录默认分别位于 `/etc/pi-chat-bridge`、`/var/lib/pi-chat-bridge`。可选的 `pi-defaults.json` 默认位于包根目录，也可通过 `PI_DEFAULTS_FILE` 指定；源码检出中该文件被 Git 忽略，升级前仍应确认本机配置和状态有备份。早期布局不再自动读取，升级前需按实际配置迁移。

## 8. 反向代理与网络

桥接需要**主动出站**访问：

- Telegram：`api.telegram.org:443`
- QQ：`api.bot.qq.com:443` 和网关 WebSocket
- 模型服务：由 `pi-defaults.json` 决定

不需要入站端口，不需要公网 IP。Telegram 可设置 `HTTPS_PROXY=http://代理地址:端口` 使用 HTTP CONNECT，并遵循 `NO_PROXY`。不要假设 QQ 的 Node HTTPS 和 WebSocket 自动遵循该变量。

## 9. 故障排查

**启动即退出**

```bash
sudo python3 "$BRIDGE/bridges/telegram.py"    # 前台跑，直接看报错
```

常见原因：`pi-defaults.json` 缺失或路径错、凭据文件权限不足、`platforms.json` 里 `user_id` 类型写成字符串。

**连续 `HTTPError; retrying`**

同一个 bot 有两个进程在轮询（Telegram 返回 409）：

```bash
pgrep -af "bridges/telegram.py"
```

只应有一个。多出来的先停掉 systemd 单元再清理残留进程。

`bridges/telegram.py` 只在作为入口运行时才启动轮询（`if __name__ == '__main__':`）。之前 import 这个模块就会起第二个轮询，一次探测把线上 bot 打断了约两分钟；现在 `tests/test_telegram_gateway.py::test_importing_the_bridge_starts_no_poller` 用一个子进程 `import bridges.telegram` 守住这条。

**收不到回复但服务是 active**

QQ 请检查管理员 openid 和群绑定；Telegram 请核对主用户或已批准的 user_ids。微信没有名单：某个账号收不到回复，通常是它压根不在这台机器人的 `accounts` 里，需要在那个账号上再扫码加一台（`/wx user` 看现有账号，`/wx deluser` 删一台）。

**日志里看不到 token**

桥接刻意不记录凭据，出错时只记录异常类型。诊断时不要把凭据直接贴进日志或终端历史。

## 安全边界

- 桥接通常以 root 运行，因为 Pi 的 `agent_dir` 在 `/root` 下。
- `approval-gate.ts` 是**应用层**控制，防止误操作，不是系统级隔离。批准的命令及其子进程不受限制。
- 模型无法读取 `agent_dir` 下的 `auth.json`、`models.json`、`models-store.json`，这类请求直接拒绝。
- 身份验证只有平台侧的用户 ID 匹配。bot token 泄露等于控制权泄露，务必 0600 保存。
