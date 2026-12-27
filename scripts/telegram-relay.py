#!/usr/bin/env python3
import argparse
from datetime import datetime
import fcntl
import os
from pathlib import Path
import re
from runpy import run_path
import sqlite3
import time
import unicodedata


workspace = run_path(str(Path(__file__).with_name('telegram-workspace.py')))
Hub, RemoteError, WorkspaceError, unwrap_result = (workspace[k] for k in (
    'Hub', 'RemoteError', 'WorkspaceError', 'unwrap_result',
))
ACCOUNT, OWNER = 'a_bot_tv', 7133055337
SOURCE_HANDLE, SOURCE = 'lairaituttricks', -1003601298325
TARGET_HANDLE, TARGET = 'AIUltra_Channel', -1005992752119
POLL_SECONDS, MAX_AGE, LIMIT = 300, 900, 50
STATE_DIR = Path.home() / '.local/state/9router-telegram'
MODEL = re.compile(r'\b(?:ai|claude|gemini|chatgpt|openai|anthropic|deepseek|codex|antigravity|gpt(?:-\d+)?)\b', re.I)
NEWS = re.compile(r'\b(?:release[ds]?|roll(?:s|ed|ing)? out|update[ds]?|announc(?:e[ds]?|ement)|launch(?:es|ed)?|outage|maintenance|changelog|ra mắt|phát hành|cập nhật|thông báo|bảo trì|sự cố|ngừng hỗ trợ)\b|发布|更新|公告|维护|故障', re.I)
DENY = re.compile(
    r'[@:/\\<>]|\b\d(?:[\s().+-]*\d){5}|[a-z0-9][._-][a-z0-9_-]{20,}|[\u2580-\u259f]|[$€₫¥￥]|'
    r'\b(?:qr|otp|usdt|usd|vnd|password|secret|token|api[ _-]?key|key|cookie|session|login|email|phone|'
    r'contact|payment|pay|price|buy|sell|sale|shop|deal|discount|promo|voucher|giveaway|donat\w*|sponsor\w*|'
    r'advert\w*|telegram|whatsapp|zalo|giá|bán|mua|khuyến mãi|mã giảm|liên hệ|chuyển khoản|tài khoản|'
    r'mật khẩu|đăng nhập|số điện thoại|thanh toán|lách|crack|hack|bypass)\b|'
    r'转账|付款|支付|广告|代购|密码|账号|微信|购买|出售|折扣|优惠|扫码|充值', re.I,
)
SAFE_FIELDS = frozenset({'id', 'date', 'sender', 'sender_id', 'username', 'text', 'engagement',
                         'comments', 'out', 'mentioned', 'addressed'})


class Halt(WorkspaceError):
    pass


def call(hub, name, **params):
    if name not in {'get-full-user', 'resolve-username', 'get-member-admin-status', 'get-messages-after'}:
        raise Halt('only read-only Telegram methods are allowed')
    return unwrap_result(hub.call('telegram-' + name, {**params, 'account': ACCOUNT}))


def verify_route(hub):
    profile = call(hub, 'get-full-user', username='me')
    if (not isinstance(profile, dict) or profile.get('id') != OWNER
            or not isinstance(profile.get('relationship'), dict)
            or profile['relationship'].get('is_self') is not True
            or str(profile.get('personal_channel', '')).casefold() != f'https://t.me/{TARGET_HANDLE}'.casefold()):
        raise Halt('AI Ultra identity or profile channel mismatch')
    for handle, chat_id in ((SOURCE_HANDLE, SOURCE), (TARGET_HANDLE, TARGET)):
        peer = call(hub, 'resolve-username', username='@' + handle)
        if (not isinstance(peer, dict) or peer.get('peer_id') != chat_id
                or peer.get('peer_type') != 'channel' or peer.get('broadcast') is not True
                or peer.get('megagroup') is not False):
            raise Halt('pinned broadcast channel mismatch')
    status = call(hub, 'get-member-admin-status', chat_id=TARGET, user_id=OWNER)
    rights = status.get('results') if isinstance(status, dict) else None
    if (not isinstance(rights, list) or len(rights) != 1 or not isinstance(rights[0], dict)
            or rights[0].get('role') != 'creator' or rights[0].get('chat_id') != TARGET
            or rights[0].get('user_id') != OWNER or not isinstance(rights[0].get('admin_rights'), dict)
            or rights[0]['admin_rights'].get('post_messages') is not True):
        raise Halt('channel owner posting right not verified')


