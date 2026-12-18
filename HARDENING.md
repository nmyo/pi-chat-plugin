# 安全修订版 1.0.1-hardened.1

基于 pi-chat-plugin-main.zip（SHA-256 e70f8c09b09189c9de7b809635da808293bfe0441d6e223f4e311425e4592c3b）和 V2 审计报告的本地修订，非上游发布。不要直接覆盖生产目录。以下规则优先于原版安装、维护和交接说明。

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

预建 work_dir、agent_dir、session_dir，由 worker 持有，0700，规范绝对路径，不能使用符号链接。微信把 worker 放在 weixin 段，各账号使用各自的 session_dir；state_dir 仍归桥接。新绑定也须检查目录属主。只迁移必要的会话数据，不要复制 root 的整个 agent 目录。单独配置受限的模型访问方式；worker 能读到的模型凭据也可能被获准用户读到。不要交给它平台凭据。未配置时任务拒绝启动，不回退到 root；--describe 只展示计划，不能证明权限配置通过。
4. 各桥接使用相同的、root 控制的本地 PI_BRIDGE_STATE_DIR 才能互斥。预建 uploads/telegram、uploads/qq，root 持有、组为对应 worker 私有组，0750，父路径仅允许必要的穿越权限，避免开放其他状态。新下载文件按组只读 0640。不要让 worker 写入上传目录。平台目录内普通下载按文件逻辑大小累计，Telegram 1 GiB、QQ 10 GiB，满额拒绝，不自动清理。另配磁盘、inode、CPU、内存和网络限制；这里不是全盘配额，也未证明 QQ URL 存在 SSRF。
5. 生产前在隔离实例检查 Pi 实际 UID/GID、附加组、能力集、NoNewPrivs、桥接凭据不可读、附件可读不可写、模型调用、会话持久化及重启行为。测试缺少 worker、无效权限等场景必须拒绝任务。不要为恢复旧功能给 worker 提权。依赖 root、桥接凭据或共享状态的定时任务、管理扩展、模型切换和自动安装流程可能需要改造；不要假定仍可用。相同平台的不同聊天共享系统身份，不是多租户隔离。

## 排查三端后端启动即断开

如果桥接仍为 active，但启动器退出码为 127，且在相同 systemd 限制下复现 `setpriv: setresuid failed: Operation not permitted`，检查桥接主进程 `/proc/<PID>/status` 的 `CapEff` 是否缺少 `CAP_SETUID`。仅进入挂载命名空间不能复现服务的能力限制。

本机在 systemd 257 同时设置 `User=root`、`PrivateDevices=yes` 和 `NoNewPrivileges=yes` 时复现。仅在确认缺少该能力且部署了清空任务能力集的 `lib/worker-policy.js` 后，给受影响的桥接单元添加 `85-worker-uid.conf` drop-in：

```ini
[Service]
AmbientCapabilities=CAP_SETUID
```

此设置影响桥接及其派生程序，不要加到任务账号或模型代理上。重新加载 systemd 并重启对应桥接，验证真实任务能回复、UID/GID 正确、附加组为空、`NoNewPrivs` 为 1，且 `CapInh`、`CapPrm`、`CapEff`、`CapBnd`、`CapAmb` 全为零。不要关闭降权或禁止提权机制。

## 报告对应变更与残余风险

- P0：pi-launch.js 与 lib/worker-policy.js 在执行 Pi 之前通过 setpriv 切换 UID/GID，清空附加组、限制能力和提权，并重新构造任务环境。lib/diagnose.js 增加配置形状检查。桥接本身仍是特权服务，不能当作沙箱。
- P1：Telegram 主用户撤权后清除旧状态和待确认附件，尝试终止进程组，在模型任务启动和结果投递前复核授权。不能撤回已发送或正在传输的消息、回滚操作、保证杀死脱离进程组的后代。外部编辑名单不是同步终止通知。导入模块不再注册命令或发送上线通知。
- P1：仅私聊主用户能维护。Telegram 和 QQ 的更新及重启请求使用同一目录锁，不等待 systemd 完成异步重启，也不锁住所有普通任务或本机管理员操作。更新环境缩小，聊天不转发命令原始输出。更新仍执行 pi update --all，可能替换受信代码；建议在隔离环境审核版本后由本机管理员维护。微信解绑把文件移到桥接 agent 下 chat-bridge/revoked，私有目录保留供恢复；仍需确认服务已重启并在平台撤销授权，不能等同于令牌失效。
- P2：增加上述累计预算。将可选 Pi peer 从 * 限定为本机所见的 1.10.0；不是运行时版本校验，也不是依赖安全或兼容认证。

## 验证记录

WSL Ubuntu，Node.js 24.19.0、Python 3.14。最终轮在临时 HOME 和源码副本中用 seccomp 拒绝 connect、sendto、sendmsg、sendmmsg；使用模拟网关和凭据，未安装插件、未启动真实服务。以下为定向测试而非全部 check.sh：

- Python unittest 179 项通过：test_telegram_multi、test_telegram_gateway、test_update、test_pi_launch、test_media、test_media_wiring、test_reply_wording、test_features_doc。
- Node --test 43 项通过：test_worker_policy、test_whitelist_commands、test_qq_gateway、test_weixin_accounts、test_credentials、test_service_manager、test_diagnose。QQ 网关脚本作为一个测试文件计数。
- 启动策略使用模拟 UID 与目录属性验证，未用 root 运行目标代码。未验证真实降权、systemd、真实平台、模型、更新、供应链、目录 ACL 或跨账号隔离。早期原版导入逻辑在模拟配置测试中触发联网尝试并超时，是否到达远端未知；修复后禁网导入测试通过。
