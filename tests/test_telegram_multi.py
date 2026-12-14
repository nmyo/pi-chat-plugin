"""Several people on one bot: their conversations must not meet.

The bridge was written for exactly one account. Every piece of state was a module
global -- the busy flag, the pending downloads, the approval prompts, the Pi child --
which was the same thing as "the user". A whitelist makes that wrong in ways that are
invisible from the source: one guest's long turn refused the owner's next message, a
file offered in one chat could be confirmed from the other, and an approval prompt
sent to a guest could be accepted by anyone who got the button.

These tests run the real bridge against the stubbed Telegram API (the harness lives in
test_telegram_gateway.py) with `telegram.user_ids` set, so the assertions are about
what each chat received, not about which dictionary a value was stored in.
"""
import json
import logging
import os
import re
import shutil
import stat
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_telegram_gateway import (
    APPROVAL, APPROVAL_TITLE, BUSY_TEXT, MEDIA_PROMPTS, REPLIES,
    STARTUP_TEXT, FakeProcess, Gateway,
)

ROOT = Path(__file__).resolve().parent.parent
TELEGRAM = (ROOT / 'bridges' / 'telegram.py').read_text(encoding='utf-8')
LAUNCH = (ROOT / 'pi-launch.js').read_text(encoding='utf-8')
OWNER = 42
GUEST = 7


class RecordingProcess(FakeProcess):
    """The stub child, plus the environment it was started with.

    Which chat a child belongs to crosses a process boundary as an env var, so a
    mistyped name would silently give every account the same session directory.
    """

    envs = []

    def __init__(self, *args, **kwargs):
        RecordingProcess.envs.append(dict(kwargs.get('env') or {}))
        super().__init__(*args, **kwargs)


class MultiGateway(Gateway):
    """The gateway harness, configured for several accounts and per-chat sends."""

    def __init__(self, case, guests=(GUEST,)):
        super().__init__(case)
        self.config['telegram']['user_ids'] = list(guests)

    def message(self, update_id, text=None, chat_id=OWNER, **fields):
        message = {'chat': {'type': 'private', 'id': chat_id}, 'from': {'id': chat_id}}
        if text is not None:
            message['text'] = text
        message.update(fields)
        self.updates.put({'update_id': update_id, 'message': message})

    def callback(self, update_id, data, chat_id=OWNER):
        self.updates.put({'update_id': update_id, 'callback_query': {
            'id': 'cb%d' % update_id, 'data': data,
            'from': {'id': chat_id},
            'message': {'message_id': 501, 'chat': {'id': chat_id},
                        'text': APPROVAL['label']},
        }})

    def sent_to(self, chat_id):
        return [body['text'] for body in self.body_of('sendMessage')
                if body.get('chat_id') == chat_id]

    def wait_body(self, predicate, timeout=10):
        deadline = time.time() + timeout
        while time.time() < deadline:
            for body in self.body_of('sendMessage'):
                if predicate(body):
                    return body
            time.sleep(0.02)
        self.case.fail('no message matched; sent: %r' % (self.body_of('sendMessage'),))

    def start(self):
        super().start()
        # Take over the child factory so the launch environment is visible. Applied
        # after the harness's own patch, which is the reason it wins.
        self._recorder = patch('subprocess.Popen', RecordingProcess)
        self._recorder.start()
        self._patches.append(self._recorder)


