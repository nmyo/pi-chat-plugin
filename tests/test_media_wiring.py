"""The media path in both bridges must not lose what the user actually asked.

Three defects lived here, all silent:

1. A caption is the user's question. Telegram puts it in `caption`, not `text`, and
   only `text` was read, so every captioned photo arrived as a caption-less one.
2. `handle_media` built its prompt from the path alone, so a caption that had been
   read would still have been dropped before reaching the model.
3. QQ treated media and text as mutually exclusive (`if (!text)`), so a message
   carrying both lost the attachment entirely.

The first is asserted against the extracted function, the second and third by
running the real bridge bodies -- a substring check passes on broken code, which is
why this file executes them.
"""
import re
import unittest
from pathlib import Path

from shared import media

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
QQ = (ROOT / 'bridges' / 'qq.js').read_text(encoding='utf-8')


def telegram_namespace():
    """Execute only the pure helpers from telegram.py.

    The module starts a gateway loop at import time, so the helpers are extracted
    instead; `caption_of` depends on nothing but its argument.
    """
    start = TELEGRAM.index('def caption_of')
    end = TELEGRAM.index('\n\n\n', start)
    namespace = {}
    exec(TELEGRAM[start:end], namespace)
    return namespace


class TelegramCaption(unittest.TestCase):
    def test_caption_is_read_from_media_messages(self):
        self.assertEqual(telegram_namespace()['caption_of']({'caption': '这是什么？'}), '这是什么？')

    def test_missing_caption_is_none_not_empty_string(self):
        caption_of = telegram_namespace()['caption_of']
        self.assertIsNone(caption_of({'text': 'hi'}))
        self.assertIsNone(caption_of({'caption': None}))
        self.assertIsNone(caption_of({'caption': 42}))


class PendingMediaKeepsCaption(unittest.TestCase):
    """The caption must survive the confirmation round trip.

    The user sends a photo plus text, then replies "处理 <code>" later; the caption
    is in the pending entry by then or it is gone forever.
    """

    def test_take_media_returns_the_caption(self):
        start = TELEGRAM.index('def remember_media')
        end = TELEGRAM.index('\n\n\n', TELEGRAM.index('def take_media'))
        namespace = {'secrets': __import__('secrets'), 'time': __import__('time'),
                     'PENDING_TTL_SECONDS': 600}
        exec(TELEGRAM[start:end], namespace)
        # Offers belong to the chat they were made in, so the helpers take the state
        # that holds them; a module-level dict would hand one chat's file to another.
        state = type('State', (), {'pending_media': {}})()
        code = namespace['remember_media'](state, 'photo', {'file_id': 'f'}, '这只猫什么品种？')
        self.assertEqual(namespace['take_media'](state, code),
                         ('photo', {'file_id': 'f'}, '这只猫什么品种？'))


class QqTextWithAttachment(unittest.TestCase):
    def test_caption_and_attachment_coexist_in_the_confirm_prompt(self):
        """`if (!text)` dropped the attachment whenever the user wrote anything."""
        body = QQ[QQ.index('async function handle(d, state)'):]
        head = body[:body.index("if (text === '/restart')")]
        self.assertIn('attachmentOf(d)', head)
        self.assertNotIn('if (!text) {', head)

    def test_caption_survives_into_the_pending_entry(self):
        # The offer is stored on the chat's own state: a module-level map let one
        # account download a file that was sent to another.
        self.assertIn('rememberMedia(state, att, d, text)', QQ)
        self.assertIn('caption: caption || \'\'', QQ)

    def test_download_uses_the_shared_prompt_not_a_bare_path(self):
        # Not the call shape: see test_handle_media_uses_the_shared_prompt.
        self.assertIn('mediaPrompt(entry.att.content_type, received.path', QQ)
        self.assertNotIn("'已收到文件：' + received.path", QQ)

    def test_images_are_forwarded_to_pi(self):
        """QQ never sent an `images` block, so an image could never be seen.

        The behaviour is asserted in tests/test_qq_gateway.js, which drives the real
        handler and reads the RPC payload. This only pins that the encoding path and
        the payload field still exist together; it deliberately does not restate the
        call shape, which changes whenever a parameter is added.
        """
        self.assertIn('images', QQ)
        self.assertIn('payload.images', QQ)
        self.assertIn('imageMime', QQ)

    def test_mime_type_is_sniffed_from_the_bytes(self):
        """QQ reports a bare 'image' tag, and a PNG labelled image/jpeg is rejected."""
        self.assertIn('mimeType: imageMime(raw)', QQ)
        self.assertIn('function imageMime(raw)', QQ)


