#!/usr/bin/python3
import base64
import json
import logging
import os
import re
import secrets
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

pending_media = {}
PENDING_TTL_SECONDS = 300


def remember_media(kind, value):
    code = secrets.token_hex(4)
    pending_media[code] = (time.time(), kind, value)
    cutoff = time.time() - PENDING_TTL_SECONDS
    for key in [k for k, v in pending_media.items() if v[0] < cutoff]:
        pending_media.pop(key, None)
    return code


def take_media(code):
    entry = pending_media.pop(code, None)
    if not entry or entry[0] < time.time() - PENDING_TTL_SECONDS:
        return None
    return entry[1], entry[2]


class Pi:
    def __init__(self):
        self.process = None
    def start(self):
        env = {'HOME': '/root', 'PATH': '/opt/pi-telegram/node:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8', 'PI_APPROVAL_HOST_READY': '1', 'PI_MODEL_SWITCH_REQUEST': os.environ.get('PI_MODEL_SWITCH_REQUEST', ''), 'PI_MODEL_ENDPOINTS': os.environ.get('PI_MODEL_ENDPOINTS', ''), 'PI_DEFAULT_PROVIDER': os.environ.get('PI_DEFAULT_PROVIDER', ''), 'PI_DEFAULT_MODEL': os.environ.get('PI_DEFAULT_MODEL', '')}
        root = Path(__file__).resolve().parent
        args = ['/opt/pi-telegram/node/node', str(root / 'pi-launch.js'), 'telegram']
        self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, cwd=str(root), env=env, text=True, encoding='utf-8', bufsize=1)
    def ask(self, message, images=None):
        if self.process is None or self.process.poll() is not None:
            self.start()
        payload = {'id': 'telegram', 'type': 'prompt', 'message': message}
        if images:
            payload['images'] = images
        self.process.stdin.write(json.dumps(payload, ensure_ascii=False) + '\n')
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
                elif event.get('method') == 'confirm' and str(event.get('title', '')).startswith(APPROVAL_TITLE):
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
                        # Wait in short slices so a dead Pi process ends the wait
                        # immediately instead of holding the platform busy.
                        deadline = time.monotonic() + 295
                        while not ready.wait(1):
                            if self.process is None or self.process.poll() is not None:
                                break
                            if time.monotonic() >= deadline:
                                break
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

UPLOAD_DIR = Path('/home/pi/uploads/telegram')
MAX_MEDIA_BYTES = 5 * 1024 ** 3
MIN_FREE_BYTES = 2 * 1024 ** 3
MEDIA_KINDS = {
    'video': ('.mp4', 'media'), 'video_note': ('.mp4', 'media'), 'animation': ('.mp4', 'animation'),
    'photo': ('.jpg', 'photo'), 'document': ('', 'document'), 'audio': ('.mp3', 'audio'), 'voice': ('.ogg', 'media'),
}


def media_ref(msg):
    for kind in MEDIA_KINDS:
        value = msg.get(kind)
        if value:
            return kind, value
    return None, None


def file_id_of(kind, value):
    if kind == 'photo':
        return max(value, key=lambda p: p.get('file_size', 0)).get('file_id')
    return (value or {}).get('file_id')


def file_size_of(kind, value):
    if kind == 'photo':
        return max((p.get('file_size', 0) for p in value), default=0)
    return (value or {}).get('file_size', 0) or 0


def handle_media(kind, value):
    try:
        path, reason = receive_media(kind, value)
        if not path:
            send(reason)
            return
        images = []
        if kind == 'photo':
            try:
                images.append({'type': 'image', 'data': base64.b64encode(Path(path).read_bytes()).decode(), 'mimeType': 'image/jpeg'})
            except Exception as exc:
                logging.warning('Image encode failed (%s)', type(exc).__name__)
        answer = ask_with_typing('已收到文件：' + path + '\n请根据该文件作答。', images)
        send(answer)
    finally:
        busy.release()