class AccountsAreIsolated(unittest.TestCase):
    def test_a_busy_chat_does_not_refuse_another_chats_message(self):
        """One busy flag meant the second account was told "上一个任务还没结束"."""
        gateway = MultiGateway(self)
        with gateway:
            FakeProcess.hold = True
            gateway.message(1, 'long task', chat_id=OWNER)
            owner_child = gateway.process()
            gateway.wait_prompt()

            gateway.message(2, 'hello from the guest', chat_id=GUEST)
            deadline = time.time() + 5
            while time.time() < deadline and len(FakeProcess.instances) < 2:
                time.sleep(0.02)
            guest_child = FakeProcess.instances[-1]
            deadline = time.time() + 5
            while time.time() < deadline and not guest_child.prompts:
                time.sleep(0.02)

            self.assertEqual(guest_child.prompts, ['hello from the guest'])
            self.assertIsNot(guest_child, owner_child, 'the guest needs its own child')
            self.assertNotIn(BUSY_TEXT, gateway.sent,
                             'the guest was refused because someone else was busy')

    def test_each_chat_gets_its_own_launch_environment(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, 'hi', chat_id=GUEST)
            gateway.wait_prompt()
            envs = [env for env in RecordingProcess.envs if env.get('PI_CHAT_USER')]
            self.assertTrue(envs, 'no child was told which chat it answers')
            self.assertIn(str(GUEST), [env['PI_CHAT_USER'] for env in envs])

    def test_the_session_directory_is_split_only_when_several_accounts_are_allowed(self):
        """Both ends of the env var, because a rename on one side is silent."""
        self.assertIn('PI_CHAT_USER', TELEGRAM)
        self.assertIn('PI_CHAT_USER', LAUNCH)
        self.assertIn('path.join(baseSession, chatUser)', LAUNCH)

    def test_an_account_outside_the_whitelist_is_ignored(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, 'hi', chat_id=9)
            time.sleep(0.5)
            self.assertEqual(FakeProcess.instances, [], 'a stranger started a child')
            self.assertEqual([body.get('chat_id') for body in gateway.body_of('sendMessage')],
                             [OWNER], 'the stranger got a reply')


class OwnerKeepsTheServiceCommands(unittest.TestCase):
    def test_a_guest_cannot_restart_the_service(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, '/restart', chat_id=GUEST)
            gateway.wait_text(REPLIES['owner_only'])
            self.assertEqual(gateway.runs, [], 'a guest restarted the service')
            # The refusal must not end the poller, or the guest's account is dead.
            gateway.message(2, 'still here', chat_id=GUEST)
            self.assertIn('still here', gateway.wait_prompt())

    def test_a_guest_cannot_update_the_installation(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, '/update', chat_id=GUEST)
            gateway.wait_text(REPLIES['owner_only'])
            self.assertEqual(gateway.runs, [], 'a guest updated the installation')
            self.assertNotIn(REPLIES['updating'], gateway.sent)


class ApprovalsStayInTheirChat(unittest.TestCase):
    def test_a_prompt_goes_to_the_chat_that_caused_it_and_only_works_there(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                               'title': APPROVAL_TITLE, 'id': 'ui1',
                               'message': 'test operation'})
            gateway.message(1, 'do it', chat_id=GUEST)
            child = gateway.process()
            prompt = gateway.wait_body(
                lambda body: 'reply_markup' in body and body['chat_id'] == GUEST)
            self.assertEqual(prompt['chat_id'], GUEST)
            self.assertEqual(gateway.sent_to(OWNER), [STARTUP_TEXT],
                             'the approval prompt reached the owner instead')
            code = prompt['reply_markup']['inline_keyboard'][0][0]['callback_data'].split(':', 1)[1]

            # The owner clicking a forwarded button must not decide the guest's turn.
            gateway.callback(2, 'approve:' + code, chat_id=OWNER)
            time.sleep(0.4)
            self.assertEqual(child.responses, [], 'a button from another chat approved the turn')

            gateway.callback(3, 'approve:' + code, chat_id=GUEST)
            deadline = time.time() + 5
            while time.time() < deadline and not child.responses:
                time.sleep(0.02)
            self.assertTrue(child.responses, 'the guest could not approve their own turn')
            # The confirmation is the callback toast, not a new message.
            toasts = [body['text'] for body in gateway.body_of('answerCallbackQuery')]
            self.assertIn(REPLIES['approval_given'], toasts)


class PendingDownloadsBelongToOneChat(unittest.TestCase):
    def test_an_offer_made_in_one_chat_cannot_be_confirmed_from_another(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, None, chat_id=GUEST,
                            photo=[{'file_id': 'p1', 'file_size': 100,
                                    'width': 1, 'height': 1}])
            offer = gateway.wait_body(lambda body: body['chat_id'] == GUEST
                                      and '处理' in body['text'])
            self.assertIn('处理', offer['text'])

            gateway.message(2, '处理', chat_id=OWNER)
            gateway.wait_body(lambda body: body['chat_id'] == OWNER
                              and body['text'] == REPLIES['no_pending_media'])
            self.assertEqual(gateway.downloads, [],
                             'the owner downloaded the guest\'s file')

            # The offer is still the guest's to confirm.
            gateway.message(3, '处理', chat_id=GUEST)
            deadline = time.time() + 10
            while time.time() < deadline and not gateway.downloads:
                time.sleep(0.02)
            self.assertTrue(gateway.downloads, 'the guest lost their own offer')
            deadline = time.time() + 5
            child = FakeProcess.instances[-1]
            while time.time() < deadline and not child.images[-1]:
                time.sleep(0.02)
            self.assertTrue(child.images[-1], 'the downloaded image never reached the model')


