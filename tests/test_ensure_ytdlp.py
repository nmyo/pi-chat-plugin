"""scripts/ensure-ytdlp.sh installs yt-dlp into the shared /usr/local/bin directory.

The script runs during install/upgrade. These tests drive it with a fake PATH
and a temporary shared bin directory so they can check: existing installs are
used without network, GitHub download is attempted first, gh-proxy is only used
when GitHub fails, failed downloads are not masked, and ~/.bashrc is untouched.
"""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'ensure-ytdlp.sh'
DIRECT = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp'
PROXY = 'https://gh-proxy.org/' + DIRECT


class EnsureYtDlp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.bin = self.dir / 'bin'
        self.bin.mkdir()
        self.system_bin = self.dir / 'system-bin'
        self.log = self.dir / 'calls.log'
        # Keep the test PATH isolated from any host yt-dlp while still providing
        # the coreutils the script needs to install a downloaded file.
        for name in ('mkdir', 'chmod', 'mv', 'rm'):
            found = shutil.which(name)
            if found:
                (self.bin / name).symlink_to(found)

    def stub(self, name, body):
        path = self.bin / name
        path.write_text(body, encoding='utf-8')
        path.chmod(0o755)
        return path

    def tool(self, directory=None, name='yt-dlp'):
        path = (directory or self.bin) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
        path.chmod(0o755)
        return path

    def run_script(self, *args, env=None):
        full_env = {
            'PATH': str(self.bin),
            'HOME': str(self.dir),
            'CALL_LOG': str(self.log),
            'PI_YTDLP_SYSTEM_BIN': str(self.system_bin),
        }
        full_env.update(env or {})
        return subprocess.run(['/bin/sh', str(SCRIPT), *args], env=full_env,
                              capture_output=True, text=True, timeout=15)

    def calls(self):
        return self.log.read_text(encoding='utf-8') if self.log.exists() else ''

    def fake_curl(self, mode):
        # mode: ok (both URLs work), direct-fails (only proxy works), all-fail
        self.stub('curl', f'''#!/bin/sh
printf '%s\\n' "$*" >> "$CALL_LOG"
url=''
for arg in "$@"; do
  case "$arg" in
    http*) url=$arg ;;
  esac
done
case "{mode}" in
  all-fail) exit 22 ;;
  direct-fails)
    case "$url" in https://gh-proxy.org/*) ;; *) exit 22 ;; esac
    ;;
esac
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    out=$2; shift 2; continue
  fi
  shift
done
printf '#!/bin/sh\\nexit 0\\n' > "$out"
exit 0
''')

    def test_existing_tool_is_left_alone(self):
        self.tool()
        self.stub('curl', '#!/bin/sh\nprintf "curl\\n" >> "$CALL_LOG"\nexit 1\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(self.bin / 'yt-dlp'), result.stdout)
        self.assertEqual(self.calls(), '', 'network must not run when yt-dlp exists')

    def test_existing_system_install_is_preferred(self):
        ytdlp = self.tool(self.system_bin)
        self.tool(self.dir / '.local' / 'bin')
        self.stub('curl', '#!/bin/sh\nprintf "curl\\n" >> "$CALL_LOG"\nexit 1\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(ytdlp), result.stdout)
        self.assertEqual(self.calls(), '')

    def test_existing_local_install_is_used(self):
        ytdlp = self.tool(self.dir / '.local' / 'bin')
        self.stub('curl', '#!/bin/sh\nprintf "curl\\n" >> "$CALL_LOG"\nexit 1\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(ytdlp), result.stdout)
        self.assertEqual(self.calls(), '')

    def test_env_override_counts_as_available(self):
        ytdlp = self.tool(self.dir / 'custom')
        result = self.run_script(env={'PI_YTDLP': str(ytdlp)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(ytdlp), result.stdout)

    def test_missing_tool_downloads_from_github_directly(self):
        bashrc = self.dir / '.bashrc'
        bashrc.write_text('# existing\n', encoding='utf-8')
        self.fake_curl('ok')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        target = self.system_bin / 'yt-dlp'
        self.assertTrue(target.is_file())
        self.assertTrue(target.stat().st_mode & 0o111)
        calls = self.calls()
        self.assertIn(DIRECT, calls)
        self.assertNotIn('gh-proxy.org', calls)
        self.assertIn(str(target), result.stdout)
        self.assertEqual(bashrc.read_text(encoding='utf-8'), '# existing\n')

    def test_github_failure_falls_back_to_gh_proxy(self):
        self.fake_curl('direct-fails')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.calls()
        self.assertIn(DIRECT, calls)
        self.assertIn(PROXY, calls)
        self.assertTrue((self.system_bin / 'yt-dlp').is_file())

    def test_both_download_failures_are_reported_not_masked(self):
        self.fake_curl('all-fail')
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn('下载 yt-dlp 失败', result.stderr)
        target = self.system_bin / 'yt-dlp'
        self.assertFalse(target.exists())
        self.assertEqual(list(self.system_bin.glob('yt-dlp.tmp.*')), [])

    def test_check_mode_reports_missing_without_downloading(self):
        self.stub('curl', '#!/bin/sh\nprintf "curl\\n" >> "$CALL_LOG"\nexit 0\n')
        result = self.run_script('--check')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), '')

    def test_missing_curl_gives_instruction(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn('curl', result.stderr)


if __name__ == '__main__':
    unittest.main()
