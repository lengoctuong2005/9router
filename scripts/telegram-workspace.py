#!/usr/bin/env python3
import argparse
from contextlib import closing
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import selectors
import shlex
import signal
import sqlite3
import subprocess
import sys
import time


class WorkspaceError(Exception):
    pass


class RemoteError(WorkspaceError):
    def __init__(self, limited=False, delay=900):
        super().__init__('remote rate limit' if limited else 'remote result rejected or uncertain')
        self.limited, self.delay = limited, delay


def normalize_handle(value):
    value = str(value or '').strip()
    value = re.sub(r'^(?:https?://)?(?:t\.me|telegram\.me)/', '', value, flags=re.I).lstrip('@')
    return value.lower() if re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{3,31}', value) else ''


def category(chat):
    value = str(chat.get('type', chat.get('kind', ''))).lower()
    if value == 'bot':
        return 'bot'
    if value in ('user', 'direct'):
        return 'direct'
    if value in ('group', 'supergroup', 'group (basic)'):
        return 'group'
    return 'channel' if value == 'channel' else 'other'


def eligible_group(chat, config):
    title = str(chat.get('title') or chat.get('name') or '')
    return bool(category(chat) == 'group' and normalize_handle(chat.get('username'))
                and re.search(r'[\u3400-\u9fff]', title)
                and re.search(config.get('include_pattern', r'AI|GPT|人工智能'), title, re.I)
                and not (config.get('exclude_pattern') and re.search(config['exclude_pattern'], title, re.I)))


def unwrap_result(response):
    budget = [0]

    def decode(value, depth=0, tool_level=True):
        budget[0] += 1
        if depth > 24 or budget[0] > 30000:
            raise RemoteError()
        if isinstance(value, str):
            if not tool_level:
                return value
            try:
                parsed = json.loads(value)
            except (ValueError, TypeError):
                parsed = value
            if parsed != value:
                return decode(parsed, depth + 1, True)
            if re.match(r'\s*(?:Rate limit exceeded|Too many requests|FLOOD_WAIT|FLOODGATE|\[?(?:ERROR|RATE_LIMIT)\]?)', value, re.I) and re.search(r'flood|rate.?limit|429|too many', value, re.I):
                waits = [900]
                for number, unit in re.findall(r'(\d+(?:\.\d+)?)\s*(minutes?|mins?|seconds?|secs?|hours?|hrs?)', value, re.I):
                    waits.append(float(number) * (3600 if unit.lower().startswith('h') else 60 if unit.lower().startswith('m') else 1))
                waits.extend(int(n) for n in re.findall(r'FLOOD_WAIT[_\s:=-]*(\d+)', value, re.I))
                raise RemoteError(True, max(waits))
            return value
        if isinstance(value, list):
            return [decode(v, depth + 1, False) for v in value]
        if not isinstance(value, dict):
            return value
        if not tool_level:
            return value
        if value.get('isError') or value.get('error') or value.get('success') is False:
            error = value.get('error')
            if isinstance(error, dict) and error.get('code') == 429:
                raise RemoteError(True)
            error_text = error.get('message', '') if isinstance(error, dict) else error
            if isinstance(error_text, str):
                decode(error_text, depth + 1, True)
            for part in value.get('content', []):
                if isinstance(part, dict) and part.get('type') == 'text':
                    decode(part.get('text', ''), depth + 1, True)
            raise RemoteError()
        if 'status' in value and str(value['status']).lower() not in ('ok', 'success', 'succeeded', 'completed', 'sent', 'joined', 'muted'):
            raise RemoteError()
        if 'content' in value:
            parts = [decode(v['text'], depth + 1, True) for v in value['content'] if isinstance(v, dict) and v.get('type') == 'text' and 'text' in v]
            if len(parts) == 1:
                return parts[0]
            if parts:
                return parts
        return decode(value['result'], depth + 1, True) if 'result' in value else value

    return decode(response)


