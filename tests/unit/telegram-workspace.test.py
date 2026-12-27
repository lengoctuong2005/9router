import importlib.util
import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch


SPEC = importlib.util.spec_from_file_location('telegram_workspace', Path(__file__).resolve().parents[2] / 'scripts/telegram-workspace.py')
W = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(W)


class FakeHub:
    def __init__(self, overrides=None):
        self.calls = []
        self.overrides = overrides or {}

    def call(self, name, arguments):
        self.calls.append((name, arguments))
        if name in self.overrides:
            value = self.overrides[name]
            if isinstance(value, Exception):
                raise value
            return value(arguments) if callable(value) else value
        if name == 'telegram-get-full-user':
            return {'id': 1481721951 if arguments['account'] == 'default' else 7133055337, 'relationship': {'is_self': True}}
        if name == 'telegram-list-chats':
            source = arguments['account'] == 'a_bot_tv'
            return {'results': [{'chat_id': -1001234567890, 'title': 'AI技术交流群', 'type': 'Supergroup', 'username': 'example_ai', 'muted': True}]} if source else {'results': []}
        if name == 'telegram-subscribe-public-channel':
            return 'Subscribed to AI技术交流群.'
        if name == 'telegram-mute-chat':
            return 'Chat @example_ai muted.'
        if name == 'telegram-send-message':
            return 'Message sent successfully. message_id=42'
        if name == 'telegram-resolve-username':
            return {'id': -1001234567890, 'title': 'AI技术交流群', 'username': 'example_ai', 'megagroup': True}
        if name == 'telegram-get-full-chat':
            return {'id': -1001234567890, 'title': 'AI技术交流群', 'username': 'example_ai', 'type': 'Supergroup'}
        if name == 'telegram-search-public-chats':
            return [{'id': -1001234567890, 'name': 'AI技术交流群', 'type': 'channel'}]
        raise AssertionError(name)


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        W.initialize_state(self.db)
        self.config = {'source_account': 'a_bot_tv', 'target_account': 'default', 'expected_target_id': 1481721951, 'include_pattern': 'AI|GPT', 'exclude_pattern': '灰产|香烟', 'keywords': ['AI 交流'], 'sending_enabled': False, 'direct_messages_enabled': False, 'destinations': [], 'daily_send_limit': 4}
        self.hub = FakeHub()

    def tearDown(self):
        self.db.close()

    def run_action(self, command, apply=False, now=100000):
        return W.run_action(self.db, self.hub, self.config, command, apply=apply, now=now)

    def seed_recipient(self, kind='group', title='AI交流'):
        self.run_action('sync')
        self.db.execute('INSERT INTO snapshots VALUES (?,?,?,?,?,?)', ('default', '-1001234567890', kind, title, 'example_ai', 1))
        self.db.commit()
        self.config['destinations'] = [{'chat_id': '-1001234567890', 'kind': kind, 'send_allowed': True, 'permission_basis': 'Explicit administrator approval', 'opt_in': True}]

    def test_normalize_handle(self):
        self.assertEqual(W.normalize_handle('https://t.me/Example_AI'), 'example_ai')
        self.assertEqual(W.normalize_handle('example_ai;rm -rf /'), '')

    def test_eligibility(self):
        base = {'type': 'Supergroup', 'title': 'AI技术交流群', 'username': 'example_ai'}
        self.assertTrue(W.eligible_group(base, self.config))
        self.assertFalse(W.eligible_group(dict(base, title='AI 灰产'), self.config))
        self.assertFalse(W.eligible_group(dict(base, type='User'), self.config))

    def test_nested_result(self):
        value = {'result': {'content': [{'type': 'text', 'text': json.dumps({'result': json.dumps({'results': []})})}]}}
        self.assertEqual(W.unwrap_result(value), {'results': []})

    def test_nested_rate_limit(self):
        with self.assertRaises(W.RemoteError) as error:
            W.unwrap_result({'result': 'Rate limit exceeded FloodGate; wait 30 minutes'})
        self.assertTrue(error.exception.limited)
        self.assertGreaterEqual(error.exception.delay, 1800)

    def test_unknown_status_rejected(self):
        with self.assertRaises(W.RemoteError):
            W.unwrap_result({'status': 'failed'})

    def test_sync_idempotent(self):
        self.run_action('sync')
        self.run_action('sync')
        self.assertEqual(self.db.execute('SELECT COUNT(*) FROM queue').fetchone()[0], 1)
        self.assertEqual(self.db.execute('SELECT status FROM queue').fetchone()[0], 'approved')

    def test_join_dry_run_no_mutation(self):
        self.run_action('sync')
        self.hub.calls.clear()
        self.assertTrue(self.run_action('join')['dry_run'])
        self.assertFalse(self.hub.calls)

    def test_join_then_mute(self):
        self.run_action('sync')
        self.run_action('join', apply=True)
        names = [name for name, _ in self.hub.calls]
        self.assertIn('telegram-subscribe-public-channel', names)
        self.assertIn('telegram-mute-chat', names)
        self.assertEqual(self.db.execute('SELECT status FROM queue').fetchone()[0], 'joined')
        self.assertEqual(self.run_action('join', apply=True, now=100001)['status'], 'paced')

    def test_floodgate_stops_and_persists(self):
        self.run_action('sync')
        self.hub.overrides['telegram-subscribe-public-channel'] = 'Rate limit exceeded (FloodGate): wait 30 minutes'
        with self.assertRaises(W.RemoteError):
            self.run_action('join', apply=True)
        self.assertGreaterEqual(float(W.meta(self.db, 'blocked_until')), 101800)
        self.hub.calls.clear()
        self.assertEqual(self.run_action('join', apply=True, now=100001)['status'], 'blocked')
        self.assertFalse(self.hub.calls)

    def test_wrong_identity_blocks_join(self):
        self.run_action('sync')
        self.hub.overrides['telegram-get-full-user'] = {'id': 7133055337, 'relationship': {'is_self': True}}
        with self.assertRaises(W.WorkspaceError):
            self.run_action('join', apply=True)
        self.assertNotIn('telegram-subscribe-public-channel', [n for n, _ in self.hub.calls])

    def test_crash_reservations_not_replayed(self):
        self.db.execute("INSERT INTO queue VALUES ('example_ai','AI交流','seed','joining',NULL)")
        self.db.execute("INSERT INTO outbox(chat_id,kind,body,digest,status,created) VALUES ('1','direct','Hi','hash','sending',1)")
        self.db.commit()
        W.initialize_state(self.db)
        self.assertEqual(self.db.execute('SELECT status FROM queue').fetchone()[0], 'unknown')
        self.assertEqual(self.db.execute('SELECT status FROM outbox').fetchone()[0], 'unknown')

    def test_no_allowlist_no_queue(self):
        self.run_action('sync')
        with self.assertRaises(W.WorkspaceError):
            self.run_action(['queue-message', 'group', '-1001234567890', 'Offer'])

    def test_dm_requires_opt_in(self):
        self.seed_recipient(kind='direct')
        self.config['destinations'][0]['opt_in'] = False
        with self.assertRaises(W.WorkspaceError):
            self.run_action(['queue-message', 'direct', '-1001234567890', 'Offer'])

    def test_sending_disabled(self):
        self.seed_recipient()
        self.run_action(['queue-message', 'group', '-1001234567890', 'Offer'])
        with self.assertRaises(W.WorkspaceError):
            self.run_action('send', apply=True)

    def test_send_requires_confirmed_message_id(self):
        self.seed_recipient()
        self.config['sending_enabled'] = True
        self.run_action(['queue-message', 'group', '-1001234567890', 'Offer'])
        self.hub.overrides['telegram-send-message'] = 'Request accepted'
        with self.assertRaises(W.WorkspaceError):
            self.run_action('send', apply=True)
        self.assertEqual(self.db.execute('SELECT status FROM outbox').fetchone()[0], 'unknown')

    def test_successful_send_clears_body(self):
        self.seed_recipient()
        self.config['sending_enabled'] = True
        self.run_action(['queue-message', 'group', '-1001234567890', 'Offer'])
        result = self.run_action('send', apply=True)
        self.assertEqual(result['message_id'], 42)
        self.assertEqual(self.db.execute('SELECT body FROM outbox').fetchone()[0], '')
        sent = [a for n, a in self.hub.calls if n == 'telegram-send-message']
        self.assertTrue(sent[0]['silent'])
        self.assertEqual(sent[0]['account'], 'default')

    def test_group_and_channel_share_three_hour_gap(self):
        self.seed_recipient()
        self.config['sending_enabled'] = True
        self.run_action(['queue-message', 'group', '-1001234567890', 'New draft'])
        self.db.execute("INSERT INTO outbox(chat_id,kind,body,digest,status,created,attempted) VALUES ('-1009999999999','channel','','older','unknown',99999,100000)")
        self.db.commit()
        self.assertEqual(self.run_action('send', apply=True, now=110799)['status'], 'nothing_eligible')
        self.assertFalse(any(name == 'telegram-send-message' for name, _ in self.hub.calls))
        self.assertTrue(self.run_action('send', now=110800)['dry_run'])

    def test_send_status_reports_counts_without_opening_hub_or_writing_state(self):
        self.seed_recipient()
        self.run_action(['queue-message', 'group', '-1001234567890', 'Private draft'])
        with TemporaryDirectory() as tmp:
            p = Path(tmp) / 'kaito.sqlite3'
            self.assertFalse(W.send_status(p, self.config)['state_available'])
            self.assertFalse(p.exists())
            with sqlite3.connect(p) as copy:
                self.db.backup(copy)
            before = p.read_bytes()
            summary = W.send_status(p, self.config)
            self.assertEqual(summary['outbox'], [dict(kind='group', status='pending', count=1, last_attempt_at=None)])
            self.assertFalse(summary['sending_enabled'])
            self.assertEqual(summary['configured_destinations'], 1)
            self.assertNotIn('Private draft', str(summary))
            self.assertEqual(p.read_bytes(), before)
            with self.assertRaises(W.WorkspaceError):
                W.send_status(p, dict(self.config, target_account='unrelated'))

    def test_no_ads_title_blocks_queue(self):
        self.seed_recipient(title='AI交流群 禁广')
        with self.assertRaises(W.WorkspaceError):
            self.run_action(['queue-message', 'group', '-1001234567890', 'Offer'])

    def test_bio_and_title_are_not_rate_errors(self):
        data = {'results': [{'title': 'AI技术 429', 'bio': 'We discuss rate limits'}]}
        self.assertEqual(W.unwrap_result({'result': json.dumps(data)}), data)

    def test_false_send_success_rejected(self):
        self.assertIsNone(W.message_id('Request failed; previous message_id=42'))
        self.assertIsNone(W.message_id({'error': {'message_id': 42}}))

    def test_mute_retry_keeps_numeric_identity(self):
        self.run_action('sync')
        self.hub.overrides['telegram-mute-chat'] = W.WorkspaceError('transport lost')
        with self.assertRaises(W.WorkspaceError):
            self.run_action('join', apply=True)
        row = self.db.execute('SELECT chat_id,status FROM queue').fetchone()
        self.assertEqual(tuple(row), ('-1001234567890', 'mute_pending'))
        sent = [a for n, a in self.hub.calls if n == 'telegram-subscribe-public-channel']
        self.assertEqual(sent[0]['channel'], -1001234567890)

    def test_discovery_requires_approval(self):
        self.run_action('discover')
        self.assertEqual(self.db.execute('SELECT status FROM queue').fetchone()[0], 'pending')
        self.assertNotIn('telegram-subscribe-public-channel', [n for n, _ in self.hub.calls])

    def test_changed_filter_excludes_queued_group(self):
        self.run_action('sync')
        self.config['exclude_pattern'] = '技术'
        self.run_action('sync')
        self.assertEqual(self.db.execute('SELECT status FROM queue').fetchone()[0], 'excluded')

    def test_handle_reassignment_blocks_join(self):
        self.run_action('sync')
        self.hub.overrides['telegram-resolve-username'] = {'id': -1009999999999, 'megagroup': True, 'title': 'AI交流'}
        with self.assertRaises(W.WorkspaceError):
            self.run_action('join', apply=True)
        self.assertEqual(self.db.execute('SELECT status FROM queue').fetchone()[0], 'unknown')
        self.assertNotIn('telegram-subscribe-public-channel', [n for n, _ in self.hub.calls])

    def test_folder_update_preserves_members_and_revision(self):
        self.seed_recipient()
        self.hub.overrides['telegram-get-folder-snapshot'] = {'folders': [{'id': 4, 'type': 'private', 'editable': True, 'definition': {'title': 'AI Trung', 'include_chat_ids': [-1001234567899]}, 'revision': 'r1'}]}
        self.hub.overrides['telegram-update-folder'] = {'success': True}
        self.assertEqual(self.run_action('folders', apply=True)['add_count'], 1)
        args = self.hub.calls[-1][1]
        self.assertEqual(args['expected_revision'], 'r1')
        self.assertEqual(args['patch'], {'include_chat_ids': [-1001234567899, -1001234567890]})

    def test_dead_transport_resets_without_replay(self):
        client = W.Hub('unused')
        client.process = Mock()
        client.process.poll.return_value = None
        client.rpc = Mock(side_effect=BrokenPipeError())
        with self.assertRaises(W.WorkspaceError):
            client.call('telegram-mute-chat', {})
        self.assertIsNone(client.process)
        self.assertEqual(client.rpc.call_count, 1)

    def test_join_approved_handles_only_original_seed_groups(self):
        self.run_action('sync')
        self.db.execute("INSERT INTO queue VALUES ('a_discovered','AI交流','discovery','approved','-1001234567891')")
        self.db.execute("INSERT INTO queue VALUES ('a_discovery_mute','AI交流','discovery','mute_pending','-1001234567892')")
        self.db.execute("INSERT INTO queue VALUES ('a_pending','AI交流','seed','pending','-1001234567893')")
        self.db.commit()
        self.config['sending_enabled'] = True
        send_call = self.hub.call

        def insert_after_start(name, arguments):
            if name == 'telegram-subscribe-public-channel':
                self.db.execute("INSERT INTO queue VALUES ('late_seed','AI交流','seed','approved','-1001234567894')")
                self.db.commit()
            return send_call(name, arguments)

        self.hub.call = insert_after_start
        self.hub.calls.clear()
        with patch.object(W, 'emit'):
            W.join_approved(self.db, self.hub, self.config, apply=True)
        self.assertEqual(dict(self.db.execute('SELECT handle,status FROM queue')), {'a_discovered': 'approved', 'a_discovery_mute': 'mute_pending', 'a_pending': 'pending', 'example_ai': 'joined', 'late_seed': 'approved'})
        self.assertEqual([a for n, a in self.hub.calls if n == 'telegram-subscribe-public-channel'], [{'channel': -1001234567890, 'account': 'default'}])
        self.assertEqual([int(a['chat_id']) for n, a in self.hub.calls if n == 'telegram-mute-chat'], [-1001234567890])
        self.assertTrue({n for n, _ in self.hub.calls} <= {'telegram-get-full-user', 'telegram-resolve-username', 'telegram-subscribe-public-channel', 'telegram-mute-chat'})

    def test_join_approved_preview_has_no_hub_calls(self):
        self.run_action('sync')
        self.hub.calls.clear()
        with patch.object(W, 'emit') as emit:
            W.join_approved(self.db, self.hub, self.config, apply=False)
        emit.assert_called_once_with({'status': 'preview', 'seed_count': 1, 'sending': False})
        self.assertFalse(self.hub.calls)

    def test_secret_message_rejected(self):
        with self.assertRaises(W.WorkspaceError):
            W.validate_message('password=not-a-real-password')


if __name__ == '__main__':
    unittest.main()
