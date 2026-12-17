# Demon.v1 WhatsApp Bot

WhatsApp Baileys + Groq bot with 100+ commands, AI chat, downloads, and a web pairing page.

## Render deploy (free)
1. Upload these root files to GitHub repo root: `index.js`, `config.js`, `package.json`, `render.yaml`.
2. On Render: New Web Service -> connect repo.
3. Root Directory: leave blank.
4. Build Command: `npm install`
5. Start Command: `npm start`
6. Deploy. When live, open your Render URL.

## Pairing website (real WhatsApp link)
1. Open `https://YOUR-RENDER-URL/` in browser.
2. Enter your WhatsApp number with country code (no + / space) and click **Get Pair Code**.
3. On WhatsApp: Linked Devices -> Link a device -> **Link with phone number**.
4. Enter the code shown on the website.

## Keep alive (best effort, free)
- Render free services may sleep. Use UptimeRobot to ping `https://YOUR-RENDER-URL/ping` every 5 minutes.
- `SELF_URL` env var can also be set to your full Render URL.

## Notes
- Bot status: `/status` and `/health`
- Pairing API: `/code?number=<your number with country code>`
- Session folder is created at runtime (`./session`); do not commit secrets/sessions.
