"""Extract evenly spaced still frames from a video for the model to inspect.

A video is often just "look at this": a screen recording, a clip with a question
in the caption. Models that accept images can read frames, so the bridges turn a
received video into JPEG frames covering the whole timeline and pass them the same
way a photo is passed. Models that do not accept images are still told the truth by
`media-prompts.json`; this module never decides whether the model can see.

ffmpeg and ffprobe do the work. They are optional: when either is missing or the
file cannot be decoded, the caller falls back to the path-only prompt instead of
failing the conversation. The limits live in `media-prompts.json` so both bridges
and this script agree on frame count, interval, width and the per-frame safety
timeout.

Sampling covers the full duration: short clips get one frame per `interval_seconds`
up to `max_frames`, and longer clips are spread across the entire duration at
`max_frames` evenly spaced positions. There is no overall wall-clock deadline that
stops extraction early; `frame_timeout_seconds` only guards a single ffmpeg call so
a hung process cannot block the turn forever. Short/moderate videos are decoded in
one ffmpeg pass (much faster than spawning ffmpeg per frame); if that pass fails or
times out, extraction falls back to per-frame seeking over the same positions.

Invoked as a script by the bridges (which may run under a different Python
interpreter):

    python3 shared/video.py <video> <output-dir>

prints one JSON object: {"ok": true, "frames": [...], "duration": ..., "width": ...,
"height": ...} or {"ok": false, "reason": "tools_missing|probe_failed|extract_failed|timeout"}.
"""
import json
import math
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from shared import media

DEFAULTS = {
    'max_frames': 60,
    'interval_seconds': 1.0,
    'max_width': 960,
    'frame_timeout_seconds': 30,
    'batch_max_seconds': 600,
}
SETTINGS = dict(DEFAULTS)
SETTINGS.update(media.PROMPTS.get('video_frames') or {})


class VideoError(Exception):
    pass


def _tool(name, env_name):
    override = os.environ.get(env_name)
    if override:
        return override
    return shutil.which(name)


def _positive(value, fallback):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return fallback
    return number if number > 0 else fallback


def _rotation(stream):
    for side in stream.get('side_data_list') or []:
        if isinstance(side, dict) and 'rotation' in side:
            try:
                return int(float(side['rotation']))
            except (TypeError, ValueError):
                pass
    tags = stream.get('tags') or {}
    try:
        return int(tags.get('rotate', 0))
    except (TypeError, ValueError):
        return 0


def probe(path, *, runner=None, ffprobe=None, timeout=5):
    """Return {'duration', 'width', 'height'} for the first real video stream.

    Returns None on any failure; the caller treats that as "cannot analyse".
    Rotation metadata is applied so a phone video reports upright dimensions.
    """
    runner = runner or subprocess.run
    ffprobe = ffprobe or _tool('ffprobe', 'PI_FFPROBE')
    if not ffprobe:
        return None
    cmd = [ffprobe, '-v', 'error', '-print_format', 'json',
           '-show_format', '-show_streams', str(path)]
    try:
        completed = runner(cmd, capture_output=True, text=True, timeout=timeout)
        if completed.returncode != 0:
            return None
        data = json.loads(completed.stdout or '{}')
    except Exception:
        return None
    streams = [s for s in (data.get('streams') or [])
               if isinstance(s, dict) and s.get('codec_type') == 'video'
               and not (s.get('disposition') or {}).get('attached_pic')]
    if not streams:
        return None
    stream = streams[0]
    duration = None
    for candidate in ((data.get('format') or {}).get('duration'), stream.get('duration')):
        try:
            value = float(candidate)
        except (TypeError, ValueError):
            continue
        if value > 0:
            duration = value
            break
    if duration is None:
        return None
    try:
        width = int(stream.get('width') or 0)
        height = int(stream.get('height') or 0)
    except (TypeError, ValueError):
        width = height = 0
    if width <= 0 or height <= 0:
        return None
    if abs(_rotation(stream)) % 180 == 90:
        width, height = height, width
    return {'duration': duration, 'width': width, 'height': height}


def _clean_frames(out):
    for stale in out.glob('frame-*.jpg'):
        try:
            stale.unlink()
        except OSError:
            pass


def _accept_frame(target, max_bytes):
    try:
        size = target.stat().st_size
    except OSError:
        return False
    if size <= 0 or size > max_bytes:
        try:
            target.unlink()
        except OSError:
            pass
        return False
    return True


