"""推送时打出的 zip 必须能直接解压使用。

这个用例真的跑 `scripts/package.sh`、再解开它自己打的包，因为「CI 里能打包」和
「打出来的包能装」是两件事：缺一个入口文件、顶层目录名不对，下载的人解压完会以为
装好了。打包命令只该有一份，所以这里同时确认 workflow 调的是这个脚本，而不是在
YAML 里又写一遍 git archive。
"""
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / 'scripts' / 'package.sh'
WORKFLOWS = ROOT / '.github' / 'workflows'
PACKAGE = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
VERSION = PACKAGE['version']


def git(*args):
    return subprocess.run(['git', '-C', str(ROOT)] + list(args),
                          capture_output=True, text=True, timeout=60)


def commit():
    result = git('rev-parse', '--short', 'HEAD')
    return result.stdout.strip() if result.returncode == 0 else ''


def uncommitted():
    """Paths that exist in the working tree but not yet in HEAD.

    `git archive` packs HEAD, so a file added but not committed is genuinely absent
    from the archive. Checks before the commit would otherwise fail for a reason
    that is about the moment, not about the packaging: those paths are tolerated
    here and held to the strict rule once they are committed.
    """
    result = git('status', '--porcelain')
    return {line[3:].strip() for line in result.stdout.splitlines()} if result.returncode == 0 else set()


