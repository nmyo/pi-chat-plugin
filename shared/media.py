"""Shared wording for a received attachment.

Both bridges answer the same question -- "what do I tell the model about this
file?" -- and two copies drift, so the wording lives in `media-prompts.json` and
both languages render it, the way `commands.json` already works.

The failure this prevents is silent. A bridge forwards an image, Pi drops it
because the model declares text-only input, and the model answers the question by
guessing. Nothing errors, so the reply reads like a considered answer. The prompt
therefore never claims the model saw anything: it forbids guessing and leaves the
capability to the extension, which is the only place `ctx.model.input` exists.

Captions matter for the same reason. Telegram puts the user's text in `caption`
rather than `text`, and both bridges read only `text`, so every captioned photo
arrived as a caption-less one and the real question was dropped.
"""
import json
from pathlib import Path

PROMPTS = json.loads((Path(__file__).resolve().parent / 'media-prompts.json').read_text(encoding='utf-8'))

# Each platform names the same media differently; the wording knows four kinds.
KIND_ALIASES = {
    'photo': 'image',
    'voice': 'audio',
    'video_note': 'video',
    'animation': 'video',
}


def kind_of(kind):
    """Normalise a platform's kind to one of image/video/audio/file."""
    return KIND_ALIASES.get(kind, kind if kind in PROMPTS['kinds'] else 'file')


def label_of(kind):
    return PROMPTS['kinds'][kind_of(kind)]['label']


def media_prompt(kind, path, *, caption=None):
    """What to say about a received attachment.

    `caption` is carried in every branch: it is the user's actual question, and
    dropping it silently answers something they were not asked.
    """
    kind = kind_of(kind)
    text = PROMPTS['kinds'][kind]['body'].format(path=path)
    caption = (caption or '').strip()
    if caption:
        text += '\n' + PROMPTS['caption_label'] + caption
    return text


def image_mime(raw):
    """The real image type, from the magic bytes.

    Telegram always stores `photo` as JPEG, but `document` can hold any image, and a
    PNG labelled image/jpeg is rejected or misread by providers. Sniffing the bytes
    is the only answer that survives a misnamed file.
    """
    head = raw[:12]
    if head.startswith(b'\x89PNG\r\n\x1a\n'):
        return 'image/png'
    if head.startswith(b'\xff\xd8\xff'):
        return 'image/jpeg'
    if head.startswith((b'GIF87a', b'GIF89a')):
        return 'image/gif'
    if head.startswith(b'RIFF') and raw[8:12] == b'WEBP':
        return 'image/webp'
    if head.startswith(b'BM'):
        return 'image/bmp'
    return 'image/jpeg'


def confirm_prompt(kind, size, token, context=None):
    """The "should I download this?" message, identical on both platforms.

    `context` is the user's own words and, when they replied to an earlier message,
    the quoted one. Confirming is the last moment before the download, so what the
    model will be told has to be visible here: asking someone to approve a download
    whose question they cannot see is asking them to approve the wrong thing.
    """
    mb = (size or 0) / 1048576
    context = (context or '').strip()
    body = PROMPTS['confirm'].format(label=label_of(kind), mb='%.1f' % mb, token=token,
                                     context=('\n' + context) if context else '')
    return body


def unsupported_prompt():
    return PROMPTS['unsupported']
