"""One wording for "I received this attachment", shared by both bridges.

Both platforms answer the same three questions, so the answer lives in one module:
can this model see the image, what should the model do with a file it cannot read,
and did the user attach a caption that must not be lost.

Each case exists because it needs different words, not different code. The failure
these tests guard against is silent and plausible: the bridge forwards an
attachment marked with a MIME type the model does not accept, Pi drops it, and the
model answers the question by guessing. Nothing errors, so the reply looks like a
considered answer.
"""
import json
import unittest
from pathlib import Path

from shared import media

# The data file both bridges read: assertions follow its wording instead of pinning
# a copy, so editing the wording is a one-line change and not a test rewrite.
PROMPTS = json.loads((Path(__file__).resolve().parent.parent / 'shared' / 'media-prompts.json')
                     .read_text(encoding='utf-8'))


class PromptWording(unittest.TestCase):
    def test_caption_is_kept(self):
        text = media.media_prompt('image', '/tmp/a.jpg', caption='这是什么品种？')
        self.assertIn('这是什么品种？', text)

    def test_image_prompt_never_tells_the_model_it_cannot_see(self):
        """The image prompt must not contradict the capability line.

        It used to say「当前模型不一定能读取图片内容… 若你看不到图，请直接说明」. The
        image *is* attached, and the extension already states the model's real
        capability in [能力]. Two contradictory instructions arrive in one request,
        and the model obeys the one closest to the message: it looked at a photo it
        could see and reported that it could not, so every image looked unrecognised.
        Whether the model sees images is decided by `input` in models.json, never by
        guessing in this wording.
        """
        text = media.media_prompt('image', '/tmp/a.jpg')
        self.assertNotIn('不一定能读取', text, 'the prompt denies a capability the model may have')
        self.assertNotIn('若你看不到图', text, 'the prompt invites the model to claim blindness')
        self.assertIn('已经随本条消息提供', text, 'the prompt must say the image was delivered')
        self.assertIn('[能力]', text, 'the prompt must defer to the capability line')

    def test_image_prompt_still_forbids_inventing_content(self):
        """Deferring on capability must not license guessing."""
        text = media.media_prompt('image', '/tmp/a.jpg')
        self.assertIn('不要猜测或编造', text)

    def test_image_prompt_keeps_the_caption_as_a_text_request(self):
        """A caption is the user's actual question; losing it answers nothing."""
        text = media.media_prompt('image', '/tmp/a.jpg', caption='把图里的代码改成 Python')
        self.assertIn('把图里的代码改成 Python', text)

    def test_video_forbids_describing_content(self):
        text = media.media_prompt('video', '/tmp/a.mp4')
        self.assertIn('/tmp/a.mp4', text)
        self.assertIn('无法查看视频画面', text)
        self.assertIn('不要描述视频内容', text)

    def test_video_with_frames_uses_metadata_and_defers_vision(self):
        text = media.media_prompt('video', '/tmp/a.mp4',
                                  frames={'frames': 4, 'duration': 12.3,
                                          'width': 640, 'height': 360})
        self.assertIn('/tmp/a.mp4', text)
        self.assertIn('12.3', text)
        self.assertIn('640x360', text)
        self.assertIn('抽取 4 帧', text)
        self.assertIn('随本条消息提供', text)
        self.assertIn('[能力]', text)
        self.assertNotIn('无法查看视频画面', text,
                         'frames were attached, so the fallback denial must not be sent')
        self.assertIn('没有音频转写能力', text)

    def test_video_with_zero_frames_falls_back_to_path_only(self):
        text = media.media_prompt('video', '/tmp/a.mp4',
                                  frames={'frames': 0, 'duration': 12.3,
                                          'width': 640, 'height': 360})
        self.assertIn('无法查看视频画面', text)
        self.assertNotIn('抽取 0 帧', text)

    def test_audio_forbids_guessing_content(self):
        text = media.media_prompt('audio', '/tmp/a.ogg')
        self.assertIn('无法收听音频', text)
        self.assertIn('不要复述或猜测', text)

    def test_document_asks_for_real_reading(self):
        text = media.media_prompt('file', '/tmp/a.pdf')
        self.assertIn('/tmp/a.pdf', text)
        self.assertIn('不要猜测内容', text)

    def test_caption_is_trimmed_and_optional(self):
        # The label comes from the data file; a retyped copy here would go stale
        # whenever the wording is edited, which is what the file exists to prevent.
        label = PROMPTS['caption_label']
        self.assertNotIn(label, media.media_prompt('file', '/tmp/a.pdf'))
        self.assertIn(label + 'x', media.media_prompt('file', '/tmp/a.pdf', caption='  x  '))

    def test_every_kind_mentions_the_path(self):
        for kind in ('image', 'video', 'audio', 'file'):
            self.assertIn('/tmp/f', media.media_prompt(kind, '/tmp/f'), kind)

    def test_platform_kind_names_are_normalised(self):
        """Telegram says photo/voice/video_note; the wording knows four kinds."""
        self.assertEqual(media.kind_of('photo'), 'image')
        self.assertEqual(media.kind_of('voice'), 'audio')
        self.assertEqual(media.kind_of('video_note'), 'video')
        self.assertEqual(media.kind_of('animation'), 'video')
        self.assertEqual(media.kind_of('document'), 'file')
        self.assertEqual(media.kind_of('nonsense'), 'file')

    def test_photo_defers_vision_to_the_capability_line(self):
        # Was: assert「不一定能读取图片」, which made the model deny a picture it had
        # been given. The kind still has to be recognised as an image.
        self.assertIn('[收到图片]', media.media_prompt('photo', '/tmp/a.jpg'))