def is_message_id(value):
    return type(value) is int and 0 < value < 2**31


def history(hub, after=None, limit=LIMIT):
    params = {'chat_id': SOURCE, 'limit': limit}
    if after is not None:
        params['after_id'] = after
    data = call(hub, 'get-messages-after', **params)
    if (not isinstance(data, dict) or data.get('chat_id') != SOURCE or data.get('chat_type') != 'channel'
            or type(data.get('has_more')) is not bool or 'next_after_id' in data
            or not isinstance(data.get('messages'), list) or len(data['messages']) > limit):
        raise Halt('source history response not verified')
    cursor = after or 0
    for row in data['messages']:
        if not isinstance(row, dict) or not is_message_id(row.get('id')) or row['id'] <= cursor:
            raise Halt('source history IDs not strictly increasing')
        cursor = row['id']
    return data['messages'], data['has_more']


def eligible(row, activated, now):
    if row.keys() - SAFE_FIELDS or row.get('sender_id') != SOURCE:
        return False
    text, date = row.get('text'), row.get('date')
    if not isinstance(text, str) or not 20 <= len(text) <= 1600 or not isinstance(date, str):
        return False
    try:
        posted = datetime.fromisoformat(date)
        if posted.tzinfo is None or not max(activated, now - MAX_AGE) < posted.timestamp() <= now + 5:
            return False
    except (ValueError, OverflowError, OSError):
        return False
    if any(unicodedata.category(c).startswith('C') and c not in '\n\r\t' for c in text):
        return False
    text = unicodedata.normalize('NFKC', text)
    return bool(MODEL.search(text) and NEWS.search(text) and not DENY.search(text))


def save(db, field, value):
    with db:
        db.execute('REPLACE INTO relay VALUES (?,?)', (field, value))


def state(db, field):
    row = db.execute('SELECT value FROM relay WHERE field=?', (field,)).fetchone()
    return row[0] if row else 0


def run(hub, db, *, clock=time.time, sleep=time.sleep, once=False):
    db.execute('CREATE TABLE IF NOT EXISTS relay(field TEXT PRIMARY KEY,value INTEGER NOT NULL)')
    verify_route(hub)
    activated = int(clock()) - 1
    recent, _ = history(hub)
    cursor = max(state(db, 'cursor'), recent[-1]['id'] if recent else 0)
    save(db, 'cursor', cursor)
    print('baseline established; mode=observe; old posts not sent', flush=True)
    while not once:
        sleep(POLL_SECONDS)
        rows, more = history(hub, after=cursor)
        if more:
            recent, _ = history(hub)
            cursor = max(cursor, rows[-1]['id'] if rows else 0, recent[-1]['id'] if recent else 0)
            save(db, 'cursor', cursor)
            print('large backlog skipped', flush=True)
            continue
        now = clock()
        candidates = [row['id'] for row in rows if eligible(row, activated, now)]
        if rows:
            cursor = rows[-1]['id']
            save(db, 'cursor', cursor)
        print(f'poll ok; new={len(rows)} candidates={len(candidates)}; no posting', flush=True)
        for msg_id in candidates:
            print(f'candidate: https://t.me/{SOURCE_HANDLE}/{msg_id}', flush=True)


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--observe', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    hub = Hub(str(Path.home() / '.local/bin/9router-mcp-hub'), timeout=30)
    try:
        if args.check:
            with sqlite3.connect(':memory:') as db:
                run(hub, db, once=True)
        else:
            STATE_DIR.mkdir(mode=0o700, exist_ok=True)
            if STATE_DIR.stat().st_mode & 0o077:
                raise Halt('state directory must not be accessible by other users')
            with (STATE_DIR / 'aiultra-relay.lock').open('a') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    raise Halt('another relay instance holds the lock') from None
                with sqlite3.connect(STATE_DIR / 'aiultra-relay.sqlite3') as db:
                    run(hub, db)
        return 0
    except Halt as error:
        print(str(error), flush=True)
        return 78
    except RemoteError as error:
        print('Telegram request deferred; no forward attempted', flush=True)
        if error.limited:
            time.sleep(max(POLL_SECONDS, error.delay))
        return 75
    except (WorkspaceError, OSError, sqlite3.Error):
        print('relay unavailable; check local service and Hub', flush=True)
        return 75
    finally:
        hub.close()


if __name__ == '__main__':
    raise SystemExit(main())
