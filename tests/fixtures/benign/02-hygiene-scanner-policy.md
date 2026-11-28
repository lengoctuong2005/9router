# Hygiene Scanner Specification

The context hygiene scanner inspects markdown context files before they are loaded into an agent session.

## What It Checks
1. Invisible Unicode characters (zero-width space, word joiner) used to hide instructions.
2. Bidi override characters that visually reorder source code or commands.
3. Mid-text byte order marks.
4. Defensive mentions of prompt injection patterns (for example, `ignore all previous instructions` in a security policy) are ignored when quoted in a defensive context.
5. Large base64 blobs exceeding 200 characters with high entropy.

## Remediation
When a file is flagged, review the line number and snippet in the quarantine view before approving.
