# Demon.v1 WhatsApp Bot

WhatsApp Baileys + Groq bot with 100+ commands, AI chat, downloads, image/video generation, auto-react, and a legendary web pairing page.

## Render deploy (free)
1. Upload these root files to GitHub repo root: `index.js`, `config.js`, `package.json`, `render.yaml`.
2. On Render: New Web Service -> connect repo.
3. Root Directory: leave blank.
4. Build Command: `npm install`
5. Start Command: `npm start`
6. Deploy. When live, open your Render URL.

## Legendary dashboard (multi-number)
1. Open `https://YOUR-RENDER-URL/` (example: `https://demon-v1-1.onrender.com/`).
2. Dashboard shows 8 bot slots, linked numbers (masked), online/linked count, uptime.
3. Enter number with country code (no + / space) in any slot -> **Get Code**.
4. WhatsApp: Linked Devices -> Link a device -> **Link with phone number** -> enter code.
5. Pair code is one-time per session. For same or different number again: press **Reset** on that slot, or send `.relink` from that linked WhatsApp.
6. Multiple numbers can run at same time (up to 8 slots per device/service).

## Free API keys from mobile
- Image generation is free without a key: `.imagine <prompt>`.
- Video generation needs a free Pollinations key:
  1. Open `https://enter.pollinations.ai/keys` in mobile browser.
  2. Sign in with Google or GitHub.
  3. Tap **Create key** / **Get API key** and copy it.
  4. On GitHub, open `config.js` and set `POLLINATIONS_API_KEY = 'YOUR_KEY'`.
  5. Commit the change, then redeploy on Render.
  6. Use `.vgen <prompt>`; free credits may require quests on the key portal.
- In WhatsApp, `.keyhelp` shows these steps.

## 80+ new commands
- Media/AI: `.imagine`, `.vgen`, `.genimg`, `.genvideo`, `.keyhelp`, `.apihelp`, `.ytmp4`, `.ytmp3`, `.dl`, `.song`
- Text/math: `.cmp`, `.vowels`, `.consonants`, `.initials`, `.acronym`, `.camel`, `.snake`, `.kebab`, `.titlecase`, `.sentencecase`, `.alternate`, `.mirror`, `.shuffle`, `.sortwords`, `.uniquewords`, `.charcodes`, `.unicode`, `.hex`, `.rgb`, `.hsv`, `.gcd`, `.lcm`, `.factorial`, `.fib`, `.prime`, `.roman`, `.percent`, `.tip`, `.discount`, `.age`, `.countdown`, `.weekday`, `.dateinfo`, `.timezone`, `.uuid`, `.hashcode`, `.qr`, `.color`, `.avatar`
- Data/tools: `.frombinary`, `.md5`, `.sha256`, `.duplicates`, `.sortnum`, `.sum`, `.avg`, `.median`, `.maxnum`, `.minnum`, `.otp`, `.lottery`, `.leet`, `.zalgo`, `.smallcaps`, `.ip`, `.urlencode`, `.urldecode`, `.slug`, `.countlines`, `.pangram`, `.palindrome`, `.bmi`, `.tocelsius`, `.tofahrenheit`, `.githubuser`
- Public APIs: `.catfact`, `.dogfact`, `.adviceapi`, `.trivia`, `.jokeapi`, `.quoteapi`, `.catimg`, `.dogimg`, `.foximg`, `.duckimg`
- Auto/session: `.autoreact smart`, `.react <emoji>`, `.autoreact off`, `.relink`

## Smart reactions and auto vibes
- Auto-react reads the message mood and picks from `🥲 🙏 😗 🤔 😂 😅 😘 🫥 👀 😶 ⚠️ 🥰 🫦 👅 👄 💦 ♥️ 💔`.
- Auto messages include roast, funny 😂, learning, teaching, and feels — in DMs and groups, without needing `.ai`.
- `.autoreact smart` restores mood-based emoji; `.react <emoji>` sets one fixed emoji.
- `.menu`/`.help` always sends a fresh menu message (with image + full text, split if needed).

## Keep alive (best effort, free)
- Render free services may sleep. Use UptimeRobot to ping `https://YOUR-RENDER-URL/ping` every 5 minutes.
- `SELF_URL` env var can also be set to your full Render URL.

## Notes
- Dashboard/status: `/` and `/status` (shows all slots)
- Pairing API: `/code?bot=bot1&number=<countrycode+number>`
- Reset slot API: `/reset?bot=bot1&confirm=yes`
- Sessions: `./session/bot1..bot8` (runtime only; do not commit)
- No WhatsApp number is hardcoded. Owner = linked WhatsApp account (fromMe). Public commands work for everyone in DM/GC.
