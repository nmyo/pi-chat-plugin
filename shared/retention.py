"""Retention for the two directories that only ever grow.

Both hold leftovers rather than history anyone reads back:

- `uploads/` keeps downloaded attachments. They exist so the model can read a file
  during one conversation, and nothing removed them: a bridge that has run for a
  year holds every file it ever received, each up to 5 GB.
- A Pi session's `.trash/` holds sessions the user deleted. Pi moves the file there
  so deletion stays reversible, but nothing ever empties it.

Conversation `.jsonl` files are deliberately *not* swept. They are the user's
history; deleting them on a timer would be indistinguishable from losing data.
Deleting a session stays a terminal job: chat has no command for it.

Age, not size, is the policy: a size cap deletes whatever is largest, which is
usually the newest work. Age keeps "anything from this month" intact regardless of
how big it is.
"""
import os
import time
from dataclasses import dataclass, field
from pathlib import Path

DEFAULT_DAYS = 30

# Directory names, matched at any depth: both layouts put these under the state
# directory, and Pi writes its deleted sessions to a dot-named `.trash`.
SWEPT_DIRS = ('uploads', 'trash', '.trash')


def exclusion_patterns():
    """Globs that keep disposable content out of a backup.

    Derived from `SWEPT_DIRS` rather than restated: the backup used to name whole
    session directories, which swept `.trash/` into every snapshot -- the same
    directory retention deletes -- and nothing could notice the two lists
    disagreed. One declaration, two consumers.

    A single `*/<name>` is enough. GNU tar drops the directory and everything under
    it; `*/<name>/*` would leave an empty directory in the archive instead.
    """
    patterns = [f'*/{name}' for name in SWEPT_DIRS]
    custom = os.environ.get('PI_BRIDGE_UPLOADS_DIR')
    if custom:
        from glob import escape
        if not Path(custom).is_absolute() or any(c in custom for c in '\r\n\\') or '..' in Path(custom).parts or not Path(custom).name:
            raise ValueError('上传目录必须使用规范绝对路径')
        patterns.append(escape(str(Path(custom)).lstrip('/')))
    return patterns


def retention_days(environ=None):
    """The retention window, from `PI_RETENTION_DAYS` when it is usable.

    A bad value falls back to the default instead of raising: this runs from a
    timer, and a typo in an environment file must not turn into a silent no-op or a
    zero-day sweep that deletes everything.
    """
    environ = os.environ if environ is None else environ
    raw = (environ.get('PI_RETENTION_DAYS') or '').strip()
    try:
        days = int(raw)
    except ValueError:
        return DEFAULT_DAYS
    return days if days > 0 else DEFAULT_DAYS


@dataclass
class Result:
    removed: int = 0
    freed: int = 0
    paths: list = field(default_factory=list)


def _swept_roots(root):
    """Every directory whose files are swept.

    Matched by name rather than by absolute path so an overridden state directory,
    and a session directory nested anywhere below it, are both covered.

    `trash` is swept directly. `uploads` is swept one level down: the bridge writes
    flat into its platform directory (`uploads/telegram`, `uploads/qq`), so those
    are the containers. Deeper nesting is left alone deliberately -- the bridge
    never creates it, and recursively deleting a directory someone dropped there
    would be a surprise.
    """
    for dirpath, dirnames, _ in os.walk(root):
        for name in list(dirnames):
            path = Path(dirpath) / name
            if path.is_symlink():
                dirnames.remove(name)
                continue
            if name in ('trash', '.trash'):
                yield path
                dirnames.remove(name)
            elif name == 'uploads':
                dirnames.remove(name)
                try:
                    for child in path.iterdir():
                        if child.is_dir() and not child.is_symlink():
                            yield child
                except OSError:
                    continue


def sweep(root, *, days=None, now=None, uploads=None):
    """Remove files older than `days` from the swept directories.

    Only regular files are removed. An empty directory is left in place: the bridge
    recreates `uploads/` on the next attachment, and removing it would make every
    sweep look like it did something.

    A file that disappears mid-sweep is skipped rather than aborting the run --
    another process may be removing the same leftovers.
    """
    days = retention_days() if days is None else days
    cutoff = (time.time() if now is None else now) - days * 86400
    result = Result()
    root = Path(root)
    import stat as filemode
    directories = set(_swept_roots(root)) if root.is_dir() and not root.is_symlink() else set()
    if uploads is not None:
        directories.update(Path(uploads) / platform for platform in ('telegram', 'qq'))
    for directory in directories:
        # Pin every component, including custom mount points, before unlinking by name.
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open('/', flags)
        try:
            for part in directory.absolute().parts[1:]:
                if part == '..':
                    raise ValueError('清理目录不能包含上级路径')
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            for name in os.listdir(fd):
                try:
                    stat = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    if not filemode.S_ISREG(stat.st_mode) or stat.st_mtime >= cutoff:
                        continue
                    os.unlink(name, dir_fd=fd)
                except OSError:
                    continue
                result.removed += 1
                result.freed += stat.st_size
                result.paths.append(str(directory / name))
        except OSError:
            continue
        finally:
            os.close(fd)
    return result


def main(argv=None):
    """Run the sweep against the configured state directory.

    Reports what was removed so an unattended run leaves evidence; "the disk
    stopped filling up" is not something anyone can check later.
    """
    import sys

    argv = sys.argv[1:] if argv is None else argv
    # The backup script asks for this instead of keeping its own exclude list.
    if '--exclude-patterns' in argv:
        print('\n'.join(exclusion_patterns()))
        return 0

    # Run directly (a systemd unit, not a module import), so the repo root -- not
    # shared/ -- has to be on the path for `lib.config` to resolve. Without this the
    # unit fails with ModuleNotFoundError and the sweep silently never runs.
    root = Path(__file__).resolve().parent.parent
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))
    from lib.config import config

    days = retention_days()
    result = sweep(config.state_dir, days=days, uploads=config.uploads_dir)
    if result.removed:
        print(f'removed {result.removed} file(s), {result.freed} bytes older than {days} days')
        for path in result.paths:
            print('  ' + path)
    else:
        print(f'nothing older than {days} days')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