def receive_media(kind, value):
    """Download an attachment to the uploads directory and return its path.

    Size, free space and the Bot API limit are checked before downloading; any
    failure returns a short reason instead of a partial file.
    """
    expected = value.get('file_size') if kind != 'photo' else max((p.get('file_size', 0) for p in value), default=0)
    ext, preferred = MEDIA_KINDS[kind]
    if preferred != 'document' or kind == 'document':
        name = (value.get('file_name') if isinstance(value, dict) else None) or ''
        suffix = Path(name).suffix or ext
    else:
        suffix = ext
    file_id = file_id_of(kind, value)
    info = api('getFile', {'file_id': file_id})
    size = info.get('file_size') or expected or 0
    if size > MAX_MEDIA_BYTES:
        return None, '文件超过 5G 上限。'
    if shutil.disk_usage('/').free - size < MIN_FREE_BYTES:
        return None, '磁盘剩余空间不足，已拒绝接收。'
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    target = UPLOAD_DIR / (info.get('file_unique_id', 'file') + suffix)
    url = 'https://api.telegram.org/file/bot' + TOKEN + '/' + info['file_path']
    try:
        with urllib.request.urlopen(url, timeout=300) as response, open(target, 'wb') as out:
            shutil.copyfileobj(response, out, 1024 * 1024)
    except Exception as exc:
        target.unlink(missing_ok=True)
        logging.error('Media download failed (%s)', type(exc).__name__)
        return None, '下载失败（可能超过平台文件上限）。'
    return str(target), None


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


def ask_with_typing(message, images=None):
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
        return pi.ask(message, images)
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
# A command is a slash followed by letters and nothing else; "/etc/hosts" or
# "/var/log 是什么" are paths and messages, not commands.
def schedule_from_text(text):
    """Turn a short natural-language reminder into the bridge's /schedule command."""
    match = SCHEDULE_HINT.match(text)
    if not match:
        return None
    amount = int(match.group(1))
    unit = match.group(2).lower()
    if unit in ('秒', 's'):
        delay = f'{amount}s'
    elif unit in ('小时', 'h'):
        delay = f'{amount}h'
    else:
        delay = f'{amount}m'
    message = (match.group(3) or '').strip() or '时间到了'
    return '/schedule once ' + delay + ' ' + message


def is_command(text):
    first = text.split()[0] if text.split() else ''
    return re.fullmatch(r'/[A-Za-z][A-Za-z0-9_-]*', first) is not None


APPROVAL_TITLE = '操作审批（具有进程当前权限）'
SCHEDULE_HINT = re.compile(r'^\s*(?:(?:请)?(?:帮我|给我)?(?:在)?\s*)?(\d+)\s*(秒|s|分钟?|m|小时|h)\s*(?:后|之后)?\s*(?:提醒我|提醒一下我?|通知我|告诉我)\s*[，,]?\s*(.*)$', re.I)
KNOWN_COMMANDS = {'/start', '/help', '/status', '/restart', '/sessions', '/aimodel', '/schedule'}
HELP_TEXT = "\n".join([
    "/start 查看连接状态",
    "/aimodel 查看或切换模型",
    "/schedule 创建定时消息",
    "/sessions 管理和清理会话",
    "/status 查看系统负载、内存和硬盘",
    "/restart 重启服务",
])
busy = threading.Lock()
busy_lock = threading.Lock()
def handle_task(text, images=None):
    try:
        send(ask_with_typing(text, images))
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
                kind, value = media_ref(msg)
                if not kind:
                    send('目前只支持文字、图片和视频消息。')
                    continue
                size = file_size_of(kind, value)
                if size > MAX_MEDIA_BYTES:
                    send('文件超过 5G 上限。')
                    continue
                code = remember_media(kind, value)
                label = '视频' if kind in ('video', 'video_note', 'animation') else ('图片' if kind == 'photo' else '文件')
                size_text = f'（约 {size / 1048576:.1f} MB）' if size else ''
                send(f'收到{label}{size_text}。\n回复“处理 {code}”下载并分析，回复“忽略”不保存。')
                continue
            elif text == '忽略':
                send('已忽略，未保存。')
            elif re.fullmatch(r'处理\s+[0-9a-f]{8}', text):
                fetched = take_media(text.split()[1])
                if not fetched:
                    send('该文件请求不存在或已过期。')
                elif busy.locked():
                    send('已有任务正在运行或等待审批，请处理后重试。')
                else:
                    busy.acquire()
                    threading.Thread(target=handle_media, args=fetched, daemon=True).start()
            elif schedule_from_text(text):
                # Answered by the bridge so it works even if the model does not call
                # /schedule itself.
                command = schedule_from_text(text)
                busy_notice = False
                with busy_lock:
                    if busy.acquire(blocking=False):
                        threading.Thread(target=handle_task, args=(command,), daemon=True).start()
                    else:
                        busy_notice = True
                if busy_notice:
                    send('已有任务正在运行或等待审批，请处理后重试。')
            elif is_command(text) and text.split()[0] not in KNOWN_COMMANDS:
                # Only a bare command word is treated as a command; paths such as
                # /var/log are ordinary messages and reach the model.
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