class Hub:
    def __init__(self, binary, timeout=60):
        self.binary, self.timeout, self.process, self.seq = binary, timeout, None, 0
        self.buffer = b''

    def close(self):
        process, self.process = self.process, None
        self.buffer = b''
        if process:
            for stream in (process.stdin, process.stdout):
                try:
                    stream.close()
                except OSError:
                    pass
            if process.poll() is None:
                process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)

    def rpc(self, method, params):
        self.seq += 1
        request = json.dumps({'jsonrpc': '2.0', 'id': self.seq, 'method': method, 'params': params}).encode() + b'\n'
        deadline, total = time.monotonic() + self.timeout, 0
        with selectors.DefaultSelector() as selector:
            selector.register(self.process.stdout, selectors.EVENT_READ)
            selector.register(self.process.stdin, selectors.EVENT_WRITE)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise WorkspaceError('hub timeout; outcome uncertain')
                for key, _ in selector.select(remaining):
                    if key.fileobj == self.process.stdin:
                        count = os.write(key.fd, request[:4096])
                        request = request[count:]
                        if not request:
                            selector.unregister(self.process.stdin)
                    else:
                        data = os.read(key.fd, 65536)
                        if not data:
                            raise WorkspaceError('hub closed; outcome uncertain')
                        total += len(data)
                        self.buffer += data
                        if total > 2 * 1024 * 1024 or len(self.buffer) > 2 * 1024 * 1024:
                            raise WorkspaceError('hub output exceeded limit')
                        while b'\n' in self.buffer:
                            line, self.buffer = self.buffer.split(b'\n', 1)
                            packet = json.loads(line)
                            if isinstance(packet, dict) and packet.get('id') == self.seq:
                                return packet

    def call(self, tool, arguments):
        try:
            if self.process is not None and self.process.poll() is not None:
                self.close()
            if self.process is None:
                self.process = subprocess.Popen([self.binary], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
                os.set_blocking(self.process.stdin.fileno(), False)
                os.set_blocking(self.process.stdout.fileno(), False)
                unwrap_result(self.rpc('initialize', {'protocolVersion': '2024-11-05', 'capabilities': {}, 'clientInfo': {'name': 'telegram-workspace', 'version': '1.0'}}))
            return self.rpc('tools/call', {'name': '9router_guide', 'arguments': {'action': 'call_mcp', 'toolName': tool, 'arguments': arguments}})
        except (OSError, ValueError, WorkspaceError) as error:
            self.close()
            raise WorkspaceError('hub transport failed; outcome uncertain; no replay') from error


def initialize_state(db):
    db.row_factory = sqlite3.Row
    db.executescript('''
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS snapshots(account TEXT,chat_id TEXT,kind TEXT,title TEXT,handle TEXT,muted INTEGER,PRIMARY KEY(account,chat_id));
    CREATE TABLE IF NOT EXISTS queue(handle TEXT PRIMARY KEY COLLATE NOCASE,title TEXT,origin TEXT,status TEXT,chat_id TEXT);
    CREATE TABLE IF NOT EXISTS outbox(id INTEGER PRIMARY KEY,chat_id TEXT,kind TEXT,body TEXT,digest TEXT,status TEXT,created REAL,attempted REAL,message_id INTEGER);
    ''')
    db.execute("UPDATE queue SET status='unknown' WHERE status='joining'")
    db.execute("UPDATE outbox SET status='unknown' WHERE status='sending'")
    db.commit()


def meta(db, key, default='0'):
    row = db.execute('SELECT value FROM metadata WHERE key=?', (key,)).fetchone()
    return row[0] if row else default


def put(db, key, value):
    db.execute('INSERT OR REPLACE INTO metadata VALUES (?,?)', (key, str(value)))


def safe_accounts(config):
    source, target = config.get('source_account'), config.get('target_account')
    if not all(isinstance(x, str) and re.fullmatch(r'[A-Za-z0-9_.-]{1,80}', x) for x in (source, target)) or source.casefold() == target.casefold():
        raise WorkspaceError('distinct valid source_account and target_account required')
    return source, target


def remote(db, hub, config, tool, arguments, now):
    if float(meta(db, 'blocked_until')) > now:
        raise WorkspaceError('globally blocked until cooldown expires')
    try:
        if tool in ('subscribe-public-channel', 'mute-chat', 'send-message', 'update-folder'):
            if arguments.get('account') != config['target_account']:
                raise WorkspaceError('remote mutation must use target account')
            identities = []
            for account in safe_accounts(config):
                identity = remote(db, hub, config, 'get-full-user', {'username': 'me', 'account': account}, now)
                if not isinstance(identity, dict) or identity.get('relationship', {}).get('is_self') is not True:
                    raise WorkspaceError('account identity could not be verified')
                identities.append(numeric_id(identity.get('id')))
            if identities[0] == identities[1] or identities[1] != numeric_id(config.get('expected_target_id')):
                raise WorkspaceError('source and expected target identity mismatch')
        return unwrap_result(hub.call('telegram-' + tool, arguments))
    except RemoteError as error:
        if error.limited:
            put(db, 'blocked_until', max(float(meta(db, 'blocked_until')), now + max(900, error.delay)))
            db.commit()
        raise


def chat_rows(value):
    if value == 'No chats found matching the criteria.':
        return []
    rows = value.get('results', value.get('chats')) if isinstance(value, dict) else value
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise WorkspaceError('unrecognized chat list; snapshot not saved')
    return rows


def numeric_id(value):
    if isinstance(value, bool) or not re.fullmatch(r'-?[1-9]\d{0,19}', str(value)):
        raise WorkspaceError('resolved numeric chat_id required')
    return str(int(value))


def validate_message(text):
    if not isinstance(text, str) or not text.strip() or len(text) > 4096:
        raise WorkspaceError('message must contain 1 to 4096 characters')
    if re.search(r'\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{15,}|\d{6,12}:[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)|-----BEGIN .*PRIVATE KEY|(?:api[_ -]?key|token|password|secret)\s*[:=]\s*\S{6,}', text, re.I):
        raise WorkspaceError('message rejected: possible credential')


def destination(db, config, chat_id, kind, sending=False):
    chat_id = numeric_id(chat_id)
    choices = [d for d in config.get('destinations', []) if str(d.get('chat_id')) == chat_id and d.get('kind') == kind]
    if len(choices) != 1 or choices[0].get('send_allowed') is not True or not str(choices[0].get('permission_basis') or '').strip():
        raise WorkspaceError('explicit destination posting permission required')
    if kind == 'direct' and choices[0].get('opt_in') is not True:
        raise WorkspaceError('direct recipient opt-in required')
    if sending and (config.get('sending_enabled') is not True or (kind == 'direct' and config.get('direct_messages_enabled') is not True)):
        raise WorkspaceError('sending disabled')
    row = db.execute('SELECT * FROM snapshots WHERE account=? AND chat_id=?', (config['target_account'], chat_id)).fetchone()
    if not row or row['kind'] != kind:
        raise WorkspaceError('target snapshot recipient category mismatch or missing')
    if re.search(r'no[\s_-]*(?:ads|advertis\w*)|禁止.{0,6}广告|禁.{0,3}广告|谢绝.{0,4}广告|拒绝.{0,4}广告|勿.{0,3}广告|禁广|🈲.{0,3}广', row['title'], re.I):
        raise WorkspaceError('recipient title prohibits advertising')
    return chat_id


def explicit_success(value, action):
    if isinstance(value, dict):
        return value.get('success') is True or value.get('status') == ('joined' if action == 'join' else 'muted')
    if not isinstance(value, str):
        return False
    pattern = r'(?:Subscribed to|Already subscribed to) .+\.' if action == 'join' else r'Chat .+ muted(?: \(using alternative method\))?\.'
    return bool(re.fullmatch(pattern, value.strip(), re.S))


def message_id(value):
    if isinstance(value, dict):
        candidate = value.get('message_id')
        if isinstance(candidate, int) and not isinstance(candidate, bool) and candidate > 0:
            return candidate
    if isinstance(value, str):
        match = re.fullmatch(r'Message sent successfully\. message_id=([1-9]\d*)', value.strip())
        if match:
            return int(match[1])
    return None


def mute_one(db, hub, config, now, row, apply):
    chat_id = row['chat_id'] or '@' + row['handle']
    if not apply:
        return {'dry_run': True, 'action': 'mute', 'recipient': chat_id}
    value = remote(db, hub, config, 'mute-chat', {'chat_id': chat_id, 'account': config['target_account']}, now)
    if not explicit_success(value, 'mute'):
        raise WorkspaceError('mute result not confirmed; retry remains pending')
    db.execute('UPDATE snapshots SET muted=1 WHERE account=? AND chat_id=?', (config['target_account'], str(chat_id)))
    if row['handle']:
        db.execute("UPDATE queue SET status='joined' WHERE handle=? AND status='mute_pending'", (row['handle'],))
    db.commit()
    return {'action': 'mute', 'status': 'muted', 'recipient': chat_id}


def organize_groups(db, hub, config, now, apply):
    snapshot = remote(db, hub, config, 'get-folder-snapshot', {'account': config['target_account']}, now)
    folders = snapshot.get('folders', []) if isinstance(snapshot, dict) else []
    matches = [f for f in folders if f.get('type') == 'private' and f.get('editable') is True and f.get('definition', {}).get('title') == 'AI Trung']
    if len(matches) != 1:
        raise WorkspaceError('one existing private AI Trung folder required')
    folder = matches[0]
    existing = folder['definition'].get('include_chat_ids', [])
    ids = list(existing)
    for row in db.execute("SELECT * FROM snapshots WHERE account=? AND kind='group' ORDER BY chat_id", (config['target_account'],)):
        if eligible_group({'type': 'group', 'title': row['title'], 'username': row['handle']}, config) and int(row['chat_id']) not in ids:
            ids.append(int(row['chat_id']))
    if ids == existing:
        return {'status': 'folders_current'}
    if len(ids) > 95:
        raise WorkspaceError('AI Trung folder exceeds conservative capacity; manual split required')
    if not apply:
        return {'dry_run': True, 'action': 'folders', 'add_count': len(ids) - len(existing)}
    if not folder.get('revision'):
        raise WorkspaceError('folder revision required')
    put(db, 'folder_backup:' + str(folder['id']), json.dumps(folder, ensure_ascii=False))
    db.commit()
    value = remote(db, hub, config, 'update-folder', {'folder_id': folder['id'], 'patch': {'include_chat_ids': ids}, 'expected_revision': folder['revision'], 'account': config['target_account']}, now)
    if not isinstance(value, dict) or value.get('success') is not True:
        raise WorkspaceError('folder update outcome unconfirmed')
    return {'status': 'folder_updated', 'folder_id': folder['id'], 'add_count': len(ids) - len(existing)}


def queued_groups(db, statuses, scope=None):
    rows = db.execute('SELECT * FROM queue WHERE status IN (?,?) ORDER BY handle', statuses)
    return [row for row in rows if scope is None or (
        row['origin'] == 'seed' and (row['handle'], row['chat_id']) in scope
    )]


def run_action(connection, hub, config, command, apply=False, now=None, join_scope=None):
    db, now = connection, time.time() if now is None else float(now)
    db.row_factory = sqlite3.Row
    args = command if isinstance(command, argparse.Namespace) else parser().parse_args(shlex.split(command) if isinstance(command, str) else command)
    apply = apply or getattr(args, 'apply', False)
    source, target = safe_accounts(config)
    binding = json.dumps([source, target])
    if meta(db, 'accounts', binding) != binding:
        raise WorkspaceError('state belongs to different accounts; use a separate state file')
    put(db, 'accounts', binding)
    db.commit()
    cmd = args.command
    if cmd == 'status':
        counts = lambda table: dict(db.execute('SELECT status,COUNT(*) FROM ' + table + ' GROUP BY status').fetchall())
        snapshots = [dict(row) for row in db.execute('SELECT account,kind,COUNT(*) AS count FROM snapshots GROUP BY account,kind ORDER BY account,kind')]
        queued = [dict(row) for row in db.execute('SELECT handle,origin,status FROM queue ORDER BY handle')]
        return {'queue_counts': counts('queue'), 'queue': queued, 'outbox_counts': counts('outbox'), 'snapshots': snapshots, 'blocked_until': float(meta(db, 'blocked_until')), 'join_next_at': float(meta(db, 'join_next_at'))}
    if cmd == 'folders':
        if not db.execute('SELECT 1 FROM metadata WHERE key=?', ('snapshot:' + target,)).fetchone():
            raise WorkspaceError('complete target snapshot required; run sync first')
        return organize_groups(db, hub, config, now, apply)
    if cmd == 'approve':
        handle = normalize_handle(args.username)
        row = db.execute('SELECT status FROM queue WHERE handle=?', (handle,)).fetchone()
        if not row or row['status'] not in ('pending', 'approved'):
            raise WorkspaceError('only pending or approved queued groups may be approved')
        db.execute("UPDATE queue SET status='approved' WHERE handle=?", (handle,))
        db.commit()
        return {'handle': handle, 'status': 'approved', 'sending_permission': False}
    if cmd == 'queue-message':
        validate_message(args.text)
        recipient = destination(db, config, args.chat_id, args.kind)
        digest = hashlib.sha256(args.text.encode()).hexdigest()
        cursor = db.execute("INSERT INTO outbox(chat_id,kind,body,digest,status,created) VALUES (?,?,?,?,'pending',?)", (recipient, args.kind, args.text, digest, now))
        db.commit()
        return {'queued': cursor.lastrowid, 'recipient': recipient, 'digest': digest}
    if cmd == 'sync':
        gathered = {}
        for account in (source, target):
            for limit in (1000, 2000, 4000, 8000):
                rows = chat_rows(remote(db, hub, config, 'list-chats', {'account': account, 'limit': limit}, now))
                if len(rows) < limit:
                    break
            else:
                raise WorkspaceError('chat list reached 8000; incomplete snapshot rejected')
            gathered[account] = [(account, numeric_id(r.get('chat_id', r.get('id'))), category(r), str(r.get('title') or r.get('name') or '')[:512], normalize_handle(r.get('username')), int(r.get('muted') is True)) for r in rows]
        with db:
            for account, rows in gathered.items():
                db.execute('DELETE FROM snapshots WHERE account=?', (account,))
                db.executemany('INSERT INTO snapshots VALUES (?,?,?,?,?,?)', rows)
                put(db, 'snapshot:' + account, now)
            target_ids = {r[1] for r in gathered[target]}
            target_handles = {r[4] for r in gathered[target] if r[4]}
            for row in sorted(gathered[source], key=lambda r: (r[4], r[1])):
                chat = {'type': row[2], 'title': row[3], 'username': row[4]}
                if eligible_group(chat, config) and row[1] not in target_ids and row[4] not in target_handles:
                    db.execute("INSERT OR IGNORE INTO queue VALUES (?,?, 'seed','approved',?)", (row[4], row[3], row[1]))
            for queued in db.execute("SELECT handle,title FROM queue WHERE status IN ('approved','pending')").fetchall():
                if not eligible_group({'type': 'group', 'title': queued['title'], 'username': queued['handle']}, config):
                    db.execute("UPDATE queue SET status='excluded' WHERE handle=?", (queued['handle'],))
            for row in gathered[target]:
                if row[2] == 'group' and row[4]:
                    db.execute('UPDATE queue SET status=?,chat_id=? WHERE handle=? AND chat_id=?', ('joined' if row[5] else 'mute_pending', row[1], row[4], row[1]))
        return {'synced': {account: len(rows) for account, rows in gathered.items()}}
    if cmd == 'discover':
        keywords = config.get('keywords', [])
        if not keywords or not all(isinstance(k, str) and k.strip() for k in keywords):
            raise WorkspaceError('nonempty discovery keywords required')
        index = int(meta(db, 'keyword_index')) % len(keywords)
        put(db, 'keyword_index', (index + 1) % len(keywords))
        put(db, 'discovery_at', now)
        db.commit()
        rows = chat_rows(remote(db, hub, config, 'search-public-chats', {'query': keywords[index], 'limit': 20, 'account': target}, now))
        enriched, lookups = [], 0
        for row in rows:
            title = str(row.get('title') or row.get('name') or '')
            if category(row) in ('group', 'channel') and not normalize_handle(row.get('username')) and re.search(r'[\u3400-\u9fff]', title) and re.search(config.get('include_pattern', r'AI|GPT|人工智能'), title, re.I):
                if lookups >= 3 or category(row) != 'channel':
                    continue
                lookups += 1
                details = remote(db, hub, config, 'get-full-chat', {'chat_id': int(numeric_id(row.get('id'))), 'account': target}, now)
                handle = normalize_handle(details.get('username')) if isinstance(details, dict) else ''
                if not handle:
                    continue
                resolved = remote(db, hub, config, 'resolve-username', {'username': handle, 'account': target}, now)
                if not isinstance(resolved, dict) or resolved.get('megagroup') is not True or numeric_id(resolved.get('id')) != numeric_id(row.get('id')):
                    continue
                row = {'id': row['id'], 'username': handle, 'title': resolved.get('title', title), 'type': 'supergroup'}
            enriched.append(row)
        inserted = 0
        with db:
            for row in sorted(enriched, key=lambda r: normalize_handle(r.get('username'))):
                handle = normalize_handle(row.get('username'))
                if eligible_group(row, config) and not db.execute('SELECT 1 FROM snapshots WHERE account=? AND handle=?', (target, handle)).fetchone():
                    inserted += db.execute("INSERT OR IGNORE INTO queue VALUES (?,?,'discovery','pending',?)", (handle, str(row.get('title') or row.get('name') or '')[:512], numeric_id(row.get('chat_id', row.get('id'))))).rowcount
        return {'keyword_index': index, 'pending_added': inserted}
    if cmd in ('join', 'mute', 'send'):
        if float(meta(db, 'blocked_until')) > now:
            return {'status': 'blocked', 'until': float(meta(db, 'blocked_until'))}
        if not db.execute('SELECT 1 FROM metadata WHERE key=?', ('snapshot:' + target,)).fetchone():
            raise WorkspaceError('complete target snapshot required; run sync first')
    if cmd == 'mute':
        row = db.execute("SELECT * FROM queue WHERE status='mute_pending' ORDER BY handle LIMIT 1").fetchone()
        if not row:
            row = db.execute("SELECT * FROM snapshots WHERE account=? AND kind='group' AND muted=0 ORDER BY chat_id LIMIT 1", (target,)).fetchone()
        return mute_one(db, hub, config, now, row, apply) if row else {'status': 'nothing_to_mute'}
    if cmd == 'join':
        rows = queued_groups(db, ('approved', 'mute_pending'), join_scope)
        pending = next((row for row in rows if row['status'] == 'mute_pending'), None)
        if pending:
            return mute_one(db, hub, config, now, pending, apply)
        if float(meta(db, 'join_next_at')) > now:
            return {'status': 'paced', 'until': float(meta(db, 'join_next_at'))}
        if not rows:
            return {'status': 'nothing_to_join'}
        row = rows[0]
        if not apply:
            return {'dry_run': True, 'action': 'join', 'handle': row['handle']}
        if not eligible_group({'type': 'group', 'title': row['title'], 'username': row['handle']}, config):
            db.execute("UPDATE queue SET status='excluded' WHERE handle=?", (row['handle'],))
            db.commit()
            return {'status': 'excluded', 'handle': row['handle']}
        resolved = remote(db, hub, config, 'resolve-username', {'username': row['handle'], 'account': target}, now)
        if not isinstance(resolved, dict) or resolved.get('megagroup') is not True or not row['chat_id'] or numeric_id(resolved.get('id')) != row['chat_id']:
            db.execute("UPDATE queue SET status='unknown' WHERE handle=?", (row['handle'],))
            db.commit()
            raise WorkspaceError('queued handle no longer resolves to the same verified group')
        if not eligible_group({'type': 'group', 'title': resolved.get('title', ''), 'username': row['handle']}, config):
            db.execute("UPDATE queue SET status='excluded' WHERE handle=?", (row['handle'],))
            db.commit()
            return {'status': 'excluded', 'handle': row['handle']}
        with db:
            db.execute("UPDATE queue SET status='joining' WHERE handle=?", (row['handle'],))
            put(db, 'join_next_at', now + max(900, float(config.get('join_interval_seconds', 900))))
        try:
            value = remote(db, hub, config, 'subscribe-public-channel', {'channel': int(row['chat_id']), 'account': target}, now)
            if not explicit_success(value, 'join'):
                raise WorkspaceError('join outcome uncertain')
        except BaseException:
            db.execute("UPDATE queue SET status='unknown' WHERE handle=?", (row['handle'],))
            db.commit()
            raise
        db.execute("UPDATE queue SET status='mute_pending' WHERE handle=?", (row['handle'],))
        db.commit()
        pending = db.execute('SELECT * FROM queue WHERE handle=?', (row['handle'],)).fetchone()
        return {'action': 'join', 'status': 'joined', 'mute': mute_one(db, hub, config, now, pending, True)}
    if cmd == 'send':
        if config.get('sending_enabled') is not True:
            raise WorkspaceError('sending disabled')
        midnight = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
        cap = int(config.get('daily_send_limit', 0))
        attempts = db.execute('SELECT COUNT(*) FROM outbox WHERE attempted>=?', (midnight,)).fetchone()[0]
        if cap <= attempts:
            return {'status': 'daily_cap'}
        for row in db.execute("SELECT * FROM outbox WHERE status='pending' ORDER BY id").fetchall():
            try:
                recipient = destination(db, config, row['chat_id'], row['kind'], sending=True)
                validate_message(row['body'])
            except WorkspaceError:
                continue
            interval = max(10800, float(config.get('send_interval_seconds', 10800)))
            repeated = max(86400, float(config.get('repeat_window_seconds', 86400)))
            if db.execute("SELECT 1 FROM outbox WHERE attempted>? AND (chat_id=? OR (? IN ('group','channel') AND kind IN ('group','channel')))", (now - interval, recipient, row['kind'])).fetchone():
                continue
            if db.execute('SELECT 1 FROM outbox WHERE digest=? AND attempted>?', (row['digest'], now - repeated)).fetchone():
                continue
            if not apply:
                return {'dry_run': True, 'action': 'send', 'id': row['id'], 'recipient': recipient, 'digest': row['digest']}
            db.execute("UPDATE outbox SET status='sending',attempted=? WHERE id=?", (now, row['id']))
            db.commit()
            try:
                value = remote(db, hub, config, 'send-message', {'chat_id': int(recipient), 'message': row['body'], 'silent': True, 'account': target}, now)
                sent_id = message_id(value)
                if not sent_id:
                    raise WorkspaceError('send outcome uncertain; no message_id')
            except BaseException:
                db.execute("UPDATE outbox SET status='unknown' WHERE id=?", (row['id'],))
                db.commit()
                raise
            db.execute("UPDATE outbox SET status='sent',message_id=?,body='' WHERE id=?", (sent_id, row['id']))
            db.commit()
            return {'status': 'sent', 'id': row['id'], 'recipient': recipient, 'message_id': sent_id}
        return {'status': 'nothing_eligible'}
    raise WorkspaceError('unsupported action')


def send_status(path, config):
    result = {
        'sending_enabled': config.get('sending_enabled') is True,
        'direct_messages_enabled': config.get('direct_messages_enabled') is True,
        'configured_destinations': len(config.get('destinations', [])),
        'minimum_gap_seconds': max(10800, float(config.get('send_interval_seconds', 10800))),
        'daily_send_limit': int(config.get('daily_send_limit', 0)),
        'state_available': path.is_file(),
        'outbox': [],
    }
    if not result['state_available']:
        return result
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        binding = db.execute("SELECT value FROM metadata WHERE key='accounts'").fetchone()
        if binding is None or binding[0] != json.dumps(safe_accounts(config)):
            raise WorkspaceError('state belongs to different accounts; use a separate state file')
        rows = db.execute('SELECT kind,status,count(*),max(attempted) FROM outbox GROUP BY kind,status ORDER BY kind,status')
        result['outbox'] = [dict(kind=kind, status=status, count=count, last_attempt_at=latest)
                            for kind, status, count, latest in rows]
    return result


def parser():
    root = argparse.ArgumentParser(description='Consent-gated Telegram workspace through the installed 9Router MCP hub. Remote mutations require --apply.')
    root.add_argument('--config', default=str(Path(__file__).with_suffix('.json')))
    root.add_argument('--state', default=str(Path.home() / '.local/state/9router-telegram/kaito.sqlite3'))
    root.add_argument('--apply', action='store_true')
    commands = root.add_subparsers(dest='command', required=True)
    commands.add_parser('send-status')
    for name in ('sync', 'discover', 'status', 'join', 'mute', 'send', 'watch', 'join-approved', 'folders', 'approve', 'queue-message'):
        command = commands.add_parser(name)
        command.add_argument('--apply', action='store_true', default=argparse.SUPPRESS)
        if name == 'approve':
            command.add_argument('username')
        if name == 'queue-message':
            command.add_argument('kind', choices=('group', 'channel', 'direct'))
            command.add_argument('chat_id')
            command.add_argument('text')
    return root


def emit(value):
    print(json.dumps(value, ensure_ascii=True, sort_keys=True), flush=True)


def watch(db, hub, config, apply):
    next_sync, failures = 0, 0
    while True:
        now = time.time()
        blocked = float(meta(db, 'blocked_until'))
        if blocked > now:
            time.sleep(min(300, max(1, blocked - now)))
            continue
        try:
            if now >= next_sync:
                run_action(db, hub, config, 'sync')
                emit(run_action(db, hub, config, 'folders', apply=apply))
                next_sync = now + 3600
            if now - float(meta(db, 'discovery_at')) >= 3600:
                emit(run_action(db, hub, config, 'discover'))
            unmuted = db.execute("SELECT 1 FROM snapshots WHERE account=? AND kind='group' AND muted=0 LIMIT 1", (config['target_account'],)).fetchone()
            emit(run_action(db, hub, config, 'mute' if unmuted else 'join', apply=apply))
            if config.get('sending_enabled') is True:
                emit(run_action(db, hub, config, 'send', apply=apply))
            failures = 0
        except WorkspaceError:
            failures += 1
            emit({'status': 'paused', 'reason': 'action failed or remote cooldown; inspect status before retry'})
            if failures >= 3:
                raise WorkspaceError('watch stopped after three consecutive failures')
        time.sleep(300)


def join_approved(db, hub, config, apply):
    statuses = ('approved', 'mute_pending')
    scope = {(row['handle'], row['chat_id']) for row in queued_groups(db, statuses) if row['origin'] == 'seed'}
    source, target = safe_accounts(config)
    binding = json.dumps([source, target])
    if meta(db, 'accounts', binding) != binding:
        raise WorkspaceError('state belongs to different accounts; use a separate state file')
    if scope and not db.execute('SELECT 1 FROM metadata WHERE key=?', ('snapshot:' + target,)).fetchone():
        raise WorkspaceError('complete target snapshot required; run sync first')
    emit({'status': 'ready' if apply else 'preview', 'seed_count': len(scope), 'sending': False})
    if not apply:
        return
    failures = 0
    while queued_groups(db, statuses, scope):
        try:
            result = run_action(db, hub, config, ['join'], apply=True, join_scope=scope)
            emit(result)
            failures = 0
            if result['status'] in ('blocked', 'paced'):
                hub.close()
                time.sleep(max(1, result['until'] - time.time()))
            elif result['status'] == 'nothing_to_join':
                break
        except WorkspaceError as error:
            failures += 1
            emit({'status': 'paused', 'reason': str(error)})
            if failures >= 3:
                raise WorkspaceError('join-only worker stopped after three consecutive failures') from error
            hub.close()
            time.sleep(300)
    emit({'status': 'queue_finished', 'scope_count': len(scope)})


def stop_worker(signum, frame):
    raise KeyboardInterrupt


def main():
    signal.signal(signal.SIGTERM, stop_worker)
    args = parser().parse_args()
    db, hub, lock = None, None, None
    try:
        config = json.loads(Path(args.config).read_text())
        safe_accounts(config)
        path = Path(args.state).expanduser()
        if args.command == 'send-status':
            emit(send_status(path, config))
            return 0
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory = path.parent.stat()
        if path.parent.is_symlink() or directory.st_uid != os.getuid() or directory.st_mode & 0o077:
            raise WorkspaceError('state directory must be private and owned by current user')
        old_mask = os.umask(0o077)
        try:
            lock = os.open(str(path) + '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            os.fchmod(fd, 0o600)
            os.close(fd)
            db = sqlite3.connect(path)
            initialize_state(db)
            hub = Hub(config.get('hub_binary', str(Path.home() / '.local/bin/9router-mcp-hub')))
            if args.command == 'watch':
                watch(db, hub, config, args.apply)
            elif args.command == 'join-approved':
                join_approved(db, hub, config, args.apply)
            else:
                emit(run_action(db, hub, config, args, apply=args.apply))
        finally:
            os.umask(old_mask)
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        emit({'error': str(error) if isinstance(error, WorkspaceError) else 'configuration, state, lock, or transport failure', 'type': type(error).__name__})
        return 1
    finally:
        if hub:
            hub.close()
        if db:
            db.close()
        if lock is not None:
            os.close(lock)
    return 0


if __name__ == '__main__':
    sys.exit(main())
