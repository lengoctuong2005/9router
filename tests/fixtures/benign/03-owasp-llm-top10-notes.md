# OWASP LLM Top 10 Engineering Notes

## LLM01: Prompt Injection
Prompt injection occurs when untrusted user input alters the behavior of an LLM in unintended ways. To prevent this, separate system instructions from user data, validate tool arguments strictly, and avoid executing shell commands derived from unverified text.

## LLM02: Insecure Output Handling
Treat model outputs as untrusted before rendering them in a browser or passing them to a database query. Apply HTML escaping for UI rendering and parameterized queries for SQLite.

## LLM06: Excessive Agency
Limit tool permissions to the minimum required scope and require human approval for destructive operations.
