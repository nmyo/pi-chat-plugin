# 安全部署与迁移

本说明适用于 `1.0.1-hardened.1`。首次安装和从旧版升级都需要配置 worker。请先在独立目录准备新版本，保留原配置和回滚路径，不要覆盖在线实例。

## 谁能做什么

- 桥接进程负责平台凭据、收发和服务管理，仍有 root 权限。只有受信管理员可以修改它加载的程序、配置和启动环境。
- 每个平台用自己的低权限系统账号（worker）执行 Pi 任务。私聊授权意味着对方可以使用该账号的文件和工具权限，通常不再逐项确认。
- 会话目录分开能防止串接历史，不能隔离同平台用户的文件访问。需要互不信任的用户分别使用时，应分开部署。QQ 群问答不加载主机工具和扩展。

## 迁移前提与阻断条件

1. 仅部署在隔离的 Linux 主机或虚拟机。桥接、更新及 systemctl 调用仍有 root 权限；本版分离的是 Pi 任务身份，并未使整套服务无特权。新生成的 systemd 单元显式指定 root、UMask=0077、NoNewPrivileges=yes、PrivateTmp=yes。已有单元不会被覆盖，需管理员审核后另行迁移。禁止让 worker 写入插件、解释器、更新前缀、桥接配置、凭据、状态目录或其父目录。不要让桥接从 worker 控制的路径加载程序。
2. 每个平台建立不同的本地专用账号和私有组，无登录、sudo、特权组、设备或管理套接字访问权限。数字非零不等于安全，须核实对应账号与组。确认 /usr/bin/setpriv 和 /usr/bin/flock 可用。Pi、Node、插件及扩展必须在 worker 可读、不可写的路径，不要装在 /root 下。桥接 PI_AGENT_DIR 使用 root 独占的真实目录（0700）；凭据 0600；旧式 token_file 等也须在 worker 不可访问的路径。
3. 在 platforms.json 每个启用的平台段内追加 worker，保留账号字段。示例仅展示 Telegram 增量，数字和路径必须换成实际值：

```json
{
  "telegram": {
    "worker": {"uid": 23001, "gid": 23001, "work_dir": "/srv/pi-tg/work", "agent_dir": "/srv/pi-tg/agent"},
    "session_dir": "/srv/pi-tg/sessions"
  }
}
```

预建 work_dir、agent_dir、session_dir，由 worker 持有，0700，规范绝对路径，不能使用符号链接。微信把 worker 放在 weixin 段，各账号使用各自的 session_dir；state_dir 仍归桥接。`/wx` 绑定、保存平台配置和微信桥接启动时会自动把各账号的 session_dir（含共用的 weixin-sessions 父目录）递归 chown 给配置的 worker 并收紧到 0700，同时只给 root 持有的状态目录补最小穿越位，所以旧版本留下的 root 属主目录会在重启后自愈；work_dir、agent_dir 和 state_dir 不会自动交给 worker。`doctor` 只报告此类属主/权限或父路径穿越问题，不修改目录。只迁移必要的会话数据，不要复制 root 的整个 agent 目录。单独配置受限的模型访问方式；worker 能读到的模型凭据也可能被获准用户读到。不要交给它平台凭据。未配置时任务拒绝启动，不回退到 root；--describe 只展示计划，不能证明权限配置通过。
4. 各桥接使用相同的、root 控制的本地 PI_BRIDGE_STATE_DIR 才能互斥。预建或由 `preparePlatform`/微信绑定自动准备 uploads/telegram、uploads/qq、uploads/weixin，root 持有、组为对应 worker 私有组，0750，父路径仅允许必要的穿越权限，避免开放其他状态。新下载文件按组只读 0640。不要让 worker 写入上传目录。平台目录内普通下载按文件逻辑大小累计，Telegram 1 GiB、QQ 10 GiB、微信 10 GiB，满额拒绝，不自动清理。另配磁盘、inode、CPU、内存和网络限制；这里不是全盘配额，也未证明 QQ URL 存在 SSRF。