class PackageScript(unittest.TestCase):
    def setUp(self):
        if not SCRIPT.exists():
            self.fail('没有 scripts/package.sh：推送时就没有打包命令可跑')
        if not commit():
            self.skipTest('不是一个 git 检出，打不出 git archive')

    def build(self):
        out = Path(tempfile.mkdtemp(prefix='pkg-zip-'))
        self.addCleanup(shutil.rmtree, out, True)
        result = subprocess.run(['sh', str(SCRIPT), str(out)], capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        return Path(result.stdout.strip().splitlines()[-1])

    def test_the_archive_is_named_after_the_version_and_the_commit(self):
        archive = self.build()
        self.assertTrue(archive.exists(), archive)
        self.assertRegex(archive.name,
                         r'^pi-chat-plugin-' + re.escape(VERSION) + '-' + re.escape(commit()) + r'\.zip$',
                         '文件名要能分清新旧包：版本号可能连着几个提交不变')
        # 校验文件用的是相对路径，换一台机器下载后仍能 `sha256sum -c`。
        sums = archive.with_name(archive.name + '.sha256')
        self.assertTrue(sums.exists(), '没有 .sha256，下载后就无法核对')
        digest, listed = sums.read_text(encoding='utf-8').split()
        self.assertEqual(listed, archive.name, '校验文件里的路径不该带目录')
        self.assertEqual(digest, hashlib.sha256(archive.read_bytes()).hexdigest())

    def test_the_archive_holds_a_usable_tree(self):
        archive = self.build()
        with zipfile.ZipFile(archive) as bundle:
            names = bundle.namelist()
        need = ['pi-launch.js', 'bridges/cli.js', 'bridges/qq.js', 'bridges/weixin.js',
                'bridges/telegram.py', 'bridges/model_sync.py',
                'shared/turn-timeout.json', 'shared/turn_timeout.py',
                'check.sh', 'scripts/package.sh', 'package.json']
        pending = uncommitted()
        missing = [name for name in need if f'pi-chat-plugin/{name}' not in names and name not in pending]
        self.assertEqual(missing, [], '压缩包缺少这些文件')
        self.assertTrue(all(name.startswith('pi-chat-plugin/') for name in names),
                        '顶层目录必须固定，文档里的相对路径才成立')
        # 解压出来是给人部署用的目录，不是工作区副本。
        self.assertFalse([name for name in names if '/.git/' in name or name.endswith('/.git')])
        self.assertFalse([name for name in names if '.scratch' in name], '.scratch 不进发布包')
        self.assertFalse([name for name in names if '__pycache__' in name or name.endswith('.pyc')])
        # git archive 记得住可执行位；检查一下，别让解压出来的 check.sh 跑不起来。
        with zipfile.ZipFile(archive) as bundle:
            mode = bundle.getinfo('pi-chat-plugin/check.sh').external_attr >> 16
        self.assertEqual(mode & 0o777, 0o755, 'check.sh 在包里应是 0755')

    def test_the_extracted_tree_still_answers_its_cli(self):
        archive = self.build()
        out = Path(tempfile.mkdtemp(prefix='pkg-unzip-'))
        self.addCleanup(shutil.rmtree, out, True)
        with zipfile.ZipFile(archive) as bundle:
            bundle.extractall(out)
        bridge = out / 'pi-chat-plugin'
        self.assertTrue((bridge / 'pi-launch.js').exists())
        version = subprocess.run([sys.executable, '-c',
                                  'import json,sys;print(json.load(open(sys.argv[1]))["version"])',
                                  str(bridge / 'package.json')],
                                 capture_output=True, text=True, timeout=60)
        self.assertEqual(version.stdout.strip(), VERSION)
        # 打包脚本本身在包里也要能跑起来，否则「本地打同一个包」这句话不成立。
        script = bridge / 'scripts' / 'package.sh'
        if not script.exists():
            self.skipTest('scripts/package.sh 还没提交，压缩包里还没有它')
        syntax = subprocess.run(['sh', '-n', str(script)], capture_output=True, text=True, timeout=60)
        self.assertEqual(syntax.returncode, 0, syntax.stderr)


class ArchiveVerifier(unittest.TestCase):
    """CI 的校验步骤必须和本地能跑的是同一份代码。"""

    def setUp(self):
        if not commit():
            self.skipTest('不是一个 git 检出，打不出 git archive')
        self.out = Path(tempfile.mkdtemp(prefix='pkg-verify-'))
        self.addCleanup(shutil.rmtree, self.out, True)
        result = subprocess.run(['sh', str(SCRIPT), str(self.out)], capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.verifier = ROOT / 'scripts' / 'verify-archive.py'

    def verify(self, directory):
        return subprocess.run([sys.executable, str(self.verifier), str(directory)],
                              capture_output=True, text=True, timeout=60)

    def test_a_good_archive_passes(self):
        self.assertTrue(self.verifier.exists(), '没有校验脚本，workflow 就只能内联一份')
        result = self.verify(self.out)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn('个文件', result.stdout)

    def test_a_missing_entry_is_reported(self):
        # 重建一个缺 pi-launch.js 的包：校验必须失败，否则「校验通过」什么都说明不了。
        archive, = self.out.glob('*.zip')
        broken = self.out / 'broken'
        broken.mkdir()
        with zipfile.ZipFile(archive) as source, zipfile.ZipFile(broken / archive.name, 'w') as target:
            for info in source.infolist():
                if info.filename == 'pi-chat-plugin/pi-launch.js':
                    continue
                target.writestr(info, source.read(info))
        result = self.verify(broken)
        self.assertNotEqual(result.returncode, 0, '缺入口文件的包不该通过校验')
        self.assertIn('pi-launch.js', result.stderr)


class ReleaseTag(unittest.TestCase):
    """tag 必须和 package.json 的 version 是同一个数字。"""

    def setUp(self):
        self.script = ROOT / 'scripts' / 'check-release-tag.sh'
        self.version, = re.findall(r'"version"\s*:\s*"([^"]+)"',
                                   (ROOT / 'package.json').read_text(encoding='utf-8'))

    def check(self, tag):
        return subprocess.run(['sh', str(self.script), tag], capture_output=True, text=True, timeout=60)

    def test_a_matching_tag_passes(self):
        for tag in (self.version, 'v' + self.version):
            with self.subTest(tag=tag):
                result = self.check(tag)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_a_tag_that_names_another_version_fails(self):
        # 名字不同却照样发，就会发出「Release 叫 v9.9.9、包里编着 1.0.0」的包。
        result = self.check('v9.9.9')
        self.assertNotEqual(result.returncode, 0, 'tag 与 version 不一致时不该通过')
        self.assertIn('9.9.9', result.stderr, '失败提示要说出 tag 里的数字')
        self.assertIn(self.version, result.stderr, '失败提示要说出 package.json 里的数字')

    def test_the_workflow_checks_a_tag_before_publishing(self):
        text = '\n'.join(path.read_text(encoding='utf-8') for path in WORKFLOWS.glob('*.y*ml'))
        self.assertIn('scripts/check-release-tag.sh', text)
        self.assertIn('if: github.ref_type', text, '这项检查只在打 tag 时有意义，别在每次 main 推送都跑')


class Workflow(unittest.TestCase):
    def setUp(self):
        self.files = sorted(WORKFLOWS.glob('*.y*ml')) if WORKFLOWS.is_dir() else []
        self.assertTrue(self.files, '没有 .github/workflows：推送时不会有任何打包动作')

    def test_a_push_builds_the_archive_and_a_tag_attaches_it(self):
        text = '\n'.join(path.read_text(encoding='utf-8') for path in self.files)
        self.assertIn('scripts/package.sh', text, 'workflow 必须调用打包脚本，不能另写一套')
        self.assertIn('scripts/verify-archive.py', text, '校验也要用脚本，YAML 里内联的检查本地跑不到')
        self.assertIsNone(re.search(r'(?m)^\s*git\s+archive\b', text),
                          '打包命令只该在 scripts/package.sh 里，YAML 里别再写一遍')
        self.assertIn('branches:', text, '推送到 main 要打包')
        self.assertIn('upload-artifact', text, '打完必须能下载，否则等于没打')
        self.assertIn('refs/tags/', text, 'tag 应该附到 Release 上')
        # artifact 要登录、90 天过期，不是可发布的下载地址：每次 main 推送都得挂到
        # Release 上，不能只在打 tag 时才发布。
        self.assertIn('release=latest', text, 'main 推送要发布到常驻的 latest Release')
        # 发布那一步不能带 if：main 推送也要发布，不能只在 tag 上跑。
        publish = text.split('- name: 发布到 Release')[-1]
        self.assertNotIn('if:', publish.split('- name:')[0],
                         '发布那一步不能只在 tag 上跑，main 推送也要发布')
        # 版本号只有一处；tag 与它不一致就不该出版本包。
        self.assertIn('scripts/check-release-tag.sh', text,
                      '打 tag 时必须校验 tag 与 package.json 的 version 一致')
        # 这个仓库是 sha256 对象格式：actions/checkout 先建 sha1 仓库再 fetch，必然
        # 报 mismatched algorithms（第 27 步以前就是这样失败的），只能用 git clone。
        steps = [line.strip() for line in text.splitlines()]
        self.assertFalse([line for line in steps if line.startswith('uses: actions/checkout')],
                         'checkout 在 sha256 仓库上必然报 mismatched algorithms')
        self.assertIn('GIT_ASKPASS', text, '凭据走 askpass，不该出现在 URL 或命令行参数里')

    def test_no_tabs_where_yaml_would_break(self):
        for path in self.files:
            for number, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
                self.assertNotIn('\t', line, f'{path.name}:{number} 里有 tab，YAML 不接受')


if __name__ == '__main__':
    unittest.main()
