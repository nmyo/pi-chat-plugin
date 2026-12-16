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
import re
import threading
from contextlib import contextmanager
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.test_telegram_gateway import (
    APPROVAL, APPROVAL_TITLE, BUSY_TEXT, MEDIA_PROMPTS, REPLIES,
    STARTUP_TEXT, FakeProcess, Gateway, UpdatePatch,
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
            # Two names, because they are two different things: a directory name and
            # the address a scheduled reminder goes back to. Same value in Telegram,
            # but a rename of either one has to be visible here.
            self.assertIn(str(GUEST), [env.get('PI_CHAT_ID') for env in envs],
                          'the reminder address was not passed to the child')

    def test_even_a_single_owner_has_a_private_session(self):
        """Both ends of the env var, because a rename on one side is silent."""
        with MultiGateway(self, guests=()) as gateway:
            gateway.message(1, 'hello')
            gateway.wait_prompt()
            self.assertEqual(RecordingProcess.envs[-1]['PI_CHAT_USER'], str(OWNER))
        self.assertIn('PI_CHAT_USER', TELEGRAM)
        self.assertIn('PI_CHAT_USER', LAUNCH)
        self.assertIn('path.join(baseSession, chatUser)', LAUNCH)

    def test_owner_lists_and_revokes_in_private(self):
        gateway = MultiGateway(self, guests=(7, 7, 8))
        path = Path(gateway.dir) / 'platforms.json'
        path.write_text(json.dumps(gateway.config))
        from lib.config import config
        with gateway, patch.dict('os.environ', {'PI_BRIDGE_CONFIG': ''}), patch.object(config, 'platform_config', path):
            gateway.message(1, '/users', chat_id=7)
            gateway.message(2, '/deluser 8', chat_id=7)
            gateway.message(3, '/users')
            gateway.wait_body(lambda b: b['chat_id'] == OWNER and '其他用户：7、8' in b['text'], 2)
            self.assertEqual(sum('只有主用户' in t for t in gateway.sent_to(7)), 2)
            gateway.message(4, '/deluser 42')
            gateway.message(5, '/deluser 8 extra')
            gateway.message(6, '/deluser 7')
            gateway.wait_text('已撤销账号 7')
            self.assertEqual(json.loads(path.read_text())['telegram']['user_ids'], [8])
            self.assertTrue(any('不能删除主用户' in t for t in gateway.sent_to(OWNER)))
            gateway.message(7, '/status', chat_id=7)
            gateway.wait_body(lambda b: b['chat_id'] == 7 and '没有权限' in b['text'], 2)
            gateway.message(8, '/deluser 7')
            gateway.wait_text('不在授权名单')
            self.assertFalse(FakeProcess.instances)

    def test_newly_granted_user_can_approve_until_revoked(self):
        gateway = MultiGateway(self, guests=())
        path = Path(gateway.dir) / 'platforms.json'
        path.write_text(json.dumps(gateway.config))
        from lib.config import config
        with gateway, patch.dict('os.environ', {'PI_BRIDGE_CONFIG': ''}), patch.object(config, 'platform_config', path):
            gateway.message(1, 'hello', chat_id=7)
            request = gateway.wait_body(lambda b: '/allow ' in b['text'], 2)
            gateway.message(2, re.search(r'/allow [a-f0-9]+', request['text'])[0])
            gateway.wait_text('已添加账号 7')
            for n in (1, 2):
                gateway.emit_next({'type': 'extension_ui_request', 'method': 'confirm',
                                   'title': APPROVAL_TITLE, 'id': str(n), 'message': f'operation {n}'})
            gateway.message(3, 'run', chat_id=7)
            child = gateway.process()
            first = gateway.wait_body(lambda b: b['chat_id'] == 7 and 'reply_markup' in b, 2)
            gateway.callback(4, first['reply_markup']['inline_keyboard'][0][0]['callback_data'], chat_id=7)
            second = gateway.wait_body(lambda b: b['chat_id'] == 7 and 'reply_markup' in b and b != first, 2)
            self.assertTrue(child.responses[0]['confirmed'])
            gateway.message(5, '/deluser 7')
            gateway.wait_body(lambda b: '已撤销账号 7' in b['text'], 2)
            gateway.callback(6, second['reply_markup']['inline_keyboard'][0][0]['callback_data'], chat_id=7)
            deadline = time.monotonic() + 2
            while len(child.responses) < 2 and time.monotonic() < deadline:
                time.sleep(0.02)
            self.assertEqual([r['confirmed'] for r in child.responses], [True, False])

    def test_only_owner_can_grant_access(self):
        gateway = MultiGateway(self, guests=())
        config_path = Path(gateway.dir) / 'platforms.json'
        config_path.write_text(json.dumps(gateway.config))
        from lib.config import config
        with gateway, patch.dict('os.environ', {'PI_BRIDGE_CONFIG': ''}), patch.object(config, 'platform_config', config_path):
            gateway.message(1, 'private message', chat_id=9)
            gateway.message(2, 'again', chat_id=9)
            prompt = gateway.wait_body(lambda b: b['chat_id'] == OWNER and '/allow ' in b['text'], 2)['text']
            self.assertNotIn('private message', prompt)
            self.assertIn('9', prompt)
            command = re.search(r'/allow [a-f0-9]+', prompt)[0]
            gateway.message(3, command, chat_id=9)
            gateway.message(4, command)
            gateway.wait_text('已添加账号 9')
            self.assertEqual(len([t for t in gateway.sent_to(OWNER) if '/allow ' in t]), 1)
            self.assertEqual(json.loads(config_path.read_text())['telegram']['user_ids'], [9])
            self.assertFalse(FakeProcess.instances)
            gateway.message(5, command)
            gateway.wait_text('申请已失效')
            gateway.message(6, 'hi', chat_id=9)
            gateway.wait_prompt()
            self.assertEqual(RecordingProcess.envs[-1]['PI_CHAT_USER'], '9')
            config_path.write_text(json.dumps(gateway.config))
            gateway.message(7, 'revoked', chat_id=9)
            gateway.message(8, '/status')
            gateway.wait_body(lambda b: b['chat_id'] == OWNER and 'CPU' in b['text'], 3)
            self.assertNotIn('revoked', FakeProcess.instances[-1].prompts)
            self.assertEqual(sum('没有权限' in t for t in gateway.sent_to(9)), 1)

    def test_expired_access_does_not_grant(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, 'hi', chat_id=9)
            prompt = gateway.wait_body(lambda b: '/allow ' in b['text'])['text']
            command = re.search(r'/allow [a-f0-9]+', prompt)[0]
            with patch('time.monotonic', return_value=time.monotonic()+301):
                gateway.message(2, command)
                gateway.wait_text('申请已失效', 2)
            self.assertFalse(FakeProcess.instances)

    def test_access_request_can_be_rejected_only_by_owner(self):
        gateway = MultiGateway(self)
        with gateway, capture_info() as logged:
            gateway.message(1, 'hi', chat_id=9)
            gateway.wait_body(lambda b: b['chat_id'] == 9 and '没有权限' in b['text'], 2)
            prompt = gateway.wait_body(lambda b: b['chat_id'] == OWNER and '/deny ' in b['text'])['text']
            command = re.search(r'/deny [a-f0-9]+', prompt)[0]
            gateway.message(2, command, chat_id=GUEST)
            gateway.wait_body(lambda b: b['chat_id'] == GUEST and '主用户' in b['text'])
            gateway.message(3, command)
            gateway.wait_text('已拒绝账号 9')
            gateway.message(4, command.replace('/deny', '/allow'))
            gateway.wait_text('申请已失效')
            self.assertEqual(FakeProcess.instances, [], 'a stranger started a child')
            # The id is the only thing an operator can whitelist, so it is the one
            # thing the journal has to say about a stranger.
            self.assertTrue(any('忽略未授权账号 9' in line for line in logged),
                            'the stranger id was not reported: %r' % logged)


class GroupChatsAreNotStrangers(unittest.TestCase):
    """A group is not this person writing, but it is also not evidence against them.

    Logging the sender of every group message as "unauthorised" would send the
    operator to fix a whitelist that is already correct -- and would spend the
    once-per-id line on a case that never needed one.
    """

    def test_a_whitelisted_person_writing_in_a_group_is_not_logged_as_unauthorised(self):
        gateway = MultiGateway(self)
        with gateway, capture_info() as logged:
            gateway.message(1, 'hi', chat_id=GUEST,
                            chat={'type': 'group', 'id': GUEST, 'title': 'group'})
            time.sleep(0.5)
            self.assertEqual(FakeProcess.instances, [], 'a group message started a child')
            self.assertFalse(any('忽略未授权账号' in line for line in logged),
                             'a whitelisted person was reported as a stranger: %r' % logged)
            self.assertEqual([body.get('chat_id') for body in gateway.body_of('sendMessage')],
                             [OWNER], 'the group got a reply')


class ServiceCommandsAreNotReserved(unittest.TestCase):
    """Whoever is in the whitelist already runs as root through the bot.

    Keeping /restart and /update to the configured account would be a rank that buys
    no safety and costs availability: the person who can answer is not always the one
    who can restart a stuck service.
    """

    def test_any_allowed_account_can_restart_the_service(self):
        gateway = MultiGateway(self)
        with gateway:
            gateway.message(1, '/restart', chat_id=GUEST)
            gateway.wait_text(REPLIES['restarting'])
            deadline = time.time() + 5
            while time.time() < deadline and not gateway.runs:
                time.sleep(0.02)
            self.assertTrue(gateway.runs, 'the guest asked and nothing restarted')
            self.assertEqual(gateway.runs[0][-1], 'pi-telegram.service')

    def test_any_allowed_account_can_update_the_installation(self):
        gateway = MultiGateway(self)
        outcome = {'ok': True, 'code': 0, 'killed': False, 'seconds': 3,
                   'summary': 'pi is already up to date'}
        with gateway, UpdatePatch(outcome) as patched:
            gateway.message(1, '/update keep', chat_id=GUEST)
            gateway.wait_text(REPLIES['updating'])
            gateway.wait_text('跳过重启')
            patched.update.assert_called_once()
        self.assertEqual(gateway.runs, [], 'keep means keep: nothing restarted')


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


@contextmanager
def capture_info():
    """Collect what the bridge writes with logging.info, without owning the logger.

    The poller runs in its own thread, so assertLogs would race with the records it
    is looking for; the module-level call is what the bridge actually makes.
    """
    lines = []
    with patch('logging.info', side_effect=lambda fmt, *args: lines.append(fmt % args if args else fmt)):
        yield lines


def make_room_namespace():
    """The eviction helper, extracted with a fake registry.

    Importing the bridge would start a poller and read the host's credentials; the
    helper only needs the registry, the lock and logging.
    """
    start = TELEGRAM.index('STATES = {}')
    end = TELEGRAM.index('\ndef send(', start)
    namespace = {'threading': threading, 'time': time, 'logging': __import__('logging')}
    exec(TELEGRAM[start:end], namespace)
    return namespace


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

    def test_an_idle_chat_whose_child_exited_is_forgotten(self):
        """A dead chat is a dictionary entry, not a child: keeping it forever leaks."""
        namespace = make_room_namespace()
        self.add(namespace, 1, last=0.0, alive=False)
        self.add(namespace, 2, last=time.monotonic(), alive=False)
        namespace['make_room'](9)
        self.assertNotIn(1, namespace['STATES'], 'an old state with no child was kept')
        self.assertIn(2, namespace['STATES'], 'a state touched just now may start its child again')

    def test_a_stopped_child_does_not_use_up_a_slot(self):
        namespace = make_room_namespace()
        first = self.add(namespace, 1, last=1)
        self.add(namespace, 2, last=2)
        self.add(namespace, 3, alive=False)
        namespace['make_room'](9)
        self.assertFalse(first.pi.discarded)
