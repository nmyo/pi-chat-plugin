# Pi 多平台桥接包

统一配置：`/etc/pi-telegram/platforms.json`；凭据和授权身份保留在受限文件中。平台代码集中在本目录，独立服务运行：

- Telegram：`telegram.py`，服务 `pi-telegram.service`，会话 `/var/lib/pi-telegram/sessions`。
- QQ 官方机器人：`qq.js`，服务 `pi-qq.service`，会话 `/var/lib/pi-telegram/qq-sessions`。
- `extensions/session-manager.ts`：两个平台共用的会话管理扩展，各自只操作自己的会话目录。

两个平台均支持 `/start`、`/status`、`/sessions help` 和 `/restart`；重启命令只重启所在平台服务，会中断该平台正在执行的任务。消息串行处理，任务卡住时重启命令需要等待。会话清理无法识别其他进程正在使用的会话，操作前需自行检查。

新增平台时在本目录增加适配器和独立服务，完成平台身份鉴权并隔离会话。两个 Pi 均以 root 运行，账号或凭据泄露可能导致主机完全失守。扩展交互式对话目前自动取消。
