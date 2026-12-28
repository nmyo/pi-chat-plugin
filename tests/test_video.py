"""Video frame extraction: optional tools, bounded work, predictable fallback.

The bridges depend on this module returning a dict instead of raising for ordinary
failures (missing ffmpeg, unreadable video, timeout). ffmpeg and ffprobe are stubbed
at the subprocess boundary so the tests stay offline and do not need media tools on
the host; one test saves real JPEG-sized files so the size check and path handling
are exercised with the real filesystem.
"""
import io
import json
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

from shared import media, video


class FakeResult:
    def __init__(self, returncode=0, stdout=''):
        self.returncode = returncode
        self.stdout = stdout


def probe_json(duration=12.5, width=640, height=360, rotation=None, extra_streams=()):
    stream = {'codec_type': 'video', 'width': width, 'height': height, 'duration': duration}
    if rotation is not None:
        stream['side_data_list'] = [{'rotation': rotation}]
    return json.dumps({'format': {'duration': duration},
                       'streams': list(extra_streams) + [stream]})


class FakeRunner:
    """Serves ffprobe JSON and writes a tiny JPEG when ffmpeg is asked for a frame."""

    def __init__(self, *, duration=12.5, width=640, height=360, rotation=None,
                 ffprobe_rc=0, ffmpeg_rc=0, fail_ffmpeg=False, fail_probe=False,
                 frame_bytes=b'\xff\xd8\xff\xe0' + b'0' * 40, on_frame=None,
                 extra_streams=(), batch_timeout=False):
        self.duration = duration
        self.width = width
        self.height = height
        self.rotation = rotation
        self.ffprobe_rc = ffprobe_rc
        self.ffmpeg_rc = ffmpeg_rc
        self.fail_ffmpeg = fail_ffmpeg
        self.fail_probe = fail_probe
        self.frame_bytes = frame_bytes
        self.on_frame = on_frame
        self.extra_streams = extra_streams
        self.batch_timeout = batch_timeout
        self.probes = []
        self.frames = []

    def __call__(self, cmd, **kwargs):
        if 'ffprobe' in cmd[0]:
            self.probes.append(cmd)
            if self.fail_probe:
                raise subprocess.TimeoutExpired(cmd, kwargs.get('timeout', 1))
            return FakeResult(self.ffprobe_rc, probe_json(self.duration, self.width, self.height,
                                                       self.rotation, self.extra_streams))
        self.frames.append(cmd)
        if self.fail_ffmpeg:
            raise subprocess.TimeoutExpired(cmd, kwargs.get('timeout', 1))
        if '%' in cmd[-1]:
            if self.batch_timeout:
                raise subprocess.TimeoutExpired(cmd, kwargs.get('timeout', 1))
            if self.ffmpeg_rc == 0:
                count = int(cmd[cmd.index('-frames:v') + 1])
                for index in range(1, count + 1):
                    target = Path(cmd[-1] % index)
                    payload = self.frame_bytes
                    if self.on_frame:
                        payload = self.on_frame(target, payload) or payload
                    target.write_bytes(payload)
            return FakeResult(self.ffmpeg_rc)
        if self.ffmpeg_rc == 0:
            target = Path(cmd[-1])
            payload = self.frame_bytes
            if self.on_frame:
                payload = self.on_frame(target, payload) or payload
            target.write_bytes(payload)
        return FakeResult(self.ffmpeg_rc)


class Configuration(unittest.TestCase):
    def test_limits_live_in_the_shared_prompts_file(self):
        self.assertIn('video_frames', media.PROMPTS)
        settings = media.PROMPTS['video_frames']
        self.assertEqual(settings['max_frames'], 60)
        self.assertEqual(settings['interval_seconds'], 1)
        self.assertEqual(settings['max_width'], 960)
        self.assertEqual(settings['frame_timeout_seconds'], 30)
        self.assertEqual(video.SETTINGS['max_frames'], 60)
        self.assertEqual(media.VIDEO_FRAMES['max_width'], 960)
        self.assertNotIn('timeout_seconds', settings,
                         'a whole-video deadline truncates extraction; only per-call timeouts remain')


class Probe(unittest.TestCase):
    def test_reads_duration_and_dimensions(self):
        runner = FakeRunner(duration=4.25, width=320, height=240)
        meta = video.probe('/tmp/a.mp4', runner=runner, ffprobe='ffprobe')
        self.assertEqual(meta, {'duration': 4.25, 'width': 320, 'height': 240})

    def test_rotation_swaps_reported_dimensions(self):
        runner = FakeRunner(width=1920, height=1080, rotation=90)
        meta = video.probe('/tmp/a.mp4', runner=runner, ffprobe='ffprobe')
        self.assertEqual((meta['width'], meta['height']), (1080, 1920))

    def test_attached_picture_is_not_the_video_stream(self):
        runner = FakeRunner(duration=5, width=100, height=100, extra_streams=(
            {'codec_type': 'video', 'width': 10, 'height': 10,
             'disposition': {'attached_pic': 1}},))
        meta = video.probe('/tmp/a.mp4', runner=runner, ffprobe='ffprobe')
        self.assertEqual((meta['width'], meta['height']), (100, 100))

    def test_bad_probe_output_returns_none(self):
        runner = FakeRunner(ffprobe_rc=1)
        self.assertIsNone(video.probe('/tmp/a.mp4', runner=runner, ffprobe='ffprobe'))
        runner = FakeRunner(fail_probe=True)
        self.assertIsNone(video.probe('/tmp/a.mp4', runner=runner, ffprobe='ffprobe'))

    def test_missing_tool_returns_none(self):
        with mock.patch.object(video, '_tool', return_value=None):
            self.assertIsNone(video.probe('/tmp/a.mp4', runner=FakeRunner()))


