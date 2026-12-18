'use strict';

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
  downloadContentFromMessage,
  Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const config = require('./config');

const logger = pino({ level: 'silent' });

process.on('uncaughtException', (err) => console.log('[UNCAUGHT]', err && err.stack ? err.stack : err));
process.on('unhandledRejection', (err) => console.log('[UNHANDLED]', err && err.stack ? err.stack : err));

let autoReply = config.AUTO_REPLY;
let mode = String(config.MODE || 'PUBLIC').toUpperCase();
const histories = new Map(); // jid -> [{role, content}]
const cooldowns = new Map(); // jid -> timestamp
const startTime = Date.now();
const DATA_FILE = path.join(__dirname, config.SESSION_FOLDER, 'bot-data.json');
let botData = { groups:{} };
function loadBotData(){ try{ if(fs.existsSync(DATA_FILE)){ const d=JSON.parse(fs.readFileSync(DATA_FILE,'utf8')); if(d&&typeof d==='object') botData={groups:d.groups||{}}; } }catch(e){} }
function saveBotData(){ try{ fs.mkdirSync(path.dirname(DATA_FILE),{recursive:true}); fs.writeFileSync(DATA_FILE, JSON.stringify(botData,null,2)); }catch(e){} }
loadBotData();
function jidKey(jid=''){ return String(jid||'').split('@')[0].split(':')[0]; }
function fmtTime(ts){ try{ return new Date(ts).toLocaleString('en-IN',{timeZone: config.TIMEZONE}); }catch(_){ return new Date(ts).toLocaleString(); } }
function shortJid(jid=''){ const n=jidKey(jid); return n ? ('+'+n) : 'unknown'; }
function formatNum(n){ return Number(n||0).toLocaleString('en-IN'); }
function trackGroupMessage(groupJid, senderJid, name){ if(!groupJid||!String(groupJid).endsWith('@g.us')) return; const g = botData.groups[groupJid] || (botData.groups[groupJid]={id:groupJid,title:'',firstTs:Date.now(),lastTs:Date.now(),users:{}}); g.lastTs=Date.now(); if(!g.firstTs) g.firstTs=Date.now(); const uid=jidKey(senderJid); const u = g.users[uid] || (g.users[uid]={id:uid,name:name||shortJid(senderJid),count:0,firstTs:Date.now(),lastTs:Date.now()}); u.count=(u.count||0)+1; u.lastTs=Date.now(); if(name) u.name=name; saveBotData(); }
function pick(arr){ return arr[Math.floor(Math.random()*arr.length)]; }
function randInt(min,max){ return Math.floor(Math.random()*(max-min+1))+min; }
const MAX_BOTS = Math.max(1, Math.min(20, Number(config.MAX_BOTS) || 20));
const bots = new Map();

function botSessionExists(bot) { return fs.existsSync(path.join(bot.sessionDir, 'creds.json')); }
function makeBot(id) {
  return { id, sock: null, status: 'idle', connectedUser: '', lastPairingCode: '', lastPairingError: '', lastPairingAt: '', starting: false, pairReady: false, pairRequestedAt: 0, requestPairCode: async () => ({ ok:false, error:'Slot is starting. Try again in 10 seconds.' }), sessionDir: path.resolve(__dirname, config.SESSION_FOLDER, id) };
}
function getBot(id) { return bots.get(String(id)); }
function ensureBot(id) { const k = String(id); if (!bots.has(k)) bots.set(k, makeBot(k)); return bots.get(k); }
function listBots() { return Array.from(bots.values()).sort((a,b)=>Number(a.id.replace(/\D/g,''))-Number(b.id.replace(/\D/g,''))); }
function maskNum(jid){ const n=String(jid||'').split('@')[0].split(':')[0].replace(/[^0-9]/g,''); if(!n) return ''; return n.length>4 ? ('*'.repeat(Math.max(0,n.length-4))+n.slice(-4)) : n; }
function botPublic(b) { return { id: b.id, status: b.status, connected: !!b.connectedUser, linked: botSessionExists(b) || !!b.connectedUser, connectedUser: b.connectedUser ? ('linked ✅ ('+maskNum(b.connectedUser)+')') : 'not linked', maskedNumber: maskNum(b.connectedUser), lastPairingCode: b.lastPairingCode, lastPairingError: b.lastPairingError, lastPairingAt: b.lastPairingAt }; }
function dashboardState() { const arr = listBots().map(botPublic); return { ok:true, bot: config.BOT_NAME, version: config.VERSION, uptime: getUptime(), mode, autoReply, maxBots: MAX_BOTS, total: arr.length, linked: arr.filter(x=>x.linked).length, online: arr.filter(x=>x.status==='online').length, bots: arr, time: new Date().toISOString() }; }
async function waitForSlot(bot, ms = 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (bot.sock && bot.pairReady) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}
function chooseSlot() {
  const arr = listBots();
  return arr.find((b) => !botSessionExists(b) && !b.connectedUser && !b.starting) || arr.find((b) => !botSessionExists(b)) || arr.find((b) => !b.connectedUser) || arr[0];
}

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
  const menu = buildMenu();
  const image = config.BOT_IMAGE;
  if (image && /^https?:\/\//i.test(image)) {
    try { await sock.sendMessage(jid, { image: { url: image }, caption: '⚡ DEMON.V1 · LEGENDARY MENU ⚡\nFull command list below 👇' }, { quoted }); }
    catch (e) { console.log('[MENU] image failed:', e && e.message); }
  }
  try { return await sendText(sock, jid, menu, quoted); }
  catch (e) {
    console.log('[MENU] long text split:', e && e.message);
    const chunks = menu.match(/[\s\S]{1,3500}/g) || [menu];
    for (const chunk of chunks) await sendText(sock, jid, chunk, quoted);
  }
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

  const extra = config.section(`🆕 ${config.toSmallCaps('80+ real commands')}`, [
    `${config.PREFIX}cmp  ${config.PREFIX}vowels  ${config.PREFIX}consonants  ${config.PREFIX}initials`,
    `${config.PREFIX}acronym  ${config.PREFIX}camel  ${config.PREFIX}snake  ${config.PREFIX}kebab`,
    `${config.PREFIX}titlecase  ${config.PREFIX}sentencecase  ${config.PREFIX}alternate  ${config.PREFIX}mirror`,
    `${config.PREFIX}shuffle  ${config.PREFIX}sortwords  ${config.PREFIX}uniquewords  ${config.PREFIX}charcodes`,
    `${config.PREFIX}unicode  ${config.PREFIX}hex  ${config.PREFIX}rgb  ${config.PREFIX}hsv`,
    `${config.PREFIX}gcd  ${config.PREFIX}lcm  ${config.PREFIX}factorial  ${config.PREFIX}fib`,
    `${config.PREFIX}prime  ${config.PREFIX}roman  ${config.PREFIX}percent  ${config.PREFIX}tip`,
    `${config.PREFIX}discount  ${config.PREFIX}age  ${config.PREFIX}countdown  ${config.PREFIX}weekday`,
    `${config.PREFIX}dateinfo  ${config.PREFIX}timezone  ${config.PREFIX}uuid  ${config.PREFIX}hashcode`,
    `${config.PREFIX}qr  ${config.PREFIX}color  ${config.PREFIX}avatar  ${config.PREFIX}catfact`,
    `${config.PREFIX}dogfact  ${config.PREFIX}adviceapi  ${config.PREFIX}trivia  ${config.PREFIX}jokeapi`,
    `${config.PREFIX}quoteapi  ${config.PREFIX}frombinary  ${config.PREFIX}md5  ${config.PREFIX}sha256`,
    `${config.PREFIX}duplicates  ${config.PREFIX}sortnum  ${config.PREFIX}sum  ${config.PREFIX}avg`,
    `${config.PREFIX}median  ${config.PREFIX}maxnum  ${config.PREFIX}minnum  ${config.PREFIX}otp`,
    `${config.PREFIX}lottery  ${config.PREFIX}leet  ${config.PREFIX}zalgo  ${config.PREFIX}smallcaps`,
    `${config.PREFIX}ip  ${config.PREFIX}urlencode  ${config.PREFIX}urldecode  ${config.PREFIX}slug`,
    `${config.PREFIX}countlines  ${config.PREFIX}pangram  ${config.PREFIX}palindrome  ${config.PREFIX}bmi`,
    `${config.PREFIX}tocelsius  ${config.PREFIX}tofahrenheit  ${config.PREFIX}githubuser  ${config.PREFIX}catimg`,
    `${config.PREFIX}dogimg  ${config.PREFIX}foximg  ${config.PREFIX}duckimg  ${config.PREFIX}imagine`,
    `${config.PREFIX}vgen  ${config.PREFIX}keyhelp  ${config.PREFIX}autoreact smart`,
    `${config.PREFIX}relink  ${config.PREFIX}dashboard`
  ]);

  const util2 = config.section(`🧰 ${config.toSmallCaps('utility')}`, [
    `${config.PREFIX}weather <city>  ${config.PREFIX}define <word>  ${config.PREFIX}wiki <topic>`,
    `${config.PREFIX}currency 10 USD INR  ${config.PREFIX}crypto bitcoin usd  ${config.PREFIX}country india`,
    `${config.PREFIX}ipinfo  ${config.PREFIX}qrtext <text>  ${config.PREFIX}short <url>  ${config.PREFIX}password`,
    `${config.PREFIX}base64  ${config.PREFIX}unbase64  ${config.PREFIX}hex  ${config.PREFIX}unhex  ${config.PREFIX}binary`,
    `${config.PREFIX}reverse  ${config.PREFIX}upper  ${config.PREFIX}lower  ${config.PREFIX}length  ${config.PREFIX}repeat`,
    `${config.PREFIX}calc  ${config.PREFIX}square  ${config.PREFIX}sqrt  ${config.PREFIX}percent  ${config.PREFIX}random`,
    `${config.PREFIX}pick a|b|c  ${config.PREFIX}rate  ${config.PREFIX}dice  ${config.PREFIX}coin`,
    `${config.PREFIX}mentionall  ${config.PREFIX}id  ${config.PREFIX}myid  ${config.PREFIX}number`,
    `${config.PREFIX}reminder 30 text  ${config.PREFIX}uuid  ${config.PREFIX}support  ${config.PREFIX}repo`
  ]);

  const groupStats = config.section(`📊 ${config.toSmallCaps('group stats')}`, [
    `${config.PREFIX}chatstats  ${config.PREFIX}topchat  ${config.PREFIX}myrank  ${config.PREFIX}mymsgs`,
    `Group activity tracking (local bot stats)`
  ]);

  const auto = config.section(`⚡ ${config.toSmallCaps('auto & vibes')}`, [
    `Auto react (mood): 🥲 🙏 😗 🤔 😂 😅 😘 🫥 👀 😶 ⚠️ 🥰`,
    `Spicy mood react: 🫦 👅 👄 💦 ♥️ 💔`,
    `${config.PREFIX}autoreact smart  ${config.PREFIX}autoreact off`,
    `Auto msg: roast | funny 😂 | learning | teaching | feels`,
    `DM + GC dono me fast response`
  ]);

  const tip = config.section(`💡 ${config.toSmallCaps('legendary tip')}`, [
    `Menu har baar naya message bhejta hai — ${config.PREFIX}menu ya ${config.PREFIX}help`,
    `Fast replies ke liye normal message bhejo, .ai sirf deep answers ke liye.`
  ]);

  return [config.header(), '', info, '', general, '', ai, '', download, '', tools, '', fun, '', text, '', util, '', util2, '', groupStats, '', admin, '', extra, '', auto, '', tip].join('\n');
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

async function postJson(url, payload, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'DemonBot/1.0' },
      body: JSON.stringify(payload)
    });
    const text = await res.text();
    try { return { ok: res.ok, status: res.status, data: JSON.parse(text), raw: text }; }
    catch (_) { return { ok: res.ok, status: res.status, data: null, raw: text }; }
  } finally { clearTimeout(timer); }
}

async function fetchBuffer(url, headers = {}, timeoutMs = 60000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal, headers });
    const contentType = res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '';
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      return { ok: false, status: res.status, contentType, raw };
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    return { ok: true, status: res.status, contentType, buffer };
  } finally { clearTimeout(timer); }
}

async function sendBufferMedia(sock, jid, buffer, type, caption, quoted) {
  try {
    if (type === 'audio') await sock.sendMessage(jid, { audio: buffer, mimetype: 'audio/mpeg' }, { quoted });
    else if (type === 'image') await sock.sendMessage(jid, { image: buffer, caption: caption || '' }, { quoted });
    else await sock.sendMessage(jid, { video: buffer, caption: caption || '' }, { quoted });
    return true;
  } catch (e) {
    console.log('[MEDIA] send failed:', e && e.message);
    return false;
  }
}

function smartReact(text) {
  const t = String(text || '').toLowerCase();
  if (/love|pyaar|pyar|miss you|custom|cutie|gorgeous|beautiful|kiss|romantic|crush|i like you|tumhari|tumhe/i.test(t)) return pick(['😘', '🥰', '♥️', '😗']);
  if (/hot|flirt|sexy|touch|lip|kiss|naughty|thoda∣|scene|fire|🔥/i.test(t)) return pick(['🫦', '👅', '👄', '💦', '😘']);
  if (/sad|depress|breakup|alone|cry|pain|hurt|tired|failure|fail|rook|thak|udar|man kharab/i.test(t)) return pick(['🥲', '🫥', '💔', '😶']);
  if (/error|crash|warning|danger|hack|blocked|down|fail|notice|alert|careful|galat|savdhan/i.test(t)) return '⚠️';
  if (/\?|kya|kyun|why|how|kaise|what|when|kab|kaun|help|samajh|explain/i.test(t)) return '🤔';
  if (/joke|haha|lol|funny|mzaak|mazaak|hass|haso|comedy|😂/i.test(t)) return pick(['😂', '😅']);
  if (/thanks|thank you|shukriya|dhanyavaad| appreciated|good job|well done/i.test(t)) return '🙏';
  if (/look|see|dekh|check|notice|watch|👀/i.test(t)) return '👀';
  if (Math.random() < 0.12) return pick(['💦', '👄', '👅', '🫦']);
  return pick(['🥲', '🙏', '😗', '🤔', '😂', '😅', '😘', '🫥', '👀', '😶']);
}

