'use strict';

const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const logger = pino({ level: 'silent' });

let autoReply = config.AUTO_REPLY;
const histories = new Map(); // jid -> [{role, content}]
const cooldowns = new Map(); // jid -> timestamp

function nowMs() {
  return Date.now();
}

function getUptime() {
  const sec = Math.floor(process.uptime());
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (h) parts.push(`${h}h`);
  if (m || h) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

function isOwner(jid, sock) {
  const sender = jidNormalizedUser(jid || '');
  const num = sender.split('@')[0].split(':')[0];
  const owner = String(config.OWNER_NUMBER || '').replace(/[^0-9]/g, '');
  const selfId = sock && sock.user ? jidNormalizedUser(sock.user.id) : '';
  const selfNum = selfId.split('@')[0].split(':')[0];
  return (owner && num === owner) || (selfNum && num === selfNum);
}

function normalizeNumber(num) {
  return String(num || '').replace(/[^0-9]/g, '');
}

function getText(msg) {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) ||
    (m.videoMessage && m.videoMessage.caption) ||
    (m.documentMessage && m.documentMessage.caption) ||
    (m.buttonsResponseMessage && m.buttonsResponseMessage.selectedButtonId) ||
    (m.listResponseMessage && m.listResponseMessage.singleSelectReply && m.listResponseMessage.singleSelectReply.selectedRowId) ||
    ''
  );
}

function getQuotedText(msg) {
  const ctx = msg.message && (msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo);
  const q = ctx && ctx.quotedMessage;
  if (!q) return '';
  return (
    q.conversation ||
    (q.extendedTextMessage && q.extendedTextMessage.text) ||
    (q.imageMessage && q.imageMessage.caption) ||
    (q.videoMessage && q.videoMessage.caption) ||
    ''
  );
}

function isReplyToBot(msg, sock) {
  const ctx = msg.message && (msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo);
  if (!ctx || !ctx.participant) return false;
  const botId = sock.user ? jidNormalizedUser(sock.user.id) : '';
  const botNum = botId.split('@')[0].split(':')[0];
  const p = jidNormalizedUser(ctx.participant);
  const pNum = p.split('@')[0].split(':')[0];
  return !!botNum && (p === botId || pNum === botNum);
}

function pushHistory(jid, role, content) {
  const arr = histories.get(jid) || [];
  arr.push({ role, content: String(content || '').slice(0, 2000) });
  const max = Math.max(0, config.MAX_HISTORY);
  while (arr.length > max) arr.shift();
  histories.set(jid, arr);
}

function getHistory(jid) {
  return histories.get(jid) || [];
}

function checkCooldown(jid) {
  const last = cooldowns.get(jid) || 0;
  const waitMs = config.COOLDOWN_SECONDS * 1000;
  const left = waitMs - (nowMs() - last);
  if (left > 0) return Math.ceil(left / 1000);
  cooldowns.set(jid, nowMs());
  return 0;
}

