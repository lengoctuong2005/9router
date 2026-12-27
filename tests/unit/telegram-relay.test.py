import contextlib
from datetime import datetime, timezone
import importlib.util
import io
from pathlib import Path
import sqlite3
import unittest


spec = importlib.util.spec_from_file_location('telegram_relay', Path(__file__).resolve().parents[2] / 'scripts/telegram-relay.py')
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)
NOW = 1_800_000_000
CLEAN = 'Anthropic vừa phát hành bản cập nhật Claude mới cho ứng dụng.'


def row(id=101, posted=NOW + 20, **fields):
    return dict({'id': id, 'sender_id': relay.SOURCE, 'text': CLEAN,
                 'date': datetime.fromtimestamp(posted, timezone.utc).isoformat()}, **fields)


class FakeHub:
    def __init__(self, rows=()):
        self.baseline = [row(100, NOW - 10)]
        self.rows = list(rows)
        self.calls = []
        self.owner = relay.OWNER
        self.source = self.result_id = relay.SOURCE
        self.dest = relay.TARGET
        self.can_post = True
        self.more = False

    def call(self, name, params):
        self.calls.append(name)
        assert params['account'] == relay.ACCOUNT
        if name == 'telegram-get-full-user':
            return {'id': self.owner, 'relationship': {'is_self': True}, 'personal_channel': 'https://t.me/' + relay.TARGET_HANDLE}
        if name == 'telegram-resolve-username':
            return {'peer_id': self.source if params['username'] == '@' + relay.SOURCE_HANDLE else self.dest,
                    'peer_type': 'channel', 'broadcast': True, 'megagroup': False}
        if name == 'telegram-get-member-admin-status':
            return {'results': [{'role': 'creator', 'chat_id': relay.TARGET, 'user_id': relay.OWNER,
                                 'admin_rights': {'post_messages': self.can_post}}]}
        if name == 'telegram-get-messages-after':
            assert params['chat_id'] == relay.SOURCE
            batch = self.baseline if 'after_id' not in params else [r for r in self.rows if r['id'] > params['after_id']]
            return {'chat_id': self.result_id, 'chat_type': 'channel', 'has_more': self.more, 'messages': batch}
        raise AssertionError(name)


class EndPoll(Exception):
    pass


class RelayTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)

    def run_polls(self, hub, count=1):
        now, left = NOW, count

        def sleep(seconds):
            nonlocal now, left
            if not left:
                raise EndPoll()
            now += seconds
            left -= 1

        with contextlib.redirect_stdout(io.StringIO()) as output:
            try:
                relay.run(hub, self.db, clock=lambda: now, sleep=sleep)
            except EndPoll:
                pass
        return output.getvalue()

    def test_no_startup_backfill(self):
        hub = FakeHub([row(99), row(100), row(101, NOW - 2)])
        self.assertNotIn('candidate:', self.run_polls(hub))
        self.assertEqual(relay.state(self.db, 'cursor'), 101)

    def test_observation_reports_only_source_link_once(self):
        hub = FakeHub([row(101, NOW), row(102, media='photo')])
        out = self.run_polls(hub, count=2)
        self.assertEqual(out.count('candidate: https://t.me/lairaituttricks/101'), 1)
        self.assertNotIn('/102', out)
        self.assertNotIn(CLEAN, out)
        self.assertEqual(relay.state(self.db, 'cursor'), 102)
        self.assertNotIn('candidate:', self.run_polls(hub))

    def test_write_method_rejected_before_hub_call(self):
        hub = FakeHub()
        with self.assertRaises(relay.Halt):
            relay.call(hub, 'forward-messages')
        self.assertEqual(hub.calls, [])

    def test_wrong_owner_or_channels_or_rights(self):
        for attr, value in (('owner', 10), ('source', -1009991111111), ('dest', -1009992222222), ('can_post', False)):
            with self.subTest(attr=attr):
                hub = FakeHub([row()])
                setattr(hub, attr, value)
                with self.assertRaises(relay.Halt):
                    self.run_polls(hub)
                self.assertNotIn('telegram-get-messages-after', hub.calls)

    def test_source_snapshot_mismatch(self):
        hub = FakeHub([row()])
        hub.result_id = relay.TARGET
        with self.assertRaises(relay.Halt):
            self.run_polls(hub)

    def test_bad_history_never_advances(self):
        hub = FakeHub([row(102), row(101)])
        with self.assertRaises(relay.Halt):
            self.run_polls(hub)
        self.assertEqual(relay.state(self.db, 'cursor'), 100)

    def test_backlog_is_dropped(self):
        hub = FakeHub([row()])
        hub.more = True
        self.assertNotIn('candidate:', self.run_polls(hub))
        self.assertEqual(relay.state(self.db, 'cursor'), 101)

    def test_rejected_text_and_metadata(self):
        for fields in ({'media': 'photo'}, {'grouped_id': 9}, {'forwarded': True}, {'links': [{}]},
                       {'buttons': []}, {'action': 'pin'}, {'noforwards': True}, {'sender_id': 14},
                       {'formatting': ['text_url']}, {'custom_emojis': [{}]}, {'edited': 'present'},
                       {'text': 'Claude nghe mọi người nói chuyện hôm nay'},
                       {'text': CLEAN + ' Chuyển khoản 123 456 789'}, {'text': CLEAN + ' 转账'},
                       {'text': CLEAN + ' @shop'}, {'text': CLEAN + ' hＴtps：//a.test'},
                       {'text': CLEAN + ' OTP 3345'}, {'text': CLEAN + ' 密码'},
                       {'text': CLEAN + '\u202e'}, {'text': CLEAN + ' 🔑 api key'}):
            with self.subTest(fields=fields):
                self.assertFalse(relay.eligible(row(**fields), NOW, NOW + 300))
        self.assertFalse(relay.eligible(row(posted=NOW + 1), NOW, NOW + 901))
        self.assertTrue(relay.eligible(row(), NOW, NOW + 300))


if __name__ == '__main__':
    unittest.main()