class Extraction(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.out = Path(self._tmp.name) / 'frames'

    def test_missing_tools_fall_back_without_raising(self):
        with mock.patch.object(video, '_tool', return_value=None):
            result = video.extract_frames('/tmp/a.mp4', self.out)
        self.assertEqual(result['ok'], False)
        self.assertEqual(result['reason'], 'tools_missing')
        self.assertEqual(result['frames'], [])

    def test_frame_count_is_capped_by_duration_and_max_frames(self):
        runner = FakeRunner(duration=12.5)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe', max_frames=4,
                                      max_width=640)
        self.assertEqual(result['ok'], True)
        self.assertEqual(len(result['frames']), 4)
        self.assertEqual(result['duration'], 12.5)
        self.assertEqual(result['width'], 640)
        self.assertEqual(result['height'], 360)
        # One batch decode writes all four frames; width is bounded in the filter,
        # and shell parsing is never involved.
        self.assertEqual(len(runner.frames), 1)
        cmd = runner.frames[0]
        self.assertIn('-vf', cmd)
        vf = cmd[cmd.index('-vf') + 1]
        self.assertIn("scale=w='min(iw,640)':h=-2", vf)
        self.assertIn('fps=', vf)
        self.assertEqual(cmd[cmd.index('-frames:v') + 1], '4')

    def test_selective_fallback_spreads_frames_across_the_whole_clip(self):
        runner = FakeRunner(duration=12.5)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe', max_frames=4,
                                      max_width=640, batch_max_seconds=0.1)
        self.assertEqual(result['ok'], True)
        self.assertEqual(len(result['frames']), 4)
        self.assertEqual(len(runner.frames), 4)
        stamps = [float(cmd[cmd.index('-ss') + 1]) for cmd in runner.frames]
        self.assertEqual(len(set(stamps)), 4)
        self.assertTrue(all(0 <= t < 12.5 for t in stamps))
        self.assertEqual(stamps, sorted(stamps))
        self.assertLess(stamps[0], 12.5 / 4)
        self.assertGreater(stamps[-1], 12.5 * 3 / 4)
        self.assertIn("scale=w='min(iw,640)':h=-2", runner.frames[0])

    def test_long_video_still_covers_the_entire_duration(self):
        runner = FakeRunner(duration=1000)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe', max_frames=6)
        self.assertEqual(result['ok'], True)
        self.assertEqual(len(result['frames']), 6)
        stamps = [float(cmd[cmd.index('-ss') + 1]) for cmd in runner.frames]
        self.assertLess(stamps[0], 100)
        self.assertGreater(stamps[-1], 900)

    def test_batch_timeout_falls_back_to_selective_without_truncating(self):
        runner = FakeRunner(duration=12.5, batch_timeout=True)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe', max_frames=4)
        self.assertEqual(result['ok'], True)
        self.assertEqual(len(result['frames']), 4)
        self.assertEqual(len(runner.frames), 5, 'one batch attempt plus four selective seeks')

    def test_short_clip_still_yields_at_least_one_frame(self):
        runner = FakeRunner(duration=0.4)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe')
        self.assertTrue(result['ok'])
        self.assertEqual(len(result['frames']), 1)

    def test_max_frames_caps_a_long_clip(self):
        runner = FakeRunner(duration=120)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe')
        self.assertEqual(len(result['frames']), 60,
                         'long videos are spread across their full length, capped at max_frames')

    def test_failed_extraction_returns_reason_not_exception(self):
        runner = FakeRunner(ffmpeg_rc=1)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe')
        self.assertEqual(result, {'ok': False, 'frames': [], 'reason': 'extract_failed'})

    def test_probe_failure_is_reported(self):
        runner = FakeRunner(ffprobe_rc=1)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe')
        self.assertEqual(result['reason'], 'probe_failed')

    def test_timeout_marks_partial_or_reason(self):
        runner = FakeRunner(fail_ffmpeg=True)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe')
        self.assertEqual(result['ok'], False)
        self.assertEqual(result['reason'], 'timeout')

    def test_oversized_frame_is_discarded(self):
        runner = FakeRunner(frame_bytes=b'\xff\xd8\xff\xe0' + b'0' * 200)
        result = video.extract_frames('/tmp/a.mp4', self.out, runner=runner,
                                      ffmpeg='ffmpeg', ffprobe='ffprobe',
                                      max_frames=1, max_bytes=50)
        self.assertEqual(result['ok'], False)
        self.assertEqual(result['reason'], 'extract_failed')
        self.assertEqual(list(self.out.iterdir()), [], 'rejected frame must not be left behind')

    def test_script_entry_point_prints_json_even_for_bad_args(self):
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(video.main([]), 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload['ok'], False)
        self.assertEqual(payload['reason'], 'bad_args')


if __name__ == '__main__':
    unittest.main()