async function askGroq(jid, userText) {
  if (!config.GROQ_API_KEY || !String(config.GROQ_API_KEY).trim()) {
    console.log('[AI] GROQ_API_KEY is empty. Set it in config.js.');
    return 'AI is not set up yet. Please add the GROQ_API_KEY in config.js.';
  }

  const messages = [
    { role: 'system', content: config.SYSTEM_PROMPT },
    ...getHistory(jid),
    { role: 'user', content: userText }
  ];

  const body = {
    model: config.GROQ_MODEL,
    reasoning_effort: config.REASONING_EFFORT,
    messages,
    max_tokens: 600
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(config.GROQ_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.GROQ_API_KEY}`
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (_) { data = null; }

    if (!res.ok) {
      console.log('[AI] HTTP error:', res.status);
      console.log('[AI] Response body:', raw.slice(0, 1000));
      return 'AI is busy, try again in a moment 🙏';
    }

    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) {
      console.log('[AI] Empty answer. Body:', raw.slice(0, 1000));
      return 'AI is busy, try again in a moment 🙏';
    }
    return text.slice(0, 4000);
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? 'timeout' : (err && err.message ? err.message : String(err));
    console.log('[AI] Request failed:', reason);
    return 'AI is busy, try again in a moment 🙏';
  } finally {
    clearTimeout(timer);
  }
}

function buildMenu() {
  const info = config.section(`👑 ${config.toSmallCaps('bot info')}`, [
    config.line('owner', config.CREATOR_NAME),
    config.line('prefix', config.PREFIX),
    config.line('mode', config.MODE),
    config.line('ai reply', autoReply ? 'ON' : 'OFF'),
    config.line('status', 'Online 🟢'),
    config.line('uptime', getUptime())
  ]);
  const cmds = config.section(`📜 ${config.toSmallCaps('commands')}`, [
    `${config.PREFIX}menu - show this menu`,
    `${config.PREFIX}ai <question> - ask the AI`,
    `${config.PREFIX}autoreply on/off - toggle auto reply`,
    `${config.PREFIX}ping - check bot status`,
    `${config.PREFIX}owner - creator info`
  ]);
  const tip = config.section(`💡 ${config.toSmallCaps('tip')}`, [
    'Chat with me directly in DM when auto reply is ON.',
    'In groups, use .ai or reply to my message.'
  ]);
  return [config.header(), '', info, '', cmds, '', tip].join('\n');
}

function buildOwner() {
  return [
    config.header(),
    '',
    config.section(`👤 ${config.toSmallCaps('owner')}`, [
      config.line('name', config.CREATOR_NAME),
      config.line('info', config.CREATOR_INFO || 'N/A'),
      config.line('number', config.OWNER_NUMBER || 'N/A')
    ])
  ].join('\n');
}

function buildPing() {
  return [
    config.header(),
    '',
    config.section(`🏓 ${config.toSmallCaps('pong')}`, [
      config.line('status', 'Online 🟢'),
      config.line('uptime', getUptime()),
      config.line('mode', config.MODE),
      config.line('ai reply', autoReply ? 'ON' : 'OFF')
    ])
  ].join('\n');
}

async function sendText(sock, jid, text, quoted) {
  return sock.sendMessage(jid, { text }, { quoted });
}

async function sendMenu(sock, jid, quoted) {
  const caption = buildMenu();
  const image = config.BOT_IMAGE;
  if (image && /^https?:\/\//i.test(image)) {
    try {
      return await sock.sendMessage(jid, { image: { url: image }, caption }, { quoted });
    } catch (err) {
      console.log('[MENU] Image send failed, falling back to text:', err && err.message ? err.message : err);
    }
  }
  return sendText(sock, jid, caption, quoted);
}

async function handleCommand(sock, msg, from, senderJid, body, isGroup, isFromMe) {
  const lower = body.trim();
  const [cmdRaw, ...rest] = lower.split(/\s+/);
  const cmd = cmdRaw.slice(config.PREFIX.length).toLowerCase();
  const args = rest.join(' ').trim();
  const rawArgs = body.trim().slice(cmdRaw.length).trim();

  if (cmd === 'menu' || cmd === 'help' || cmd === 'start') {
    return sendMenu(sock, from, msg);
  }

  if (cmd === 'ping') {
    return sendText(sock, from, buildPing(), msg);
  }

  if (cmd === 'owner') {
    return sendText(sock, from, buildOwner(), msg);
  }

  if (cmd === 'autoreply') {
    if (!isFromMe && !isOwner(senderJid, sock)) {
      return sendText(sock, from, 'Only the owner can change auto reply.', msg);
    }
    const val = (args || '').toLowerCase();
    if (val === 'on') {
      autoReply = true;
      return sendText(sock, from, 'Auto reply is now ON ✅', msg);
    }
    if (val === 'off') {
      autoReply = false;
      return sendText(sock, from, 'Auto reply is now OFF ❌', msg);
    }
    return sendText(sock, from, `Auto reply is currently ${autoReply ? 'ON' : 'OFF'}. Use ${config.PREFIX}autoreply on/off`, msg);
  }

  if (cmd === 'ai' || cmd === 'ask') {
    const question = rawArgs;
    if (!question) {
      return sendText(sock, from, `Usage: ${config.PREFIX}ai <your question>`, msg);
    }
    return handleAI(sock, msg, from, senderJid, question);
  }

  return; // unknown command: ignore silently
}

async function handleAI(sock, msg, from, senderJid, question) {
  const left = checkCooldown(senderJid);
  if (left > 0) {
    return sendText(sock, from, `Please wait ${left}s before asking again.`, msg);
  }

  try {
    await sock.sendPresenceUpdate('composing', from);
  } catch (_) {}

  const answer = await askGroq(from, question);
  const isError = answer === 'AI is busy, try again in a moment 🙏' || answer === 'AI is not set up yet. Please add the GROQ_API_KEY in config.js.';
  if (!isError) {
    pushHistory(from, 'user', question);
    pushHistory(from, 'assistant', answer);
  }

  try {
    await sock.sendPresenceUpdate('paused', from);
  } catch (_) {}

  return sendText(sock, from, answer, msg);
}

async function handleIncoming(sock, msg) {
  try {
    if (!msg.message) return;
    if (msg.key && msg.key.remoteJid === 'status@broadcast') return;

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const senderJid = isGroup ? (msg.key.participant || msg.participant || '') : from;
    const isFromMe = !!msg.key.fromMe;

    const body = getText(msg).trim();
    if (!body) return;

    const isCommand = body.startsWith(config.PREFIX);

    // Ignore messages sent by the bot itself to avoid loops (allow fromMe commands like .autoreply)
    if (isFromMe && !isCommand) return;

    // Private mode: owner only
    if (String(config.MODE).toUpperCase() === 'PRIVATE' && !isOwner(senderJid, sock)) {
      if (isCommand) return sendText(sock, from, 'This bot is in private mode.', msg);
      return;
    }

    if (isCommand) {
      return handleCommand(sock, msg, from, senderJid, body, isGroup, isFromMe);
    }

    // Auto-reply behavior
    if (!autoReply) return;

    if (isGroup) {
      // In groups: only reply when someone replies to the bot's message
      if (isReplyToBot(msg, sock)) {
        const question = body;
        return handleAI(sock, msg, from, senderJid, question);
      }
      return;
    }

    // DM: reply to any normal message
    return handleAI(sock, msg, from, senderJid, body);
  } catch (err) {
    console.log('[HANDLER] Error:', err && err.stack ? err.stack : err);
  }
}

async function startBot() {
  if (!config.GROQ_API_KEY || !String(config.GROQ_API_KEY).trim()) {
    console.log('[WARN] GROQ_API_KEY is empty in config.js. AI replies will not work until you set it.');
  }

  const sessionDir = path.resolve(__dirname, config.SESSION_FOLDER);
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    markOnlineOnConnect: true,
    syncFullHistory: false
  });

  // Pairing code flow
  if (!state.creds.registered) {
    const pairNumber = normalizeNumber(config.PAIR_NUMBER);
    if (!pairNumber) {
      console.log('[PAIR] PAIR_NUMBER is empty in config.js. Set it (country code + number, no + or spaces) and restart.');
    } else {
      console.log(`[PAIR] Requesting pairing code for ${pairNumber} ...`);
      setTimeout(async () => {
        try {
          const code = await sock.requestPairingCode(pairNumber);
          console.log('========================================');
          console.log(`PAIRING CODE: ${code}`);
          console.log('Open WhatsApp > Linked Devices > Link a device > Link with phone number');
          console.log('========================================');
        } catch (err) {
          console.log('[PAIR] Failed to get pairing code:', err && err.message ? err.message : err);
        }
      }, 3000);
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'connecting') {
      console.log('[BOT] Connecting...');
    }
    if (connection === 'open') {
      const id = sock.user ? sock.user.id : 'unknown';
      console.log('========================================');
      console.log(`${config.BOT_NAME} is online!`);
      console.log(`Connected as: ${id}`);
      console.log(`Mode: ${config.MODE} | Prefix: ${config.PREFIX} | Auto reply: ${autoReply ? 'ON' : 'OFF'}`);
      console.log('========================================');
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : null;
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      console.log('[BOT] Connection closed. Status:', statusCode, 'Logged out:', loggedOut);
      if (loggedOut) {
        console.log('[BOT] Logged out. Delete the session folder and restart to link again.');
        process.exit(1);
      } else {
        const delay = 3000;
        console.log(`[BOT] Reconnecting in ${delay / 1000}s...`);
        setTimeout(() => {
          startBot().catch((err) => console.log('[BOT] Restart error:', err && err.message ? err.message : err));
        }, delay);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      await handleIncoming(sock, msg);
    }
  });

  return sock;
}

startBot().catch((err) => {
  console.log('[FATAL] Failed to start bot:', err && err.stack ? err.stack : err);
  process.exit(1);
});
