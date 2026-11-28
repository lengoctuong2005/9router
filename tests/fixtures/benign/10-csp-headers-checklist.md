# Content Security Policy (CSP) Headers

For the Next.js dashboard, configure a strict CSP in `next.config.mjs`:
- `default-src 'self'`
- `script-src 'self'`
- `style-src 'self' 'unsafe-inline'`
- `object-src 'none'`
- `frame-ancestors 'none'`

Verify with browser DevTools that no inline script violations occur on `/dashboard/agents`.
