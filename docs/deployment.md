# 安装与部署

本手册按首次部署顺序编排。已有实例先看[升级与回滚](#7-升级与回滚)，不要覆盖正在使用的目录。日常操作见[使用指南](usage.md)。

## 前置条件

- Linux，使用 systemd 管理进程
- Python 3.9+
- Node.js >= 22.19.0，优先使用 Pi 的 `pi-node/current/bin/node`，其次查找 PATH。
- 可选：`ffmpeg` 和 `ffprobe`，用于从视频抽取画面帧供支持图片的模型查看；部署时可用 `scripts/ensure-ffmpeg.sh` 自动安装，未安装时视频仍可下载，但只传路径、无法分析画面。
- 可选：`yt-dlp`，用于从在线视频网站下载视频；部署时可用 `scripts/ensure-ytdlp.sh` 自动安装，未安装时桥接仍可启动，但无法用 `yt-dlp` 下载在线视频。
- 一个可用的 Pi 安装（`@earendil-works/pi-coding-agent`），且已配置好模型和凭据
- 按所选平台准备：Telegram bot token，QQ 官方机器人的 AppID/Secret，或可扫码绑定的微信账号。

部署前先落实[任务账号与目录权限](../HARDENING.md)。桥接进程负责平台连接，任务账号单独配置模型访问；在管理员终端能运行 Pi 不代表 worker 能运行。

自动化安装使用[接入手册](agent-setup.md)中的 `init`、`doctor`、`selftest`。`pi install` 注册扩展，不保证把 `pi-chat-bridge` 加到 PATH。以下直接调用包内 CLI。

## 1. 安装包

### 源码安装

按 [README](../README.md#快速安装) 克隆并注册插件。下文用 `BRIDGE` 表示插件主体目录，固定示例为 `/opt/pi-chat/plugin`；Node 及 `node_modules` 等运行时依赖可放在父目录 `/opt/pi-chat` 下。路径应由管理员控制，任务账号必须能穿越父目录、读取程序，不能修改它们。目录名应稳定、语义明确，不要使用提交哈希或随机字符串；升级时在固定目录内覆盖版本文件。

### 从 zip 安装

从受信的 Release 下载同一构建的 zip 和校验文件。私有仓库需先登录。以下在下载目录运行，确保目标目录尚不存在：

```bash
sha256sum -c pi-chat-plugin-latest.zip.sha256
mkdir -p /opt/pi-chat
unzip pi-chat-plugin-latest.zip -d /tmp/pi-release
mv /tmp/pi-release/pi-chat-plugin /opt/pi-chat/plugin
```

校验和解压均成功后，设置 `export BRIDGE=/opt/pi-chat/plugin`，运行 `pi install "$BRIDGE"`。校验值不能替代来源审核。使用 Python 解压时可能丢失可执行位，检查脚本可改用 `sh "$BRIDGE/check.sh"`。升级时直接覆盖 `/opt/pi-chat/plugin` 中的版本文件，不要按版本号或哈希另建目录。

### 视频工具

视频抽帧依赖 `ffmpeg` 和 `ffprobe`，由部署脚本自动补齐，不打包进插件。在管理员终端运行：

```bash
sh "$BRIDGE/scripts/ensure-ffmpeg.sh"
```

脚本可重复执行：PATH 或 `PI_FFMPEG`/`PI_FFPROBE` 中已有两个工具时直接通过；缺失时用系统的 apt-get、dnf 或 apk 安装 ffmpeg 包，需要 root 权限和网络。只检查不改动时加 `--check`。安装失败不影响桥接启动，只是视频退回只传路径的提示词。同一台主机升级插件时无需重复执行。

下载在线视频另需 `yt-dlp`，同样由部署脚本自动补齐，不打包进插件。在管理员终端运行：

```bash
sh "$BRIDGE/scripts/ensure-ytdlp.sh"
```

脚本可重复执行：`PI_YTDLP` 指定了路径，或本机 `$HOME/.local/bin`、`/usr/local/bin`、`$HOME/bin`、pipx 虚拟环境及 PATH 中已有 `yt-dlp` 时，直接读取并输出该路径，不改动安装；缺失时下载官方单文件版到 `~/.local/bin/yt-dlp`，并把该目录加入 `~/.bashrc` 的 PATH。下载先访问 GitHub，连不上 GitHub 时自动改用 `https://gh-proxy.org/` 镜像；需要 `curl` 和网络，不需要 root 权限。只检查不改动时加 `--check`。安装失败不影响桥接启动，只是无法用 `yt-dlp` 下载在线视频。若任务账号需要使用该文件，请确认所在路径对任务账号可读，必要时移到 `/usr/local/bin` 或用 `PI_YTDLP` 指定可访问路径。同一台主机升级插件时无需重复执行。

### 维护者打包

`sh scripts/package.sh` 将已提交的 HEAD 打包到 `dist/`，不包含工作区改动。用 `python3 scripts/verify-archive.py dist` 校验。发布标签去掉 `v` 后必须等于 `package.json` 的 version。源码归档包含测试；npm 文件清单只包含运行文件及文档等发布内容。

## 2. Pi 启动参数

启动器先从服务 PATH 查找 Pi，再检查桥接 agent 目录的 `bin/pi`。可用 `pi-defaults.json` 覆盖自动值，平台配置的 `common` 同名字段优先。实际任务的工作目录和 agent 目录由 worker 指定。

性能上，`cli` 应指向 Pi 包内的 `dist/bundle/cli.js`：同包的 `dist/cli.js` 是未打包入口，启动时会逐个加载大量模块，实测多花约 8 秒。桥接自带的扩展是 `.mjs`，Pi 会直接按原生 ESM 加载，不再触发 jiti/Babel 转译，可再省约 5 秒。

如需创建配置骨架，使用以下命令。不要用空文件覆盖已有配置：

```bash
node "$BRIDGE/bridges/cli.js" init --json
```

## 3. 平台凭据

默认配置文件为 `/etc/pi-chat-bridge/platforms.json`，由 root 持有，权限 0600。只配置需要的平台。为每个平台合并[worker 示例](../HARDENING.md#迁移前提与阻断条件)，为会话预建不同的私有目录。桥接凭据保存在桥接 agent 目录的 `chat-bridge/credentials/`，平台配置只引用文件路径。

在本机 Pi 终端操作。保存后可能自动启动或重启服务，先安排维护窗口，随后核对 worker、凭据路径和目录属主。配置了 worker 时，`/wx` 新绑定、保存平台配置和微信桥接启动会自动把账号会话目录交给 worker（0700），旧目录无需手工 chown；`doctor` 会报告它不自动修复的属主或父目录穿越问题。

- Telegram：用 `/tg` 填写机器人令牌和主用户数字 ID。主用户可通过 `/allow`、`/deny` 审批申请；`telegram.user_ids` 是额外授权的正整数 ID 列表。获准私聊用户共享平台低权限账号，只有主用户可远程更新和重启。
- QQ：用 `/qq` 输入 AppID 和 AppSecret。管理员在 5 分钟内私聊机器人发送终端显示的完整配对指令，回到本机核对并确认 OpenID。不要转发配对码。重新绑定前用 `/qq stop` 停止原实例，取消后可用 `/qq start` 恢复。
- QQ 仅凭据中的 owner 可以私聊及接收提醒。升级后旧 qq.user_ids 不再授权，不删除旧记录和会话；其他人创建的提醒不再发送。群聊见下文。
- 微信：用 `/wx` 扫码，每个账号使用独立凭据、会话和状态目录。下面只展示 `weixin.accounts` 的结构，另需在 `weixin` 下配置共用的 worker。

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

  单账号也可用 `weixin.account_file`、`session_dir` 和 `state_dir`。全新安装可以预建 worker 持有的 `work_dir`、`agent_dir`，会话目录即使由 root 预建也会在绑定或服务启动时归 worker；`state_dir` 保持 root 持有。不支持 `weixin.user_ids`。重复的状态目录会导致诊断失败。使用 `/wx user` 查看绑定；解绑和令牌撤销见[安全说明](../HARDENING.md)。

### QQ 群聊

在 QQ 开放平台开通群聊事件及群消息回复权限，邀请机器人入群。推荐群内 @机器人 发送“申请绑定”，管理员私聊 /groups 核实群标识后用 /bind 审批码 批准，/unbind 群标识 解除。命令原子更新配置，无需重启；QQ 不允许主动消息时用 /groups 查询。PI_BRIDGE_CONFIG 为只读，须手工更新并重启。

手动配置：在 platforms.json 的 qq 段添加如下字段（示例均为占位符），重启 pi-qq 后由管理员 @ 机器人测试：

```json
{"groups": [{"appid":"APP_ID","owner":"PRIVATE_OPENID","group_openid":"GROUP_OPENID"}]}
```

appid 和 owner 须匹配当前凭据。group_openid 为 GROUP_AT_MESSAGE_CREATE 事件中的群标识，不是群号。核实后再绑定，群内所有成员都可 @ 机器人并消耗模型额度。每群一条；未配置、重复或格式错误时群聊关闭，私聊不受影响。不同群、不同成员的历史分别放在 session_dir/.groups 下。群内只接受文字问答和申请绑定。群聊问答公开回复，管理员私聊 /groupmodel 群标识 编号 设置该群的模型（保存在绑定的 model 字段中）；内联配置只读。群聊中，不加载主机工具和私聊扩展。删除绑定后拒收该群新消息，不撤回已执行的任务。

## 4. 首次运行

对每个启用平台分别检查。以下以 Telegram 为例；QQ 和微信分别使用 `qq`、`weixin`。

```bash
node "$BRIDGE/bridges/cli.js" doctor --platform telegram --json
systemctl is-active pi-telegram.service
```

先解决诊断失败项。若已有在线实例，直接检查现有实例，不要再启动一个收消息的进程。仅在目标实例已停止、获准联网时运行：

```bash
node "$BRIDGE/bridges/cli.js" selftest --platform telegram --json
```

`started: true` 只说明进程在观察期内没退出。诊断结果的含义和人工交接流程见[自动化接口](agent-setup.md)。

## 5. systemd

每个平台一个单元：`pi-telegram.service`、`pi-qq.service`、`pi-weixin.service`。微信的多个账号共用同一服务，重启会同时影响它们。

优先检查本机配置命令生成的单元。已有单元不会自动覆盖；迁移时核对实际路径、环境变量和 drop-in，尤其是 `PI_PLATFORM_CONFIG`、`PI_AGENT_DIR`、`PI_BRIDGE_STATE_DIR`、`PI_NODE` 和 PATH。不要将令牌写入单元。

以下是 Telegram 服务配置示例，解释器和目录须按本机调整。使用 `ExecStart` 直接运行脚本时，须确认服务能找到 Pi 和可选的启动覆盖文件。

```ini
[Unit]
Description=Pi Telegram bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
Group=root
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
WorkingDirectory=/opt/pi-chat/plugin
ExecStart=/usr/bin/python3 -u /opt/pi-chat/plugin/bridges/telegram.py
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

QQ 和微信分别用实际的 Node 绝对路径运行 `bridges/qq.js` 和 `bridges/weixin.js`。启动前确认已具备切换任务身份的能力，不要关闭降权。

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

### 启用服务

确认配置无误且没有重复实例后，只启用已配置的平台。例如：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pi-telegram.service
```

### 模型配置同步

终端 Pi 与桥接 worker 使用不同系统账号、各自 agent 目录时，可用 `bridges/model_sync.py` 把终端 `models.json` 同步到各平台 worker。服务必须以 root 运行，只读取 root 独占的终端配置与平台配置，并把目标 `models.json` 交给对应 worker 的 uid/gid；不要把它交给 worker 执行。

示例单元按本机路径、worker 目录调整：

```ini
# /etc/systemd/system/pi-model-sync.service
[Unit]
Description=Sync terminal Pi model config to bridge workers
After=local-fs.target
RequiresMountsFor=/opt/pi-chat/plugin /root/.pi/agent /srv/piworkers
Before=pi-telegram.service pi-qq.service pi-weixin.service

[Service]
Type=oneshot
User=root
Group=root
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
Environment=PI_MODEL_SYNC_SOURCE=/root/.pi/agent/models.json
Environment=PI_MODEL_SYNC_PLATFORM_CONFIG=/etc/pi-chat-bridge/platforms.json
Environment=PI_BRIDGE_STATE_DIR=/var/lib/pi-chat-bridge
Environment=PI_MODEL_SYNC_RELAY_URL=http://127.0.0.1:18763/v1
ExecStart=/usr/bin/python3 /opt/pi-chat/plugin/bridges/model_sync.py
```

```ini
# /etc/systemd/system/pi-model-sync.path
[Unit]
Description=Watch terminal Pi models.json

[Path]
PathChanged=/root/.pi/agent/models.json
PathModified=/root/.pi/agent/models.json
Unit=pi-model-sync.service

[Install]
WantedBy=multi-user.target
```

配置和启用：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pi-model-sync.path
sudo systemctl start pi-model-sync.service   # 立即同步一次，不等文件变化
journalctl -u pi-model-sync.service -n 50 --no-pager
```

- `PI_MODEL_SYNC_SOURCE` 未设置时读取 `$PI_CODING_AGENT_DIR/models.json`，再退回 `~/.pi/agent/models.json`；`PI_MODEL_SYNC_PLATFORM_CONFIG` 未设置时读取 `PI_PLATFORM_CONFIG`，再退回 `/etc/pi-chat-bridge/platforms.json`；`PI_BRIDGE_STATE_DIR` 默认 `/var/lib/pi-chat-bridge`。每个启用平台的 `worker.uid/gid/agent_dir` 必须有效，否则整次同步失败并保留旧文件。
- 设置了 `PI_MODEL_SYNC_RELAY_URL` 时，worker 只写入该代理地址和占位 key，不会拿到上游 `apiKey`；不设置时会把上游 provider 配置原样复制到 worker 可读的 `models.json`，只在接受该风险时使用。也可用 `PI_MODEL_SYNC_EXTRA_RESTART_UNITS` 追加需要一起重启的单元，例如模型代理 `pi-model-proxy.service`。
- 脚本调用 `systemctl try-restart --no-block`，因此服务单元里的 `Before=` 不会与重启目标互相等待；`RequiresMountsFor` 要覆盖实际使用的终端配置、worker 目录和状态目录所在挂载点。修改单元或路径后重新 `daemon-reload`，并确认 `.path` 单元处于 enabled 且 active。

## 6. 验证

```bash
systemctl is-active pi-telegram.service
systemctl show pi-telegram.service -p MainPID -p NRestarts -p WorkingDirectory
```

每个平台依次用授权账号私聊发送 `/status` 和普通问题。检查实际任务的 UID、GID、附加组和能力集，见[上线前验证](../HARDENING.md#上线前验证)。仅服务 active 不算通过。

离线检查（不联网、不动服务）：

```bash
cd "$BRIDGE" && ./check.sh
```

## 6.1 定时消息的前提

提醒扩展需要创建 systemd 单元并启动 timer。当前任务以低权限账号执行，默认不能写系统单元目录；桥接是 root 不代表扩展有此权限。未验证独立的受控调度方式前，不要承诺提醒可用，也不要给 worker 授予系统管理权限。QQ 另需主动消息权限。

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
ExecStart=/usr/bin/python3 /opt/pi-chat/plugin/shared/retention.py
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

## 7. 升级与回滚

- 需要 util-linux 的 `/usr/bin/flock` 和 systemd 的 `/usr/bin/busctl`（结构化核对服务启动参数），提醒需要 systemd 247+。提醒目录由服务用户持有，权限 700。旧提醒可能在单元中含有私聊内容，请先核对、停用并重新创建；不要直接转发单元。无收件人的旧提醒和旧式 QQ 环境变量提醒不再发送。
- Telegram 和 QQ 私聊按 `session_dir/<id>` 续接。旧的平铺会话不自动迁移。配置变更后复核授权；撤权不能回滚已执行的操作。内联配置需重启。
- 新生成服务使用固定 PATH。已有单元不会自动覆盖，请核查解释器和 PATH，必要时用 drop-in 调整；重启后检查服务。自定义上传路径要给清理和备份任务传入同一规范绝对路径。

1. 记录当前版本、包路径、单元及覆盖项。备份配置、凭据、状态和会话，限制备份访问权限。可选的 `pi-defaults.json` 默认位于包根，或由 `PI_DEFAULTS_FILE` 指定。
2. 将目标版本直接覆盖到固定插件目录（例如 `/opt/pi-chat/plugin`），不要把提交哈希或随机字符串加入目录名，也不要新建版本目录。覆盖前完成离线检查和权限核对，并保留覆盖前备份用于失败回滚；不要覆盖 `pi-defaults.json`、本地配置、状态、会话和凭据。核对 Pi 扩展注册路径、服务工作目录和入口是否指向同一固定版本。换到新主机时按第 1 节运行 `scripts/ensure-ffmpeg.sh` 和 `scripts/ensure-ytdlp.sh` 补齐视频与下载工具。
3. 在维护窗口内切换目标平台，单元变更后执行 `systemctl daemon-reload`，只重启受影响的服务。按第 6 节重新验收。
4. 若验收失败，停止新实例，恢复原注册路径、单元及兼容配置，再启动旧实例复验。不要用旧备份直接覆盖升级后产生的会话。

### 停用与卸载

先核对服务和提醒定时器的归属，停用选定实例，例如 `sudo systemctl disable --now pi-telegram.service`。仅停用一个平台时保留其他平台共用的插件和目录。

全部停用后，用 `pi list` 确认安装来源，再以 `pi remove <安装来源>` 取消注册。单独核对并撤销平台令牌。卸载不等于清除历史：服务文件、密钥、会话、附件、备份和专用账号分别列清单，确认保留期限和删除授权后再处理。

## 8. 反向代理与网络

桥接需要**主动出站**访问：

- Telegram：`api.telegram.org:443`
- QQ：`api.bot.qq.com:443` 和网关 WebSocket
- 微信：扫码和消息接口所用的 HTTPS 地址
- 模型服务：以任务账号实际使用的 provider 和端点为准

不需要入站端口，不需要公网 IP。Telegram 可设置 `HTTPS_PROXY=http://代理地址:端口` 使用 HTTP CONNECT，并遵循 `NO_PROXY`。不要假设 QQ 的 Node HTTPS 和 WebSocket 自动遵循该变量。

## 9. 故障排查

**启动即退出**

```bash
sudo python3 "$BRIDGE/bridges/telegram.py"    # 前台跑，直接看报错
```

确认没有别的实例在运行，再检查平台配置、凭据文件权限和解释器路径。`pi-defaults.json` 是可选项。若 `/status` 正常而普通问题失败，检查[任务降权](../HARDENING.md#排查三端后端启动即断开)和模型访问。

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

- 本版桥接和执行账号使用不同的 agent 目录。桥接保留 root 权限，任务禁止使用 root。
- `tool-guard.mjs` 拦截直接访问敏感凭据的请求，不提供系统级隔离。
- 不要把任务账号可读取的文件视为秘密；模型访问凭据也应限制权限和额度。
- 身份验证只有平台侧的用户 ID 匹配。bot token 泄露等于控制权泄露，务必 0600 保存。