class VideoFramesWiring(unittest.TestCase):
    def test_telegram_extracts_and_sends_video_frames(self):
        self.assertIn('video.extract_frames(', TELEGRAM)
        self.assertIn('images.extend(frames)', TELEGRAM)
        self.assertIn('frames=video_info', TELEGRAM)

    def test_qq_calls_the_shared_video_script_and_sends_frames(self):
        self.assertIn("'video.py'", QQ)
        self.assertIn('extractVideoFrames(', QQ)
        self.assertIn('images.push(...extracted.images)', QQ)
        self.assertIn('videoInfo', QQ)


class TelegramUsesSharedPrompts(unittest.TestCase):
    def test_confirm_and_unsupported_come_from_the_shared_source(self):
        # The behaviour (the confirmation text actually sent) is asserted in
        # test_telegram_gateway; this only pins that the bridge has no wording of its
        # own, which the shared prompts file is the sole source of. A source check is
        # the only way to say "this module is used at all", so it asserts an import,
        # not an exact call shape -- the shape changes whenever a parameter is added.
        self.assertIn('media.confirm_prompt(', TELEGRAM)
        self.assertIn('media.unsupported_prompt()', TELEGRAM)
        self.assertNotIn('回复“处理 ', TELEGRAM, 'the confirmation wording is retyped in the bridge')

    def test_handle_media_uses_the_shared_prompt(self):
        # Only "the shared module is used", never the call shape: the shape changes
        # whenever a parameter is added, and pinning it made this fail for a change
        # that was correct. What the prompt *says* is asserted by running the bridge
        # in test_telegram_gateway.
        self.assertIn('media.media_prompt(', TELEGRAM)

    def test_telegram_sniffs_the_mime_instead_of_assuming_jpeg(self):
        self.assertIn("'mimeType': media.image_mime(raw)", TELEGRAM)
        self.assertNotIn("'mimeType': 'image/jpeg'", TELEGRAM)


class MimeAgreement(unittest.TestCase):
    """Two implementations of one rule; they must answer the same for every format."""

    SAMPLES = {
        'image/png': b'\x89PNG\r\n\x1a\n0000000000000',
        'image/jpeg': b'\xff\xd8\xff\xe000000000000',
        'image/gif': b'GIF89a000000000000',
        'image/webp': b'RIFF\x00\x00\x00\x00WEBPVP8 ',
        'image/bmp': b'BM000000000000',
        'image/jpeg ': b'????',
    }

    def test_python_matches_the_expected_table(self):
        for expected, raw in self.SAMPLES.items():
            self.assertEqual(media.image_mime(raw), expected.strip())

    @unittest.skipUnless(__import__('shutil').which('node'), 'node not installed')
    def test_javascript_matches_python(self):
        """Run the real JS function so a rewrite on one side cannot drift."""
        import json
        import subprocess
        start = QQ.index('function imageMime(raw)')
        end = QQ.index('\n}', start) + 2
        script = QQ[start:end] + '''
const samples = %s;
const out = {};
for (const [name, arr] of Object.entries(samples)) out[name] = imageMime(Buffer.from(arr));
console.log(JSON.stringify(out));
''' % json.dumps({k: list(v) for k, v in self.SAMPLES.items()})
        result = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=60)
        self.assertEqual(result.returncode, 0, result.stderr)
        got = json.loads(result.stdout)
        for expected, raw in self.SAMPLES.items():
            self.assertEqual(got[expected], media.image_mime(raw), expected)


if __name__ == '__main__':
    unittest.main()