def make_room_namespace():
    """The eviction helper, extracted with a fake registry.

    Importing the bridge would start a poller and read the host's credentials; the
    helper only needs the registry, the lock and logging.
    """
    start = TELEGRAM.index('STATES = {}')
    end = TELEGRAM.index('\ndef send(', start)
    namespace = {'threading': threading, 'logging': __import__('logging')}
    exec(TELEGRAM[start:end], namespace)
    return namespace


class UserAddCommand(unittest.TestCase):
    """`/useradd` is the whitelist's only runtime door, so it is owner-only.

    A guest who could add an account would grant a stranger a root shell; a write
    that is claimed but not persisted would look like it worked until the next
    restart.
    """

    def test_a_guest_cannot_add_an_account(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, '/useradd 9', chat_id=GUEST)
            gateway.wait_text(REPLIES['owner_only'])
            # The refusal is real: the account is still not allowed.
            gateway.message(2, 'hi', chat_id=9)
            time.sleep(0.5)
            self.assertEqual(gateway.sent_to(9), [], 'the refused account was added anyway')
            self.assertEqual(FakeProcess.instances, [], 'the refused account reached the model')

    def test_the_argument_is_checked(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, '/useradd abc')
            gateway.wait_text('这不是数字用户 ID')
            gateway.message(2, '/useradd')
            gateway.wait_text('当前允许的账号')
            gateway.message(3, '/useradd 0')
            time.sleep(0.4)
            self.assertNotIn('已加入白名单', '\n'.join(gateway.sent))

    def test_an_inline_configuration_says_there_is_nothing_to_write(self):
        """The container path passes its config in the environment, not in a file."""
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, '/useradd 9')
            gateway.wait_text('没有可以改的文件')
            # Claiming success would be worse than refusing: the ID would vanish at
            # the next restart.
            gateway.message(2, 'hi', chat_id=9)
            time.sleep(0.5)
            self.assertEqual(gateway.sent_to(9), [], 'a refused add must not take effect')