function emotionReply(text, isGroup) {
  const t = String(text || '').toLowerCase();
  if (/^(hi|hey|hello|hlo|hy|salam|assalam|namaste|good morning|gm|good night|gn)\b/i.test(t)) return pick(['Hey! 👀 Skill on point, attitude aur upar. Batao, kya scene?', 'Hello hello 😗! Main ready hoon — roast, funny, learning, teaching, feels, sab mode ON.', 'Yo! ⚡ Ek message aur, aur main is group ki energy badal dunga.']);
  if (/how are you|kaise ho|kya haal|kya scene|sab theek/i.test(t)) return pick(['Main fast 🟢, tum bhi sparkle ✨ ho. Bas ek chhota command aur, phir show shuru.', 'Badhiya! Aaj ka vibe: funny 😂 + learning 🧠 + thoda roast 🔥.', 'Sab badhiya — aur tumhari entry se group ka graph up ⚡']);
  if (/love|pyaar|pyar|miss you|crush|i like you|romantic|kiss/i.test(t)) return pick(['Awww 🥰♥️ ye to soft-heart mode hai. Main yahin hoon, vibes safe rakho.', 'Love detected 💘 — roast thoda kam, feelings thoda zyada. Cute bhi ho tum 😗', 'Dil ne message bheja, dimaag ne style add kiya 😘']);
  if (/sad|depress|breakup|alone|cry|pain|hurt|tired|failure|fail|rook|thak|udar|man kharab/i.test(t)) return pick(['Feels 🫥: ye din bhi chal jayega. Ek chhota step uthao, main tumhare saath hoon 🥲.', 'Feelings valid hain 💔. Thoda breathe karo, phir ek chhota win bana lo.', 'Roast nahi, support mode ON 🤍. Tum strong ho, bas thoda rest lo.']);
  if (/error|crash|bug|code|bot|download|api|key|render|pair|link|session|not working|kaam nahi/i.test(t)) return pick(['Teaching mode 🧠: pehle error line padho, phir endpoint check karo, phir session/pair reset. Main step-by-step bataunga.', 'Learning tip ⚡: problem chhota karo → ek API test karo → output compare karo → fix.', 'Debug quote: error dushman nahi, error to roadmap hai 🗺️. Bhejo exact line, main fix batata hoon.']);
  if (/joke|haha|lol|funny|mzaak|mazaak|hass|haso|comedy| laugh/i.test(t)) return pick(['Funny mode 😂: tumhari punchline itni tez hai ki Render bhi hansa 📈', 'Roast 😅: tum to group ke free entertain ho, still charges zero 💸', 'Hahaha 😂 ye line to memory me save hoti hai.']);
  if (/learn|study|teach|samjha|explain|kya hai|what is|tutorial|beginner|seekh/i.test(t)) return pick(['Learning mode ON 📚: pehle simple example, phir ek line rule, phir practice. Ask karo, main teaching karunga.', 'Teaching style 🧑‍🏫: 1) concept 2) example 3) mistake 4) fix. Easy.', 'Seekhenge to smart, samjhenge to legendary ⚡. Ek detail aur bhejo.']);
  if (/thanks|thank you|shukriya|dhanyavaad|good job|well done/i.test(t)) return pick(['Welcome 🙏! Tumhari appreciation se bot ka CPU garam ho gaya 🔥', 'Shukriya bhi ek power-up hai ✨. Ready for next mission.', 'Koi baat nahi 🙏 — main yahin hoon.']);
  if (/\?$|\?\s|kya|kyun|why|how|kaise|what|when|kab|kaun|help/i.test(t)) return pick(['Sawaal achha hai 🤔 — main isko chhota karke samjhata hoon.', 'Learning mode 📚: pehle answer, phir reason, phir example. Bolo detail.', 'Teaching hati hai 🧠: first step, second step, then shortcut. Suno.']);
  if (isGroup) return pick(['Group energy 🟢: roast light, funny heavy, learning nonstop 😂', 'Yeh group legendary ban raha hai ⚡ — main bas decoration nahi, full-time assistant hoon.', 'Feels + funny + teaching = tumhare messages ka default flavour 😗']);
  return pick(['Main sun raha hoon 👀 — roast, funny, learning, teaching ya feels, jo chaho mode batao.', 'Positive vibes ⚡: ek line aur likho, main usse gold bana dunga.', 'Dm bhi live hai 🟢. Auto reply ON, speed high, errors low.']);
}

function autoReactTo(sock, msg) {
  if (!config.AUTO_REACT) return;
  if (!msg || !msg.key || !msg.message) return;
  if (msg.key.fromMe || msg.key.remoteJid === 'status@broadcast') return;
  const m = unwrapMessage(msg.message);
  if (!m || m.reactionMessage) return;
  const fixed = String(config.AUTO_REACT_EMOJI || '').trim();
  const emoji = fixed || (config.AUTO_REACT_SMART ? smartReact(getText(msg)) : '❤️');
  try { sock.sendMessage(msg.key.remoteJid, { react: { text: emoji, key: msg.key } }); }
  catch (_) {}
}

