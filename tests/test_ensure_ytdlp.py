"""scripts/ensure-ytdlp.sh provisions the optional video downloader without bundling it.

The script runs during install/upgrade on whatever host is being deployed. These
tests drive it with a fake PATH so they can check the branches that matter:
already installed (do nothing) and missing (use the system package manager), plus
the refusal to elevate or echo misleading success when installation fails.
"""
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'ensure-ytdlp.sh'


class EnsureYtDlp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.bin = self.dir / 'bin'
        self.bin.mkdir()
        self.log = self.dir / 'calls.log'
        self.stub('id', '#!/bin/sh\nprintf "0\\n"\n')

    def stub(self, name, body):
        path = self.bin / name
        path.write_text(body, encoding='utf-8')
        path.chmod(0o755)
        return path

    def tool(self, directory=None, name='yt-dlp'):
        path = (directory or self.bin) / name
        path.write_text('#!/bin/sh\nexit 0\n', encoding='utf-8')
        path.chmod(0o755)
        return path

    def run_script(self, *args, env=None):
        full_env = {
            'PATH': str(self.bin),
            'HOME': str(self.dir),
            'CALL_LOG': str(self.log),
            'BIN_DIR': str(self.bin),
        }
        full_env.update(env or {})
        return subprocess.run(['/bin/sh', str(SCRIPT), *args], env=full_env,
                              capture_output=True, text=True, timeout=15)

    def calls(self):
        return self.log.read_text(encoding='utf-8') if self.log.exists() else ''

    def test_existing_tool_is_left_alone(self):
        self.tool()
        self.stub('apt-get', '#!/bin/sh\nexit 1\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(self.bin / 'yt-dlp'), result.stdout)
        self.assertEqual(self.calls(), '', 'package manager must not run when yt-dlp exists')

    def test_env_override_counts_as_available(self):
        tools = self.dir / 'custom'
        tools.mkdir()
        ytdlp = self.tool(tools)
        result = self.run_script(env={'PI_YTDLP': str(ytdlp)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(str(ytdlp), result.stdout)

    def test_missing_tool_is_installed_through_apt_get(self):
        self.stub('apt-get', '''#!/bin/sh
printf '%s\\n' "$*" >> "$CALL_LOG"
case "$*" in
  *install*)
    printf '#!/bin/sh\\nexit 0\\n' > "$BIN_DIR/yt-dlp"
    /bin/chmod +x "$BIN_DIR/yt-dlp"
    ;;
esac
exit 0
''')
        result = self.run_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('install -y -qq yt-dlp', self.calls())
        self.assertIn(str(self.bin / 'yt-dlp'), result.stdout)

    def test_install_failure_is_reported_not_masked(self):
        self.stub('apt-get', '#!/bin/sh\ncase "$*" in *install*) exit 1;; esac\nexit 0\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn('安装 yt-dlp 失败', result.stderr)

    def test_non_root_does_not_silently_escalate(self):
        self.stub('id', '#!/bin/sh\nprintf "1000\\n"\n')
        self.stub('apt-get', '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALL_LOG"\nexit 0\n')
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn('root', result.stderr)
        self.assertEqual(self.calls(), '')

    def test_missing_package_manager_gives_manual_instruction(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 1)
        self.assertIn('PI_YTDLP', result.stderr)

    def test_check_mode_reports_missing_without_installing(self):
        self.stub('apt-get', '#!/bin/sh\nprintf "%s\\n" "$*" >> "$CALL_LOG"\nexit 0\n')
        result = self.run_script('--check')
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.calls(), '')


if __name__ == '__main__':
    unittest.main()
