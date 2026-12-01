#!/usr/bin/python3
import json
import logging
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import threading
import time
import urllib.request
from approval import Approvals

with open('/etc/pi-telegram/platforms.json', encoding='utf-8') as f:
    CONFIG = json.load(f)['telegram']
USER_ID = CONFIG['user_id']
TOKEN = open(CONFIG['token_file'], encoding='utf-8').read().strip()
BASE = 'https://api.telegram.org/bot' + TOKEN + '/'
logging.basicConfig(level=logging.INFO, format='%(asctime)s %(message)s')
approvals = Approvals()
pending_ui = {}
pending_lock = threading.Lock()


def api(method, data):
    req = urllib.request.Request(BASE + method, data=json.dumps(data).encode(), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=45) as response:
        result = json.load(response)
    if not result.get('ok'):
        raise RuntimeError('Telegram request failed: ' + str(result.get('description', 'unknown')))
    return result.get('result')

def send(text):
    text = text or '（没有收到模型回复）'
    for i in range(0, len(text), 3500):
        api('sendMessage', {'chat_id': USER_ID, 'text': text[i:i+3500]})

def system_status():
    load = os.getloadavg()
    with open('/proc/meminfo', encoding='ascii') as f:
        mem = {parts[0].rstrip(':'): int(parts[1]) for line in f if len(parts := line.split()) >= 2 and parts[1].isdigit()}
    total = mem['MemTotal']
    available = mem['MemAvailable']
    used = total - available
    gib = 1024 * 1024
    swap_total = mem['SwapTotal']
    swap_free = mem['SwapFree']
    swap_used = swap_total - swap_free
    swap_percent = swap_used / swap_total * 100 if swap_total else 0
    disk = shutil.disk_usage('/')
    disk_gib = 1024 ** 3
    return (f'系统负载（1、5、15分钟）：{load[0]:.2f}、{load[1]:.2f}、{load[2]:.2f}\n'
            f'CPU 逻辑核心数：{os.cpu_count() or "未知"}\n'
            f'内存已用：{used / gib:.2f} GiB / {total / gib:.2f} GiB（{used / total * 100:.1f}%）\n'
            f'可用内存：{available / gib:.2f} GiB\n'
            f'Swap 已用：{swap_used / gib:.2f} GiB / {swap_total / gib:.2f} GiB（{swap_percent:.1f}%），剩余 {swap_free / gib:.2f} GiB\n'
            f'根目录硬盘已用：{disk.used / disk_gib:.2f} GiB / {disk.total / disk_gib:.2f} GiB（{disk.used / disk.total * 100:.1f}%），可用 {disk.free / disk_gib:.2f} GiB')

class Pi:
    def __init__(self):
        self.process = None
    def start(self):
        env = {'HOME': '/root', 'PATH': '/opt/pi-telegram/node:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'PI_APPROVAL_HOST_READY': '1', 'PI_MODEL_SWITCH_REQUEST': os.environ.get('PI_MODEL_SWITCH_REQUEST', '')}
        root = Path(__file__).resolve().parent
        args = ['/opt/pi-telegram/node/node', str(root / 'pi-launch.js'), 'telegram']
        self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(root), env=env, text=True, encoding='utf-8', bufsize=1)
    def ask(self, message):
        if self.process is None or self.process.poll() is not None:
            self.start()
        self.process.stdin.write(json.dumps({'id': 'telegram', 'type': 'prompt', 'message': message}, ensure_ascii=False) + '\n')
        self.process.stdin.flush()
        texts, errors = [], []
        for line in self.process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            if event.get('type') == 'extension_ui_request':
                if event.get('method') == 'notify':
                    texts.append(event.get('message', ''))
                elif event.get('method') == 'confirm' and event.get('title') == '操作审批（具有进程当前权限）':
                    details = event.get('message', '')
                    if len(details) > 2500:
                        self.process.stdin.write(json.dumps({'type': 'extension_ui_response', 'id': event['id'], 'confirmed': False}) + '\n')
                        self.process.stdin.flush()
                        continue
                    req = approvals.create('telegram', str(USER_ID), {'ui_id': event['id'], 'details': details})
                    result = {'approved': False}
                    ready = threading.Event()
                    with pending_lock:
                        pending_ui[req.code] = (ready, result)
                    try:
                        send_approval(details, req.code)
                        ready.wait(295)
                    except Exception as exc:
                        logging.error('Approval delivery failed (%s)', type(exc).__name__)
                    finally:
                        with pending_lock:
                            pending_ui.pop(req.code, None)
                        approvals.decide('telegram', str(USER_ID), req.code, False)
                    self.process.stdin.write(json.dumps({'type': 'extension_ui_response', 'id': event['id'], 'confirmed': result['approved']}) + '\n')
                    self.process.stdin.flush()
                elif event.get('method') in ('confirm', 'select', 'input', 'editor'):
                    self.process.stdin.write(json.dumps({'type': 'extension_ui_response', 'id': event['id'], 'cancelled': True}) + '\n')
                    self.process.stdin.flush()
            if event.get('type') == 'response' and event.get('id') == 'telegram':
                if not event.get('success'):
                    return 'Pi 请求失败：' + str(event.get('error', '未知错误'))
                if event.get('data', {}).get('disposition') == 'handled':
                    return '\n'.join(texts)
            if event.get('type') == 'message_end':
                msg = event.get('message', {})
                if msg.get('role') == 'assistant':
                    texts.extend(c.get('text', '') for c in msg.get('content', []) if c.get('type') == 'text')
                    if msg.get('errorMessage'):
                        errors.append(msg['errorMessage'])
            if event.get('type') == 'agent_settled':
                return '\n'.join(texts) or ('模型请求失败：' + '; '.join(errors) if errors else '')
        self.process = None
        return 'Pi 进程已退出，请稍后重试。'