async function handleCommand(sock, msg, from, senderJid, body, isGroup, isFromMe, bot) {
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
        let mediaUrl = null; let isImageHint = /(i\.pinimg\.com|\.(jpg|jpeg|png|webp|gif)(\?|$))/i.test(String(input)); let type = forceType || (isImageHint ? 'image' : 'video'); let title = '';
        let directBuffer = null; let directType = null;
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
        if (!mediaUrl) {
          try {
            const r = await fetchJson(`https://freeapi.pro/api/alldl?url=${encodeURIComponent(input)}`, 25000);
            const d = r && r.data;
            const mi = d && (d.mediaInfo || (d.data && d.data.mediaInfo) || d.data);
            if (mi) {
              title = title || mi.title || (d && d.title) || '';
              const links = mi.links || (d && d.links) || [];
              if (forceType === 'audio') mediaUrl = mi.audioUrl || links.find(x => /mp3|audio|m4a/i.test(String(x)));
              else if (forceType === 'image' || isImageHint) mediaUrl = links.find(x => /jpg|jpeg|png|webp|gif|image/i.test(String(x))) || mi.imageUrl || mi.thumbnail || mi.videoUrl || links.find(x => /mp4|video/i.test(String(x))) || links[0];
              else mediaUrl = mi.videoUrl || links.find(x => /mp4|video/i.test(String(x))) || links[0];
              if (!mediaUrl && Array.isArray(mi.qualities)) mediaUrl = mi.qualities[0] && mi.qualities[0].url;
            }
          } catch (_) {}
        }
        if (!mediaUrl) {
          try {
            const r = await postJson('https://gendownload.com/api/extract', { url: input }, 25000);
            const d = r && r.data;
            const formats = d && Array.isArray(d.formats) ? d.formats : [];
            const wanted = formats.find(f => forceType === 'audio' ? /audio|m4a|mp3/i.test(`${f.type} ${f.ext}`) : /video|mp4/i.test(`${f.type} ${f.ext}`)) || formats.find(f => f && f.url);
            if (wanted && wanted.url) {
              mediaUrl = wanted.url;
              title = title || d.title || '';
              type = /audio|m4a|mp3/i.test(`${wanted.type} ${wanted.ext}`) ? 'audio' : /image|jpg|png/i.test(`${wanted.type} ${wanted.ext}`) ? 'image' : 'video';
            }
          } catch (_) {}
        }
        if (!mediaUrl && /youtube\.com|youtu\.be/i.test(input)) {
          try {
            const r = await postJson('https://dopost.co/api/v1/public/social-media/downloads', { url: input, mode: forceType === 'audio' ? 'audio' : 'both' }, 25000);
            const d = r && r.data;
            const formats = d && Array.isArray(d.formats) ? d.formats : [];
            const wanted = formats.find(f => forceType === 'audio' ? f.container === 'mp3' : f.container === 'mp4') || formats[0];
            if (wanted && wanted.downloadUrl) { mediaUrl = wanted.downloadUrl; title = title || d.title || ''; type = forceType === 'audio' ? 'audio' : 'video'; }
          } catch (_) {}
        }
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
        if (!mediaUrl && /youtube\.com|youtu\.be/i.test(input)) {
          try {
            const streamUrl = forceType === 'audio'
              ? `https://ytdl.openutils.net/api/stream?url=${encodeURIComponent(input)}`
              : `https://ytdl.openutils.net/api/stream/video?url=${encodeURIComponent(input)}&fmt=mp4-720`;
            const r = await fetchBuffer(streamUrl, { 'User-Agent': 'DemonBot/1.0' }, 90000);
            if (r.ok && r.buffer && r.buffer.length > 1024) { directBuffer = r.buffer; directType = forceType === 'audio' ? 'audio' : 'video'; }
          } catch (_) {}
        }
        if (directBuffer) {
          const ok = await sendBufferMedia(sock, from, directBuffer, directType, title ? `✅ ${title}` : '✅ Downloaded by Demon.v1', q);
          if (!ok) return reply('❌ Download ready but could not send. Try again once.');
          return;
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
    return handleDownload(args);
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

  const keyHelp = [
    '🔑 Free Pollinations API key (mobile):',
    '1) Open https://enter.pollinations.ai/keys',
    '2) Sign in with Google/GitHub.',
    '3) Tap Create key / Get API key and copy it.',
    '4) Edit config.js on GitHub → POLLINATIONS_API_KEY = \'YOUR_KEY\'',
    '5) Commit, then redeploy on Render.',
    '6) Use .vgen <prompt> for free video credits.',
    'Image generation works without key: .imagine <prompt>'
  ].join('\n');

  if (cmd === 'dashboard' || cmd === 'web' || cmd === 'panel' || cmd === 'bots' || cmd === 'slots') {
    const base = (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '').replace(/\/$/, '');
    const arr = listBots();
    const lines = arr.map(b => `${b.id}: ${b.status}${b.connectedUser ? ' ✅ ' + maskNum(b.connectedUser) : ' (not linked)'}`);
    return reply([config.header(), '', config.section(`🌐 ${config.toSmallCaps('dashboard')}`, [config.line('url', base || 'Open your Render URL'), config.line('slots', String(arr.length)), config.line('linked', String(arr.filter(x => x.connectedUser).length)), config.line('online', String(arr.filter(x => x.status === 'online').length))]), '', ...lines].join('\n'));
  }
  if (cmd === 'keyhelp' || cmd === 'apihelp') return reply(keyHelp);

  if (cmd === 'imagine' || cmd === 'imagegen' || cmd === 'genimg') {
    if (!args) return reply(`Usage: ${config.PREFIX}imagine <prompt>`);
    const prompt = args.slice(0, 800);
    await reply('🎨 Image ban rahi hai... 10-30 sec wait karein.');
    try {
      const seed = Date.now() % 1000000;
      const withKey = config.POLLINATIONS_API_KEY;
      const url = withKey
        ? `https://gen.pollinations.ai/image/${encodeURIComponent(prompt)}?model=${encodeURIComponent(config.POLLINATIONS_IMAGE_MODEL)}&width=768&height=768&seed=${seed}&safe=true`
        : `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=768&height=768&seed=${seed}&safe=true`;
      const headers = withKey ? { 'Authorization': `Bearer ${withKey}` } : {};
      const r = await fetchBuffer(url, headers, 90000);
      if (r.ok && r.buffer && (/image/i.test(r.contentType) || r.buffer.length > 5000)) {
        const ok = await sendBufferMedia(sock, from, r.buffer, 'image', `🖼 ${prompt.slice(0, 120)}`, q);
        if (!ok) return reply(`✅ Image ready:\n${url}`);
        return;
      }
      return reply('❌ Image generate nahi hua. Free mode me 45 sec tak wait karke dobara try karein, ya .keyhelp dekhein.');
    } catch (e) { return reply('Image generation failed. Try again shortly.'); }
  }

  if (cmd === 'vgen' || cmd === 'videogen' || cmd === 'genvideo') {
    if (!args) return reply(`Usage: ${config.PREFIX}vgen <prompt>`);
    if (!config.POLLINATIONS_API_KEY) {
      return reply(`Video generation ke liye free key chahiye.\n\n${keyHelp}`);
    }
    const prompt = args.slice(0, 800);
    await reply('🎬 Video generate ho raha hai... 1-2 min wait karein.');
    try {
      const base = 'https://gen.pollinations.ai';
      const headers = { 'Authorization': `Bearer ${config.POLLINATIONS_API_KEY}`, 'Prefer': 'respond-async' };
      const url = `${base}/video/${encodeURIComponent(prompt)}?model=${encodeURIComponent(config.POLLINATIONS_VIDEO_MODEL)}&duration=4&aspectRatio=16:9`;
      const r = await fetchBuffer(url, headers, 60000);
      let videoBuffer = null;
      if (r.ok && /video/i.test(r.contentType)) videoBuffer = r.buffer;
      else if (r.status === 202 || /json/i.test(r.contentType)) {
        let job = null;
        try { job = JSON.parse(r.buffer.toString('utf8')); } catch (_) {}
        const id = job && (job.id || job.jobId || job.requestId);
        if (!id) return reply('❌ Video job start nahi hua. Key credits check karein.');
        for (let i = 0; i < 24; i++) {
          await new Promise(res => setTimeout(res, 5000));
          const st = await fetchBuffer(`${base}/v1/jobs/${id}`, headers, 15000);
          if (!st.ok) continue;
          let sj = null;
          try { sj = JSON.parse(st.buffer.toString('utf8')); } catch (_) {}
          const state = String((sj && (sj.status || sj.state)) || '').toLowerCase();
          if (state === 'failed' || state === 'error') break;
          if (state === 'succeeded' || state === 'completed') {
            const outUrl = sj && (sj.output || sj.resultUrl || sj.videoUrl || (sj.result && sj.result.url));
            if (outUrl) {
              const v = await fetchBuffer(outUrl, headers, 120000);
              if (v.ok && v.buffer) videoBuffer = v.buffer;
            } else {
              const v = await fetchBuffer(`${base}/v1/jobs/${id}/result`, headers, 120000);
              if (v.ok && v.buffer) videoBuffer = v.buffer;
            }
            break;
          }
        }
      }
      if (!videoBuffer) return reply('❌ Video ready nahi hua. Free credits/key check karein ya dobara try karein.');
      const ok = await sendBufferMedia(sock, from, videoBuffer, 'video', `🎬 ${prompt.slice(0, 120)}`, q);
      if (!ok) return reply('❌ Video send nahi hua. Dobara try karein.');
      return;
    } catch (e) { return reply('Video generation failed. Try again shortly.'); }
  }

  if (cmd === 'autoreact') {
    if (ownerOnly()) return;
    const state = argList[0] && argList[0].toLowerCase();
    if (state === 'smart') { config.AUTO_REACT = true; config.AUTO_REACT_SMART = true; config.AUTO_REACT_EMOJI = ''; return reply('Smart auto-react ON ✅ (mood ke hisaab se emoji)'); }
    if (state === 'on') { config.AUTO_REACT = true; if (!config.AUTO_REACT_EMOJI) config.AUTO_REACT_SMART = true; return reply('Auto-react ON ✅'); }
    if (state === 'off') { config.AUTO_REACT = false; return reply('Auto-react OFF ❌'); }
    return reply(`Usage: ${config.PREFIX}autoreact on|smart|off`);
  }

  if (cmd === 'relink' || cmd === 'resetlink') {
    if (ownerOnly()) return;
    const slot = (bot && bot.id) ? bot.id : '';
    if (slot) {
      await reply('🔄 Is bot slot ka session clear ho raha hai. Website se naya pair code lo.');
      await resetBotSession(slot);
      return;
    }
    await reply('🔄 Session clear ho raha hai. Bot restart hoga, phir website se naya pair code lo.');
    try { fs.rmSync(path.resolve(__dirname, config.SESSION_FOLDER), { recursive: true, force: true }); }
    catch (e) { console.log('[RELINK]', e && e.message); }
    setTimeout(() => process.exit(0), 1500);
    return;
  }

  const num = (v) => Number(String(v).replace(/,/g, ''));
  const gcd2 = (a, b) => { a = Math.abs(Math.trunc(a)); b = Math.abs(Math.trunc(b)); while (b) { const t = b; b = a % b; a = t; } return a; };
  const lcm2 = (a, b) => (!a || !b) ? 0 : Math.abs(a * b) / gcd2(a, b);
  const decodeHtml = (s) => String(s || '').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const romanize = (n) => {
    if (!Number.isInteger(n) || n < 1 || n > 3999) return null;
    const table = [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],[50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']];
    let out = '';
    for (const [v, s] of table) while (n >= v) { out += s; n -= v; }
    return out;
  };

  if (cmd === 'cmp') { if (argList.length < 2) return reply(`Usage: ${config.PREFIX}cmp <a> <b>`); const [a, b] = argList; return reply(a === b ? 'Same ✅' : a < b ? `${a} < ${b}` : `${a} > ${b}`); }
  if (cmd === 'vowels') { if (!args) return reply(`Usage: ${config.PREFIX}vowels <text>`); return reply(String((args.match(/[aeiou]/gi) || []).length)); }
  if (cmd === 'consonants') { if (!args) return reply(`Usage: ${config.PREFIX}consonants <text>`); return reply(String((args.match(/[bcdfghjklmnpqrstvwxyz]/gi) || []).length)); }
  if (cmd === 'initials' || cmd === 'acronym') { if (!args) return reply(`Usage: ${config.PREFIX}initials <words>`); return reply(args.split(/\s+/).map(w => w[0]).join('').toUpperCase()); }
  if (cmd === 'camel') { if (!args) return reply(`Usage: ${config.PREFIX}camel <text>`); return reply(args.toLowerCase().replace(/(?:^\w|[A-Z]|\b\w)/g, (w, i) => i === 0 ? w.toLowerCase() : w.toUpperCase()).replace(/\s+/g, '')); }
  if (cmd === 'snake' || cmd === 'kebab') { if (!args) return reply(`Usage: ${config.PREFIX}${cmd} <text>`); const sep = cmd === 'snake' ? '_' : '-'; return reply(args.toLowerCase().replace(/[^a-z0-9]+/g, sep).replace(new RegExp(`^\\${sep}|\\${sep}$`, 'g'), '')); }
  if (cmd === 'titlecase') { if (!args) return reply(`Usage: ${config.PREFIX}titlecase <text>`); return reply(args.replace(/\w\S*/g, w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())); }
  if (cmd === 'sentencecase') { if (!args) return reply(`Usage: ${config.PREFIX}sentencecase <text>`); return reply(args.charAt(0).toUpperCase() + args.slice(1).toLowerCase()); }
  if (cmd === 'alternate') { if (!args) return reply(`Usage: ${config.PREFIX}alternate <text>`); return reply(args.split('').map((c, i) => i % 2 ? c.toUpperCase() : c.toLowerCase()).join('')); }
  if (cmd === 'mirror') { if (!args) return reply(`Usage: ${config.PREFIX}mirror <text>`); return reply(args.split('').reverse().join('')); }
  if (cmd === 'shuffle') { if (!args) return reply(`Usage: ${config.PREFIX}shuffle <words>`); return reply(args.split(/\s+/).sort(() => Math.random() - 0.5).join(' ')); }
  if (cmd === 'sortwords') { if (!args) return reply(`Usage: ${config.PREFIX}sortwords <words>`); return reply(args.split(/\s+/).sort().join(' ')); }
  if (cmd === 'uniquewords') { if (!args) return reply(`Usage: ${config.PREFIX}uniquewords <words>`); return reply([...new Set(args.split(/\s+/))].join(' ')); }
  if (cmd === 'charcodes') { if (!args) return reply(`Usage: ${config.PREFIX}charcodes <text>`); return reply([...args].map(c => String(c.codePointAt(0))).join(' ')); }
  if (cmd === 'unicode') { if (!args) return reply(`Usage: ${config.PREFIX}unicode <text>`); return reply([...args].map(c => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ')); }
  if (cmd === 'hex') { if (!args) return reply(`Usage: ${config.PREFIX}hex <text>`); return reply([...args].map(c => c.codePointAt(0).toString(16).padStart(2, '0')).join(' ')); }
  if (cmd === 'rgb' || cmd === 'hsv') {
    const h = args.replace('#', '').trim();
    if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(h)) return reply(`Usage: ${config.PREFIX}${cmd} #ff0000`);
    const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
    const r = parseInt(full.slice(0, 2), 16), g = parseInt(full.slice(2, 4), 16), b = parseInt(full.slice(4, 6), 16);
    if (cmd === 'rgb') return reply(`rgb(${r}, ${g}, ${b})`);
    const rn = r / 255, gn = g / 255, bn = b / 255, max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn), d = max - min;
    let hue = 0;
    if (d) { if (max === rn) hue = 60 * (((gn - bn) / d) % 6); else if (max === gn) hue = 60 * ((bn - rn) / d + 2); else hue = 60 * ((rn - gn) / d + 4); }
    if (hue < 0) hue += 360;
    return reply(`hsv(${Math.round(hue)}, ${Math.round((max ? d / max : 0) * 100)}%, ${Math.round(max * 100)}%)`);
  }
  if (cmd === 'gcd') { const [a, b] = argList.map(num); if (!Number.isFinite(a) || !Number.isFinite(b)) return reply(`Usage: ${config.PREFIX}gcd <a> <b>`); return reply(String(gcd2(a, b))); }
  if (cmd === 'lcm') { const [a, b] = argList.map(num); if (!Number.isFinite(a) || !Number.isFinite(b)) return reply(`Usage: ${config.PREFIX}lcm <a> <b>`); return reply(String(lcm2(a, b))); }
  if (cmd === 'factorial') { const n = num(argList[0]); if (!Number.isInteger(n) || n < 0 || n > 170) return reply(`Usage: ${config.PREFIX}factorial <0-170>`); let r = 1; for (let i = 2; i <= n; i++) r *= i; return reply(String(r)); }
  if (cmd === 'fib') { const n = num(argList[0]); if (!Number.isInteger(n) || n < 0 || n > 500) return reply(`Usage: ${config.PREFIX}fib <0-500>`); let a = 0, b = 1; for (let i = 0; i < n; i++) { const t = a + b; a = b; b = t; } return reply(String(a)); }
  if (cmd === 'prime') { const n = num(argList[0]); if (!Number.isInteger(n)) return reply(`Usage: ${config.PREFIX}prime <number>`); if (n < 2) return reply('Not prime'); let ok = true; for (let i = 2; i * i <= n; i++) if (n % i === 0) { ok = false; break; } return reply(ok ? 'Prime ✅' : 'Not prime'); }
  if (cmd === 'roman') { const n = num(argList[0]); const out = romanize(n); return reply(out || `Usage: ${config.PREFIX}roman <1-3999>`); }
  if (cmd === 'percent') { const [a, b] = argList.map(num); if (!Number.isFinite(a) || !Number.isFinite(b)) return reply(`Usage: ${config.PREFIX}percent <x> <y>`); return reply(`${a}% of ${b} = ${(a * b / 100).toFixed(2)}`); }
  if (cmd === 'tip') { const [bill, pct] = argList.map(num); if (!Number.isFinite(bill) || !Number.isFinite(pct)) return reply(`Usage: ${config.PREFIX}tip <bill> <percent>`); const tip = bill * pct / 100; return reply(`Tip: ${tip.toFixed(2)}\nTotal: ${(bill + tip).toFixed(2)}`); }
  if (cmd === 'discount') { const [price, pct] = argList.map(num); if (!Number.isFinite(price) || !Number.isFinite(pct)) return reply(`Usage: ${config.PREFIX}discount <price> <percent>`); const off = price * pct / 100; return reply(`Discount: ${off.toFixed(2)}\nPay: ${(price - off).toFixed(2)}`); }
  if (cmd === 'age' || cmd === 'countdown') {
    if (!args) return reply(`Usage: ${config.PREFIX}${cmd} <DD/MM/YYYY or YYYY-MM-DD>`);
    const p = args.split(/[\/-]/).map(Number);
    let d;
    if (p.length === 3 && p[0] > 1900) d = new Date(p[0], p[1] - 1, p[2]);
    else if (p.length === 3 && p[2] > 1900) d = new Date(p[2], p[1] - 1, p[0]);
    else d = new Date(args);
    if (isNaN(d.getTime())) return reply('Date samajh nahi aaya. Use DD/MM/YYYY.');
    if (cmd === 'age') { const now = new Date(); let years = now.getFullYear() - d.getFullYear(); if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) years--; return reply(`Age: ${years} years`); }
    const days = Math.ceil((d.getTime() - Date.now()) / 86400000);
    return reply(days >= 0 ? `${days} days left ⏳` : `${Math.abs(days)} days ago`);
  }
  if (cmd === 'weekday') { const d = args ? new Date(args) : new Date(); return reply(isNaN(d.getTime()) ? 'Date samajh nahi aaya.' : d.toDateString()); }
  if (cmd === 'dateinfo') { const d = new Date(); return reply(`${d.toDateString()}\nTimezone: ${config.TIMEZONE}`); }
  if (cmd === 'timezone') { try { return reply(`Timezone: ${config.TIMEZONE}\nTime: ${new Date().toLocaleString('en-GB', { timeZone: config.TIMEZONE })}`); } catch (_) { return reply(`Timezone: ${config.TIMEZONE}`); } }
  if (cmd === 'uuid') { return reply(crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`); }
  if (cmd === 'hashcode') { if (!args) return reply(`Usage: ${config.PREFIX}hashcode <text>`); let h = 0; for (const c of args) h = (h * 31 + c.codePointAt(0)) | 0; return reply(String(h)); }
  if (cmd === 'qr') {
    if (!args) return reply(`Usage: ${config.PREFIX}qr <text or link>`);
    const url = `https://api.qrserver.com/v1/create-qr-code/?size=600x600&data=${encodeURIComponent(args)}`;
    const r = await fetchBuffer(url, {}, 30000);
    if (r.ok && r.buffer) { const ok = await sendBufferMedia(sock, from, r.buffer, 'image', `🔳 ${args.slice(0, 100)}`, q); if (ok) return; }
    return reply(url);
  }
  if (cmd === 'color') {
    const c = (args || '#ff00aa').replace('#', '').trim();
    if (!/^([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c)) return reply(`Usage: ${config.PREFIX}color #ff00aa`);
    const url = `https://dummyimage.com/600x300/${c}/ffffff.png&text=${encodeURIComponent(c.slice(0, 18))}`;
    const r = await fetchBuffer(url, {}, 30000);
    if (r.ok && r.buffer) { const ok = await sendBufferMedia(sock, from, r.buffer, 'image', `🎨 #${c}`, q); if (ok) return; }
    return reply(url);
  }
  if (cmd === 'avatar') { const seed = encodeURIComponent(args || senderJid.split('@')[0]); return reply(`https://api.dicebear.com/9.x/adventurer/svg?seed=${seed}`); }
  if (cmd === 'catfact') { const r = await fetchJson('https://catfact.ninja/fact', 10000); return reply((r && r.data && r.data.fact) || 'Cat fact not found.'); }
  if (cmd === 'dogfact') { const r = await fetchJson('https://dogapi.dog/api/v2/facts?limit=1', 10000); const d = r && r.data && r.data.data && r.data.data[0]; return reply((d && d.attributes && d.attributes.body) || 'Dog fact not found.'); }
  if (cmd === 'adviceapi') { const r = await fetchJson('https://api.adviceslip.com/advice', 10000); return reply((r && r.data && r.data.slip && r.data.slip.advice) || 'Advice not found.'); }
  if (cmd === 'trivia') {
    const r = await fetchJson('https://opentdb.com/api.php?amount=1&type=boolean', 10000);
    const item = r && r.data && r.data.results && r.data.results[0];
    if (!item) return reply('Trivia not found.');
    return reply(`❓ ${decodeHtml(item.question)}\nAnswer: ${decodeHtml(item.correct_answer)}`);
  }
  if (cmd === 'jokeapi') { const r = await fetchJson('https://v2.jokeapi.dev/joke/Any?type=single', 10000); return reply(decodeHtml((r && r.data && r.data.joke) || 'Joke not found.')); }
  if (cmd === 'quoteapi') { const r = await fetchJson('https://api.quotable.io/random', 10000); const d = r && r.data; return reply(d && d.content ? `“${d.content}”\n— ${d.author || 'Unknown'}` : 'Quote not found.'); }

  if (cmd === 'frombinary') { if (!args) return reply(`Usage: ${config.PREFIX}frombinary <01000001...>`); const parts = /\s/.test(args) ? args.trim().split(/\s+/) : (args.replace(/[^01]/g, '').match(/.{1,8}/g) || []); let out = ''; for (const b of parts) { if (!/^[01]{1,8}$/.test(b)) continue; out += String.fromCharCode(parseInt(b, 2)); } return reply(out ? out.slice(0, 3500) : 'Invalid binary.'); }
  if (cmd === 'md5') { if (!args) return reply(`Usage: ${config.PREFIX}md5 <text>`); return reply(crypto.createHash('md5').update(args).digest('hex')); }
  if (cmd === 'sha256') { if (!args) return reply(`Usage: ${config.PREFIX}sha256 <text>`); return reply(crypto.createHash('sha256').update(args).digest('hex')); }
  if (cmd === 'duplicates') { if (!args) return reply(`Usage: ${config.PREFIX}duplicates <words>`); const w = args.toLowerCase().split(/\s+/).filter(Boolean); const d = [...new Set(w.filter((x, i) => w.indexOf(x) !== i))]; return reply(d.length ? `Duplicates: ${d.join(', ')}` : 'No duplicates.'); }
  if (cmd === 'sortnum') { const a = argList.map(num).filter(Number.isFinite); if (!a.length) return reply(`Usage: ${config.PREFIX}sortnum <numbers>`); return reply(a.sort((x, y) => x - y).join(' ')); }
  if (cmd === 'sum') { const a = argList.map(num).filter(Number.isFinite); if (!a.length) return reply(`Usage: ${config.PREFIX}sum <numbers>`); return reply(String(a.reduce((x, y) => x + y, 0))); }
  if (cmd === 'avg') { const a = argList.map(num).filter(Number.isFinite); if (!a.length) return reply(`Usage: ${config.PREFIX}avg <numbers>`); return reply(String((a.reduce((x, y) => x + y, 0) / a.length).toFixed(4))); }
  if (cmd === 'median') { const a = argList.map(num).filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return reply(`Usage: ${config.PREFIX}median <numbers>`); const m = Math.floor(a.length / 2); return reply(String(a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2)); }
  if (cmd === 'maxnum') { const a = argList.map(num).filter(Number.isFinite); if (!a.length) return reply(`Usage: ${config.PREFIX}maxnum <numbers>`); return reply(String(Math.max(...a))); }
  if (cmd === 'minnum') { const a = argList.map(num).filter(Number.isFinite); if (!a.length) return reply(`Usage: ${config.PREFIX}minnum <numbers>`); return reply(String(Math.min(...a))); }
  if (cmd === 'otp') { const len = Math.min(10, Math.max(4, parseInt(argList[0], 10) || 6)); let out = ''; for (let i = 0; i < len; i++) out += Math.floor(Math.random() * 10); return reply(`🔢 ${out}`); }
  if (cmd === 'lottery') { const count = Math.min(12, Math.max(1, parseInt(argList[0], 10) || 6)); const max = Math.max(count, Math.min(100, parseInt(argList[1], 10) || 49)); const pool = Array.from({ length: max }, (_, i) => i + 1); const out = []; for (let i = 0; i < count; i++) out.push(...pool.splice(Math.floor(Math.random() * pool.length), 1)); return reply(`🎟 ${out.sort((a, b) => a - b).join(' ')}`); }
  if (cmd === 'leet') { if (!args) return reply(`Usage: ${config.PREFIX}leet <text>`); const m = {a:'4',e:'3',i:'1',o:'0',s:'5',t:'7',b:'8',g:'9',r:'2'}; return reply(args.replace(/[aeiostbgr]/gi, c => m[c.toLowerCase()] || c)); }
  if (cmd === 'zalgo') { if (!args) return reply(`Usage: ${config.PREFIX}zalgo <text>`); const marks = ['̷','̶','̵','͘','̕','̸','͜','͠']; return reply([...args].slice(0, 180).map(c => c + (Math.random() < 0.6 ? pick(marks) : '')).join('')); }
  if (cmd === 'smallcaps') { if (!args) return reply(`Usage: ${config.PREFIX}smallcaps <text>`); return reply(config.toSmallCaps(args)); }
  if (cmd === 'ip') { const r = await fetchJson('https://api.ipify.org?format=json', 10000); return reply((r && r.data && r.data.ip) || 'IP not found.'); }
  if (cmd === 'urlencode') { if (!args) return reply(`Usage: ${config.PREFIX}urlencode <text>`); return reply(encodeURIComponent(args)); }
  if (cmd === 'urldecode') { if (!args) return reply(`Usage: ${config.PREFIX}urldecode <encoded>`); try { return reply(decodeURIComponent(args)); } catch (_) { return reply('Invalid encoded text.'); } }
  if (cmd === 'slug') { if (!args) return reply(`Usage: ${config.PREFIX}slug <text>`); return reply(args.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')); }
  if (cmd === 'countlines') { if (!args) return reply(`Usage: ${config.PREFIX}countlines <text>`); return reply(`Lines: ${args.split(/\r?\n/).length}`); }
  if (cmd === 'pangram') { const s = new Set((args.toLowerCase().match(/[a-z]/g) || [])); return reply(s.size === 26 ? 'Pangram ✅' : `Not pangram. Missing ${26 - s.size} letters.`); }
  if (cmd === 'palindrome') { const s = String(args || '').toLowerCase().replace(/[^a-z0-9]/g, ''); if (!s) return reply(`Usage: ${config.PREFIX}palindrome <text>`); const rev = s.split('').reverse().join(''); return reply(s === rev ? 'Palindrome ✅' : 'Not palindrome.'); }
  if (cmd === 'bmi') { const [kg, cm] = argList.map(num); if (!Number.isFinite(kg) || !Number.isFinite(cm) || cm <= 0) return reply(`Usage: ${config.PREFIX}bmi <kg> <cm>`); const b = kg / Math.pow(cm / 100, 2); const label = b < 18.5 ? 'Underweight' : b < 25 ? 'Normal 💚' : b < 30 ? 'Overweight' : 'Obese'; return reply(`BMI: ${b.toFixed(2)} — ${label}`); }
  if (cmd === 'tocelsius') { const f = num(argList[0]); if (!Number.isFinite(f)) return reply(`Usage: ${config.PREFIX}tocelsius <F>`); return reply(`${((f - 32) * 5 / 9).toFixed(2)}°C`); }
  if (cmd === 'tofahrenheit') { const c = num(argList[0]); if (!Number.isFinite(c)) return reply(`Usage: ${config.PREFIX}tofahrenheit <C>`); return reply(`${(c * 9 / 5 + 32).toFixed(2)}°F`); }
  if (cmd === 'githubuser') { if (!args) return reply(`Usage: ${config.PREFIX}githubuser <username>`); const r = await fetchJson(`https://api.github.com/users/${encodeURIComponent(args)}`, 12000); const d = r && r.data; if (!d || !d.login) return reply('GitHub user not found.'); return reply(`👤 ${d.name || d.login}\n🔗 ${d.html_url}\n📝 ${d.bio || '-'}\n👥 ${d.followers || 0} followers`); }
  if (cmd === 'catimg' || cmd === 'dogimg' || cmd === 'foximg' || cmd === 'duckimg') {
    let url = '';
    if (cmd === 'catimg') { const r = await fetchJson('https://api.thecatapi.com/v1/images/search', 10000); url = (r && r.data && r.data[0] && r.data[0].url) || ''; }
    if (cmd === 'dogimg') { const r = await fetchJson('https://dog.ceo/api/breeds/image/random', 10000); url = (r && r.data && r.data.message) || ''; }
    if (cmd === 'foximg') { const r = await fetchJson('https://randomfox.ca/floof/', 10000); url = (r && r.data && (r.data.image || r.data.url)) || ''; }
    if (cmd === 'duckimg') { const r = await fetchJson('https://random-d.uk/api/random', 10000); url = (r && r.data && (r.data.url || r.data.image)) || ''; }
    if (!url) return reply('Image not found. Try again.');
    const ok = await sendDownloadedMedia(url, 'image', `🐾 ${cmd}`);
    if (!ok) return reply(url);
    return;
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

  // GROUP STATS / EARNING / SETTINGS
  if (cmd === 'chatstats' || cmd === 'groupstats' || cmd === 'gcstats') {
    if (!isGroup) return reply('Ye command group me use karo.');
    const g = botData.groups[from];
    if (!g) return reply('Abhi is group ka stats data nahi mila. Kuch messages ke baad try karo.');
    const users = Object.values(g.users || {}).sort((a,b)=> (b.count||0)-(a.count||0));
    const top = users.slice(0, 10);
    const total = users.reduce((s,u)=>s + (u.count||0), 0);
    const lines = [config.header(), '', config.section(`📈 ${config.toSmallCaps('group chat stats')}`, [config.line('group', g.title || 'This group'), config.line('total msgs', String(total)), config.line('members active', String(users.length)), config.line('from', fmtTime(g.firstTs)), config.line('to', fmtTime(g.lastTs))]), ''];
    top.forEach((u,i)=> lines.push(`${i+1}. ${u.name || shortJid(u.id)} — ${u.count} msgs`));
    if (!top.length) lines.push('No active members tracked yet.');
    return reply(lines.join('\n'));
  }
  if (cmd === 'topchat' || cmd === 'topmembers') {
    if (!isGroup) return reply('Ye command group me use karo.');
    const g = botData.groups[from]; if(!g) return reply('No stats yet.');
    const users = Object.values(g.users||{}).sort((a,b)=>(b.count||0)-(a.count||0)).slice(0,10);
    return reply(['🏆 Top chat members', ...users.map((u,i)=>`${i+1}. ${u.name||shortJid(u.id)}: ${u.count}`)].join('\n') || 'No data.');
  }
  if (cmd === 'myrank' || cmd === 'rank') {
    if (!isGroup) return reply('Ye command group me use karo.');
    const g = botData.groups[from]; if(!g) return reply('No stats yet.');
    const users = Object.values(g.users||{}).sort((a,b)=>(b.count||0)-(a.count||0));
    const id = jidKey(senderJid); const idx = users.findIndex(u=>u.id===id);
    if (idx < 0) return reply('Aapka data abhi nahi mila. Pehle kuch messages bhejo.');
    const me = users[idx];
    return reply(`📊 Your rank: #${idx+1}/${users.length}\nMessages: ${me.count}\nFrom: ${fmtTime(me.firstTs)}\nTo: ${fmtTime(me.lastTs)}`);
  }
  if (cmd === 'msgcount' || cmd === 'mymsgs') {
    const totalGroups = Object.values(botData.groups||{}).reduce((s,g)=> s + ((g.users||{})[jidKey(senderJid)]?.count||0), 0);
    return reply(`💬 Your tracked group messages: ${totalGroups}`);
  }
  // EXTRA FUN / UTILITY (real working)
  if (cmd === 'dice' || cmd === 'roll') { const n = Math.max(1, Math.min(6, Number(argList[0]||0) || (Math.floor(Math.random()*6)+1))); return reply(`🎲 Dice: ${Math.floor(Math.random()*6)+1}`); }
  if (cmd === 'coin' || cmd === 'coinflip' || cmd === 'toss') return reply(`🪙 ${Math.random()<0.5?'Heads':'Tails'}`);
  if (cmd === 'rate') { const t=args||'this'; const n=Math.floor(Math.random()*101); return reply(`⭐ I rate ${t}: ${n}/100`); }
  if (cmd === 'pick' || cmd === 'choose') { const parts=args.split(/[|,]/).map(x=>x.trim()).filter(Boolean); if(parts.length<2) return reply(`Usage: ${config.PREFIX}pick option1 | option2 | option3`); return reply(`✅ I pick: ${parts[Math.floor(Math.random()*parts.length)]}`); }
  if (cmd === 'reverse') { if(!args) return reply(`Usage: ${config.PREFIX}reverse <text>`); return reply(args.split('').reverse().join('')); }
  if (cmd === 'upper') { if(!args) return reply(`Usage: ${config.PREFIX}upper <text>`); return reply(args.toUpperCase()); }
  if (cmd === 'lower') { if(!args) return reply(`Usage: ${config.PREFIX}lower <text>`); return reply(args.toLowerCase()); }
  if (cmd === 'length' || cmd === 'count') { if(!args) return reply(`Usage: ${config.PREFIX}length <text>`); return reply(`Length: ${args.length} chars, ${args.trim().split(/\s+/).filter(Boolean).length} words`); }
  if (cmd === 'base64') { if(!args) return reply(`Usage: ${config.PREFIX}base64 <text>`); return reply(Buffer.from(args,'utf8').toString('base64')); }
  if (cmd === 'unbase64' || cmd === 'decode64') { if(!args) return reply(`Usage: ${config.PREFIX}unbase64 <base64>`); try{return reply(Buffer.from(args,'base64').toString('utf8'));}catch(e){return reply('Invalid base64.');} }
  if (cmd === 'repeat') { const n=Math.max(1,Math.min(10,Number(argList[0]||0))); const t=argList.slice(1).join(' '); if(!n||!t) return reply(`Usage: ${config.PREFIX}repeat 3 hello`); return reply(Array(n).fill(t).join('\n')); }
  if (cmd === 'clap') { if(!args) return reply(`Usage: ${config.PREFIX}clap hello world`); return reply(args.trim().split(/\s+/).join(' 👏 ')); }
  if (cmd === 'vowel') { if(!args) return reply(`Usage: ${config.PREFIX}vowel <text>`); const m=args.match(/[aeiou]/gi); return reply(`Vowels: ${(m||[]).length}`); }
  if (cmd === 'consonant') { if(!args) return reply(`Usage: ${config.PREFIX}consonant <text>`); const m=args.match(/[bcdfghjklmnpqrstvwxyz]/gi); return reply(`Consonants: ${(m||[]).length}`); }
  if (cmd === 'evenodd') { const n=Number(argList[0]); if(Number.isNaN(n)) return reply(`Usage: ${config.PREFIX}evenodd 7`); return reply(`${n} is ${Math.abs(n%2)===0?'Even':'Odd'}`); }
  if (cmd === 'square') { const n=Number(argList[0]); if(Number.isNaN(n)) return reply(`Usage: ${config.PREFIX}square 9`); return reply(`${n}² = ${n*n}`); }
  if (cmd === 'sqrt') { const n=Number(argList[0]); if(Number.isNaN(n)||n<0) return reply(`Usage: ${config.PREFIX}sqrt 16`); return reply(`√${n} = ${Math.sqrt(n)}`); }
  if (cmd === 'percent') { const a=Number(argList[0]), b=Number(argList[1]); if(Number.isNaN(a)||Number.isNaN(b)||b===0) return reply(`Usage: ${config.PREFIX}percent 25 200`); return reply(`${a} is ${(a/b*100).toFixed(2)}% of ${b}`); }
  if (cmd === 'random' || cmd === 'rand') { const a=Number(argList[0]||1), b=Number(argList[1]||100); const lo=Math.min(a,b), hi=Math.max(a,b); return reply(`🎯 Random: ${Math.floor(Math.random()*(hi-lo+1))+lo}`); }
  if (cmd === 'age') { const y=Number(argList[0]); if(!y||y<1900||y>2100) return reply(`Usage: ${config.PREFIX}age 2005`); const age=new Date().getFullYear()-y; return reply(`Age (approx): ${age} years`); }
  if (cmd === 'date') return reply(`📅 ${new Date().toLocaleDateString('en-IN',{timeZone:config.TIMEZONE,weekday:'long',year:'numeric',month:'long',day:'numeric'})}`);
  if (cmd === 'time2' || cmd === 'clock') return reply(`⏰ ${new Date().toLocaleTimeString('en-IN',{timeZone:config.TIMEZONE})}`);
  if (cmd === 'year') return reply(`Year: ${new Date().getFullYear()}`);
  if (cmd === 'month') return reply(`Month: ${new Date().toLocaleString('en-IN',{month:'long',timeZone:config.TIMEZONE})}`);
  if (cmd === 'day') return reply(`Day: ${new Date().toLocaleString('en-IN',{weekday:'long',timeZone:config.TIMEZONE})}`);
  if (cmd === 'say') { if(!args) return reply(`Usage: ${config.PREFIX}say hello`); return reply(args); }
  if (cmd === 'shrug') return reply(args ? `${args} ¯\\_(ツ)_/¯` : '¯\\_(ツ)_/¯');
  if (cmd === 'tableflip') return reply(args ? `${args} (╯°□°）╯︵ ┻━┻` : '(╯°□°）╯︵ ┻━┻');
  if (cmd === 'lenny') return reply('( ͡° ͜ʖ ͡°)');
  if (cmd === 'fliptext') { if(!args) return reply(`Usage: ${config.PREFIX}fliptext hello`); return reply(args.split('').reverse().join('')); }
  if (cmd === 'mock') { if(!args) return reply(`Usage: ${config.PREFIX}mock hello bro`); return reply(args.split('').map((c,i)=>i%2?c.toLowerCase():c.toUpperCase()).join('')); }
  if (cmd === 'emojify') { if(!args) return reply(`Usage: ${config.PREFIX}emojify cool`); const map={a:'🅰️',b:'🅱️',c:'🌜',d:'🌛',e:'📧',f:'🎏',g:'🌀',h:'♓',i:'ℹ️',j:'🗾',k:'🎋',l:'👢',m:'〽️',n:'🎵',o:'⭕',p:'🅿️',q:'🍳',r:'🌱',s:'💲',t:'🌴',u:'⛎',v:'✅',w:'〰️',x:'❌',y:'🍸',z:'💤',' ':'  ','0':'0️⃣','1':'1️⃣','2':'2️⃣','3':'3️⃣','4':'4️⃣','5':'5️⃣','6':'6️⃣','7':'7️⃣','8':'8️⃣','9':'9️⃣'}; return reply(args.toLowerCase().split('').map(c=>map[c]||c).join('')); }
  if (cmd === 'space') { if(!args) return reply(`Usage: ${config.PREFIX}space hello`); return reply(args.split('').join(' ')); }
  if (cmd === 'number') { const n=(argList[0]||'').replace(/[^0-9]/g,''); if(!n) return reply(`Usage: ${config.PREFIX}number 91xxxxxxxxxx`); return reply(`Number: +${n}\nwa.me: https://wa.me/${n}`); }
  if (cmd === 'support') return reply([config.header(), '', config.section(`🛟 ${config.toSmallCaps('support')}`, [config.line('owner', config.CREATOR_NAME), config.line('owner number', '+'+String(config.OWNER_NUMBER||'').replace(/[^0-9]/g,'')), config.line('bot', config.BOT_NAME), config.line('version', config.VERSION)])].join('\n')); }
  if (cmd === 'github') return reply('GitHub repo: https://github.com/krishnabiswal6837-alt/demon-v1');
  if (cmd === 'repo') return reply(`📦 ${config.BOT_NAME} repo:\nhttps://github.com/krishnabiswal6837-alt/demon-v1`);
  if (cmd === 'alive2' || cmd === 'runtime2') return reply(`✅ ${config.BOT_NAME} alive\nUptime: ${getUptime()}\nMode: ${mode}\nSlots: ${MAX_BOTS}`);
  if (cmd === 'id') return reply(`Chat: ${from}\nSender: ${senderJid}`);
  if (cmd === 'chatid') return reply(`Chat ID: ${from}`);
  if (cmd === 'myid' || cmd === 'me') return reply(`Your ID: ${jidKey(senderJid)}\nJID: ${senderJid}`);
  if (cmd === 'botname') return reply(config.BOT_NAME);
  if (cmd === 'ownername') return reply(config.CREATOR_NAME);
  if (cmd === 'prefix2') return reply(`Prefix: ${config.PREFIX}`);
  if (cmd === 'song') { if(!args) return reply(`Usage: ${config.PREFIX}song <name or youtube link>`); const y = /youtu\.be|youtube\.com/i.test(args) ? await ytdl(args) : await yts(args); if(!y?.download) return reply('Song not found.'); const b = await fetchBuffer(y.download, 60*1024*1024); if(!b) return reply('Song download failed.'); await sock.sendMessage(from,{audio:b,mimetype:'audio/mpeg',fileName:(y.title||'song')+'.mp3'},{quoted:msg}); return; }
  if (cmd === 'video') { if(!args) return reply(`Usage: ${config.PREFIX}video <name or youtube link>`); const y = /youtu\.be|youtube\.com/i.test(args) ? await ytdl(args) : await yts(args); if(!y?.download) return reply('Video not found.'); const b = await fetchBuffer(y.download, 80*1024*1024); if(!b) return reply('Video download failed.'); await sock.sendMessage(from,{video:b,mimetype:'video/mp4',caption:y.title||'Video'},{quoted:msg}); return; }
  if (cmd === 'play2') { return await handleCommand(sock, msg, from, senderJid, isGroup, isOwner, config.PREFIX+'play '+args, config.PREFIX+'play', args, argList, reply, react, botId); }
  if (cmd === 'weather') { if(!args) return reply(`Usage: ${config.PREFIX}weather <city>`); try{ const g=await fetchJson('https://geocoding-api.open-meteo.com/v1/search?count=1&name='+encodeURIComponent(args),15000); const loc=g&&g.results&&g.results[0]; if(!loc) return reply('City not found.'); const w=await fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,wind_speed_10m,relative_humidity_2m`,15000); const c=w&&w.current||{}; return reply(`🌤️ ${loc.name}, ${loc.country||''}\nTemp: ${c.temperature_2m ?? 'N/A'}°C\nHumidity: ${c.relative_humidity_2m ?? 'N/A'}%\nWind: ${c.wind_speed_10m ?? 'N/A'} km/h`);}catch(e){return reply('Weather fetch failed.');} }
  if (cmd === 'news') { return reply('News command: use .define or .ai for latest topic summary (live news API key not configured).'); }
  if (cmd === 'currency') { const amount=Number(argList[0]||1); const fromC=String(argList[1]||'USD').toUpperCase(); const toC=String(argList[2]||'INR').toUpperCase(); try{ const d=await fetchJson(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromC)}`,15000); const rate=d&&d.rates&&d.rates[toC]; if(!rate) return reply('Currency not found. Usage: .currency 10 USD INR'); return reply(`💱 ${amount} ${fromC} = ${(amount*rate).toFixed(2)} ${toC}`);}catch(e){return reply('Currency API failed.');} }
  if (cmd === 'crypto') { const coin=String(argList[0]||'bitcoin').toLowerCase(); const vs=String(argList[1]||'usd').toLowerCase(); try{ const d=await fetchJson(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coin)}&vs_currencies=${encodeURIComponent(vs)}`,15000); const p=d&&d[coin]&&d[coin][vs]; if(!p) return reply('Coin not found. Usage: .crypto bitcoin usd'); return reply(`🪙 ${coin.toUpperCase()} = ${p} ${vs.toUpperCase()}`);}catch(e){return reply('Crypto API failed.');} }
  if (cmd === 'define') { if(!args) return reply(`Usage: ${config.PREFIX}define <word>`); try{ const d=await fetchJson('https://api.dictionaryapi.dev/api/v2/entries/en/'+encodeURIComponent(args),15000); const m=d&&d[0]&&d[0].meanings&&d[0].meanings[0]&&d[0].meanings[0].definitions&&d[0].meanings[0].definitions[0]; if(!m||!m.definition) return reply('Definition not found.'); return reply(`📘 ${args}\n${m.definition}`);}catch(e){return reply('Definition not found.');} }
  if (cmd === 'wiki') { if(!args) return reply(`Usage: ${config.PREFIX}wiki <topic>`); try{ const d=await fetchJson('https://en.wikipedia.org/api/rest_v1/page/summary/'+encodeURIComponent(args.replace(/\s+/g,'_')),15000); if(!d||!d.extract) return reply('No wiki result.'); return reply(`📚 ${d.title||args}\n\n${d.extract}`.slice(0,4000)); }catch(e){return reply('Wiki fetch failed.');} }
  if (cmd === 'advice') { try{ const d=await fetchJson('https://api.adviceslip.com/advice',15000); return reply('💡 '+((d&&d.slip&&d.slip.advice)||'Stay consistent.')); }catch(e){ return reply('Advice API failed.'); } }
  if (cmd === 'dog') { try{ const d=await fetchJson('https://dog.ceo/api/breeds/image/random',15000); if(d&&d.message) { await sock.sendMessage(from,{image:{url:d.message},caption:'🐶 Dog'},{quoted:msg}); return; } }catch(e){} return reply('Dog image failed.'); }
  if (cmd === 'catimg') { try{ const d=await fetchJson('https://api.thecatapi.com/v1/images/search',15000); const url=d&&d[0]&&d[0].url; if(url){ await sock.sendMessage(from,{image:{url},caption:'🐱 Cat'},{quoted:msg}); return; } }catch(e){} return reply('Cat image failed.'); }
  if (cmd === 'fox') { try{ const d=await fetchJson('https://randomfox.ca/floof/',15000); if(d&&d.image){ await sock.sendMessage(from,{image:{url:d.image},caption:'🦊 Fox'},{quoted:msg}); return; } }catch(e){} return reply('Fox image failed.'); }
  if (cmd === 'waifu') { try{ const d=await fetchJson('https://api.waifu.pics/sfw/waifu',15000); if(d&&d.url){ await sock.sendMessage(from,{image:{url:d.url},caption:'✨ Waifu'},{quoted:msg}); return; } }catch(e){} return reply('Waifu image failed.'); }
  if (cmd === 'meme2') { try{ const d=await fetchJson('https://meme-api.com/gimme',15000); if(d&&d.url){ await sock.sendMessage(from,{image:{url:d.url},caption:d.title||'Meme'},{quoted:msg}); return; } }catch(e){} return reply('Meme failed.'); }
  if (cmd === 'joke2') { try{ const d=await fetchJson('https://v2.jokeapi.dev/joke/Any?type=single',15000); if(d&&d.joke) return reply('😂 '+d.joke); }catch(e){} return reply('Joke failed.'); }
  if (cmd === 'affirmation') { try{ const d=await fetchJson('https://www.affirmations.dev/',15000); if(d&&d.affirmation) return reply('✨ '+d.affirmation); }catch(e){} return reply('Affirmation failed.'); }
  if (cmd === 'country') { if(!args) return reply(`Usage: ${config.PREFIX}country india`); try{ const d=await fetchJson('https://restcountries.com/v3.1/name/'+encodeURIComponent(args),15000); const c=Array.isArray(d)?d[0]:null; if(!c) return reply('Country not found.'); return reply(`🌍 ${c.name?.common||args}\nCapital: ${(c.capital||[]).join(', ')||'N/A'}\nRegion: ${c.region||'N/A'}\nPopulation: ${formatNum(c.population||0)}`);}catch(e){return reply('Country lookup failed.');} }
  if (cmd === 'ipinfo') { const ip=argList[0]||''; try{ const d=await fetchJson('https://ipapi.co/'+(ip?encodeURIComponent(ip)+'/':'')+'json/',15000); if(!d||d.error) return reply('IP info not found.'); return reply(`IP: ${d.ip||ip||'self'}\nCity: ${d.city||'N/A'}\nRegion: ${d.region||'N/A'}\nCountry: ${d.country_name||d.country||'N/A'}\nISP: ${d.org||'N/A'}`);}catch(e){return reply('IP info failed.');} }
  if (cmd === 'qrtext') { if(!args) return reply(`Usage: ${config.PREFIX}qrtext <text>`); const url='https://api.qrserver.com/v1/create-qr-code/?size=512x512&data='+encodeURIComponent(args); await sock.sendMessage(from,{image:{url},caption:'QR code'},{quoted:msg}); return; }
  if (cmd === 'short') { if(!args) return reply(`Usage: ${config.PREFIX}short <url>`); try{ const d=await fetchText('https://tinyurl.com/api-create.php?url='+encodeURIComponent(args),15000); if(!d || !/^https?:/.test(d)) return reply('Shorten failed.'); return reply('Short URL: '+d.trim()); }catch(e){ return reply('Shorten failed.'); } }
  if (cmd === 'uuid') { return reply(require('crypto').randomUUID ? require('crypto').randomUUID() : (Date.now().toString(36)+Math.random().toString(36).slice(2))); }
  if (cmd === 'password' || cmd === 'pass') { const len=Math.max(6,Math.min(32,Number(argList[0]||12))); const chars='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%&*!'; let out=''; for(let i=0;i<len;i++) out+=chars[Math.floor(Math.random()*chars.length)]; return reply(`🔐 Password (${len}): ${out}`); }
  if (cmd === 'ascii') { if(!args) return reply(`Usage: ${config.PREFIX}ascii hello`); return reply(args.split('').map(c=>c.charCodeAt(0)).join(' ')); }
  if (cmd === 'binary') { if(!args) return reply(`Usage: ${config.PREFIX}binary hi`); return reply(args.split('').map(c=>c.charCodeAt(0).toString(2).padStart(8,'0')).join(' ')); }
  if (cmd === 'hex') { if(!args) return reply(`Usage: ${config.PREFIX}hex hi`); return reply(Buffer.from(args,'utf8').toString('hex')); }
  if (cmd === 'unhex') { if(!args) return reply(`Usage: ${config.PREFIX}unhex 6869`); try{return reply(Buffer.from(args.replace(/\s+/g,''),'hex').toString('utf8'));}catch(e){return reply('Invalid hex.');} }
  if (cmd === 'reminder') { const sec=Math.max(1,Math.min(300,Number(argList[0]||0))); const text=argList.slice(1).join(' '); if(!sec||!text) return reply(`Usage: ${config.PREFIX}reminder 30 drink water`); reply(`⏳ Reminder set for ${sec}s.`); setTimeout(async()=>{ try{ await sock.sendMessage(from,{text:`⏰ Reminder: ${text}`},{quoted:msg}); }catch(_){} }, sec*1000); return; }
  if (cmd === 'mentionall' || cmd === 'everyone') { if (!isGroup) return reply('Group only.'); const meta = await sock.groupMetadata(from).catch(()=>null); const parts=(meta&&meta.participants||[]).map(p=>p.id); if(!parts.length) return reply('No members found.'); await sock.sendMessage(from,{text:`@everyone ${args||''}`.trim(), mentions:parts},{quoted:msg}); return; }
  if (cmd === 'commands' || cmd === 'cmds') { return reply(buildMenu()); }

  // QUICK PUBLIC COMMANDS
  if (cmd === 'hello' || cmd === 'hi' || cmd === 'hey') return reply(pick(['Hello! 👋','Hey! kaise ho?','Hi! Demon.v1 ready hai.']));
  if (cmd === 'thanks' || cmd === 'thankyou' || cmd === 'thx') return reply(pick(['Welcome! 😄','Anytime!','No problem bro.']));
  if (cmd === 'bot') return reply(`${config.BOT_NAME} online ✅`);
  if (cmd === 'name') return reply(`I am ${config.BOT_NAME} 🤖`);
  if (cmd === 'ownername') return reply(`Owner: ${config.CREATOR_NAME}`);
  if (cmd === 'creator') return reply(`Creator: ${config.CREATOR_NAME}`);
  if (cmd === 'source' || cmd === 'script') return reply(`Repo: https://github.com/krishnabiswal6837-alt/demon-v1`);
  if (cmd === 'link') { if (!isGroup) return reply('Group only.'); try { const code = await sock.groupInviteCode(from); return reply(`https://chat.whatsapp.com/${code}`); } catch(e){ return reply('Link nahi mila (admin permission chahiye).'); } }
  if (cmd === 'groupname') { if (!isGroup) return reply('Group only.'); const meta = await sock.groupMetadata(from).catch(()=>null); return reply(meta?.subject || 'Unknown group'); }
  if (cmd === 'members' || cmd === 'membercount') { if (!isGroup) return reply('Group only.'); const meta = await sock.groupMetadata(from).catch(()=>null); return reply(`Members: ${(meta?.participants||[]).length}`); }
  if (cmd === 'admins') { if (!isGroup) return reply('Group only.'); const meta = await sock.groupMetadata(from).catch(()=>null); const admins=(meta?.participants||[]).filter(p=>p.admin); if(!admins.length) return reply('No admins found.'); await sock.sendMessage(from,{text:'Admins:\n'+admins.map(p=>'@'+jidKey(p.id)).join('\n'), mentions:admins.map(p=>p.id)},{quoted:msg}); return; }
  if (cmd === 'groupinfo') { if (!isGroup) return reply('Group only.'); const meta = await sock.groupMetadata(from).catch(()=>null); if(!meta) return reply('Group info nahi mila.'); const admins=(meta.participants||[]).filter(p=>p.admin).length; return reply([config.header(),'',config.section(`👥 ${config.toSmallCaps('group info')}`,[config.line('name', meta.subject||'group'), config.line('members', String((meta.participants||[]).length)), config.line('admins', String(admins)), config.line('id', from)])].join('\n')); }
  if (cmd === 'pp' || cmd === 'dp' || cmd === 'profilepic') { const target = (msg.message?.extendedTextMessage?.contextInfo?.mentionedJid||[])[0] || (args ? args.replace(/[^0-9]/g,'')+'@s.whatsapp.net' : senderJid); try{ const url = await sock.profilePictureUrl(target,'image'); await sock.sendMessage(from,{image:{url},caption:`Profile pic: @${jidKey(target)}`,mentions:[target]},{quoted:msg}); return; }catch(e){ return reply('Profile pic nahi mili (privacy/on nahi).'); } }
  if (cmd === 'jid') return reply(from);
  if (cmd === 'blocklist') { if(!isOwner) return reply('Owner only.'); try{ const list=await sock.fetchBlocklist(); return reply(list&&list.length?('Blocked:\n'+list.map(x=>jidKey(x)).join('\n')):'Blocklist empty.'); }catch(e){ return reply('Blocklist fetch failed.'); } }
  if (cmd === 'leave') { if(!isOwner) return reply('Owner only.'); if(!isGroup) return reply('Group only.'); await reply('Bye 👋'); await sock.groupLeave(from); return; }
  if (cmd === 'join') { if(!isOwner) return reply('Owner only.'); const link=args.match(/chat\.whatsapp\.com\/([0-9A-Za-z]+)/i); if(!link) return reply(`Usage: ${config.PREFIX}join <group link>`); try{ await sock.groupAcceptInvite(link[1]); return reply('Joined ✅'); }catch(e){ return reply('Join failed: '+(e&&e.message?e.message:e)); } }
  if (cmd === 'block') { if(!isOwner) return reply('Owner only.'); const t=(msg.message?.extendedTextMessage?.contextInfo?.mentionedJid||[])[0] || (args?args.replace(/[^0-9]/g,'')+'@s.whatsapp.net':''); if(!t) return reply('Mention/number do.'); await sock.updateBlockStatus(t,'block'); return reply('Blocked.'); }
  if (cmd === 'unblock') { if(!isOwner) return reply('Owner only.'); const t=(msg.message?.extendedTextMessage?.contextInfo?.mentionedJid||[])[0] || (args?args.replace(/[^0-9]/g,'')+'@s.whatsapp.net':''); if(!t) return reply('Mention/number do.'); await sock.updateBlockStatus(t,'unblock'); return reply('Unblocked.'); }
  if (cmd === 'setname') { if(!isOwner) return reply('Owner only.'); if(!args) return reply(`Usage: ${config.PREFIX}setname <name>`); await sock.updateProfileName(args); return reply('Profile name updated.'); }
  if (cmd === 'setbio') { if(!isOwner) return reply('Owner only.'); if(!args) return reply(`Usage: ${config.PREFIX}setbio <text>`); await sock.updateProfileStatus(args); return reply('Bio updated.'); }
  if (cmd === 'setpp') { if(!isOwner) return reply('Owner only.'); const ctx = msg.message?.extendedTextMessage?.contextInfo; const q = ctx?.quotedMessage; const img = q?.imageMessage || msg.message?.imageMessage; if(!img) return reply('Reply an image with .setpp'); try{ const stream=await downloadContentFromMessage(img,'image'); let buf=Buffer.from([]); for await (const chunk of stream) buf=Buffer.concat([buf,chunk]); await sock.updateProfilePicture(jidKey(senderJid)+'@s.whatsapp.net', buf); return reply('Profile pic updated.'); }catch(e){ return reply('setpp failed.'); } }
  if (cmd === 'vv' || cmd === 'viewonce') { const ctx = msg.message?.extendedTextMessage?.contextInfo; const q = ctx?.quotedMessage; const m=q?.imageMessage||q?.videoMessage||q?.audioMessage; if(!m) return reply('Reply to a view-once media with .vv'); try{ const type=q.imageMessage?'image':q.videoMessage?'video':'audio'; const stream=await downloadContentFromMessage(m,type); let buf=Buffer.from([]); for await (const chunk of stream) buf=Buffer.concat([buf,chunk]); if(type==='image') await sock.sendMessage(from,{image:buf,caption:'View-once media'},{quoted:msg}); else if(type==='video') await sock.sendMessage(from,{video:buf,caption:'View-once media'},{quoted:msg}); else await sock.sendMessage(from,{audio:buf,mimetype:'audio/mp4'},{quoted:msg}); return; }catch(e){ return reply('View-once fetch failed.'); } }

  // Friendly unknown command
  return reply(`Unknown command: ${cmd}\nType ${config.PREFIX}menu to see all commands.`);

}

async function handleIncoming(sock, msg, bot) {
  try {
    if (!msg.message) return;
    if (msg.key && msg.key.remoteJid === 'status@broadcast') return;

    const from = msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');
    const senderJid = isGroup ? (msg.key.participant || msg.participant || '') : from;
    const isFromMe = !!msg.key.fromMe;

    const body = getText(msg).trim();
    if (!body) return;
    if (isGroup) trackGroupMessage(from, senderJid, msg.pushName || '');

    const plain = body.trim().toLowerCase();
    const plainCmd = ['menu','help','start','ping','alive','owner','commands'].includes(plain);
    const isCommand = body.startsWith(config.PREFIX) || plainCmd;

    // Ignore messages sent by the bot itself to avoid loops (allow fromMe commands)
    if (isFromMe && !body.startsWith(config.PREFIX)) return;

    // Private mode: owner only
    if (mode === 'PRIVATE' && !isOwner(senderJid, sock) && !isFromMe) {
      if (isCommand) return sendText(sock, from, 'This bot is in private mode.', msg);
      return;
    }

    // Mark read (fast, non-blocking feel)
    sock.readMessages([msg.key]).catch(() => {});
    autoReactTo(sock, msg);

    if (isCommand) {
      const cmdBody = body.startsWith(config.PREFIX) ? body : (config.PREFIX + body.trim());
      return handleCommand(sock, msg, from, senderJid, cmdBody, isGroup, isFromMe, bot);
    }

    // Auto-reply behavior
    if (!autoReply) return;

    if (isGroup && isReplyToBot(msg, sock)) {
      return handleAI(sock, msg, from, senderJid, body);
    }

    if (config.AUTO_EMOTION_REPLY && (!isGroup || config.AUTO_EMOTION_IN_GROUPS)) {
      return sendText(sock, from, emotionReply(body, isGroup), null);
    }

    if (isGroup) return;
    return handleAI(sock, msg, from, senderJid, body);
  } catch (err) {
    console.log('[HANDLER] Error:', err && err.stack ? err.stack : err);
  }
}

async function startOneBot(botId) {
  const bot = ensureBot(botId);
  if (bot.starting || bot.sock) return bot;
  bot.starting = true;
  bot.status = 'starting';
  const hadSession = botSessionExists(bot);
  try {
    if (!fs.existsSync(bot.sessionDir)) fs.mkdirSync(bot.sessionDir, { recursive: true });

    const { state, saveCreds } = await useMultiFileAuthState(bot.sessionDir);
    let version;
    try { const v = await fetchLatestBaileysVersion(); version = v.version; } catch (_) { version = undefined; }

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      browser: Browsers.ubuntu('Chrome'),
      markOnlineOnConnect: true,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 15000,
      retryRequestDelayMs: 2000
    });
    bot.sock = sock;

    bot.requestPairCode = async function(number) {
      const pairNumber = normalizeNumber(number || '');
      if (!pairNumber || pairNumber.length < 7 || pairNumber.length > 15) {
        bot.lastPairingError = 'Enter valid WhatsApp number with country code (7-15 digits, no + / space).';
        bot.lastPairingAt = new Date().toISOString();
        return { ok: false, error: bot.lastPairingError, bot: bot.id };
      }
      if (bot.sock && (bot.sock.user || state.creds.registered)) {
        bot.lastPairingError = '';
        bot.lastPairingAt = new Date().toISOString();
        return { ok: true, code: bot.lastPairingCode || 'Already linked', message: 'Already linked. Use Reset on website or .relink in WhatsApp to link another number.', bot: bot.id };
      }
      bot.pairRequestedAt = Date.now();
      bot.status = 'requesting_code';
      bot.lastPairingError = '';
      const waitReady = async (s, ms=20000) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          if (!bot.sock || bot.sock !== s) return false;
          if (s.user || state.creds.registered) return true;
          if (s.ws && s.ws.readyState === 1) return true;
          await new Promise((r) => setTimeout(r, 300));
        }
        return !!(s && s.ws && s.ws.readyState === 1);
      };
      const ask = async (s) => {
        const ready = await waitReady(s, 25000);
        if (!ready) throw new Error('WhatsApp connection ready nahi hua. 10 sec baad dobara try karo.');
        await new Promise((r) => setTimeout(r, 2000));
        if (typeof s.requestPairingCode !== 'function') throw new Error('Pairing function unavailable. Bot restart karo.');
        const code = await s.requestPairingCode(pairNumber);
        return code;
      };
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          if (!bot.sock) await startOneBot(bot.id);
          const activeSock = bot.sock;
          if (!activeSock) throw new Error('Slot not ready. Try again.');
          let code = await ask(activeSock);
          code = String(code || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
          if (code.length > 4) code = code.slice(0, 4) + '-' + code.slice(4);
          if (!code || code.replace(/[^A-Z0-9]/g,'').length < 6) throw new Error('WhatsApp ne valid code return nahi kiya. Reset karke dobara try karo.');
          bot.lastPairingCode = code;
          bot.lastPairingError = '';
          bot.lastPairingAt = new Date().toISOString();
          bot.status = 'waiting_pair';
          console.log(`[PAIR:${bot.id}] code ready`);
          return { ok: true, code, message: 'Code ready. WhatsApp > Linked Devices > Link with phone number me ye code daalo.', bot: bot.id };
        } catch (err) {
          const rawError = (err && err.message) ? err.message : String(err);
          lastErr = rawError.split(pairNumber).join('••••');
          bot.lastPairingError = lastErr;
          bot.lastPairingAt = new Date().toISOString();
          console.log(`[PAIR:${bot.id}] attempt ${attempt} failed:`, lastErr);
          if (attempt < 3) {
            try { if (bot.sock) { try { bot.sock.end && bot.sock.end(new Error('pair-retry')); } catch (_) {} try { bot.sock.ws && bot.sock.ws.close(); } catch (_) {} } } catch (_) {}
            bot.sock = null; bot.starting = false; bot.pairReady = false; bot.status = 'restarting';
            await new Promise((r) => setTimeout(r, 1500));
            await startOneBot(bot.id);
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
        }
      }
      bot.status = 'pair_error';
      bot.lastPairingError = (lastErr || 'Could not get pair code. Try again.') + ' (Tip: Reset dabao, 10 sec baad dobara try karo)';
      bot.lastPairingAt = new Date().toISOString();
      return { ok: false, error: bot.lastPairingError, bot: bot.id };
    };
    bot.pairReady = true;

    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect } = update;
      if (connection) bot.status = connection;
      if (connection === 'open') {
        bot.connectedUser = sock.user ? sock.user.id : 'unknown';
        bot.status = 'online';
        bot.pairReady = true;
        bot.pairRequestedAt = 0;
        bot.lastPairingError = '';
        console.log(`[BOT:${bot.id}] online as ${String(bot.connectedUser).split(':')[0]}`);
      }
      if (connection === 'close') {
        const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
          ? lastDisconnect.error.output.statusCode
          : (lastDisconnect && lastDisconnect.error && lastDisconnect.error.status);
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        console.log(`[BOT:${bot.id}] closed`, statusCode, 'loggedOut=', loggedOut);
        bot.starting = false;
        bot.sock = null;
        bot.pairReady = false;
        bot.connectedUser = '';
        bot.status = loggedOut ? 'logged_out' : 'reconnecting';
        if (loggedOut) {
          try { fs.rmSync(bot.sessionDir, { recursive: true, force: true }); } catch (_) {}
          bot.lastPairingCode = '';
          bot.lastPairingError = 'Session logged out. New pair code ready.';
        }
        const recentPair = bot.pairRequestedAt && (Date.now() - bot.pairRequestedAt) < 5 * 60 * 1000;
        if (!loggedOut && !hadSession && !recentPair) {
          bot.status = 'waiting_pair';
          return;
        }
        setTimeout(() => { startOneBot(bot.id).catch((err) => console.log(`[BOT:${bot.id}] restart error:`, err && err.message)); }, 3000);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify' && type !== 'append') return;
      for (const msg of messages) {
        handleIncoming(sock, msg, bot).catch((e) => console.log(`[MSG:${bot.id}] error:`, e && e.message));
      }
    });

    bot.starting = false;
    bot.status = hadSession ? 'connecting' : 'waiting_pair';
    return bot;
  } catch (err) {
    bot.starting = false;
    bot.sock = null;
    bot.pairReady = false;
    bot.status = 'error';
    bot.lastPairingError = (err && err.message) ? err.message : String(err);
    console.log(`[BOT:${bot.id}] start error:`, bot.lastPairingError);
    return bot;
  }
}

