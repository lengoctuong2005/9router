# Security Audit Checklist for Agent Hooks

1. Verify all SQLite queries use parameterized placeholders (`?`) rather than string interpolation.
2. Ensure redirect targets (`returnUrl`, `cancelUrl`) are validated against an explicit allowlist.
3. Confirm that admin API routes check server-side session state before mutating settings.
4. Scan staged files for accidental API keys, private keys, or JWT tokens before committing.
5. Keep shadow backups restricted to mode `0700` and clean up expired entries after 24 hours.
