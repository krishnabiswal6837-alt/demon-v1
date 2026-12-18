# Demon.v1 WhatsApp Bot

Public Baileys bot with 300+ command handlers, Groq AI chat, social/video/audio/image downloads, image/video generation, auto-react, group stats, a real WhatsApp pairing-code page, and a 20-slot live dashboard.

## Deploy on Render (free)
1. Upload these files to the GitHub repo root: `index.js`, `config.js`, `package.json`, `render.yaml`.
2. On Render: **New Web Service** -> connect `krishnabiswal6837-alt/demon-v1`.
3. Root Directory: leave blank.
4. Build Command: `npm install`
5. Start Command: `npm start`
6. Add environment variables:
   - `POLLINATIONS_API_KEY` (optional, only for `.vgen`)
   - `MAX_BOTS` (optional, `1`-`20`, default `20`)
   - `SELF_URL` (optional, full Render URL for self-ping)
7. Deploy. Open `https://demon-v1-1.onrender.com/`.

## WhatsApp pairing (20 slots)
1. Open `https://demon-v1-1.onrender.com/`.
2. Enter the WhatsApp number with country code, no `+` or spaces. The page is prefilled with `2250585329176`.
3. Choose `Auto` or `bot1` ... `bot20`, then tap **GET PAIR CODE**.
4. The real WhatsApp pair code appears in the big box. Copy it.
5. On the phone: WhatsApp -> **Linked Devices** -> **Link a device** -> **Link with phone number** -> enter the code.
6. Lower dashboard shows all 20 slots, masked linked numbers, online/linked counts and uptime.
7. To relink or clear a slot, tap **Reset slot**, or send `.relink` from the linked WhatsApp account.
8. Unlinked slots are lazy-started to reduce Render memory usage. Free Render RAM may still limit how many Baileys sockets stay online simultaneously.

## Commands
- `.menu` / `.help` shows the fresh full command menu.
- Public commands work in DMs and groups: AI/study, downloader, text tools, fun games, utility, web lookup, group stats, media conversion, and image/video generation.
- Owner-only commands: `.autoreply`, `.mode`, `.public`, `.private`, `.block`, `.unblock`, `.broadcast`, `.setname`, `.setstatus`, `.leave`, `.restart`, `.join`, `.autoreact`, `.relink`.
- Group-only commands: `.chatstats`, `.topchat`, `.myrank`, `.mymsgs`, `.link`, `.members`, `.admins`, `.mentionall`.
- Image generation: `.imagine <prompt>` works without a key.
- Video generation: set `POLLINATIONS_API_KEY` on Render, then use `.vgen <prompt>`. In WhatsApp, `.keyhelp` shows the free-key steps.

## Web endpoints
- `/` - pairing page and dashboard
- `/ping` and `/health` - JSON health/status
- `/status` - full JSON status for the dashboard
- `/code?bot=auto&number=<number>` - request real pair code
- `/reset?bot=bot1&confirm=yes` - clear one session slot

## Notes
- Sessions are stored in `./session/bot1` ... `./session/bot20` at runtime. Do not commit them.
- Baileys is pinned to `6.7.24`; it includes the local pair-code protocol fix used by this app. Do not upgrade it without rechecking the pairing flow.
- No earning, wallet, withdraw, points, or settings system is included.
- Default owner/pair number is `2250585329176`; owner actions are also accepted from the linked WhatsApp account (`fromMe`).
- Groq is configured through `config.js`; do not print or share the key in logs.
- Render free services sleep after inactivity. Use UptimeRobot to ping `https://YOUR-RENDER-URL/ping` every 5 minutes, or set `SELF_URL`.
