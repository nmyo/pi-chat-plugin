"""Persist Telegram owner-approved grants."""
import fcntl
import json
import os
from pathlib import Path
import stat
import tempfile


def grant(path, platform, owner, account):
    if os.environ.get('PI_BRIDGE_CONFIG'):
        raise ValueError('inline configuration is read-only')
    path = Path(path)
    # Lock the directory: atomic replacement changes the inode of platforms.json.
    directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        settings = json.loads(path.read_text(encoding='utf-8'))
        section = settings[platform]
        if platform == 'telegram':
            valid = lambda v: type(v) is int and 0 < v <= 2**53 - 1
            current = section.get('user_id')
        else:
            raise ValueError('unsupported platform')
        if section.get('credentials_file'):
            creds = json.loads(Path(section['credentials_file']).read_text(encoding='utf-8'))
            current = creds['userId']
        if not valid(current) or current != owner or not valid(account) or account == owner:
            raise ValueError('invalid account or owner changed')
        ids = section.setdefault('user_ids', [])
        if not isinstance(ids, list) or not all(map(valid, ids)):
            raise ValueError('invalid user_ids')
        if account in ids:
            return
        ids.append(account)
        with tempfile.NamedTemporaryFile(dir=path.parent, mode='w', encoding='utf-8', delete=False) as out:
            tmp = Path(out.name)
            try:
                json.dump(settings, out, ensure_ascii=False, indent=2)
                out.write('\n')
                out.flush()
                os.fchmod(out.fileno(), stat.S_IMODE(path.stat().st_mode))
                os.replace(tmp, path)
            finally:
                tmp.unlink(missing_ok=True)
    finally:
        os.close(directory)
