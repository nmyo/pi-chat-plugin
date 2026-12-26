"""Extract a few still frames from a video for the model to inspect.

A video is often just "look at this": a screen recording, a clip with a question
in the caption. Models that accept images can read frames, so the bridges turn a
received video into a handful of JPEG frames and pass them the same way a photo
is passed. Models that do not accept images are still told the truth by
`media-prompts.json`; this module never decides whether the model can see.

ffmpeg and ffprobe do the work. They are optional: when either is missing or the
file cannot be decoded, the caller falls back to the path-only prompt instead of
failing the conversation. The limits live in `media-prompts.json` so both bridges
and this script agree on frame count, width and timeout.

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

DEFAULTS = {'max_frames': 6, 'max_width': 960, 'timeout_seconds': 20}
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


def extract_frames(path, outdir, *, runner=None, ffmpeg=None, ffprobe=None,
                   now=time.monotonic, max_frames=None, max_width=None,
                   timeout=None, max_bytes=None):
    """Extract evenly spaced JPEGs into `outdir`.

    Never raises for ordinary failures: the return value is always a dict with
    `ok`, `frames`, and either metadata or a short `reason` the bridges can log.
    `runner`, `ffmpeg`, `ffprobe` and the limits are injectable for tests.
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
    timeout = _positive(timeout if timeout is not None else SETTINGS.get('timeout_seconds'),
                        DEFAULTS['timeout_seconds'])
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
    count = min(max_frames, max(1, int(math.ceil(duration / 2.0))))
    deadline = now() + timeout
    frames = []
    timed_out = False
    # -vf scale with a quoted expression; the argument is passed directly (no shell),
    # so the quotes are parsed by ffmpeg's filtergraph parser, not by a shell.
    scale = "scale=w='min(iw,%d)':h=-2" % max_width
    for index in range(count):
        remaining = deadline - now()
        if remaining <= 0:
            timed_out = True
            break
        stamp = duration * (index + 0.5) / count
        stamp = max(0.0, min(stamp, max(0.0, duration - 0.05)))
        target = out / ('frame-%02d.jpg' % (index + 1))
        cmd = [ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error',
               '-ss', '%.3f' % stamp, '-i', str(path),
               '-frames:v', '1', '-vf', scale, '-q:v', '4', '-an', str(target)]
        try:
            completed = runner(cmd, capture_output=True, text=True,
                               timeout=max(0.5, remaining))
        except subprocess.TimeoutExpired:
            timed_out = True
            break
        except Exception:
            continue
        if completed.returncode != 0:
            continue
        try:
            size = target.stat().st_size
        except OSError:
            continue
        if size <= 0 or size > max_bytes:
            try:
                target.unlink()
            except OSError:
                pass
            continue
        frames.append(str(target))
    if not frames:
        return {'ok': False, 'frames': [], 'reason': 'timeout' if timed_out else 'extract_failed'}
    return {
        'ok': True,
        'frames': frames,
        'duration': round(duration, 3),
        'width': meta['width'],
        'height': meta['height'],
        'partial': timed_out,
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
