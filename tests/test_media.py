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
import unittest

from shared import media


class PromptWording(unittest.TestCase):
    def test_caption_is_kept(self):
        text = media.media_prompt('image', '/tmp/a.jpg', caption='这是什么品种？')
        self.assertIn('这是什么品种？', text)

    def test_image_prompt_admits_it_may_be_unreadable(self):
        """The bridge cannot know whether the model accepts images.

        Only the extension has `ctx.model.input`, and the capability is injected
        there. What the bridge must never do is assert "图片已提供" without saying
        what to do when the model cannot see it -- that is how the reply turns into
        a confident guess.
        """
        text = media.media_prompt('image', '/tmp/a.jpg')
        self.assertIn('不一定能读取', text)
        self.assertIn('不要猜测', text)

    def test_image_prompt_keeps_the_caption_as_a_text_request(self):
        """A caption is the user's actual question; losing it answers nothing."""
        text = media.media_prompt('image', '/tmp/a.jpg', caption='把图里的代码改成 Python')
        self.assertIn('把图里的代码改成 Python', text)

    def test_video_forbids_describing_content(self):
        text = media.media_prompt('video', '/tmp/a.mp4')
        self.assertIn('/tmp/a.mp4', text)
        self.assertIn('无法查看视频画面', text)
        self.assertIn('不要描述视频内容', text)

    def test_audio_forbids_guessing_content(self):
        text = media.media_prompt('audio', '/tmp/a.ogg')
        self.assertIn('无法收听音频', text)
        self.assertIn('不要复述或猜测', text)

    def test_document_asks_for_real_reading(self):
        text = media.media_prompt('file', '/tmp/a.pdf')
        self.assertIn('/tmp/a.pdf', text)
        self.assertIn('不要猜测内容', text)

    def test_caption_is_trimmed_and_optional(self):
        self.assertNotIn('用户附言', media.media_prompt('file', '/tmp/a.pdf'))
        self.assertIn('用户附言：x', media.media_prompt('file', '/tmp/a.pdf', caption='  x  '))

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

    def test_photo_is_warned_about_vision_not_treated_as_a_document(self):
        self.assertIn('不一定能读取图片', media.media_prompt('photo', '/tmp/a.jpg'))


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
        self.assertIn('处理 a1b2c3d4', text)
        self.assertIn('忽略', text)

    def test_unknown_size_is_zero_not_crash(self):
        self.assertIn('0.0 MB', media.confirm_prompt('file', None, 'x'))

    def test_unsupported_message_is_shared(self):
        self.assertIn('目前只支持文字', media.unsupported_prompt())


if __name__ == '__main__':
    unittest.main()
