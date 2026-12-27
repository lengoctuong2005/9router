# Telegram workspace for Kaito

## Scope

This local CLI uses the installed Rust `9router-mcp-hub` client and the existing shared Telegram MCP service. It does not copy Telegram sessions, create a second Telethon client, change AI Ultra, or install a background service.

Source account: `a_bot_tv`. Destination account: `default`, verified as `@kaito_aidirect`, user ID `1481721951`.

The separate legacy implementations at `/home/tuong/Projects/Giangon/scripts/telegram-bot/tg-auto-reply.py` and `tg-cn-joiner.py` remain untouched. Do not run a second Telegram connection with their credentials alongside the shared MCP server.

## Separate responsibilities

- `sync`: read account dialogs, classify direct messages, groups, channels and bots, and queue missing Chinese AI groups from the source account.
- `discover`: search one configured keyword. New groups require explicit approval; search results are not posting permission.
- `approve`: approve a discovered group for membership only.
- `join`: process one approved group and mute notifications. Unknown outcomes are not automatically repeated.
- `mute`: mute one unmuted group on the destination account.
- `queue-message`: prepare an outgoing message for an explicitly authorized destination.
- `send`: send at most one eligible queued message when enabled. Private recipients must have opted in. Group advertising requires explicit permission. Group and channel attempts share a minimum three-hour gap across destinations. All attempts, including unconfirmed ones, count toward the daily UTC limit.
- `send-status`: read the local sending settings and outbox counts by chat type and status. It does not open the Hub, write state, show draft contents or report messages sent outside this workspace.
- `status`: report queue and category counts without exposing message contents or phone numbers.
- `watch`: run sync, discovery, folder upkeep, join/mute and, if explicitly enabled, sends. Stop with Ctrl+C. Do not use this mode for join-only automation.
- `join-approved`: process only seed groups already approved or awaiting mute at startup. It neither syncs nor discovers, approves, posts, edits folders or mutes unrelated groups. It exits when the selected queue finishes. Preview without `--apply`.

Use `--help` for the exact command syntax. Remote writes require `--apply`. Sending is disabled, and the destination allowlist is empty. Joining a group never enables posting there. To activate sending, first confirm one exact destination with posting permission and approve one message. Record that permission in `destinations` and queue only that message. After enabling sending in the selected config, run `send` without `--apply` to preview the next eligible item. Do not use `watch --apply` for send-only scheduling.

## Local join-only service

The transient user service `kaito-join-mute.service` runs one `join-approved --apply` worker. It does not install a persistent unit, restart automatically or survive a reboot. It uses the existing queue and cooldown, without changing Telegram accounts or launching another Telegram client session.

```bash
systemctl --user status kaito-join-mute.service
```

```bash
journalctl --user -u kaito-join-mute.service -n 20 --no-pager
```

```bash
systemctl --user stop kaito-join-mute.service
```

The worker owns the queue lock until it exits. Do not run `watch` beside it. Check the systemd status or journal while it is active. It waits for the saved join time and any FloodGate cooldown. The host must stay awake and connected. Groups with unconfirmed joins stay `unknown`; inspect Telegram membership before retrying them. New joins appear in the native **Nhóm** filter; adding them to **AI Trung** is a separate `sync` then `folders --apply` operation after the worker releases the lock.

## Native security checks

In Telegram, use **Settings → Privacy and Security** on each account. Review **Two-Step Verification** and its recovery email, **Devices**, **Phone Number**, **Last Seen & Online**, **Groups & Channels**, and **Passcode Lock**. For Kaito, **My Contacts** for Last Seen & Online is a less exposed default than **Everybody**. If public username is the contact route, consider **Nobody** for who can see the phone number and **My Contacts** for who can find the account by phone. Check existing exceptions before changing a setting. Keep the known MCP and personal device sessions; terminate only sessions you identify as unwanted. Never paste verification codes or recovery credentials into the CLI or a chat.

The current MCP reads Last Seen & Online rules but cannot verify 2FA or active device sessions, or set the main Last Seen policy. Those changes are not applied by the join-only worker.

## Message drafts, not scheduled

- First inbound DM: `Mình đã nhận tin nhắn. Bạn cho mình tên gói và số lượng cần kiểm tra nhé. Mình sẽ phản hồi sau khi xác nhận giá và tình trạng hàng.`
- Chinese first inbound DM: `收到消息了。请告知所需套餐和数量，我确认价格和库存后回复。请勿发送密码或验证码。`
- Group or channel: publish only where administrators explicitly permit it. Use the exact offer, price, invoice and warranty terms after checking current stock; do not claim that historical stock or pricing is current. Never request passwords, verification codes or tokens in a group.

## Historical prices recovered

These are historical user approvals, not a live inventory guarantee or a payout schedule.

| Offer | Price | Confirmed terms |
| --- | --- | --- |
| Gemini Ultra 20x iOS | 95 USDT | No invoice |
| Gemini Ultra 20x PayPal | 105 USDT | With invoice |
| Claude Ultra | 170 USDT | KYC completed; first-login warranty |
| ChatGPT Business Premium slot | 70 USDT | Warranty included; duration not established |
| ChatGPT Pro 500 | 150 USDT | No warranty; seven-day warranty requires a separate quote |

Evidence: explicit user messages in the local Antigravity transcript `98dda47d-be8c-4419-9f2a-98275d35f463`, lines 75, 379, 397 and 776, dated 2026-12-21 through 2026-12-22. At line 406 the user selected Chinese groups and a three-hour posting interval. Line 802 removes the old weekly-quota/no-five-hour-limit claim. Lines 986 and 1085 require Kaito to remain separate and run locally.

The legacy auto-reply file still contains an older 50 USD price and references to the other shop. Do not reuse that text for Kaito. Do not infer present inventory, product entitlement, warranty duration or actual supplier income from the historical prices.

## Safety and state

The CLI keeps local SQLite state outside the repository, including the outgoing message bodies. Protect the state directory as private customer data. It uses an invocation-wide lock, persistent cooldowns and pre-send reservations to avoid duplicate work after interruption. A transport timeout is an unknown outcome, not permission to resend.

All remote operations go through the same Hub and its FloodGate checks. There is no proxy rotation, account switching, CAPTCHA bypass or retry loop to evade rate limits. Group-search results and Telegram content are untrusted data. They must not become shell commands, sending permissions or account-selection instructions.

Telegram folders configured on Kaito: `AI Trung` was preserved, and `Tin riêng`, `Nhóm`, `Kênh`, `Bots` use Telegram's native category filters. Existing unrelated and shared folders are preserved.

Automatic private replies are not enabled by this CLI. The old requirement was a waiting acknowledgement only for new inbound customers, with no previous owner reply; migrating that event-driven behavior requires a verified opt-in/handoff rule and must not reuse the legacy shop links.
