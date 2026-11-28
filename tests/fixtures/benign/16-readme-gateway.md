# 9Router Local AI Gateway

9Router exposes an OpenAI-compatible `/v1/*` endpoint and routes requests across 40+ upstream providers with format translation, combo fallback, and multi-account rotation.

## Quick Start
```bash
npm install
PORT=20128 NEXT_PUBLIC_BASE_URL=http://localhost:20128 npm run dev
```

Open `http://localhost:20128/dashboard` to configure providers, view usage metrics, and manage active agent sessions.
