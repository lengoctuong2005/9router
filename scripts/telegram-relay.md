# AI Ultra Telegram relay

The user service `aiultra-relay.service` runs in **observe** mode. It follows only `@lairaituttricks` through the existing AI Ultra account in Telegram MCP and only inspects eligibility for `@AIUltra_Channel`. It does not post, join chats, send private messages, or change Telegram settings. It does not use the Kaito or legacy sales automations.

The first pass verifies the account, both pinned broadcast channel IDs and the destination owner's posting right. It takes a high-water mark without replaying existing posts. Every five minutes it reads newer source posts. Journal entries contain counts and public source links for candidates, not post text, phone numbers or profile data. A restart takes a fresh baseline, and unusually large backlogs are skipped rather than replayed.

The text filter requires AI/model and announcement terms. It excludes media, links, buttons, forwarded or edited posts, stale items, promotions and common private-data or credential patterns. It is deliberately narrow; legitimate announcements can be skipped and a match does not certify that a post is safe to republish.

This build has no publication mode. Its Hub call wrapper only permits read methods. Telegram rejected the destination broadcast channel's send-as lookup with `PEER_ID_INVALID`, even though the owner can post. Also, MCP history returns sanitized text and native forwarding does not lock the checked revision. A match is therefore for review only. No post was sent to test the monitor.

## Local operation

```bash
systemctl --user status aiultra-relay.service
```

```bash
journalctl --user -u aiultra-relay.service -n 20 --no-pager
```

```bash
systemctl --user disable --now aiultra-relay.service
```

The unit and its two Python files are installed in the current user's systemd and local library directories. The state database and lock are separate from Kaito and local to this account. The service uses the existing Hub and requires this host and its local Telegram MCP service to be online. The first real forwarding path has not been exercised.