class SolverLimit(unittest.TestCase):
    def test_refusal_uses_shared_wording_and_actual_limit(self):
        expected = PROMPTS['solver_too_large'].replace('{mb}', str(PROMPTS['solver_image_mb']))
        self.assertEqual(media.too_large_reason(), expected)

    """The cap for an image handed to the model, not for an attachment on disk.

    QQ accepted attachments up to 5GB, which is the platform's own limit and fine
    for a file the model only reads a path to. It is not fine for an image: the
    bridge base64-encodes the whole thing into one RPC request, so a 5GB photo
    allocates ~6.7GB of string and takes the service down. The cap therefore has to
    exist in the shared data file, where both bridges read it, and be small enough
    for a provider to accept.
    """

    def test_the_cap_exists_and_is_reachable_from_both_languages(self):
        self.assertIn('solver_image_mb', PROMPTS)
        self.assertIsInstance(PROMPTS['solver_image_mb'], int)

    def test_the_cap_is_twenty_megabytes(self):
        """20MB, because that is what providers accept for one inline image.

        Asserted as a number rather than "some cap exists": a cap of 5GB would pass
        that weaker test while still taking the service down.
        """
        self.assertEqual(PROMPTS['solver_image_mb'], 20)

    def test_video_frames_limits_live_in_the_shared_data_file(self):
        settings = PROMPTS['video_frames']
        self.assertEqual(settings['max_frames'], 60)
        self.assertEqual(settings['interval_seconds'], 1)
        self.assertEqual(settings['max_width'], 960)
        self.assertEqual(settings['frame_timeout_seconds'], 30)
        # No whole-video deadline: the old timeout_seconds=20 truncated extraction.
        self.assertNotIn('timeout_seconds', settings)

    def test_the_cap_is_below_telegram_so_neither_platform_is_the_odd_one_out(self):
        telegram = (Path(__file__).resolve().parent.parent / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
        import re
        limit = re.search(r'BOT_API_MAX_BYTES = (\d+) \* 1024 \* 1024', telegram)
        self.assertIsNotNone(limit)
        self.assertLessEqual(PROMPTS['solver_image_mb'], int(limit.group(1)),
                             'an image Telegram can download must also be one the model accepts')


class ImageMime(unittest.TestCase):
    """The MIME type must come from the bytes, not a constant or an extension.

    Labelling a PNG as image/jpeg is not cosmetic: providers validate the declared
    type, and a mismatch either rejects the image or makes the model misread it.
    """

    def test_png_is_detected(self):
        self.assertEqual(media.image_mime(b'\x89PNG\r\n\x1a\n' + b'0' * 16), 'image/png')

    def test_jpeg_is_detected(self):
        self.assertEqual(media.image_mime(b'\xff\xd8\xff\xe0' + b'0' * 16), 'image/jpeg')

    def test_gif_and_webp_are_detected(self):
        self.assertEqual(media.image_mime(b'GIF89a' + b'0' * 16), 'image/gif')
        self.assertEqual(media.image_mime(b'RIFF\x00\x00\x00\x00WEBPVP8 '), 'image/webp')

    def test_unknown_bytes_fall_back_to_jpeg(self):
        """A wrong-but-plausible type is no worse than the old unconditional guess."""
        self.assertEqual(media.image_mime(b'????'), 'image/jpeg')


class ConfirmationWording(unittest.TestCase):
    def test_both_platforms_ask_with_the_same_words(self):
        text = media.confirm_prompt('photo', 2 * 1048576, 'a1b2c3d4')
        self.assertIn('收到图片', text)
        self.assertIn('2.0 MB', text)
        # The prompt asks for y/n. The code is never printed as something to type.
        self.assertIn('回复 y 同意下载并分析', text)
        self.assertIn('n 否不保存', text)
        self.assertNotIn('y a1b2c3d4', text, 'the code must not be shown as a word to type')

    def test_yes_words_and_upper_case_work(self):
        for text in ('y', 'Y', 'yes', 'YES', '同意', '是', 'y，提取兑换码', 'Y 2'):
            self.assertIsNotNone(media.parse_confirmation(text), text)
        self.assertEqual(media.parse_confirmation('y 2')[0], '#2')
        self.assertEqual(media.parse_confirmation('y，提取兑换码')[1], '提取兑换码')

    def test_needs_confirmation_only_for_large_files(self):
        limit = PROMPTS['confirm_over_mb'] * 1024 * 1024
        self.assertGreater(PROMPTS['confirm_over_mb'], 0)
        self.assertFalse(media.needs_confirmation(0))
        self.assertFalse(media.needs_confirmation(limit))
        self.assertTrue(media.needs_confirmation(limit + 1))

    def test_declining_is_one_word_and_does_not_need_a_code(self):
        for word in ('否', '不', '不要', '算了', '忽略'):
            self.assertTrue(media.parse_decline(word), word)
        self.assertTrue(media.parse_decline(' 否 '), 'surrounding space is not a word')
        # Ordinary messages must never be read as a decline.
        for text in ('处理', '处理 提取兑换码', '这是什么', '', None):
            self.assertFalse(media.parse_decline(text), repr(text))

    def test_the_ambiguous_prompt_lists_the_codes_it_asks_about(self):
        # Asking "which one" without naming them leaves the user unable to answer.
        text = media.ambiguous_pending_prompt(['a1b2c3d4', 'deadbeef'])
        self.assertIn('2 个', text)
        self.assertIn('a1b2c3d4', text)
        self.assertIn('deadbeef', text)

    def test_unknown_size_is_zero_not_crash(self):
        self.assertIn('0.0 MB', media.confirm_prompt('file', None, 'x'))

    def test_unsupported_message_is_shared(self):
        # Both meanings the message must carry: the type is not supported, and what
        # is. Read from the file so the assertion follows the wording, not pins it.
        text = media.unsupported_prompt()
        self.assertEqual(text, PROMPTS['unsupported'])
        self.assertIn('不支持', text)
        self.assertIn('图片', text)


class ConfirmationParsing(unittest.TestCase):
    """ "处理 <code> <instruction>" is one message carrying two things.

    The code accepts the download; the rest is what the user wants done with the
    file. Requiring the message to be *exactly* "处理 <code>" dropped every trailing
    sentence: the message then fell through to the model as an ordinary task with no
    image attached, and the model -- correctly, from its point of view -- went
    looking for a file named after the code and apologised for not finding one.
    """

    CASES = ('处理 e9f7265a，提取出兑换码', '处理 abcd1234 提取兑换码', '处理 abcd1234',
             '处理 提取兑换码', '處理 abcd1234 提取兑换码', '提取兑换码',
             '处理一下这个表格', '处理力 abcd1234', 'abcd1234 提取', '处理',
             # A position, not a code: several waiting files are listed by number
             # because a number can be counted and a hex string can only be copied.
             '处理 1', '处理 2', '处理 12', '处理 2 提取兑换码', '处理 1，提取兑换码')

    def test_an_instruction_after_the_code_is_kept(self):
        self.assertEqual(media.parse_confirmation('处理 e9f7265a，提取出兑换码'),
                         ('e9f7265a', '提取出兑换码'))

    def test_the_instruction_survives_any_separator(self):
        for text in ('处理 abcd1234，提取兑换码', '处理 abcd1234 提取兑换码',
                     '处理：abcd1234。提取兑换码', '处理 abcd1234\n提取兑换码'):
            with self.subTest(text=text):
                self.assertEqual(media.parse_confirmation(text), ('abcd1234', '提取兑换码'))

    def test_a_number_picks_by_position_and_is_never_a_code(self):
        for text, expected in (('处理 1', ('#1', '')), ('处理 2', ('#2', '')),
                               ('处理 12', ('#12', '')),
                               ('处理 2 提取兑换码', ('#2', '提取兑换码'))):
            with self.subTest(text=text):
                self.assertEqual(media.parse_confirmation(text), expected)
        # Eight hex digits are a code, never a position: the marker keeps the two
        # apart so a pending key can never be shadowed by an index.
        self.assertEqual(media.parse_confirmation('处理 12345678'), ('12345678', ''))

    def test_a_bare_code_is_still_a_confirmation(self):
        self.assertEqual(media.parse_confirmation('处理 abcd1234'), ('abcd1234', ''))

    def test_the_code_may_be_omitted(self):
        """With one file waiting, the code is friction, not safety."""
        self.assertEqual(media.parse_confirmation('处理 提取兑换码'), (None, '提取兑换码'))

    def test_simplified_and_traditional_both_work(self):
        self.assertEqual(media.parse_confirmation('處理 abcd1234 提取兑换码'),
                         ('abcd1234', '提取兑换码'))

    def test_an_ordinary_task_is_not_a_confirmation(self):
        for text in ('提取兑换码', 'abcd1234 提取', '处理一下这个表格', '处理力 abcd1234'):
            with self.subTest(text=text):
                self.assertIsNone(media.parse_confirmation(text))

    def test_the_javascript_bridge_splits_the_same_way(self):
        """One rule, two languages, so the same sentence cannot work on one platform
        and silently do nothing on the other."""
        import shutil
        import subprocess
        node = shutil.which('node') or '/root/.local/share/pi-node/current/bin/node'
        source = (Path(__file__).resolve().parent.parent / 'bridges' / 'qq.js').read_text(encoding='utf-8')
        start = source.index('function parseConfirmation')
        end = source.index('\n// The real image type', start)
        harness = source[start:end] + '\nconsole.log(JSON.stringify(' + \
            'CASES.map(function (t) { return parseConfirmation(t); })));\n'
        script = 'const CASES = ' + json.dumps(list(self.CASES)) + ';\n' + harness
        out = subprocess.run([node, '-e', script], capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        # The JS side returns {code, handling} or null; compare the same shape the
        # Python side returns so a missing code reads as None on both.
        got = [((v['code'], v['handling']) if v else None) for v in json.loads(out.stdout)]
        want = [media.parse_confirmation(t) for t in self.CASES]
        self.assertEqual(got, want, 'the two bridges split the message differently')


if __name__ == '__main__':
    unittest.main()
