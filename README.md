# Demon.v1 WhatsApp Bot

WhatsApp Baileys + Groq bot with 100+ commands, AI chat, downloads, image/video generation, auto-react, and a legendary web pairing page.

## Render deploy (free)
1. Upload these root files to GitHub repo root: `index.js`, `config.js`, `package.json`, `render.yaml`.
2. On Render: New Web Service -> connect repo.
3. Root Directory: leave blank.
4. Build Command: `npm install`
5. Start Command: `npm start`
6. Deploy. When live, open your Render URL.

## Pair code + legendary dashboard (15 numbers)
1. Open `https://demon-v1-1.onrender.com/`.
2. Upar wale box me number daalo (country code ke saath, no + / space), slot `Auto` rakho ya specific slot select karo -> **Get Pair Code**.
3. Code yahin upar big box me dikhega. WhatsApp: Linked Devices -> Link a device -> **Link with phone number** -> code enter karo.
4. Neeche dashboard me 15 slots, linked numbers (masked), online/linked count, uptime dikhte hain.
5. Pair code one-time hai. Same/different number dobara link karne ke liye us slot ka **Reset / pair new number** dabao, ya linked WhatsApp se `.relink` bhejo.
6. 15 alag numbers ek hi website se run ho sakte hain. Unlinked slots lazily start hote hain (memory bachane ke liye).

## Free API keys from mobile
- Image generation is free without a key: `.imagine <prompt>`.
- Video generation needs a free Pollinations key:
  1. Open `https://enter.pollinations.ai/keys` in mobile browser.
  2. Sign in with Google or GitHub.
  3. Tap **Create key** / **Get API key** and copy it.
  4. Render Dashboard -> your service -> **Environment** -> Add `POLLINATIONS_API_KEY` = your copied key. (Key ko GitHub me commit mat karo.)
  5. Save changes; Render auto-redeploy hoga. Manual deploy: Clear build cache -> Deploy.
  6. Use `.vgen <prompt>`; free credits/quests key portal me milte hain.
- In WhatsApp, `.keyhelp` shows these steps.

## 80+ new commands
- GC stats/earning: `.chatstats`, `.topchat`, `.myrank`, `.mymsgs`, `.balance`, `.daily`, `.setpay`, `.withdraw`, `.withdrawstatus`, `.redeem`
- Web settings: pair-code form upar, 15-slot dashboard niche, earning/withdraw settings panel, withdraw approve/reject on web.

## Real earning / withdraw (manual payout)
1. Users earn points automatically: message/command/daily bonus (`.balance`, `.daily`).
2. User sets payout detail: `.setpay upi <id>` (or fampay/bank/phonepe/amazon/flipkart).
3. User requests withdraw: `.withdraw upi 500` or `.redeem amazon 500`.
4. Owner reviews requests on website Settings panel (`/settings`) and marks Paid/Reject. Payout is manual/real owner transfer (no fake auto money).

## Smart reactions and auto vibes
- Auto-react reads the message mood and picks from `🥲 🙏 😗 🤔 😂 😅 😘 🫥 👀 😶 ⚠️ 🥰 🫦 👅 👄 💦 ♥️ 💔`.
- Auto messages include roast, funny 😂, learning, teaching, and feels — in DMs and groups, without needing `.ai`.
- `.autoreact smart` restores mood-based emoji; `.autoreact off` disables it. `.react` hata diya gaya hai.
- `.menu`/`.help` always sends a fresh menu message (with image + full text, split if needed).

## Keep alive (best effort, free)
- Render free services may sleep. Use UptimeRobot to ping `https://YOUR-RENDER-URL/ping` every 5 minutes.
- `SELF_URL` env var can also be set to your full Render URL.

## Notes
- Dashboard/status: `/` and `/status` (shows all slots)
- Pairing API: `/code?bot=auto&number=<countrycode+number>` (or `bot1` … `bot15`)
- Reset slot API: `/reset?bot=bot1&confirm=yes`
- Sessions: `./session/bot1..bot15` (runtime only; do not commit)
- Optional env: `MAX_BOTS` (1-15, default 15), `POLLINATIONS_API_KEY`, `SELF_URL`
- No WhatsApp number is hardcoded. Owner = linked WhatsApp account (fromMe). Public commands work for everyone in DM/GC.
