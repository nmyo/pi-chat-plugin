"""Validate platform credential paths without reading their contents."""
import os
import stat
from pathlib import Path
from lib.config import config


def validate_credential_path(file):
    root = config.agent_dir.resolve(strict=True)
    directory = root / 'chat-bridge' / 'credentials'
    for part in (directory.parent, directory):
        st = part.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise ValueError('凭据目录不安全，请在 Pi 本机终端重新设置')
    target = Path(os.path.abspath(file))
    if target.parent != directory:
        raise ValueError('凭据不在统一目录，请在 Pi 本机终端重新设置')
    st = target.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise ValueError('凭据文件不安全，请在 Pi 本机终端重新设置')
    return target
