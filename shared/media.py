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
import re
from pathlib import Path

PROMPTS = json.loads((Path(__file__).resolve().parent / 'media-prompts.json').read_text(encoding='utf-8'))
# Sentences every bridge sends in the same situation: one home, so the two platforms
# cannot start explaining the same thing differently.
REPLIES = json.loads((Path(__file__).resolve().parent / 'replies.json').read_text(encoding='utf-8'))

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


def media_prompt(kind, path, *, caption=None, handling=None, frames=None):
    """What to say about a received attachment.

    `caption` is the text the user sent *with* the file, and `handling` is what they
    asked for *after confirming* the download. They are different sentences from
    different messages, so each keeps its own label; merging them would present one
    as the other. Dropping either silently answers something the user never asked.

    `frames` is the metadata returned after extracting video frames
    ({'frames', 'duration', 'width', 'height'}). When present, the video prompt says
    frames were attached and defers to [能力], exactly like the image prompt; when
    absent, the path-only prompt says frames could not be extracted.
    """
    kind = kind_of(kind)
    body = PROMPTS['kinds'][kind]['body']
    if kind == 'video' and frames:
        try:
            frame_count = int(frames.get('frames') or 0)
            duration = float(frames.get('duration') or 0)
            width = int(frames.get('width') or 0)
            height = int(frames.get('height') or 0)
        except (TypeError, ValueError, AttributeError):
            frame_count = 0
        if frame_count > 0:
            body = PROMPTS['kinds']['video'].get('frames_body') or body
            text = body.format(path=path, frames=frame_count, duration='%.1f' % duration,
                               width=width, height=height)
        else:
            text = body.format(path=path)
    else:
        text = body.format(path=path)
    caption = (caption or '').strip()
    if caption:
        text += '\n' + PROMPTS['caption_label'] + caption
    handling = (handling or '').strip()
    if handling:
        text += '\n' + PROMPTS['handling_label'] + handling
    return text


# "处理 <code>" is how the user accepts the download, and everything after the code
# is the instruction for that file ("处理 abcd1234 提取兑换码"). The confirmation is
# matched loosely rather than as a whole-message equality: a trailing instruction
# used to make the message fall through to the model as an ordinary task, with no
# image in it, so the model hunted for a file named after the code and apologised.
CONFIRM_WORDS = ('处理', '處理', '同意', 'yes', 'y', '是')
# Neither a code nor a number is required: with one attachment waiting, "处理" is
# the whole vocabulary. A leading eight-hex token is still read as a code (it is
# what the bridges key their pending map by) and a small number as the position
# the ambiguity prompt listed, so several waiting files stay separable without
# anyone having to copy a hex string.
CONFIRM_PATTERN = re.compile(
    r'^\s*(?:' + '|'.join(CONFIRM_WORDS) + r')'
    # A boundary after the word, so "处理一下这个表格" stays an ordinary task
    # instead of being read as "confirm and then do 一下这个表格". Case-insensitive
    # so "Y" and "Yes" work as well as the lowercase shown in the prompt.
    r'(?=[\s:：,，]|$)'
    r'\s*[:：,，]?\s*'
    r'(?:(?P<code>[0-9a-fA-F]{8}|[0-9]{1,2})\s*)?'
    r'(?:[，,。.、:：\-—]\s*)?(?P<rest>[\s\S]*)$', re.IGNORECASE)


DECLINE_WORDS = tuple(PROMPTS['decline_words'])


def parse_decline(text):
    """Whether the message declines the pending download.

    Only interpret these words while an attachment is waiting.
    """
    return (text or '').strip().lower() in DECLINE_WORDS


def parse_confirmation(text):
    """"处理 [<code>] <instruction>" -> (code, instruction); None if not one.

    The bare word "处理" is the ordinary case: copying a hex code to accept a
    download you just asked for is pure friction. The code is still parsed because
    several files waiting at once can only be told apart by it.

    Returns None when the message does not start with a confirmation word, so a
    caller cannot mistake an ordinary task for one. `code` is None when none was
    given. The instruction may contain spaces, newlines and punctuation: it is free
    text the user typed, and trimming it to one word would drop what they asked for.
    """
    match = CONFIRM_PATTERN.match(text or '')
    if not match:
        return None
    code = match.group('code')
    if code and len(code) < 8:
        # A bare number is a position, marked so it can never be confused with a
        # pending code: neither is a hex string of eight characters.
        code = '#' + code
    return (code.lower() if code else None), (match.group('rest') or '').strip()


# The cap for an image handed to the model. A file may be 5GB when the model only
# receives its path, but an image is base64-encoded into one RPC request: 5GB
# allocates ~6.7GB of string and takes the service down. Sourced from the shared
# data file so both bridges and both languages read the same number.
SOLVER_IMAGE_BYTES = PROMPTS['solver_image_mb'] * 1024 * 1024
SOLVER_IMAGE_MB = PROMPTS['solver_image_mb']
CONFIRM_OVER_BYTES = PROMPTS['confirm_over_mb'] * 1024 * 1024
CONFIRM_OVER_MB = PROMPTS['confirm_over_mb']


def needs_confirmation(size):
    """Whether an attachment is large enough to ask before downloading.

    Small attachments are downloaded and analysed directly. Asking about every
    tiny image made the user approve what they had just intentionally sent.
    """
    return bool(size and size > CONFIRM_OVER_BYTES)
VIDEO_FRAMES = dict({'max_frames': 60, 'interval_seconds': 1.0, 'max_width': 960,
                       'frame_timeout_seconds': 30, 'batch_max_seconds': 600})
VIDEO_FRAMES.update(PROMPTS.get('video_frames') or {})


def too_large_to_solve(size):
    """Whether an image is too big to put in front of the model.

    Returns the number of MB to name in the refusal, or None when it fits.
    """
    if size and size > SOLVER_IMAGE_BYTES:
        return SOLVER_IMAGE_MB
    return None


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


def too_large_reason():
    """The refusal, in one line, naming a limit the user can act on."""
    return PROMPTS['solver_too_large'].replace('{mb}', str(SOLVER_IMAGE_MB))


AMBIGUOUS = 'ambiguous'


def select_pending(selector, live):
    """Resolve what the user asked for against what is waiting.

    `selector` is None (no code written), an eight-hex code, or "#N" for the Nth
    file in arrival order. Returns the matching key, None when it does not match
    anything live, or AMBIGUOUS when a bare "处理" faces several files -- guessing
    there would download one the user did not mean.
    """
    if selector is None:
        if not live:
            return None
        return live[0] if len(live) == 1 else AMBIGUOUS
    if selector.startswith('#'):
        index = int(selector[1:]) - 1
        return live[index] if 0 <= index < len(live) else None
    return selector if selector in live else None


def ambiguous_pending_prompt(labels):
    """Said when a bare "处理" arrives and more than one file is waiting.

    Numbers, not codes: the number is the order they were sent, which the user can
    count, where a hex string can only be copied. Listing them is the only way to
    answer without guessing, and each line names the kind so the list is readable.
    """
    listed = '、'.join('%d. %s' % (i + 1, label) for i, label in enumerate(labels))
    return PROMPTS['ambiguous'].format(count=len(labels), listed=listed)


def no_pending_prompt():
    return REPLIES['no_pending_media']


def declined_prompt():
    return REPLIES['declined']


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