## 上线前验证

在隔离实例发起真实任务，核对 **Pi 子进程** 而不是桥接主进程的 `/proc/<PID>/status`：UID/GID 与平台配置一致，附加组为空，`NoNewPrivs` 为 1，能力集全部为零。再验证：

- worker 不能读取平台凭据，也不能写入桥接、运行时和状态目录；它能读取本平台已确认的附件，但不能写入上传目录。
- 缺失 worker 或目录权限不合规时任务被拒绝。`doctor` 通过不代表已完成这些检查。
- 普通消息有回复，重启后能续接会话。分别验证模型切换、定时提醒等依赖共享状态或系统服务的功能。失败时排查权限边界，不要向 worker 开放 root 凭据或管理接口。

## 排查三端后端启动即断开

如果桥接仍为 active，但启动器退出码为 127，且在相同 systemd 限制下复现 `setpriv: setresuid failed: Operation not permitted`，检查桥接主进程 `/proc/<PID>/status` 的 `CapEff` 是否缺少 `CAP_SETUID`。仅进入挂载命名空间不能复现服务的能力限制。

本机在 systemd 257 同时设置 `User=root`、`PrivateDevices=yes` 和 `NoNewPrivileges=yes` 时复现。仅在确认缺少该能力且部署了清空任务能力集的 `lib/worker-policy.js` 后，给受影响的桥接单元添加 `85-worker-uid.conf` drop-in：

```ini
[Service]
AmbientCapabilities=CAP_SETUID
```

此设置影响桥接及其派生程序，不要加到任务账号或模型代理上。重新加载 systemd 并重启对应桥接，验证真实任务能回复、UID/GID 正确、附加组为空、`NoNewPrivs` 为 1，且 `CapInh`、`CapPrm`、`CapEff`、`CapBnd`、`CapAmb` 全为零。不要关闭降权或禁止提权机制。

## 撤权、更新和剩余风险

- `pi-launch.js` 和 `lib/worker-policy.js` 在执行 Pi 前切换身份并重建环境。`lib/diagnose.js` 只检查 worker 配置格式。
- Telegram 主用户撤权后清除旧状态和待确认附件，尝试终止进程组，在模型任务启动和结果投递前复核授权。不能撤回已发送或正在传输的消息、回滚操作、保证杀死脱离进程组的后代。外部编辑名单不是同步终止通知。导入模块不再注册命令或发送上线通知。
- 仅私聊主用户能维护。Telegram 和 QQ 的更新及重启请求使用同一目录锁，不等待 systemd 完成异步重启，也不锁住所有普通任务或本机管理员操作。更新环境缩小，聊天不转发命令原始输出。更新仍执行 pi update --all，可能替换受信代码；建议在隔离环境审核版本后由本机管理员维护。微信解绑把文件移到桥接 agent 下 chat-bridge/revoked，私有目录保留供恢复；仍需确认服务已重启并在平台撤销授权，不能等同于令牌失效。
- 附件累计预算只约束下载目录，不替代主机资源限制。Pi 的可选 peer 版本见 `package.json`，不代表运行时已经验证兼容性。
- 模型同步服务以 root 读取终端 `models.json` 并写各 worker 的 `agent_dir` 与状态目录。开启时源配置、平台配置、同步单元和脚本必须由 root 独占，不能指向 worker 可写路径；默认模式会把上游 `apiKey` 复制到 worker 可读的 `models.json`。使用本地模型代理时设置 `PI_MODEL_SYNC_RELAY_URL`，worker 只得到代理地址和占位 key，但同步不等于代理的访问控制，代理本身仍需限制来源和密钥。

旧版离线测试使用模拟网关和目录属性，不能证明真实降权、平台收发或模型可用。升级后按[部署验收](docs/deployment.md#6-验证)重新核实。