async function resetBotSession(botId) {
  const bot = ensureBot(botId);
  const hadSession = botSessionExists(bot);
  bot.lastPairingCode = '';
  bot.lastPairingError = '';
  bot.lastPairingAt = new Date().toISOString();
  bot.pairRequestedAt = 0;
  bot.status = 'resetting';
  try { if (bot.sock) { try { bot.sock.end && bot.sock.end(new Error('reset')); } catch (_) {} try { bot.sock.ws && bot.sock.ws.close(); } catch (_) {} } } catch (_) {}
  try { fs.rmSync(bot.sessionDir, { recursive: true, force: true }); } catch (_) {}
  bot.sock = null;
  bot.connectedUser = '';
  bot.starting = false;
  bot.pairReady = false;
  bot.status = 'idle';
  return { ok: true, bot: botId, message: 'Session cleared. Ab upar number daal kar Get Pair Code dabao.' };
}

async function requestCodeFor(slot, number) {
  const rawSlot = String(slot || 'auto').toLowerCase();
  const bot = rawSlot === 'auto' ? chooseSlot() : getBot(rawSlot);
  if (!bot) return { ok: false, error: 'Unknown bot slot.' };
  if (!bot.sock && !bot.starting) await startOneBot(bot.id);
  let ready = await waitForSlot(bot, 20000);
  if (!ready) {
    try { await resetBotSession(bot.id); } catch (_) {}
    await startOneBot(bot.id);
    ready = await waitForSlot(bot, 20000);
  }
  if (!ready) return { ok: false, error: 'Slot abhi start ho raha hai. 15-20 second baad dobara Get Pair Code dabao.', bot: bot.id };
  const result = await bot.requestPairCode(number);
  if (!result.ok && /connection closed|timed out|stream errored|socket|reset|not ready/i.test(String(result.error||''))) {
    try { await resetBotSession(bot.id); } catch (_) {}
    await startOneBot(bot.id);
    const ready2 = await waitForSlot(bot, 20000);
    if (ready2) return await bot.requestPairCode(number);
  }
  return result;
}

