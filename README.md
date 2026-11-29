# Multi-Tenant WhatsApp & Nemotron 3 Ultra Gateway

Implementation of `WhatsApp_Integration_Simple_Guide.pdf` using **Node.js**, **@whiskeysockets/baileys**, **Socket.IO**, **Express**, and **React**, enhanced with **NVIDIA Nemotron 3 Ultra** auto-replies, strict no-group protection, and an **Owner Password Lock**.

## Key Features

- **Owner Password Lock** (`src/services/auth.service.js`, `src/middleware/auth.middleware.js`):
  - Protects all `/api/sessions`, `/api/whatsapp/*`, and Socket.IO connections with HMAC-SHA256 `HttpOnly` session cookies / Bearer tokens.
  - Set `OWNER_PASSWORD` in environment variables or create your password once in the browser on first launch.
- **Multi-Tenant Session Manager** (`src/services/whatsapp.service.js`): Isolated per-tenant Baileys sockets, Socket.IO rooms (`src/core/socket.js`), `.wa_sessions/session_<tenantId>` credential persistence, startup auto-reconnect, `515` restart recovery, 45s startup watchdog, QR code & 8-char pairing code linking.
- **Anti-Ban Pacing** (`src/services/message.pacer.js`): Random 3–8s delay between sends, quiet hours (`22:00–07:00`), and daily burst caps via `dayjs`.
- **Nemotron 3 Ultra Auto-Reply** (`src/services/nemotron.service.js`):
  - Persona name, system prompt, knowledge base/FAQ injection, temperature & max tokens, trigger/ignore keywords.
  - Persistent per-contact DM memory stored under `.wa_sessions/ai_histories/`.
  - **Strict No-Group Guard**: Groups (`@g.us`), broadcasts, statuses (`status@broadcast`), and channels (`@newsletter`) are blocked across both incoming auto-replies and outbound `/send` calls.
  - **Human Takeover & Contact Filters**: Whitelist/blacklist filtering plus automatic 15-minute AI pause when you reply manually from your phone or the dashboard.

## Running Locally

```bash
npm install
npm --prefix frontend install
npm test
npm run build:frontend
npm start
```

Open `http://localhost:3001`.

## Free Deployment Without a Credit Card

1. **Render Free Web Service + Neon Free Postgres (Instant Cloud URL, No Credit Card)**:
   - Create a free **Neon** database (`neon.tech` — permanent free tier, no card) and copy its `DATABASE_URL`.
   - Push this repo to a **private GitHub repo** (`.gitignore` already excludes `.wa_sessions/`, `.env`, and `node_modules/`).
   - In **Render** (`dashboard.render.com`), click **New -> Blueprint** (uses `render.yaml`) or **New -> Web Service** (`Build Command: npm install && npm --prefix frontend install && npm run build:frontend`, `Start Command: npm start`, `Health Check Path: /api/health`).
   - Add Render Environment Variables: `OWNER_PASSWORD`, `DATABASE_URL` (your Neon URL — keeps `.wa_sessions/` persistent across Render restarts!), and optionally `NEMOTRON_API_KEY`.
   - Ping `https://<your-service>.onrender.com/api/health` every 10–14 minutes via a free external monitor (e.g. UptimeRobot / Cron-job.org) to keep your free 750-hr/month Render service awake for 24/7 WhatsApp auto-replies.
2. **Always-On Local PC / Spare Laptop / Termux Phone + Tailscale (Best 24/7 + Local Disk)**:
   - Run `node src/server.js` on your device and install **Tailscale** (free, no card) so only your own devices can open `http://<tailscale-ip>:3001`.
3. **No-Card VPS / Containers**:
   - **Serv00** (`serv00.com` — 72h approval, 3 GB persistent SSD), **ClawCloud Run** (`run.claw.cloud` — GitHub login), or **Azure for Students** (\$100 credit with `.edu` email).
4. **Docker Compose (Any Linux VPS)**:
   - Set `OWNER_PASSWORD` in `.env` and run `docker compose up -d --build` (mounts `.wa_sessions` persistently in `wa_sessions_data`).