def _batch_extract(ffmpeg, path, out, duration, count, scale, runner, timeout):
    """Decode the clip once and write `count` evenly spaced frames.

    Returns (files, timed_out, failed). `files` is None when the batch pass did not
    succeed and the caller should fall back to per-frame seeking.
    """
    pattern = out / 'frame-%02d.jpg'
    fps = count / duration
    vf = 'fps=%.6f,%s' % (fps, scale)
    cmd = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error',
           '-i', str(path), '-vf', vf, '-frames:v', str(count),
           '-q:v', '4', '-an', str(pattern)]
    try:
        completed = runner(cmd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        _clean_frames(out)
        return None, True, False
    except Exception:
        _clean_frames(out)
        return None, False, True
    if completed.returncode != 0:
        _clean_frames(out)
        return None, False, True
    files = sorted(out.glob('frame-*.jpg'))
    if not files:
        return None, False, True
    return files, False, False


def extract_frames(path, outdir, *, runner=None, ffmpeg=None, ffprobe=None,
                   now=time.monotonic, max_frames=None, max_width=None,
                   timeout=None, max_bytes=None, interval_seconds=None,
                   batch_max_seconds=None):
    """Extract evenly spaced JPEGs covering the whole video into `outdir`.

    Never raises for ordinary failures: the return value is always a dict with
    `ok`, `frames`, and either metadata or a short `reason` the bridges can log.
    `runner`, `ffmpeg`, `ffprobe` and the limits are injectable for tests.
    `timeout` is the per-ffmpeg-invocation safety limit, not a total deadline.
    """
    runner = runner or subprocess.run
    ffmpeg = ffmpeg or _tool('ffmpeg', 'PI_FFMPEG')
    ffprobe = ffprobe or _tool('ffprobe', 'PI_FFPROBE')
    if not ffmpeg or not ffprobe:
        return {'ok': False, 'frames': [], 'reason': 'tools_missing'}
    max_frames = int(_positive(max_frames if max_frames is not None else SETTINGS.get('max_frames'),
                               DEFAULTS['max_frames']))
    max_width = int(_positive(max_width if max_width is not None else SETTINGS.get('max_width'),
                              DEFAULTS['max_width']))
    interval = _positive(interval_seconds if interval_seconds is not None
                         else SETTINGS.get('interval_seconds'), DEFAULTS['interval_seconds'])
    timeout = _positive(timeout if timeout is not None else SETTINGS.get('frame_timeout_seconds'),
                        DEFAULTS['frame_timeout_seconds'])
    batch_max = _positive(batch_max_seconds if batch_max_seconds is not None
                          else SETTINGS.get('batch_max_seconds'), DEFAULTS['batch_max_seconds'])
    max_bytes = max_bytes or media.SOLVER_IMAGE_BYTES
    meta = probe(path, runner=runner, ffprobe=ffprobe)
    if not meta:
        return {'ok': False, 'frames': [], 'reason': 'probe_failed'}
    duration = meta['duration']
    out = Path(outdir)
    try:
        out.mkdir(parents=True, exist_ok=True)
    except OSError:
        return {'ok': False, 'frames': [], 'reason': 'outdir_failed'}
    count = min(max_frames, max(1, int(math.ceil(duration / interval))))
    # -vf scale with a quoted expression; the argument is passed directly (no shell),
    # so the quotes are parsed by ffmpeg's filtergraph parser, not by a shell.
    scale = "scale=w='min(iw,%d)':h=-2" % max_width
    frames = []
    timed_out = False
    if count > 1 and duration <= batch_max:
        batch_timeout = max(timeout, duration * 0.5 + 10.0)
        files, batch_timed_out, batch_failed = _batch_extract(
            ffmpeg, path, out, duration, count, scale, runner, batch_timeout)
        if files:
            accepted = [str(target) for target in files
                        if _accept_frame(target, max_bytes)]
            if len(accepted) == count:
                return {
                    'ok': True,
                    'frames': accepted,
                    'duration': round(duration, 3),
                    'width': meta['width'],
                    'height': meta['height'],
                    'partial': False,
                }
        elif batch_timed_out:
            timed_out = True
        # The batch pass failed, timed out or was cut short. Seeking per frame
        # covers the same positions again, so the whole timeline is still sampled.
        _clean_frames(out)
        frames = []
    # Selective path: one seek per frame across the whole duration. Each call has
    # its own safety timeout; a failed frame is skipped, not a reason to abandon
    # the rest of the video.
    timed_out = False
    for index in range(count):
        stamp = duration * (index + 0.5) / count
        stamp = max(0.0, min(stamp, max(0.0, duration - 0.05)))
        target = out / ('frame-%02d.jpg' % (index + 1))
        cmd = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error',
               '-ss', '%.3f' % stamp, '-i', str(path),
               '-frames:v', '1', '-vf', scale, '-q:v', '4', '-an', str(target)]
        try:
            completed = runner(cmd, capture_output=True, text=True, timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            continue
        except Exception:
            continue
        if completed.returncode != 0:
            continue
        if _accept_frame(target, max_bytes):
            frames.append(str(target))
    if not frames:
        return {'ok': False, 'frames': [], 'reason': 'timeout' if timed_out else 'extract_failed'}
    return {
        'ok': True,
        'frames': frames,
        'duration': round(duration, 3),
        'width': meta['width'],
        'height': meta['height'],
        'partial': timed_out or len(frames) < count,
    }


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 2:
        print(json.dumps({'ok': False, 'frames': [], 'reason': 'bad_args'}))
        return 0
    try:
        result = extract_frames(args[0], args[1])
    except Exception:
        result = {'ok': False, 'frames': [], 'reason': 'error'}
    print(json.dumps(result))
    return 0


if __name__ == '__main__':
    sys.exit(main())