async function startBot() {
  if (!config.GROQ_API_KEY || !String(config.GROQ_API_KEY).trim()) {
    console.log('[WARN] GROQ_API_KEY is empty in config.js. AI replies will not work until you set it.');
  }
  if (!config.POLLINATIONS_API_KEY || !String(config.POLLINATIONS_API_KEY).trim()) {
    console.log('[WARN] POLLINATIONS_API_KEY is empty. Render Environment me POLLINATIONS_API_KEY set karo for .vgen');
  }
  const base = path.resolve(__dirname, config.SESSION_FOLDER);
  if (!fs.existsSync(base)) fs.mkdirSync(base, { recursive: true });
  for (let i = 1; i <= MAX_BOTS; i++) ensureBot('bot' + i);
  for (const b of listBots()) {
    if (botSessionExists(b)) startOneBot(b.id).catch((e) => console.log('[BOT] start error', b.id, e && e.message));
    else b.status = 'idle';
  }

  try {
    const port = process.env.PORT || 3000;
    let slotOptions = '<option value="auto">Auto (first free slot)</option>';
    for (let i = 1; i <= MAX_BOTS; i++) slotOptions += '<option value="bot' + i + '">bot' + i + '</option>';
    const htmlPage = `
<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Demon.v1 · Pair + Dashboard</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Orbitron:wght@600;800;900&family=Space+Grotesk:wght@400;500;700&display=swap" rel="stylesheet">
<style>
:root{--bg:#05040a;--bg2:#12081f;--line:rgba(255,120,60,.22);--hot:#ff7a3d;--hot2:#ff3d7a;--gold:#ffd27a;--mint:#7dffca;--ink:#f8f3ff;--muted:#b7aacd}
*{box-sizing:border-box}body{margin:0;min-height:100vh;color:var(--ink);font-family:"Space Grotesk",system-ui,sans-serif;background:
radial-gradient(900px 500px at 10% -10%,rgba(255,122,61,.35),transparent 60%),
radial-gradient(800px 500px at 100% 10%,rgba(255,61,122,.22),transparent 60%),
radial-gradient(700px 500px at 50% 120%,rgba(125,255,202,.12),transparent 60%),
linear-gradient(180deg,#090611 0%,#05040a 45%,#0b0613 100%);padding:16px;overflow-x:hidden}
body:before{content:"";position:fixed;inset:0;background-image:linear-gradient(rgba(255,255,255,.025) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.025) 1px,transparent 1px);background-size:34px 34px;mask-image:radial-gradient(circle at center,black 35%,transparent 90%);pointer-events:none}
#fx{position:fixed;inset:0;width:100%;height:100%;z-index:-2;pointer-events:none}
.wrap{max-width:1120px;margin:0 auto;position:relative}.top{display:flex;justify-content:space-between;gap:12px;align-items:flex-end;margin:10px 0 18px;flex-wrap:wrap}
.brand{font-family:"Orbitron",monospace;font-size:28px;font-weight:900;letter-spacing:2px;line-height:1;background:linear-gradient(90deg,#fff 0%,#ffd27a 25%,#ff7a3d 55%,#ff4da0 100%);-webkit-background-clip:text;background-clip:text;color:transparent;filter:drop-shadow(0 0 24px rgba(255,122,61,.25))}
.brand small{display:block;margin-top:8px;font-size:10px;letter-spacing:4px;color:#d7c7ea;-webkit-text-fill-color:#d7c7ea;font-family:"Space Grotesk",sans-serif;font-weight:700}
.pill{padding:10px 14px;border-radius:999px;border:1px solid rgba(125,255,202,.25);background:rgba(12,22,20,.55);color:#b9ffe3;font-size:11px;font-weight:700;letter-spacing:1px;box-shadow:0 0 0 1px rgba(125,255,202,.05),0 10px 30px rgba(0,0,0,.35)}
.hero{position:relative;border-radius:30px;padding:24px;background:linear-gradient(180deg,rgba(32,16,30,.72),rgba(10,8,16,.82));border:1px solid rgba(255,122,61,.28);box-shadow:0 20px 90px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.08);overflow:hidden;margin-bottom:16px}
.hero:after{content:"";position:absolute;right:-120px;top:-120px;width:300px;height:300px;background:radial-gradient(circle,rgba(255,122,61,.45),transparent 65%);filter:blur(10px)}
.kicker{font-size:11px;color:#ffd8bf;letter-spacing:3px;text-transform:uppercase;font-weight:700;margin-bottom:8px}
.hero h1{margin:0;font-family:"Orbitron",monospace;font-size:22px;line-height:1.2;max-width:720px}
.hero p{margin:10px 0 18px;color:var(--muted);font-size:13px;max-width:760px;line-height:1.7}
.pairbox{margin-top:10px;padding:18px;border-radius:24px;background:linear-gradient(180deg,rgba(255,122,61,.10),rgba(255,61,122,.06));border:1px solid rgba(255,150,100,.28)}
.label{font-size:10px;letter-spacing:2px;color:#ffd9c8;text-transform:uppercase;margin-bottom:10px;font-weight:700}
.row{display:flex;gap:10px;flex-wrap:wrap}
input,select{flex:1;min-width:160px;padding:14px 14px;border-radius:14px;border:1px solid rgba(255,160,120,.25);background:rgba(8,6,14,.85);color:#fff;font-size:14px;outline:none;font-family:"Space Grotesk",sans-serif}
select{flex:0 0 180px}
input:focus,select:focus{border-color:rgba(255,122,61,.7);box-shadow:0 0 0 4px rgba(255,122,61,.10)}
button{padding:14px 18px;border-radius:14px;border:0;background:linear-gradient(135deg,#ff8a4c,#ff3d7a);color:#fff;font-weight:800;font-size:13px;letter-spacing:.5px;cursor:pointer;box-shadow:0 12px 30px rgba(255,61,122,.22);font-family:"Space Grotesk",sans-serif}
button:hover{transform:translateY(-1px)}button:active{transform:translateY(0)}
button.ghost{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);box-shadow:none;color:#f3d9ff}
button:disabled{opacity:.6;cursor:wait;transform:none}
.codeWrap{margin-top:18px;padding:18px;border-radius:22px;background:radial-gradient(circle at top,rgba(125,255,202,.10),transparent 55%),rgba(0,0,0,.35);border:1px solid rgba(125,255,202,.20);text-align:center}
.codeLabel{font-size:11px;letter-spacing:4px;color:#9fffdc;text-transform:uppercase;font-weight:700}
.bigcode{margin-top:12px;min-height:120px;display:flex;align-items:center;justify-content:center;padding:24px 16px;border-radius:20px;background:linear-gradient(180deg,rgba(125,255,202,.10),rgba(0,0,0,.15));border:1px solid rgba(125,255,202,.25);font-family:"Orbitron",monospace;font-size:72px;font-weight:900;letter-spacing:14px;color:#98ffd8;text-shadow:0 0 30px rgba(125,255,202,.35),0 0 80px rgba(125,255,202,.15);word-break:break-word}
.bigcode.ready{animation:pop .35s ease}@keyframes pop{0%{transform:scale(.96);opacity:.5}100%{transform:scale(1);opacity:1}}
.copyrow{display:flex;justify-content:center;margin-top:12px}
.msg{margin-top:12px;min-height:18px;font-size:12px;color:#ffd38f;line-height:1.7;white-space:pre-wrap;text-align:center}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:16px 0}
.stat{padding:14px;border-radius:18px;background:rgba(18,14,28,.72);border:1px solid rgba(255,255,255,.08);backdrop-filter:blur(8px)}
.stat .n{font-family:"Orbitron",monospace;font-size:24px;font-weight:800;color:#fff}.stat .l{margin-top:4px;font-size:10px;letter-spacing:1.6px;text-transform:uppercase;color:#b9afc8}
.gridWrap{padding:18px;border-radius:26px;background:rgba(14,10,20,.72);border:1px solid rgba(255,255,255,.08);box-shadow:0 20px 70px rgba(0,0,0,.35)}
.gridHead{display:flex;justify-content:space-between;gap:10px;align-items:center;margin-bottom:14px;flex-wrap:wrap}
.gridHead h2{margin:0;font-family:"Orbitron",monospace;font-size:14px;letter-spacing:2px;color:#ffe2c9}.gridHead span{font-size:11px;color:#a89ab9}
.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}
.bot{padding:14px;border-radius:18px;background:linear-gradient(180deg,rgba(255,255,255,.035),rgba(255,255,255,.015));border:1px solid rgba(255,255,255,.08);min-width:0}
.botTop{display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:10px}
.botName{font-family:"Orbitron",monospace;font-size:12px;font-weight:800;color:#ffd2b2}
.badge{font-size:9px;padding:5px 8px;border-radius:999px;font-weight:800;letter-spacing:.6px;text-transform:uppercase;border:1px solid rgba(255,255,255,.10);color:#d7ccdf}
.badge.on{color:#98ffd8;border-color:rgba(125,255,202,.28);background:rgba(125,255,202,.08)}.badge.off{color:#ffb0b0;border-color:rgba(255,120,120,.2);background:rgba(255,90,90,.06)}
.meta{font-size:11px;color:#bfb2cf;line-height:1.7;min-height:54px;word-break:break-word}
.miniCode{margin-top:10px;font-family:"Orbitron",monospace;font-size:14px;letter-spacing:2px;color:#9fffdc;min-height:18px}
.botActions{margin-top:10px}.botActions button{padding:8px 10px;font-size:10px}
.foot{margin:14px 4px 0;color:#8f829f;font-size:11px;display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap}
@media(max-width:980px){.grid{grid-template-columns:repeat(3,1fr)}}
@media(max-width:700px){.stats{grid-template-columns:repeat(2,1fr)}.grid{grid-template-columns:repeat(2,1fr)}.hero h1{font-size:18px}.bigcode{font-size:48px;letter-spacing:8px;min-height:96px}}
@media(max-width:460px){body{padding:10px}.grid{grid-template-columns:1fr}.stats{grid-template-columns:1fr 1fr}.brand{font-size:22px}select{flex:1 1 100%}.bigcode{font-size:40px;letter-spacing:6px;padding:18px 10px}.row button{flex:1 1 100%}}
</style></head><body><canvas id="fx"></canvas>
<div class="wrap">
  <div class="top">
    <div class="brand">DEMON.V1<small>PAIR CODE // LIVE DASHBOARD</small></div>
    <div class="pill">● MULTI BOT ONLINE</div>
  </div>

  <div class="hero">
    <div class="kicker">Fast pairing system</div>
    <h1>Number daalo, pair code lo. Bas.</h1>
    <p>Real WhatsApp pairing code. Koi earning/settings nahi — sirf pair code + dashboard + fast bot commands. Har koi DM/GC me use kar sakta hai.</p>
    <div class="pairbox">
      <div class="label">WhatsApp number (country code ke saath)</div>
      <div class="row">
        <input id="pairNumber" inputmode="numeric" placeholder="Example: 2250585329176"/>
        <select id="pairSlot">${slotOptions}</select>
        <button id="pairBtn" onclick="getPair()">GET PAIR CODE</button>
        <button class="ghost" onclick="resetSelectedSlot()">Reset slot</button>
      </div>
      <div class="codeWrap">
        <div class="codeLabel">Your Pair Code</div>
        <div class="bigcode" id="pairCode">— — — —</div>
        <div class="copyrow"><button class="ghost small" id="copyBtn" onclick="copyCode()" style="display:none">Copy code</button></div>
        <div class="msg" id="pairMsg">Number daalo → GET PAIR CODE dabao → WhatsApp Linked Devices me code enter karo.</div>
      </div>
    </div>
  </div>

  <div class="stats">
    <div class="stat"><div class="n" id="sTotal">0</div><div class="l">Slots</div></div>
    <div class="stat"><div class="n" id="sLinked">0</div><div class="l">Linked</div></div>
    <div class="stat"><div class="n" id="sOnline">0</div><div class="l">Online</div></div>
    <div class="stat"><div class="n" id="sUptime">-</div><div class="l">Uptime</div></div>
  </div>

  <div class="gridWrap">
    <div class="gridHead"><h2>LIVE SLOTS</h2><span id="lastRef">refreshing...</span></div>
    <div class="grid" id="bots">Loading...</div>
  </div>
  <div class="foot"><span>Demon.v1 public bot • DM + GC • fast response</span><span id="ver">v</span></div>
</div>
<script>
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]});}
async function refresh(){try{var r=await fetch('/status');var d=await r.json();
document.getElementById('sTotal').textContent=d.total||0;document.getElementById('sLinked').textContent=d.linked||0;document.getElementById('sOnline').textContent=d.online||0;document.getElementById('sUptime').textContent=d.uptime||'-';document.getElementById('ver').textContent='v'+(d.version||'');
document.getElementById('lastRef').textContent='updated ' + new Date().toLocaleTimeString();
var h='';(d.bots||[]).forEach(function(b){var on=b.status==='online';
h+='<div class="bot"><div class="botTop"><div class="botName">'+esc(String(b.id||'').toUpperCase())+'</div><div class="badge '+(on?'on':'off')+'">'+esc(b.status||'idle')+'</div></div>';
h+='<div class="meta">Linked: <b>'+(b.linked?'yes':'no')+'</b><br>Number: '+esc(b.connectedUser||'not linked')+'<br>Last: '+esc(b.lastPairingAt||'-')+'<br>Note: '+esc(b.lastPairingError||'-')+'</div>';
h+='<div class="miniCode">'+esc(b.lastPairingCode||'')+'</div>';
h+='<div class="botActions"><button class="ghost small" onclick="resetBot(\\x27'+esc(b.id)+'\\x27)">Reset</button></div></div>';});
document.getElementById('bots').innerHTML=h||'<div class="meta">No bots</div>';}catch(e){document.getElementById('bots').innerHTML='<div class="meta">Cannot load dashboard. Refresh page.</div>';}}
async function getPair(){var num=document.getElementById('pairNumber').value.trim();var slot=document.getElementById('pairSlot').value;var msg=document.getElementById('pairMsg');var code=document.getElementById('pairCode');var copy=document.getElementById('copyBtn');if(!num){msg.textContent='Pehle number daalo (example: 2250585329176).';return;}msg.textContent='Pair code generate ho raha hai... 10-30 sec wait karo.';code.textContent='GENERATING...';code.classList.remove('ready');copy.style.display='none';var btn=document.getElementById('pairBtn');btn.disabled=true;btn.textContent='Generating...';
try{var r=await fetch('/code?bot='+encodeURIComponent(slot)+'&number='+encodeURIComponent(num),{cache:'no-store'});var text=await r.text();var d=null;try{d=JSON.parse(text);}catch(_){d=null;}
if(d && d.ok && d.code){var c=String(d.code).trim();code.textContent=c;code.classList.add('ready');copy.style.display='inline-block';msg.textContent=(d.message||'Code ready. WhatsApp me enter karo.') + (d.bot?(' ['+d.bot+']'):''); if(d.bot){document.getElementById('pairSlot').value=d.bot;} refresh(); return;}
var err=(d&&(d.error||d.message)) || ('Server response: '+String(text||'').slice(0,160));
code.textContent='CODE NOT READY';code.classList.remove('ready');msg.textContent='Error: '+err+'  | Tip: Reset slot dabao, 10 sec baad dobara try karo.';
refresh();}catch(e){code.textContent='CODE NOT READY';msg.textContent='Request failed: '+(e&&e.message?e.message:'network error')+'. 30 sec baad dobara try karo.';}finally{btn.disabled=false;btn.textContent='GET PAIR CODE';}}
async function copyCode(){var t=document.getElementById('pairCode').textContent.trim();if(!t||t.indexOf('—')>-1||t==='GENERATING...'||t==='CODE NOT READY')return;try{await navigator.clipboard.writeText(t);document.getElementById('pairMsg').textContent='Copied: '+t;}catch(e){document.getElementById('pairMsg').textContent='Copy nahi hua, manually copy karo: '+t;}}
async function resetBot(id){if(!confirm('Reset '+id+' session?'))return;var msg=document.getElementById('pairMsg');msg.textContent='Resetting '+id+'...';
try{var r=await fetch('/reset?bot='+encodeURIComponent(id)+'&confirm=yes',{cache:'no-store'});var d=await r.json();msg.textContent=d.message||d.error||'Done';document.getElementById('pairSlot').value=id;refresh();}catch(e){msg.textContent='Reset failed.';}}
async function resetSelectedSlot(){var slot=document.getElementById('pairSlot').value; if(slot==='auto'){document.getElementById('pairMsg').textContent='Reset ke liye bot1..bot20 select karo.'; return;} return resetBot(slot);}
(function(){var c=document.getElementById('fx');if(!c||!c.getContext)return;var x=c.getContext('2d'),ps=[],w=0,h=0;function rz(){w=c.width=window.innerWidth;h=c.height=window.innerHeight;}function init(){rz();ps=[];for(var i=0;i<36;i++)ps.push({x:Math.random()*w,y:Math.random()*h,vx:(Math.random()-.5)*.35,vy:(Math.random()-.5)*.35,r:Math.random()*2+1,a:Math.random()});}
function loop(){x.clearRect(0,0,w,h);for(var i=0;i<ps.length;i++){var p=ps[i];p.x+=p.vx;p.y+=p.vy;if(p.x<0||p.x>w)p.vx*=-1;if(p.y<0||p.y>h)p.vy*=-1;x.beginPath();x.arc(p.x,p.y,p.r,0,Math.PI*2);x.fillStyle=i%3===0?'rgba(255,122,61,'+(0.18+p.a*0.25)+')':(i%3===1?'rgba(125,255,202,'+(0.10+p.a*0.18)+')':'rgba(255,61,122,'+(0.10+p.a*0.18)+')');x.fill();}requestAnimationFrame(loop);}init();loop();window.addEventListener('resize',init);})();
refresh();setInterval(refresh,5000);
</script></body></html>
`;
`;
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname === '/ping' || url.pathname === '/health' || url.pathname === '/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(dashboardState()));
        return;
      }
      if (url.pathname === '/code') {
        const slot = String(url.searchParams.get('bot') || 'auto');
        const number = url.searchParams.get('number') || '';
        const result = await requestCodeFor(slot, number);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      if (url.pathname === '/reset') {
        const botId = String(url.searchParams.get('bot') || '');
        const confirm = String(url.searchParams.get('confirm') || '');
        if (confirm !== 'yes') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok:false, error:'confirm=yes required' })); return; }
        if (!getBot(botId) || botId === 'auto') { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok:false, error:'Unknown bot slot' })); return; }
        const result = await resetBotSession(botId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlPage);
    });
    server.listen(port, '0.0.0.0', () => console.log(`[WEB] Pair code + dashboard on port ${port}`));

    const selfUrl = (process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    if (selfUrl) {
      const pingUrl = selfUrl + '/ping';
      setInterval(async () => { try { await fetchText(pingUrl, 10000); } catch (_) {} }, 4 * 60 * 1000);
      console.log('[PING] self-ping enabled:', pingUrl);
    } else {
      console.log('[PING] Set SELF_URL or use UptimeRobot to ping /ping for better uptime.');
    }
  } catch (e) { console.log('[WEB] No web server:', e && e.message); }
}

startBot().catch((err) => {
  console.log('[FATAL] Failed to start bot:', err && err.stack ? err.stack : err);
  process.exit(1);
});