class UserAddPersistence(unittest.TestCase):
    """The write itself: same file, same mode, other keys untouched."""

    def helper(self, config_path):
        start = TELEGRAM.index('def write_settings(')
        end = TELEGRAM.index('def unknown_account(', start)
        namespace = {
            'os': os, 'json': json, 'stat': stat, 'tempfile': tempfile,
            'Path': Path, 'logging': logging, 'USER_ID': OWNER,
            'USERS': frozenset({OWNER}), 'MULTI': False,
            'config': type('C', (), {'platform_config': config_path})(),
            'read_settings': lambda: json.loads(config_path.read_text(encoding='utf-8')),
        }
        exec(TELEGRAM[start:end], namespace)
        return namespace

    def setUp(self):
        self.dir = tempfile.mkdtemp(dir=str(Path.home()))
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.path = Path(self.dir) / 'platforms.json'
        self.path.write_text(json.dumps({'telegram': {
            'user_id': OWNER, 'token_file': '/secret/token',
            'session_dir': '/var/lib/pi-chat-bridge/sessions',
        }, 'qq': {'session_dir': '/var/lib/pi-chat-bridge/qq-sessions'}}, ensure_ascii=False), encoding='utf-8')
        os.chmod(self.path, 0o600)

    def test_the_id_is_added_to_the_file_the_bridge_started_from(self):
        namespace = self.helper(self.path)
        text = namespace['add_user']('9')
        self.assertIn('已加入白名单：9', text)
        settings = json.loads(self.path.read_text(encoding='utf-8'))
        self.assertEqual(settings['telegram']['user_ids'], [9])
        # Nothing else in the file may move: this is the operator's config.
        self.assertEqual(settings['telegram']['session_dir'], '/var/lib/pi-chat-bridge/sessions')
        self.assertEqual(settings['telegram']['token_file'], '/secret/token')
        self.assertEqual(settings['qq'], {'session_dir': '/var/lib/pi-chat-bridge/qq-sessions'})
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600,
                         'the whitelist file must not become readable to others')
        self.assertEqual(namespace['USERS'], frozenset({OWNER, 9}))
        self.assertTrue(namespace['MULTI'], 'a second account needs its own session directory')
        leftovers = [name for name in os.listdir(self.dir) if name != 'platforms.json']
        self.assertEqual(leftovers, [], 'an atomic write leaves no temporary file behind')

    def test_adding_twice_is_a_no_op_with_a_readable_answer(self):
        namespace = self.helper(self.path)
        namespace['add_user']('9')
        first = self.path.read_text(encoding='utf-8')
        self.assertIn('已经在白名单里', namespace['add_user']('9'))
        self.assertEqual(self.path.read_text(encoding='utf-8'), first)

    def test_a_broken_config_is_reported_instead_of_claimed(self):
        self.path.write_text('{not json', encoding='utf-8')
        os.chmod(self.path, 0o600)
        namespace = self.helper(self.path)
        text = namespace['add_user']('9')
        self.assertIn('手动把 9 加进 telegram.user_ids', text)
        self.assertEqual(namespace['USERS'], frozenset({OWNER}), 'a failed write must not whitelist')

    def test_an_inline_configuration_is_refused_before_any_write(self):
        with patch.dict(os.environ, {'PI_BRIDGE_CONFIG': '{}'}):
            namespace = self.helper(self.path)
            self.assertIn('没有可以改的文件', namespace['add_user']('9'))
        self.assertNotIn('user_ids', json.loads(self.path.read_text(encoding='utf-8'))['telegram'])


class ChildCapTest(unittest.TestCase):
    """Three children per host is a memory guard, not a queue.

    It has to evict an *idle* child: killing a running turn to make room would
    answer a fourth person by breaking the third one's request.
    """

    class Process:
        def __init__(self, child):
            self.child = child

        def poll(self):
            return None if self.child.alive else 1

    class Child:
        def __init__(self, alive=True):
            self.alive = alive
            self.discarded = False
            self.process = None if not alive else ChildCapTest.Process(self)

        def discard(self):
            self.discarded = True
            self.alive = False
            self.process = None

    def add(self, namespace, chat_id, busy=False, last=0.0, alive=True):
        state = type('S', (), {})()
        state.chat_id = chat_id
        state.pi = ChildCapTest.Child(alive)
        state.busy = threading.Lock()
        if busy:
            state.busy.acquire()
        state.last_used = last
        namespace['STATES'][chat_id] = state
        return state

    def test_below_the_cap_nothing_is_stopped(self):
        namespace = make_room_namespace()
        self.assertEqual(namespace['MAX_CHILDREN'], 3)
        first = self.add(namespace, 1, last=1)
        second = self.add(namespace, 2, last=2)
        namespace['make_room'](9)
        self.assertFalse(first.pi.discarded or second.pi.discarded)

    def test_room_is_made_by_stopping_the_least_recently_used_idle_child(self):
        namespace = make_room_namespace()
        oldest = self.add(namespace, 1, last=1)
        middle = self.add(namespace, 2, last=2)
        newest = self.add(namespace, 3, last=3)
        namespace['make_room'](9)
        self.assertTrue(oldest.pi.discarded)
        self.assertFalse(middle.pi.discarded or newest.pi.discarded)

    def test_a_running_turn_is_never_killed_to_make_room(self):
        namespace = make_room_namespace()
        states = [self.add(namespace, chat, busy=True, last=chat) for chat in (1, 2, 3)]
        namespace['make_room'](9)
        self.assertEqual([state.pi.discarded for state in states], [False, False, False])

    def test_a_stopped_child_does_not_use_up_a_slot(self):
        namespace = make_room_namespace()
        first = self.add(namespace, 1, last=1)
        self.add(namespace, 2, last=2)
        self.add(namespace, 3, alive=False)
        namespace['make_room'](9)
        self.assertFalse(first.pi.discarded)
