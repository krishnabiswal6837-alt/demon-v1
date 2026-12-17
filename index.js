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
const http = require('http');
const config = require('./config');

const logger = pino({ level: 'silent' });

process.on('uncaughtException', (err) => console.log('[UNCAUGHT]', err && err.stack ? err.stack : err));
process.on('unhandledRejection', (err) => console.log('[UNHANDLED]', err && err.stack ? err.stack : err));

let autoReply = config.AUTO_REPLY;
let mode = String(config.MODE || 'PUBLIC').toUpperCase();
const histories = new Map(); // jid -> [{role, content}]
const cooldowns = new Map(); // jid -> timestamp
const startTime = Date.now();
let lastPairingCode = '';
let lastPairingError = '';
let lastPairingAt = '';
let botStatus = 'starting';
let connectedUser = '';
let sockRef = null;
let requestPairCode = async () => ({ ok:false, error:'Not ready' });

function nowMs() { return Date.now(); }

function getUptime() {
  const sec = Math.floor((Date.now() - startTime) / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m || h || d) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

function isOwner(jid, sock) {
  const sender = jidNormalizedUser(jid || '');
  const num = sender.split('@')[0].split(':')[0];
  const owner = String(config.OWNER_NUMBER || '').replace(/[^0-9]/g, '');
  const selfId = sock && sock.user ? jidNormalizedUser(sock.user.id) : '';
  const selfNum = selfId.split('@')[0].split(':')[0];
  const lid = sender.split('@')[1] === 'lid' ? num : '';
  return (owner && num === owner) || (selfNum && num === selfNum);
}

function normalizeNumber(num) { return String(num || '').replace(/[^0-9]/g, ''); }

function unwrapMessage(m) {
  if (!m) return m;
  if (m.ephemeralMessage && m.ephemeralMessage.message) return unwrapMessage(m.ephemeralMessage.message);
  if (m.viewOnceMessage && m.viewOnceMessage.message) return unwrapMessage(m.viewOnceMessage.message);
  if (m.viewOnceMessageV2 && m.viewOnceMessageV2.message) return unwrapMessage(m.viewOnceMessageV2.message);
  if (m.viewOnceMessageV2Extension && m.viewOnceMessageV2Extension.message) return unwrapMessage(m.viewOnceMessageV2Extension.message);
  if (m.documentWithCaptionMessage && m.documentWithCaptionMessage.message) return unwrapMessage(m.documentWithCaptionMessage.message);
  return m;
}

function getText(msg) {
  const m = unwrapMessage(msg.message);
  if (!m) return '';
  return (
    m.conversation ||
    (m.extendedTextMessage && m.extendedTextMessage.text) ||
    (m.imageMessage && m.imageMessage.caption) ||
    (m.videoMessage && m.videoMessage.caption) ||
    (m.documentMessage && m.documentMessage.caption) ||
    (m.buttonsResponseMessage && m.buttonsResponseMessage.selectedButtonId) ||
    (m.listResponseMessage && m.listResponseMessage.singleSelectReply && m.listResponseMessage.singleSelectReply.selectedRowId) ||
    (m.templateButtonReplyMessage && m.templateButtonReplyMessage.selectedId) ||
    ''
  );
}

function getQuotedText(msg) {
  const ctx = msg.message && msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo;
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
  const ctx = msg.message && msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo;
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
function getHistory(jid) { return histories.get(jid) || []; }

function checkCooldown(jid) {
  const last = cooldowns.get(jid) || 0;
  const waitMs = config.COOLDOWN_SECONDS * 1000;
  const left = waitMs - (nowMs() - last);
  if (left > 0) return Math.ceil(left / 1000);
  cooldowns.set(jid, nowMs());
  return 0;
}

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
function cleanNum(n) { const x = Number(n); return Number.isFinite(x) ? x : null; }

async function sendText(sock, jid, text, quoted) {
  return sock.sendMessage(jid, { text: String(text) }, { quoted });
}

async function sendMenu(sock, jid, quoted) {
  const caption = buildMenu();
  const image = config.BOT_IMAGE;
  if (image && /^https?:\/\//i.test(image)) {
    try { return await sock.sendMessage(jid, { image: { url: image }, caption }, { quoted }); }
    catch (e) { console.log('[MENU] image failed:', e && e.message); }
  }
  return sendText(sock, jid, caption, quoted);
}

function timeStr() {
  try { return new Date().toLocaleTimeString('en-US', { timeZone: config.TIMEZONE, hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  catch (_) { return new Date().toISOString().slice(11, 19); }
}
function dateStr() {
  try { return new Date().toLocaleDateString('en-GB', { timeZone: config.TIMEZONE, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }); }
  catch (_) { return new Date().toISOString().slice(0, 10); }
}
function dayStr() {
  try { return new Date().toLocaleDateString('en-GB', { timeZone: config.TIMEZONE, weekday: 'long' }); }
  catch (_) { return ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][new Date().getDay()]; }
}

async function askGroq(jid, userText, systemExtra) {
  if (!config.GROQ_API_KEY || !String(config.GROQ_API_KEY).trim()) {
    console.log('[AI] GROQ_API_KEY is empty.');
    return 'AI is not set up yet. Please add the GROQ_API_KEY in config.js.';
  }
  const system = systemExtra ? (config.SYSTEM_PROMPT + '\n\n' + systemExtra) : config.SYSTEM_PROMPT;
  const messages = [
    { role: 'system', content: system },
    ...getHistory(jid),
    { role: 'user', content: userText }
  ];
  const body = { model: config.GROQ_MODEL, messages, max_tokens: 600 };
  if (config.REASONING_EFFORT) body.reasoning_effort = config.REASONING_EFFORT;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(config.GROQ_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${config.GROQ_API_KEY}` },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const raw = await res.text();
    let data = null; try { data = JSON.parse(raw); } catch (_) {}
    if (!res.ok) {
      console.log('[AI] HTTP error:', res.status);
      console.log('[AI] Body:', raw.slice(0, 800));
      return 'AI is busy, try again in a moment 🙏';
    }
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) { console.log('[AI] Empty. Body:', raw.slice(0, 800)); return 'AI is busy, try again in a moment 🙏'; }
    return text.slice(0, 4000);
  } catch (err) {
    console.log('[AI] Failed:', err && err.name === 'AbortError' ? 'timeout' : (err && err.message || err));
    return 'AI is busy, try again in a moment 🙏';
  } finally { clearTimeout(timer); }
}

function buildMenu() {
  const info = config.section(`👑 ${config.toSmallCaps('bot info')}`, [
    config.line('owner', config.CREATOR_NAME),
    config.line('prefix', config.PREFIX),
    config.line('mode', mode),
    config.line('ai reply', autoReply ? 'ON' : 'OFF'),
    config.line('status', 'Online 🟢'),
    config.line('uptime', getUptime())
  ]);

  const general = config.section(`📌 ${config.toSmallCaps('general')}`, [
    `${config.PREFIX}menu  ${config.PREFIX}help  ${config.PREFIX}ping`,
    `${config.PREFIX}alive  ${config.PREFIX}owner  ${config.PREFIX}info`,
    `${config.PREFIX}runtime  ${config.PREFIX}time  ${config.PREFIX}date`,
    `${config.PREFIX}day  ${config.PREFIX}about  ${config.PREFIX}rules`,
    `${config.PREFIX}support  ${config.PREFIX}repo  ${config.PREFIX}script`,
    `${config.PREFIX}donate  ${config.PREFIX}report  ${config.PREFIX}feedback`
  ]);

  const ai = config.section(`🤖 ${config.toSmallCaps('ai & study')}`, [
    `${config.PREFIX}ai  ${config.PREFIX}ask  ${config.PREFIX}explain`,
    `${config.PREFIX}code  ${config.PREFIX}fix  ${config.PREFIX}debug`,
    `${config.PREFIX}example  ${config.PREFIX}quiz  ${config.PREFIX}translate`,
    `${config.PREFIX}define  ${config.PREFIX}summary  ${config.PREFIX}math`,
    `${config.PREFIX}study  ${config.PREFIX}hint  ${config.PREFIX}steps`,
    `${config.PREFIX}python  ${config.PREFIX}js  ${config.PREFIX}html`,
    `${config.PREFIX}css  ${config.PREFIX}clearai`
  ]);

  const download = config.section(`📥 ${config.toSmallCaps('download')}`, [
    `${config.PREFIX}dl <link>  ${config.PREFIX}fb <link>`,
    `${config.PREFIX}ig <link>  ${config.PREFIX}tiktok <link>`,
    `${config.PREFIX}tt <link>  ${config.PREFIX}twitter <link>`,
    `${config.PREFIX}pinterest <link>  ${config.PREFIX}mediafire <link>`,
    `${config.PREFIX}ytmp4 <link>  ${config.PREFIX}ytmp3 <link>`,
    `${config.PREFIX}song <name>  ${config.PREFIX}play <name>`,
    `${config.PREFIX}video <name>  ${config.PREFIX}img <name>`
  ]);

  const tools = config.section(`🛠 ${config.toSmallCaps('tools')}`, [
    `${config.PREFIX}calc  ${config.PREFIX}echo  ${config.PREFIX}say`,
    `${config.PREFIX}upper  ${config.PREFIX}lower  ${config.PREFIX}reverse`,
    `${config.PREFIX}length  ${config.PREFIX}count  ${config.PREFIX}trim`,
    `${config.PREFIX}repeat  ${config.PREFIX}base64  ${config.PREFIX}unbase64`,
    `${config.PREFIX}binary  ${config.PREFIX}random  ${config.PREFIX}pick`,
    `${config.PREFIX}password  ${config.PREFIX}quote  ${config.PREFIX}joke`,
    `${config.PREFIX}fact`
  ]);

  const fun = config.section(`🎮 ${config.toSmallCaps('fun')}`, [
    `${config.PREFIX}dice  ${config.PREFIX}coin  ${config.PREFIX}rate`,
    `${config.PREFIX}8ball  ${config.PREFIX}meme  ${config.PREFIX}rps`,
    `${config.PREFIX}ship  ${config.PREFIX}truth  ${config.PREFIX}dare`,
    `${config.PREFIX}advice  ${config.PREFIX}compliment  ${config.PREFIX}roast`,
    `${config.PREFIX}choose  ${config.PREFIX}number  ${config.PREFIX}flip`
  ]);

  const text = config.section(`✨ ${config.toSmallCaps('text & style')}`, [
    `${config.PREFIX}bold  ${config.PREFIX}italic  ${config.PREFIX}mono`,
    `${config.PREFIX}strike  ${config.PREFIX}fancy  ${config.PREFIX}tiny`,
    `${config.PREFIX}wave  ${config.PREFIX}space  ${config.PREFIX}emoji`,
    `${config.PREFIX}tag`
  ]);

  const util = config.section(`⚙ ${config.toSmallCaps('utility')}`, [
    `${config.PREFIX}sticker  ${config.PREFIX}toimg  ${config.PREFIX}vv`,
    `${config.PREFIX}profile  ${config.PREFIX}groupinfo  ${config.PREFIX}link`,
    `${config.PREFIX}jid  ${config.PREFIX}whoami  ${config.PREFIX}botstatus`,
    `${config.PREFIX}weather  ${config.PREFIX}wiki  ${config.PREFIX}google`,
    `${config.PREFIX}github  ${config.PREFIX}npm  ${config.PREFIX}short`
  ]);

  const admin = config.section(`🔒 ${config.toSmallCaps('admin (owner)')}`, [
    `${config.PREFIX}autoreply on/off  ${config.PREFIX}mode`,
    `${config.PREFIX}public  ${config.PREFIX}private`,
    `${config.PREFIX}block  ${config.PREFIX}unblock`,
    `${config.PREFIX}broadcast  ${config.PREFIX}setname`,
    `${config.PREFIX}setstatus  ${config.PREFIX}leave`,
    `${config.PREFIX}restart  ${config.PREFIX}join`
  ]);

  const tip = config.section(`💡 ${config.toSmallCaps('tip')}`, [
    'Chat in DM with auto reply ON, or use .ai in groups.',
    'Type a command like: .ping  or  .ai hello'
  ]);

  return [config.header(), '', info, '', general, '', ai, '', download, '', tools, '', fun, '', text, '', util, '', admin, '', tip].join('\n');
}

function buildOwner() {
  return [config.header(), '', config.section(`👤 ${config.toSmallCaps('owner')}`, [
    config.line('name', config.CREATOR_NAME),
    config.line('info', config.CREATOR_INFO || 'N/A')
  ])].join('\n');
}

function buildPing() {
  return [config.header(), '', config.section(`🏓 ${config.toSmallCaps('pong')}`, [
    config.line('status', 'Online 🟢'),
    config.line('speed', 'Fast ⚡'),
    config.line('uptime', getUptime()),
    config.line('mode', mode),
    config.line('ai reply', autoReply ? 'ON' : 'OFF')
  ])].join('\n');
}

const QUOTES = [
  'Small steps every day make big progress.',
  'Mistakes are proof you are trying.',
  'Code, break, learn, repeat.',
  'The best way to learn is to build.',
  'One bug at a time. You got this.',
  'Simple code is good code.',
  'Practice makes confidence.',
  'Dream big, start small, start now.'
];
const JOKES = [
  'Why do programmers prefer dark mode? Because light attracts bugs!',
  'Why did the developer go broke? Because he used up all his cache.',
  'I told my code a joke, but it did not get the reference.',
  'There are 10 kinds of people: those who know binary and those who do not.',
  'Why was the JavaScript developer sad? Because he did not Node how to Express himself.'
];
const FACTS = [
  'The first computer bug was a real moth found in 1947.',
  'Python is named after Monty Python, not the snake.',
  'The first website is still online: info.cern.ch.',
  'JavaScript was created in just 10 days.',
  'The first programmer was Ada Lovelace in the 1840s.'
];
const ADVICES = [
  'Read the error message slowly. It usually tells you the problem.',
  'Break big problems into small steps.',
  'Save your work often.',
  'Test one change at a time.',
  'Ask for help when stuck, then try again.'
];
const TRUTHS = [
  'What is the bug that took you longest to fix?',
  'Which programming language do you want to learn next?',
  'Have you ever copied code without understanding it?',
  'What project are you most proud of?',
  'What is your biggest coding fear?'
];
const DARES = [
  'Write a hello world in a new language today!',
  'Fix one small bug in your old code.',
  'Explain a coding concept to a friend.',
  'Code for 20 minutes without distractions.',
  'Read one page of documentation you never read.'
];
const EIGHTBALL = ['Yes.', 'No.', 'Maybe.', 'Definitely!', 'I do not think so.', 'Ask again later.', 'Looks good!', 'Probably not.', 'For sure.', 'Better not tell you now.'];

function fancyText(str) {
  const map = {A:'𝓐',B:'𝓑',C:'𝓒',D:'𝓓',E:'𝓔',F:'𝓕',G:'𝓖',H:'𝓗',I:'𝓘',J:'𝓙',K:'𝓚',L:'𝓛',M:'𝓜',N:'𝓝',O:'𝓞',P:'𝓟',Q:'𝓠',R:'𝓡',S:'𝓢',T:'𝓣',U:'𝓤',V:'𝓥',W:'𝓦',X:'𝓧',Y:'𝓨',Z:'𝓩',a:'𝓪',b:'𝓫',c:'𝓬',d:'𝓭',e:'𝓮',f:'𝓯',g:'𝓰',h:'𝓱',i:'𝓲',j:'𝓳',k:'𝓴',l:'𝓵',m:'𝓶',n:'𝓷',o:'𝓸',p:'𝓹',q:'𝓺',r:'𝓻',s:'𝓼',t:'𝓽',u:'𝓾',v:'𝓿',w:'𝔀',x:'𝔁',y:'𝔂',z:'𝔃'};
  return str.split('').map(c => map[c] || c).join('');
}
function tinyText(str) {
  const map = {a:'ᴀ',b:'ʙ',c:'ᴄ',d:'ᴅ',e:'ᴇ',f:'ғ',g:'ɢ',h:'ʜ',i:'ɪ',j:'ᴊ',k:'ᴋ',l:'ʟ',m:'ᴍ',n:'ɴ',o:'ᴏ',p:'ᴘ',q:'ǫ',r:'ʀ',s:'s',t:'ᴛ',u:'ᴜ',v:'ᴠ',w:'ᴡ',x:'x',y:'ʏ',z:'ᴢ'};
  return str.split('').map(c => map[c.toLowerCase()] || c).join('');
}

async function handleAI(sock, msg, from, senderJid, question, systemExtra) {
  const left = checkCooldown(senderJid);
  if (left > 0) return sendText(sock, from, `Please wait ${left}s before asking again.`, msg);
  try { sock.sendPresenceUpdate('composing', from).catch(() => {}); } catch (_) {}
  const answer = await askGroq(from, question, systemExtra);
  const isError = answer.startsWith('AI is busy') || answer.startsWith('AI is not set up');
  if (!isError) { pushHistory(from, 'user', question); pushHistory(from, 'assistant', answer); }
  try { sock.sendPresenceUpdate('paused', from).catch(() => {}); } catch (_) {}
  return sendText(sock, from, answer, msg);
}

async function fetchJson(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'DemonBot/1.0' } });
    const text = await res.text();
    try { return { ok: res.ok, status: res.status, data: JSON.parse(text), raw: text }; }
    catch (_) { return { ok: res.ok, status: res.status, data: null, raw: text }; }
  } finally { clearTimeout(timer); }
}
async function fetchText(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'DemonBot/1.0' } });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally { clearTimeout(timer); }
}

async function handleCommand(sock, msg, from, senderJid, body, isGroup, isFromMe) {
  const lower = body.trim();
  const [cmdRaw, ...restParts] = lower.split(/\s+/);
  const cmd = cmdRaw.slice(config.PREFIX.length).toLowerCase();
  const args = body.trim().slice(cmdRaw.length).trim();
  const argList = args ? args.split(/\s+/) : [];
  const q = msg;
  const reply = (t) => sendText(sock, from, t, q);
  const ownerOnly = () => {
    if (!isFromMe && !isOwner(senderJid, sock)) { reply('Only the owner can use this command.'); return true; }
    return false;
  };

  // GENERAL
  if (cmd === 'menu' || cmd === 'help' || cmd === 'start' || cmd === 'commands') return sendMenu(sock, from, q);
  if (cmd === 'ping') return reply(buildPing());
  if (cmd === 'alive') return reply([config.header(), '', config.section(`🟢 ${config.toSmallCaps('alive')}`, [config.line('status', 'I am online and running!'), config.line('uptime', getUptime()), config.line('speed', 'Fast ⚡')])].join('\n'));
  if (cmd === 'owner' || cmd === 'creator' || cmd === 'dev') return reply(buildOwner());
  if (cmd === 'info' || cmd === 'about' || cmd === 'botinfo') return reply([config.header(), '', config.section(`ℹ ${config.toSmallCaps('about')}`, [config.line('name', config.BOT_NAME), config.line('owner', config.CREATOR_NAME), config.line('version', config.VERSION), config.line('mode', mode), config.line('prefix', config.PREFIX), config.line('commands', '100+'), config.line('uptime', getUptime())])].join('\n'));
  if (cmd === 'runtime' || cmd === 'uptime') return reply([config.header(), '', config.section(`⏱ ${config.toSmallCaps('runtime')}`, [config.line('uptime', getUptime()), config.line('status', 'Online 🟢')])].join('\n'));
  if (cmd === 'time') return reply(`🕒 Time: ${timeStr()} (${config.TIMEZONE})`);
  if (cmd === 'date') return reply(`📅 Date: ${dateStr()}`);
  if (cmd === 'day') return reply(`📆 Today is ${dayStr()}`);
  if (cmd === 'rules') return reply([config.header(), '', config.section(`📜 ${config.toSmallCaps('rules')}`, ['Be kind and respectful.', 'No spam.', 'Use commands with prefix ' + config.PREFIX, 'Ask clear questions for best AI answers.'])].join('\n'));
  if (cmd === 'support') return reply([config.header(), '', config.section(`🆘 ${config.toSmallCaps('support')}`, ['Need help? Message the owner.', 'Use .report <issue> to report a problem.', 'Use .menu to see all commands.'])].join('\n'));
  if (cmd === 'repo' || cmd === 'script' || cmd === 'source' || cmd === 'sc') return reply([config.header(), '', config.section(`📦 ${config.toSmallCaps('source')}`, [config.line('bot', config.BOT_NAME), config.line('repo', 'https://github.com/krishnabiswal6837-alt/demon-v1'), 'Star the repo if you like it!'])].join('\n'));
  if (cmd === 'donate') return reply([config.header(), '', config.section(`💖 ${config.toSmallCaps('donate')}`, ['Support the creator by starring the repo:', 'https://github.com/krishnabiswal6837-alt/demon-v1'])].join('\n'));
  if (cmd === 'report') { if (!args) return reply(`Usage: ${config.PREFIX}report <your issue>`); console.log('[REPORT]', senderJid, args); return reply('✅ Your report was noted. Thank you!'); }
  if (cmd === 'feedback') { if (!args) return reply(`Usage: ${config.PREFIX}feedback <message>`); console.log('[FEEDBACK]', senderJid, args); return reply('✅ Thanks for your feedback!'); }
  if (cmd === 'version') return reply(`${config.BOT_NAME} v${config.VERSION}`);

  // AI & STUDY
  if (cmd === 'ai' || cmd === 'ask' || cmd === 'chat') { if (!args) return reply(`Usage: ${config.PREFIX}ai <your question>`); return handleAI(sock, msg, from, senderJid, args); }
  if (cmd === 'explain') { if (!args) return reply(`Usage: ${config.PREFIX}explain <topic>`); return handleAI(sock, msg, from, senderJid, `Explain this simply for a beginner: ${args}`); }
  if (cmd === 'code') { if (!args) return reply(`Usage: ${config.PREFIX}code <what you need>`); return handleAI(sock, msg, from, senderJid, `Write simple code for this request. Give a short explanation too: ${args}`); }
  if (cmd === 'fix' || cmd === 'debug') { if (!args) return reply(`Usage: ${config.PREFIX}fix <your code or error>`); return handleAI(sock, msg, from, senderJid, `Help fix this code/error step by step. Explain the cause simply and show the fixed code: ${args}`); }
  if (cmd === 'example') { if (!args) return reply(`Usage: ${config.PREFIX}example <topic>`); return handleAI(sock, msg, from, senderJid, `Give a small simple example for: ${args}`); }
  if (cmd === 'quiz') { const topic = args || 'programming basics'; return handleAI(sock, msg, from, senderJid, `Make 3 short beginner quiz questions about: ${topic}. Include answers at the end.`); }
  if (cmd === 'translate') { if (!args) return reply(`Usage: ${config.PREFIX}translate <text>`); return handleAI(sock, msg, from, senderJid, `Translate this clearly. If it looks English translate to simple Hindi, otherwise translate to simple English: ${args}`); }
  if (cmd === 'define') { if (!args) return reply(`Usage: ${config.PREFIX}define <word/term>`); return handleAI(sock, msg, from, senderJid, `Define this in very simple words with one small example: ${args}`); }
  if (cmd === 'summary' || cmd === 'summarize') { if (!args) return reply(`Usage: ${config.PREFIX}summary <text>`); return handleAI(sock, msg, from, senderJid, `Summarize this in short simple points: ${args}`); }
  if (cmd === 'math') { if (!args) return reply(`Usage: ${config.PREFIX}math <problem>`); return handleAI(sock, msg, from, senderJid, `Solve this math problem step by step: ${args}`); }
  if (cmd === 'study') { if (!args) return reply(`Usage: ${config.PREFIX}study <topic>`); return handleAI(sock, msg, from, senderJid, `Make a short beginner study guide for: ${args}. Use simple points and one example.`); }
  if (cmd === 'hint') { if (!args) return reply(`Usage: ${config.PREFIX}hint <problem>`); return handleAI(sock, msg, from, senderJid, `Give a small hint (not full answer) for this problem: ${args}`); }
  if (cmd === 'steps') { if (!args) return reply(`Usage: ${config.PREFIX}steps <task>`); return handleAI(sock, msg, from, senderJid, `Give clear step-by-step instructions for: ${args}`); }
  if (cmd === 'python') { if (!args) return reply(`Usage: ${config.PREFIX}python <question/code>`); return handleAI(sock, msg, from, senderJid, `Help with this Python question. Keep it simple: ${args}`); }
  if (cmd === 'js' || cmd === 'javascript') { if (!args) return reply(`Usage: ${config.PREFIX}js <question/code>`); return handleAI(sock, msg, from, senderJid, `Help with this JavaScript question. Keep it simple: ${args}`); }
  if (cmd === 'html') { if (!args) return reply(`Usage: ${config.PREFIX}html <question/code>`); return handleAI(sock, msg, from, senderJid, `Help with this HTML question. Keep it simple: ${args}`); }
  if (cmd === 'css') { if (!args) return reply(`Usage: ${config.PREFIX}css <question/code>`); return handleAI(sock, msg, from, senderJid, `Help with this CSS question. Keep it simple: ${args}`); }
  if (cmd === 'clearai' || cmd === 'clearchat') { histories.delete(from); return reply('✅ AI chat history cleared for this chat.'); }

  // TOOLS
  if (cmd === 'calc' || cmd === 'calculate') {
    if (!args) return reply(`Usage: ${config.PREFIX}calc <expression>\nExample: ${config.PREFIX}calc 12*5+3`);
    const expr = args.replace(/[^0-9+\-*/%.() ]/g, '');
    if (!expr) return reply('Invalid expression.');
    try { const result = Function(`"use strict"; return (${expr})`)(); return reply(`🧮 ${expr} = ${result}`); }
    catch (_) { return reply('Could not calculate that. Check the expression.'); }
  }
  if (cmd === 'echo' || cmd === 'say') { if (!args) return reply(`Usage: ${config.PREFIX}say <text>`); return reply(args); }
  if (cmd === 'upper' || cmd === 'uppercase') { if (!args) return reply(`Usage: ${config.PREFIX}upper <text>`); return reply(args.toUpperCase()); }
  if (cmd === 'lower' || cmd === 'lowercase') { if (!args) return reply(`Usage: ${config.PREFIX}lower <text>`); return reply(args.toLowerCase()); }
  if (cmd === 'reverse') { if (!args) return reply(`Usage: ${config.PREFIX}reverse <text>`); return reply(args.split('').reverse().join('')); }
  if (cmd === 'length' || cmd === 'len') { if (!args) return reply(`Usage: ${config.PREFIX}length <text>`); return reply(`Length: ${args.length} characters`); }
  if (cmd === 'count' || cmd === 'words') { if (!args) return reply(`Usage: ${config.PREFIX}count <text>`); const words = args.trim().split(/\s+/).filter(Boolean).length; return reply(`Words: ${words} | Characters: ${args.length}`); }
  if (cmd === 'trim') { if (!args) return reply(`Usage: ${config.PREFIX}trim <text>`); return reply(args.replace(/\s+/g, ' ').trim()); }
  if (cmd === 'repeat') { const n = Math.min(10, Math.max(1, parseInt(argList[0], 10) || 0)); const text = argList.slice(1).join(' '); if (!n || !text) return reply(`Usage: ${config.PREFIX}repeat <1-10> <text>`); return reply(Array(n).fill(text).join('\n')); }
  if (cmd === 'base64') { if (!args) return reply(`Usage: ${config.PREFIX}base64 <text>`); return reply(Buffer.from(args, 'utf8').toString('base64')); }
  if (cmd === 'unbase64' || cmd === 'decode64') { if (!args) return reply(`Usage: ${config.PREFIX}unbase64 <base64>`); try { return reply(Buffer.from(args.trim(), 'base64').toString('utf8')); } catch (_) { return reply('Invalid base64.'); } }
  if (cmd === 'binary') { if (!args) return reply(`Usage: ${config.PREFIX}binary <text>`); return reply(args.split('').map(c => c.charCodeAt(0).toString(2).padStart(8,'0')).join(' ').slice(0, 3500)); }
  if (cmd === 'random') { const a = cleanNum(argList[0]); const b = cleanNum(argList[1]); const min = b === null ? 1 : Math.min(a, b); const max = b === null ? (a || 100) : Math.max(a, b); return reply(`🎲 Random: ${Math.floor(Math.random() * (max - min + 1)) + min} (${min}-${max})`); }
  if (cmd === 'pick' || cmd === 'choose') { const items = args.split(/[|,]/).map(s => s.trim()).filter(Boolean); if (items.length < 2) return reply(`Usage: ${config.PREFIX}pick option1 | option2 | option3`); return reply(`👉 I pick: ${pick(items)}`); }
  if (cmd === 'password' || cmd === 'pass') { const len = Math.min(32, Math.max(4, parseInt(argList[0], 10) || 12)); const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#$_'; let out=''; for(let i=0;i<len;i++) out+=chars[Math.floor(Math.random()*chars.length)]; return reply(`🔐 Password (${len}): ${out}`); }
  if (cmd === 'quote') return reply(`💬 "${pick(QUOTES)}"`);
  if (cmd === 'joke') return reply(`😂 ${pick(JOKES)}`);
  if (cmd === 'fact') return reply(`💡 ${pick(FACTS)}`);

  // FUN
  if (cmd === 'dice' || cmd === 'roll') return reply(`🎲 You rolled: ${Math.floor(Math.random()*6)+1}`);
  if (cmd === 'coin' || cmd === 'flip' || cmd === 'toss') return reply(`🪙 ${Math.random() < 0.5 ? 'Heads' : 'Tails'}!`);
  if (cmd === 'rate') { const thing = args || 'this'; return reply(`⭐ I rate ${thing}: ${Math.floor(Math.random()*11)}/10`); }
  if (cmd === '8ball') { if (!args) return reply(`Usage: ${config.PREFIX}8ball <question>`); return reply(`🎱 ${pick(EIGHTBALL)}`); }
  if (cmd === 'meme') return reply('😂 Meme idea: "When your code works on first try..." (rare legendary moment!)');
  if (cmd === 'rps') { const user = (argList[0] || '').toLowerCase(); const opts = ['rock','paper','scissors']; if (!opts.includes(user)) return reply(`Usage: ${config.PREFIX}rps rock|paper|scissors`); const bot = pick(opts); let res='Draw!'; if ((user==='rock'&&bot==='scissors')||(user==='paper'&&bot==='rock')||(user==='scissors'&&bot==='paper')) res='You win! 🎉'; else if (user!==bot) res='I win! 😄'; return reply(`✊✋✌ You: ${user} | Me: ${bot}\n${res}`); }
  if (cmd === 'ship') { const parts = args.split(/[|,&]+/).map(s=>s.trim()).filter(Boolean); const a = parts[0] || 'You'; const b = parts[1] || 'Your crush'; const pct = Math.floor(Math.random()*101); return reply(`💘 ${a} + ${b} = ${pct}% love`); }
  if (cmd === 'truth') return reply(`🫢 Truth: ${pick(TRUTHS)}`);
  if (cmd === 'dare') return reply(`🔥 Dare: ${pick(DARES)}`);
  if (cmd === 'advice') return reply(`🧭 Advice: ${pick(ADVICES)}`);
  if (cmd === 'compliment') { const who = args || 'You'; return reply(`😊 ${who}, you are doing great. Keep going!`); }
  if (cmd === 'roast') { const who = args || 'You'; return reply(`😅 ${who}, your code has more bugs than a garden... but you will fix them!`); }
  if (cmd === 'number') { const max = Math.min(1000000, Math.max(2, parseInt(argList[0],10) || 100)); return reply(`🔢 Number (1-${max}): ${Math.floor(Math.random()*max)+1}`); }

  // TEXT & STYLE
  if (cmd === 'bold') { if (!args) return reply(`Usage: ${config.PREFIX}bold <text>`); return reply(`*${args}*`); }
  if (cmd === 'italic') { if (!args) return reply(`Usage: ${config.PREFIX}italic <text>`); return reply(`_${args}_`); }
  if (cmd === 'mono') { if (!args) return reply(`Usage: ${config.PREFIX}mono <text>`); return reply('```' + args + '```'); }
  if (cmd === 'strike') { if (!args) return reply(`Usage: ${config.PREFIX}strike <text>`); return reply(`~${args}~`); }
  if (cmd === 'fancy') { if (!args) return reply(`Usage: ${config.PREFIX}fancy <text>`); return reply(fancyText(args)); }
  if (cmd === 'tiny') { if (!args) return reply(`Usage: ${config.PREFIX}tiny <text>`); return reply(tinyText(args)); }
  if (cmd === 'wave') { if (!args) return reply(`Usage: ${config.PREFIX}wave <text>`); return reply(args.split('').join(' ')); }
  if (cmd === 'space') { if (!args) return reply(`Usage: ${config.PREFIX}space <text>`); return reply(args.split('').join(' ').toUpperCase()); }
  if (cmd === 'emoji') { const e = ['😀','😎','🔥','✨','💯','🎉','🚀','💡','❤️','👍','😄','🤖','🌟','⚡','🎯']; let out=''; for(let i=0;i<8;i++) out+=pick(e); return reply(out); }
  if (cmd === 'tag') { if (!args) return reply(`Usage: ${config.PREFIX}tag <text>`); return reply('@' + senderJid.split('@')[0] + ' ' + args); }

  // DOWNLOADS (social media + media search)
  async function sendDownloadedMedia(url, type, caption) {
    try {
      if (type === 'audio') {
        await sock.sendMessage(from, { audio: { url }, mimetype: 'audio/mpeg' }, { quoted: q });
        return true;
      }
      if (type === 'image') {
        await sock.sendMessage(from, { image: { url }, caption: caption || '' }, { quoted: q });
        return true;
      }
      await sock.sendMessage(from, { video: { url }, caption: caption || '' }, { quoted: q });
      return true;
    } catch (e) {
      console.log('[DL] send failed:', e && e.message);
      return false;
    }
  }

  async function handleDownload(input, forceType) {
    if (!input) return reply(`Usage: ${config.PREFIX}dl <link or name>\nExample: ${config.PREFIX}dl https://vt.tiktok.com/...\nOr: ${config.PREFIX}song despacito`);
    const isUrl = /^https?:\/\//i.test(input);
    await reply('⏳ Please wait, fetching your media...');
    try {
      if (isUrl) {
        let mediaUrl = null; let type = forceType || 'video'; let title = '';
        // try all-in-one downloader
        try {
          const r = await fetchJson(`https://api.vreden.my.id/api/v1/download/play?query=${encodeURIComponent(input)}`, 20000);
          const d = r && r.data && (r.data.result || r.data.data || r.data);
          if (d && typeof d === 'object') {
            title = d.title || d.name || '';
            if (typeof d.download === 'string') mediaUrl = d.download;
            if (!mediaUrl && d.download && typeof d.download === 'object') {
              if (forceType === 'audio') mediaUrl = d.download.mp3 || d.download.audio || d.download.url;
              else mediaUrl = d.download.mp4 || d.download.video || d.download.url || d.download.mp3;
              if (!forceType && d.download.mp3 && !d.download.mp4) type = 'audio';
            }
            if (!mediaUrl && d.url) mediaUrl = d.url;
            if (!mediaUrl && d.video) { mediaUrl = d.video; type = 'video'; }
            if (!mediaUrl && d.music) { mediaUrl = d.music; type = 'audio'; }
            if (!mediaUrl && Array.isArray(d.media)) {
              const m = d.media.find(x => x.url) || d.media[0];
              if (m) { mediaUrl = m.url; type = (m.type||m.extension||'').match(/mp3|audio/) ? 'audio' : (m.type||'').match(/image|jpg|png/) ? 'image' : (forceType || 'video'); }
            }
          }
        } catch (_) {}
        // tiktok fallback
        if (!mediaUrl && /tiktok\.com|vt\.tiktok/i.test(input)) {
          try {
            const r2 = await fetchJson(`https://api.vreden.my.id/api/v1/download/tiktok?url=${encodeURIComponent(input)}`, 20000);
            const d2 = r2 && r2.data && (r2.data.result || r2.data.data || r2.data);
            if (d2) {
              title = title || d2.title || d2.author || 'TikTok';
              mediaUrl = d2.no_watermark || d2.play || d2.video || d2.nowm || d2.url || (d2.data && d2.data.play);
              if (!mediaUrl && d2.music) { mediaUrl = d2.music; type = 'audio'; }
            }
          } catch (_) {}
        }
        // generic fallback
        if (!mediaUrl) {
          try {
            const r3 = await fetchJson(`https://api.siputzx.my.id/api/d/auto?url=${encodeURIComponent(input)}`, 20000);
            const d3 = r3 && r3.data && (r3.data.data || r3.data.result || r3.data);
            if (d3) {
              if (typeof d3 === 'string') mediaUrl = d3;
              if (!mediaUrl && d3.url) mediaUrl = d3.url;
              if (!mediaUrl && d3.download) mediaUrl = d3.download;
              if (!mediaUrl && Array.isArray(d3)) { const m = d3.find(x => x && x.url); if (m) { mediaUrl = m.url; if (m.type) type = m.type.includes('audio') ? 'audio' : m.type.includes('image') ? 'image' : type; } }
              if (!mediaUrl && Array.isArray(d3.urls)) { const m = d3.urls[0]; if (m && m.url) mediaUrl = m.url; else if (typeof m === 'string') mediaUrl = m; }
              title = title || d3.title || '';
            }
          } catch (_) {}
        }
        // another fallback
        if (!mediaUrl) {
          try {
            const r4 = await fetchJson(`https://api.agatz.xyz/api/downloader?url=${encodeURIComponent(input)}`, 20000);
            const d4 = r4 && r4.data && (r4.data.data || r4.data.result || r4.data);
            if (d4) {
              mediaUrl = d4.url || d4.hd || d4.sd || d4.video || d4.nowm || null;
              title = title || d4.title || '';
              if (!mediaUrl && Array.isArray(d4.medias)) { const m = d4.medias.find(x=>x.url); if(m) { mediaUrl=m.url; if((m.extension||'').match(/mp3|m4a/)) type='audio'; if((m.extension||'').match(/jpg|png|jpeg/)) type='image'; } }
            }
          } catch (_) {}
        }
        if (!mediaUrl) return reply('❌ Could not download that link.\nTip: make sure the link is public. Or try: .song <name>');
        const ok = await sendDownloadedMedia(mediaUrl, forceType || type, title ? `✅ ${title}` : '✅ Downloaded by Demon.v1');
        if (!ok) return reply(`✅ Download ready:\n${mediaUrl}\n\n(Open this link to download)`);
        return;
      } else {
        // search by name
        const kind = forceType === 'audio' ? 'audio' : (forceType === 'image' ? 'image' : 'video');
        if (kind === 'image') {
          try {
            const r = await fetchJson(`https://api.vreden.my.id/api/v1/search/googleimage?query=${encodeURIComponent(input)}&limit=5`, 20000);
            const arr = r && r.data && (r.data.result || r.data.data || r.data);
            const img = Array.isArray(arr) ? (arr[0]?.url || arr[0]) : null;
            if (img && typeof img === 'string') {
              const ok = await sendDownloadedMedia(img, 'image', `🖼 ${input}`);
              if (ok) return;
            }
          } catch (_) {}
          return reply(`🔎 Image search: https://www.google.com/search?tbm=isch&q=${encodeURIComponent(input)}`);
        }
        const apis = [
          `https://api.vreden.my.id/api/v1/download/play?query=${encodeURIComponent(input)}`,
          `https://api.agatz.xyz/api/ytplay?message=${encodeURIComponent(input)}`,
          `https://api.siputzx.my.id/api/s/youtube?query=${encodeURIComponent(input)}`
        ];
        let mediaUrl = null; let title = input;
        for (const api of apis) {
          try {
            const r = await fetchJson(api, 20000);
            const d = r && r.data && (r.data.result || r.data.data || r.data);
            if (d && typeof d === 'object') {
              title = d.title || (d.metadata && d.metadata.title) || d.name || title;
              if (d.download && typeof d.download === 'object') {
                mediaUrl = kind === 'audio'
                  ? (d.download.mp3 || d.download.audio || d.download.url)
                  : (d.download.mp4 || d.download.video || d.download.url);
              }
              if (!mediaUrl && typeof d.download === 'string') mediaUrl = d.download;
              if (!mediaUrl && kind === 'audio' && (d.audio || d.music)) mediaUrl = d.audio || d.music;
              if (!mediaUrl && kind !== 'audio' && (d.video || d.mp4)) mediaUrl = d.video || d.mp4;
              if (!mediaUrl && d.url) mediaUrl = d.url;
              if (!mediaUrl && d.link) mediaUrl = d.link;
              if (!mediaUrl && Array.isArray(d)) { const m = d.find(x => x && (x.url || x.download)); if (m) mediaUrl = m.url || m.download; }
            } else if (typeof d === 'string' && /^https?:\/\//.test(d)) {
              mediaUrl = d;
            }
            if (mediaUrl) break;
          } catch (_) {}
        }
        if (!mediaUrl) return reply(`❌ No result for "${input}". Try a different name or a direct link.`);
        const ok = await sendDownloadedMedia(mediaUrl, kind === 'audio' ? 'audio' : 'video', `✅ ${title}`);
        if (!ok) return reply(`✅ Link:\n${mediaUrl}`);
        return;
      }
    } catch (e) {
      console.log('[DL] error:', e && e.message);
      return reply('Download failed. Try another link or name.');
    }
  }

  if (cmd === 'dl' || cmd === 'download' || cmd === 'fb' || cmd === 'facebook' || cmd === 'ig' || cmd === 'instagram' || cmd === 'tiktok' || cmd === 'tt' || cmd === 'twitter' || cmd === 'xdl' || cmd === 'pinterest' || cmd === 'pin' || cmd === 'mediafire' || cmd === 'mf') {
    return handleDownload(args, (cmd === 'pin' || cmd === 'pinterest') ? 'image' : undefined);
  }
  if (cmd === 'ytmp4' || cmd === 'video') {
    return handleDownload(args, 'video');
  }
  if (cmd === 'ytmp3' || cmd === 'song' || cmd === 'play' || cmd === 'music' || cmd === 'audio') {
    return handleDownload(args, 'audio');
  }
  if (cmd === 'img' || cmd === 'image' || cmd === 'photo') {
    return handleDownload(args, 'image');
  }
  if (cmd === 'lyrics' || cmd === 'lyric') {
    if (!args) return reply(`Usage: ${config.PREFIX}lyrics <song name>`);
    try {
      const r = await fetchJson(`https://some-random-api.com/lyrics?title=${encodeURIComponent(args)}`, 15000);
      const lyrics = (r && r.data && (r.data.lyrics || r.data.lyric || r.data.result)) || '';
      if (!lyrics) return reply('Lyrics not found. Try: .lyrics <song name>');
      const title = (r && r.data && (r.data.title || r.data.name)) || args;
      return reply(`🎵 ${title}\n\n${String(lyrics).slice(0,3500)}`);
    } catch (e) { return reply('Lyrics not found. Try another song name.'); }
  }

  // UTILITY
  if (cmd === 'whoami' || cmd === 'me') { const num = senderJid.split('@')[0].split(':')[0]; return reply([config.header(), '', config.section(`🙋 ${config.toSmallCaps('you')}`, [config.line('number', num), config.line('owner', isOwner(senderJid, sock) ? 'Yes' : 'No'), config.line('chat', isGroup ? 'Group' : 'Private')])].join('\n')); }
  if (cmd === 'jid') return reply(`JID: ${from}`);
  if (cmd === 'botstatus' || cmd === 'status') return reply([config.header(), '', config.section(`📊 ${config.toSmallCaps('status')}`, [config.line('status', 'Online 🟢'), config.line('uptime', getUptime()), config.line('mode', mode), config.line('ai reply', autoReply ? 'ON' : 'OFF'), config.line('prefix', config.PREFIX), config.line('version', config.VERSION)])].join('\n'));
  if (cmd === 'profile') { const num = senderJid.split('@')[0].split(':')[0]; return reply(`👤 Profile\nNumber: ${num}\nChat: ${isGroup ? 'Group' : 'Private'}`); }
  if (cmd === 'groupinfo') { if (!isGroup) return reply('This command works in groups only.'); try { const meta = await sock.groupMetadata(from); return reply([config.header(), '', config.section(`👥 ${config.toSmallCaps('group info')}`, [config.line('name', meta.subject || 'N/A'), config.line('members', String(meta.participants ? meta.participants.length : 0)), config.line('id', from)])].join('\n')); } catch (e) { return reply('Could not fetch group info.'); } }
  if (cmd === 'link') { if (!isGroup) return reply('This command works in groups only.'); try { const code = await sock.groupInviteCode(from); return reply(`🔗 Group link:\nhttps://chat.whatsapp.com/${code}`); } catch (e) { return reply('Could not get group link. (Bot may need admin)'); } }

  // web utilities (safe public APIs)
  if (cmd === 'weather') { if (!args) return reply(`Usage: ${config.PREFIX}weather <city>`); try { const r = await fetchJson(`https://wttr.in/${encodeURIComponent(args)}?format=j1`, 12000); if (!r.ok || !r.data || !r.data.current_condition) return reply('Could not fetch weather. Try another city.'); const c = r.data.current_condition[0]; const area = (r.data.nearest_area && r.data.nearest_area[0] && r.data.nearest_area[0].areaName && r.data.nearest_area[0].areaName[0].value) || args; return reply([config.header(), '', config.section(`🌤 ${config.toSmallCaps('weather')}`, [config.line('city', area), config.line('temp', `${c.temp_C}°C / ${c.temp_F}°F`), config.line('feels', `${c.FeelsLikeC}°C`), config.line('desc', (c.weatherDesc && c.weatherDesc[0] && c.weatherDesc[0].value) || 'N/A'), config.line('humidity', `${c.humidity}%`)])].join('\n')); } catch (e) { return reply('Weather service unavailable, try again.'); } }
  if (cmd === 'wiki' || cmd === 'wikipedia') { if (!args) return reply(`Usage: ${config.PREFIX}wiki <topic>`); try { const r = await fetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(args.trim())}`, 12000); if (!r.ok || !r.data || !r.data.extract) return reply('No Wikipedia result found.'); return reply(`📚 ${r.data.title}\n\n${r.data.extract.slice(0, 1200)}`); } catch (e) { return reply('Wikipedia unavailable, try again.'); } }
  if (cmd === 'defineword' || cmd === 'dictionary') { if (!args) return reply(`Usage: ${config.PREFIX}dictionary <word>`); try { const r = await fetchJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(args.trim().split(/\s+/)[0])}`, 12000); if (!r.ok || !Array.isArray(r.data) || !r.data[0]) return reply('Word not found.'); const d = r.data[0]; const meaning = d.meanings && d.meanings[0]; const def = meaning && meaning.definitions && meaning.definitions[0] && meaning.definitions[0].definition; return reply(`📖 ${d.word}\n${meaning ? '(' + meaning.partOfSpeech + ') ' : ''}${def || 'No definition found.'}`); } catch (e) { return reply('Dictionary unavailable, try again.'); } }
  if (cmd === 'github') { if (!args) return reply(`Usage: ${config.PREFIX}github <username>`); try { const r = await fetchJson(`https://api.github.com/users/${encodeURIComponent(args.trim().split(/\s+/)[0])}`, 12000); if (!r.ok || !r.data || !r.data.login) return reply('GitHub user not found.'); const u = r.data; return reply([config.header(), '', config.section(`🐙 ${config.toSmallCaps('github')}`, [config.line('user', u.login), config.line('name', u.name || 'N/A'), config.line('repos', String(u.public_repos)), config.line('followers', String(u.followers)), config.line('bio', (u.bio || 'N/A').slice(0, 120))])].join('\n')); } catch (e) { return reply('GitHub lookup failed.'); } }
  if (cmd === 'npm') { if (!args) return reply(`Usage: ${config.PREFIX}npm <package>`); try { const r = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(args.trim())}/latest`, 12000); if (!r.ok || !r.data || !r.data.name) return reply('Package not found.'); const p = r.data; return reply([config.header(), '', config.section(`📦 ${config.toSmallCaps('npm')}`, [config.line('name', p.name), config.line('version', p.version || 'N/A'), config.line('desc', (p.description || 'N/A').slice(0, 150))])].join('\n')); } catch (e) { return reply('NPM lookup failed.'); } }
  if (cmd === 'google') { if (!args) return reply(`Usage: ${config.PREFIX}google <query>`); return reply(`🔎 Google search:\nhttps://www.google.com/search?q=${encodeURIComponent(args)}`); }
  if (cmd === 'short' || cmd === 'tinyurl') { if (!args) return reply(`Usage: ${config.PREFIX}short <url>`); const url = args.trim(); if (!/^https?:\/\//i.test(url)) return reply('Please provide a valid URL starting with http:// or https://'); try { const r = await fetchText(`https://tinyurl.com/api-create.php?url=${encodeURIComponent(url)}`, 12000); if (!r.ok || !r.text || r.text.startsWith('Error')) return reply('Could not shorten that URL.'); return reply(`🔗 Short URL:\n${r.text.trim()}`); } catch (e) { return reply('URL shortener unavailable.'); } }

  // ADMIN / OWNER
  if (cmd === 'autoreply') { if (ownerOnly()) return; const val = (argList[0] || '').toLowerCase(); if (val === 'on') { autoReply = true; return reply('Auto reply is now ON ✅'); } if (val === 'off') { autoReply = false; return reply('Auto reply is now OFF ❌'); } return reply(`Auto reply is ${autoReply ? 'ON' : 'OFF'}. Use ${config.PREFIX}autoreply on/off`); }
  if (cmd === 'mode') { if (ownerOnly()) return; const val = (argList[0] || '').toLowerCase(); if (val === 'public') { mode = 'PUBLIC'; return reply('Mode set to PUBLIC ✅'); } if (val === 'private') { mode = 'PRIVATE'; return reply('Mode set to PRIVATE ✅'); } return reply(`Current mode: ${mode}. Use ${config.PREFIX}mode public/private`); }
  if (cmd === 'public') { if (ownerOnly()) return; mode = 'PUBLIC'; return reply('Mode set to PUBLIC ✅'); }
  if (cmd === 'private') { if (ownerOnly()) return; mode = 'PRIVATE'; return reply('Mode set to PRIVATE ✅'); }
  if (cmd === 'block') { if (ownerOnly()) return; const target = msg.message?.extendedTextMessage?.contextInfo?.participant || (argList[0] ? normalizeNumber(argList[0]) + '@s.whatsapp.net' : null); if (!target) return reply(`Reply to a user or use: ${config.PREFIX}block <number>`); try { await sock.updateBlockStatus(target, 'block'); return reply('✅ User blocked.'); } catch (e) { return reply('Could not block user.'); } }
  if (cmd === 'unblock') { if (ownerOnly()) return; const target = msg.message?.extendedTextMessage?.contextInfo?.participant || (argList[0] ? normalizeNumber(argList[0]) + '@s.whatsapp.net' : null); if (!target) return reply(`Reply to a user or use: ${config.PREFIX}unblock <number>`); try { await sock.updateBlockStatus(target, 'unblock'); return reply('✅ User unblocked.'); } catch (e) { return reply('Could not unblock user.'); } }
  if (cmd === 'broadcast' || cmd === 'bc') { if (ownerOnly()) return; if (!args) return reply(`Usage: ${config.PREFIX}broadcast <message>`); return reply('Broadcast noted. (Send manually to chats/groups as needed.)\n\nMessage:\n' + args); }
  if (cmd === 'setname') { if (ownerOnly()) return; if (!args) return reply(`Usage: ${config.PREFIX}setname <name>`); try { await sock.updateProfileName(args.slice(0, 25)); return reply('✅ Profile name updated.'); } catch (e) { return reply('Could not update name.'); } }
  if (cmd === 'setstatus' || cmd === 'setbio') { if (ownerOnly()) return; if (!args) return reply(`Usage: ${config.PREFIX}setstatus <text>`); try { await sock.updateProfileStatus(args.slice(0, 139)); return reply('✅ Profile status updated.'); } catch (e) { return reply('Could not update status.'); } }
  if (cmd === 'leave') { if (ownerOnly()) return; if (!isGroup) return reply('This works in groups only.'); try { await reply('Bye! 👋'); await sock.groupLeave(from); return; } catch (e) { return reply('Could not leave group.'); } }
  if (cmd === 'restart') { if (ownerOnly()) return; await reply('Restarting...'); process.exit(0); }
  if (cmd === 'join') { if (ownerOnly()) return; const m = args.match(/chat\.whatsapp\.com\/([0-9A-Za-z]+)/); if (!m) return reply(`Usage: ${config.PREFIX}join <whatsapp group link>`); try { await sock.groupAcceptInvite(m[1]); return reply('✅ Joined group.'); } catch (e) { return reply('Could not join group.'); } }
  if (cmd === 'vv' || cmd === 'viewonce') { return reply('Reply to a view-once image/video with this command (media resend depends on message type).'); }
  if (cmd === 'sticker' || cmd === 's') { return reply('Sticker making needs an image/video. (Send image with caption .sticker) — media sticker conversion is not enabled on this lightweight build.'); }
  if (cmd === 'toimg') { return reply('Reply to a sticker with .toimg — media conversion is not enabled on this lightweight build.'); }

  // Friendly unknown command
  return reply(`Unknown command: ${cmd}\nType ${config.PREFIX}menu to see all commands.`);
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

    // Ignore messages sent by the bot itself to avoid loops (allow fromMe commands)
    if (isFromMe && !isCommand) return;

    // Private mode: owner only
    if (mode === 'PRIVATE' && !isOwner(senderJid, sock) && !isFromMe) {
      if (isCommand) return sendText(sock, from, 'This bot is in private mode.', msg);
      return;
    }

    // Mark read (fast, non-blocking feel)
    sock.readMessages([msg.key]).catch(() => {});

    if (isCommand) {
      return handleCommand(sock, msg, from, senderJid, body, isGroup, isFromMe);
    }

    // Auto-reply behavior
    if (!autoReply) return;

    if (isGroup) {
      if (isReplyToBot(msg, sock)) {
        return handleAI(sock, msg, from, senderJid, body);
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
  let version;
  try { const v = await fetchLatestBaileysVersion(); version = v.version; } catch (_) { version = undefined; }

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
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  // Pairing code flow (auto + website)
  requestPairCode = async function(number) {
    const pairNumber = normalizeNumber(number || config.PAIR_NUMBER || '');
    if (!pairNumber) {
      lastPairingError = 'Enter your WhatsApp number with country code (no + / space), then tap Get Pair Code.';
      lastPairingAt = new Date().toISOString();
      console.log('[PAIR] Number missing');
      return { ok: false, error: lastPairingError };
    }
    if (!sockRef) return { ok: false, error: 'Bot is still starting. Try again in 10 seconds.' };
    if (sockRef.user || state.creds.registered) {
      lastPairingError = '';
      lastPairingAt = new Date().toISOString();
      return { ok: true, code: lastPairingCode || 'Already linked', message: 'Already linked. Log out from WhatsApp Linked Devices or delete the session to link again.' };
    }
    try {
      console.log('[PAIR] Requesting pairing code...');
      const code = await sock.requestPairingCode(pairNumber);
      lastPairingCode = code;
      lastPairingError = '';
      lastPairingAt = new Date().toISOString();
      console.log('========================================');
      console.log(`PAIRING CODE: ${code}`);
      console.log('Open WhatsApp > Linked Devices > Link a device > Link with phone number');
      console.log('========================================');
      return { ok: true, code };
    } catch (err) {
      const rawError = (err && err.message) ? err.message : String(err);
      lastPairingError = rawError.split(pairNumber).join('••••');
      lastPairingAt = new Date().toISOString();
      console.log('[PAIR] Failed to get pairing code:', lastPairingError);
      return { ok: false, error: lastPairingError };
    }
  };
  sockRef = sock;
  if (!state.creds.registered && config.PAIR_NUMBER) {
    setTimeout(() => { requestPairCode(config.PAIR_NUMBER); }, 3000);
  }


  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection) botStatus = connection;
    if (connection === 'connecting') console.log('[BOT] Connecting...');
    if (connection === 'open') {
      connectedUser = sock.user ? sock.user.id : 'unknown';
      botStatus = 'online';
      console.log('========================================');
      console.log(`${config.BOT_NAME} is online!`);
      console.log('Device linked ✅');
      console.log(`Mode: ${mode} | Prefix: ${config.PREFIX} | Auto reply: ${autoReply ? 'ON' : 'OFF'}`);
      console.log('========================================');
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : (lastDisconnect && lastDisconnect.error && lastDisconnect.error.status);
      const loggedOut = statusCode === DisconnectReason.loggedOut;
      console.log('[BOT] Connection closed. Status:', statusCode, 'Logged out:', loggedOut);
      if (loggedOut) {
        console.log('[BOT] Logged out. Delete the session folder and restart to link again.');
        process.exit(1);
      } else {
        const delay = 3000;
        console.log(`[BOT] Reconnecting in ${delay / 1000}s...`);
        setTimeout(() => { startBot().catch((err) => console.log('[BOT] Restart error:', err && err.message ? err.message : err)); }, delay);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      // handle without blocking loop too much
      handleIncoming(sock, msg).catch((e) => console.log('[MSG] error:', e && e.message));
    }
  });

  // keepalive web server + pairing website
  try {
    const port = process.env.PORT || 3000;
    const htmlPage = `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Demon.v1 Pair</title>
<style>
body{font-family:Arial,sans-serif;background:#0b1020;color:#f3f4f6;margin:0;padding:20px}
.card{max-width:760px;margin:0 auto;background:#151b2f;border:1px solid #2a3357;border-radius:16px;padding:22px}
h1{margin:0 0 8px;font-size:28px}p{color:#cbd5e1;line-height:1.5}
.row{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0}
input{flex:1;min-width:220px;padding:14px;border-radius:10px;border:1px solid #3b466f;background:#0f1628;color:#fff;font-size:16px}
button{padding:14px 18px;border-radius:10px;border:0;background:#7c3aed;color:#fff;font-size:16px;cursor:pointer}
.box{background:#0f1628;border:1px solid #33406a;border-radius:12px;padding:16px;margin-top:14px}
.code{font-size:30px;font-weight:bold;letter-spacing:2px;color:#a7f3d0;word-break:break-word}
.muted{color:#94a3b8;font-size:14px}
</style></head><body><div class="card">
<h1>⚡ Demon.v1 Pair</h1>
<p>Enter your WhatsApp number with country code (no + / space). Your number is never saved in the bot files.</p>
<div class="row"><input id="num" placeholder="Country code + number" autocomplete="off"/><button onclick="getCode()">Get Pair Code</button></div>
<div class="box"><div class="muted">Pairing Code</div><div id="code" class="code">—</div><div id="msg" class="muted" style="margin-top:8px"></div></div>
<div class="box"><div class="muted">Bot Status</div><div id="status" style="margin-top:8px">Loading...</div></div>
<div class="box"><div class="muted">Steps</div><p>1. Enter your number → Get Pair Code<br>2. WhatsApp → Linked Devices → Link a device → <b>Link with phone number</b><br>3. Enter code<br>4. Status “online” hone tak wait karo</p></div>
</div>
<script>
async function refresh(){try{const r=await fetch('/status');const d=await r.json();
document.getElementById('status').innerHTML='Status: <b>'+(d.status||'-')+'</b><br>Connected: <b>'+(d.connectedUser||'not linked')+'</b><br>Uptime: <b>'+(d.uptime||'-')+'</b><br>Mode: <b>'+(d.mode||'-')+'</b> | Auto reply: <b>'+(d.autoReply?'ON':'OFF')+'</b>';
if(d.lastPairingCode) document.getElementById('code').textContent=d.lastPairingCode;
if(d.lastPairingError) document.getElementById('msg').textContent='Error: '+d.lastPairingError;
}catch(e){document.getElementById('status').textContent='Cannot load status';}}
async function getCode(){const num=document.getElementById('num').value.trim();if(!num){document.getElementById('msg').textContent='Enter your WhatsApp number first.';return;}document.getElementById('msg').textContent='Requesting code...';
try{const r=await fetch('/code?number='+encodeURIComponent(num));const d=await r.json();
if(d.ok&&d.code){document.getElementById('code').textContent=d.code;document.getElementById('msg').textContent='Code ready. WhatsApp me abhi enter karo.';}
else{document.getElementById('msg').textContent='Error: '+(d.error||'Failed');}
refresh();}catch(e){document.getElementById('msg').textContent='Request failed.';}}
refresh();setInterval(refresh,5000);
</script></body></html>`;
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/ping' || url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bot: config.BOT_NAME, uptime: getUptime(), status: botStatus, mode, autoReply, time: new Date().toISOString() }));
        return;
      }
      if (url.pathname === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: botStatus, connectedUser: connectedUser ? 'linked ✅' : 'not linked', uptime: getUptime(), mode, autoReply, lastPairingCode, lastPairingError, lastPairingAt }));
        return;
      }
      if (url.pathname === '/code') {
        const number = url.searchParams.get('number') || config.PAIR_NUMBER || '';
        const result = await requestPairCode(number);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlPage);
    });
    server.listen(port, '0.0.0.0', () => console.log(`[WEB] Pair website on port ${port}`));


    // self-ping every 4 min to reduce idle sleep on free hosts
    const selfUrl = (process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    if (selfUrl) {
      const pingUrl = selfUrl + '/ping';
      setInterval(async () => {
        try { await fetchText(pingUrl, 10000); console.log('[PING] self-ping ok'); } catch (e) { console.log('[PING] failed'); }
      }, 4 * 60 * 1000);
      console.log('[PING] self-ping enabled:', pingUrl);
    } else {
      console.log('[PING] Set SELF_URL or use UptimeRobot to ping /ping for better uptime.');
    }
  } catch (e) { console.log('[WEB] No web server:', e && e.message); }

  return sock;
}

startBot().catch((err) => {
  console.log('[FATAL] Failed to start bot:', err && err.stack ? err.stack : err);
  process.exit(1);
});
