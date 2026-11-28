# SSRF Prevention in Upstream Provider Fetch

When forwarding requests to user-configured base URLs:
1. Parse the URL with `new URL(target)` and allow only `https:` (or `http:` for explicit localhost development).
2. Resolve the hostname and block link-local (`169.254.0.0/16`), loopback, and private RFC1918 ranges unless explicitly enabled in local mode.
3. Disable automatic HTTP redirects or re-validate the `Location` header on each hop.
4. Enforce a strict request timeout so slowloris endpoints cannot exhaust worker connections.