def send_approval(details, code):
    # Buttons are bound to the confirmation code for this exact operation.
    keyboard = {'inline_keyboard': [[
        {'text': '同意', 'callback_data': 'approve:' + code},
        {'text': '拒绝', 'callback_data': 'deny:' + code},
    ]]}
    label = '操作审批（5分钟内有效）'
    for i in range(0, len(details), 3500):
        chunk = details[i:i+3500]
        payload = {'chat_id': USER_ID, 'text': (label + '\n' if i == 0 else '') + chunk}
        if i + 3500 >= len(details):
            payload['reply_markup'] = keyboard
        result = api('sendMessage', payload)
        if i + 3500 >= len(details):
            return result.get('message_id')


def handle_callback(callback):
    message = callback.get('message') or {}
    if (message.get('chat') or {}).get('id') != USER_ID or str((callback.get('from') or {}).get('id')) != str(USER_ID):
        return
    callback_id = callback.get('id')
    data = callback.get('data') or ''
    action, _, code = data.partition(':')
    if action not in ('approve', 'deny') or not code:
        api('answerCallbackQuery', {'callback_query_id': callback_id, 'text': '审批按钮无效。'})
        return
    allow = action == 'approve'
    with pending_lock:
        pending = pending_ui.get(code)
        operation = approvals.decide('telegram', str(USER_ID), code, allow)
        accepted = pending is not None and (operation is not None or not allow)
        if accepted:
            pending[1]['approved'] = operation is not None
            pending[1]['message_id'] = message.get('message_id')
            pending[0].set()
    if not accepted:
        api('answerCallbackQuery', {'callback_query_id': callback_id, 'text': '审批不存在、已过期或已处理。'})
        return
    api('answerCallbackQuery', {'callback_query_id': callback_id, 'text': '已同意。' if operation is not None else '已拒绝。'})
    try:
        edit = {'chat_id': USER_ID, 'message_id': message.get('message_id'), 'reply_markup': {'inline_keyboard': []}}
        if isinstance(message.get('text'), str):
            edit['text'] = message['text'] + ('\n\n已同意。' if operation is not None else '\n\n已拒绝。')
        api('editMessageText' if 'text' in edit else 'editMessageReplyMarkup', edit)
    except Exception as exc:
        logging.warning('Approval message update failed (%s)', type(exc).__name__)


def ask_with_typing(message):
    stop = threading.Event()
    def show_typing():
        while not stop.is_set():
            try:
                api('sendChatAction', {'chat_id': USER_ID, 'action': 'typing'})
            except Exception as exc:
                logging.warning('Typing indicator failed (%s)', type(exc).__name__)
            if stop.wait(4):
                break
    worker = threading.Thread(target=show_typing, daemon=True)
    worker.start()
    try:
        return pi.ask(message)
    finally:
        stop.set()

