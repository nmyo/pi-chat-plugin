#!/usr/bin/python3
"""Outbound files for the Telegram bridge.

The model calls the send_file tool inside the Pi child; the bridge intercepts the
confirmation, validates the path again here (the bridge, not the child, owns the
recipient and the bot token), uploads the bytes as multipart/form-data and sends
them to the current chat. Kept out of telegram.py so the validation and kind
selection can be tested without starting the gateway.
"""
import mimetypes
import os
import re
from pathlib import Path

from shared import telegram_api

# Bot API cloud upload limit. This is the upload direction; the 20MB download
# cap enforced for incoming files is a separate platform limit.
MAX_UPLOAD_BYTES = 50 * 1024 * 1024
MAX_PHOTO_BYTES = 10 * 1024 * 1024
MAX_CAPTION_CHARS = 1024
VIDEO_EXTENSIONS = {'.mp4', '.m4v', '.mov', '.webm'}
IMAGE_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.webp'}
AUDIO_EXTENSIONS = {'.mp3', '.m4a', '.flac', '.wav', '.aac', '.opus'}
VOICE_EXTENSIONS = {'.ogg'}
_PROTECTED = re.compile(
    r'(?:^|/)(?:auth\.json|models\.json|models-store\.json|chat-bridge)(?:/|$)')


def safe_filename(name):
    base = os.path.basename(str(name or '')).replace('\x00', '')
    base = re.sub(r'[\x01-\x1f\x7f/\\]', '_', base).strip()
    if not base or base in ('.', '..'):
        base = 'file.bin'
    if len(base) > 180:
        ext = os.path.splitext(base)[1][:16]
        base = base[:180 - len(ext)] + ext
    return base


def media_target(filename, size):
    """Return (api_method, multipart_field, content_type) for one file."""
    ext = os.path.splitext(filename)[1].lower()
    mime = mimetypes.guess_type(filename)[0] or 'application/octet-stream'
    if ext in IMAGE_EXTENSIONS and size <= MAX_PHOTO_BYTES:
        return 'sendPhoto', 'photo', mime
    if ext in VIDEO_EXTENSIONS:
        return 'sendVideo', 'video', mime
    if ext == '.gif':
        return 'sendAnimation', 'animation', 'image/gif'
    if ext in VOICE_EXTENSIONS:
        return 'sendVoice', 'voice', 'audio/ogg'
    if ext in AUDIO_EXTENSIONS:
        return 'sendAudio', 'audio', mime
    return 'sendDocument', 'document', mime


def inspect_outbound_file(file_path, protected_roots=()):
    if not isinstance(file_path, str) or not file_path or not os.path.isabs(file_path):
        raise ValueError('文件路径必须是绝对路径')
    # Resolve without following the final component: a symlink is not the file
    # the model named, and the extension is not the only place that can be bypassed.
    real = os.path.realpath(file_path)
    if real != file_path:
        raise ValueError('请发送规范的真实文件路径')
    try:
        st = os.lstat(real)
    except OSError:
        raise ValueError('文件不存在或无法读取') from None
    if not os.path.isfile(real) or os.path.islink(real):
        raise ValueError('只能发送普通文件')
    if st.st_size <= 0:
        raise ValueError('不能发送空文件')
    if st.st_size > MAX_UPLOAD_BYTES:
        raise ValueError('文件太大，Telegram 最多发送 50MB')
    try:
        with open(real, 'rb') as handle:
            handle.read(1)
    except OSError:
        raise ValueError('文件不存在或无法读取') from None
    for root in protected_roots:
        if not root:
            continue
        root = os.path.realpath(str(root))
        if (real == root or real.startswith(root + os.sep)) and _PROTECTED.search(real):
            raise ValueError('不能发送受保护的文件')
    filename = safe_filename(os.path.basename(real))
    method, field, content_type = media_target(filename, st.st_size)
    return {'real': real, 'size': st.st_size, 'filename': filename,
            'method': method, 'field': field, 'content_type': content_type}


def send_local_file(file_path, caption, chat_id, protected_roots=()):
    info = inspect_outbound_file(file_path, protected_roots)
    fields = {'chat_id': str(chat_id)}
    text = caption.strip() if isinstance(caption, str) else ''
    if text:
        fields['caption'] = text[:MAX_CAPTION_CHARS]
    if info['method'] == 'sendVideo':
        fields['supports_streaming'] = 'true'
    try:
        data = Path(info['real']).read_bytes()
    except OSError:
        raise ValueError('文件不存在或无法读取') from None
    return telegram_api.api_upload(
        info['method'], fields, info['field'], info['filename'],
        data, info['content_type'], timeout=120)