pi = Pi()
try:
    api('setMyCommands', {'commands': [
        {'command': 'start', 'description': '查看连接状态'},
        {'command': 'aimodel', 'description': '查看或切换模型'},
        {'command': 'sessions', 'description': '管理和清理会话'},
        {'command': 'status', 'description': '查看系统负载、内存和硬盘'},
        {'command': 'restart', 'description': '重启服务'},
    ]})
except Exception as exc:
    logging.warning('Register bot commands failed (%s)', type(exc).__name__)
try:
    send('机器人服务已启动。')
except Exception as exc:
    logging.warning('Startup notification failed (%s)', type(exc).__name__)
offset = None
KNOWN_COMMANDS = {'/start', '/help', '/status', '/restart', '/sessions', '/aimodel', '/approve', '/deny'}
HELP_TEXT = "\n".join([
    "/start 查看连接状态",
    "/aimodel 查看或切换模型",
    "/sessions 管理和清理会话",
    "/status 查看系统负载、内存和硬盘",
    "/restart 重启服务",
])
busy = threading.Lock()
busy_lock = threading.Lock()
def handle_task(text):
    try:
        send(ask_with_typing(text))
    except Exception as exc:
        logging.error('Task failed (%s)', type(exc).__name__)
    finally:
        busy.release()

while True:
    try:
        data = {'timeout': 30, 'limit': 1, 'allowed_updates': ['message', 'callback_query']}
        if offset is not None:
            data['offset'] = offset
        for update in api('getUpdates', data):
            offset = update['update_id'] + 1
            callback = update.get('callback_query')
            if callback:
                handle_callback(callback)
                continue
            msg = update.get('message', {})
            if msg.get('chat', {}).get('type') != 'private' or msg.get('from', {}).get('id') != USER_ID or msg.get('chat', {}).get('id') != USER_ID:
                continue
            text = msg.get('text')
            if not text:
                send('目前只支持文字消息。')
            elif text.startswith('/approve ') or text.startswith('/deny '):
                # Textual fallback if the platform button cannot be used.
                parts = text.split()
                if len(parts) != 2:
                    send('审批格式无效。')
                    continue
                allow = parts[0] == '/approve'
                with pending_lock:
                    pending = pending_ui.get(parts[1])
                    operation = approvals.decide('telegram', str(USER_ID), parts[1], allow)
                    if pending and (operation is not None or not allow):
                        pending[1]['approved'] = operation is not None
                        pending[0].set()
                        try:
                            api('editMessageReplyMarkup', {'chat_id': USER_ID, 'message_id': pending[1].get('message_id'), 'reply_markup': {'inline_keyboard': []}})
                        except Exception as exc:
                            logging.warning('Approval keyboard update failed (%s)', type(exc).__name__)
                        send('已同意。' if operation is not None else '已拒绝。')
                    else:
                        send('审批不存在、已过期或已处理。')
            elif text.startswith('/') and text.split()[0] not in KNOWN_COMMANDS:
                # Unknown slash commands are answered locally; they must never
                # reach the model or trigger an approval prompt.
                send('无此命令。')
            elif text.split()[0] == '/help':
                send(HELP_TEXT)
            elif text == '/start':
                send('已连接独立 Pi 会话，具有主机 root 操作权限。')
            elif text == '/status':
                send(system_status())
            elif text == '/restart':
                send('正在重启 Telegram 服务，请稍候。')
                # Acknowledge the restart update before restarting to prevent a loop.
                api('getUpdates', {'offset': offset, 'timeout': 0, 'limit': 1, 'allowed_updates': ['message', 'callback_query']})
                subprocess.run(['/usr/bin/systemctl', '--no-block', 'restart', 'pi-telegram.service'], check=True)
                break
            else:
                busy_notice = False
                with busy_lock:
                    if busy.acquire(blocking=False):
                        threading.Thread(target=handle_task, args=(text,), daemon=True).start()
                    else:
                        busy_notice = True
                if busy_notice:
                    send('已有任务正在运行或等待审批，请处理后重试。')
    except Exception as exc:
        # Never log URLs or exception text: HTTP errors may contain the bot token.
        logging.error('Request or Pi processing failed (%s); retrying', type(exc).__name__)
        time.sleep(5)
