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
let botData = { groups:{}, wallets:{}, withdraws:[], settings:{ pointsPerMessage:1, pointsPerCommand:2, dailyBonus:25, minWithdraw:500, currency:'INR', symbol:'₹', payoutNote:'Manual payout by owner after verification.' } };
function loadBotData(){ try{ if(fs.existsSync(DATA_FILE)){ const d=JSON.parse(fs.readFileSync(DATA_FILE,'utf8')); if(d&&typeof d==='object') botData={...botData,...d,groups:d.groups||{},wallets:d.wallets||{},withdraws:d.withdraws||[],settings:{...botData.settings,...(d.settings||{})}}; } }catch(e){ console.log('[DATA] load', e&&e.message);} }
function saveBotData(){ try{ fs.mkdirSync(path.dirname(DATA_FILE),{recursive:true}); fs.writeFileSync(DATA_FILE, JSON.stringify(botData,null,2)); }catch(e){ console.log('[DATA] save', e&&e.message);} }
loadBotData();
function walletOf(jid){ const id=jidKey(jid); if(!botData.wallets[id]) botData.wallets[id]={id,points:0,earned:0,withdrawn:0,dailyAt:0,upi:'',fampay:'',bank:'',phonepe:'',amazon:'',flipkart:'',name:''}; return botData.wallets[id]; }
function addPoints(jid,n,reason=''){ const w=walletOf(jid); w.points=Math.max(0,(w.points||0)+n); if(n>0) w.earned=(w.earned||0)+n; w.lastReason=reason; w.updatedAt=new Date().toISOString(); saveBotData(); return w; }
function fmtTime(ts){ try{ return new Date(ts).toLocaleString('en-IN',{timeZone: config.TIMEZONE}); }catch(_){ return new Date(ts).toLocaleString(); } }
function shortJid(j){ return String(j||'').split('@')[0].split(':')[0]; }
function trackGroupMessage(groupJid, senderJid, name){ if(!groupJid||!String(groupJid).endsWith('@g.us')) return; const g = botData.groups[groupJid] || (botData.groups[groupJid]={id:groupJid,title:'',firstTs:Date.now(),lastTs:Date.now(),users:{}}); g.lastTs=Date.now(); if(!g.firstTs) g.firstTs=Date.now(); const uid=jidKey(senderJid); const u = g.users[uid] || (g.users[uid]={id:uid,name:name||shortJid(senderJid),count:0,firstTs:Date.now(),lastTs:Date.now()}); u.count=(u.count||0)+1; u.lastTs=Date.now(); if(name) u.name=name; saveBotData(); }
function randInt(min,max){ return Math.floor(Math.random()*(max-min+1))+min; }
function pick(arr){ return arr[Math.floor(Math.random()*arr.length)]; }
const gameCooldown = new Map();
function gameCd(jid, sec){ const k=jidKey(jid); const now=Date.now(); const last=gameCooldown.get(k)||0; if(now-last < sec*1000) return Math.ceil((sec*1000-(now-last))/1000); gameCooldown.set(k,now); return 0; }
const MAX_BOTS = Math.max(1, Math.min(15, Number(config.MAX_BOTS) || 15));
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

  const earn = config.section(`💰 ${config.toSmallCaps('gc stats & earn')}`, [
    `${config.PREFIX}chatstats  ${config.PREFIX}topchat  ${config.PREFIX}myrank  ${config.PREFIX}mymsgs`,
    `${config.PREFIX}balance  ${config.PREFIX}daily  ${config.PREFIX}setpay  ${config.PREFIX}withdraw`,
    `${config.PREFIX}withdrawstatus  ${config.PREFIX}redeem (amazon/flipkart)`,
    `Payout methods: UPI, FamPay, Bank, PhonePe, Amazon, Flipkart gift card (manual owner review)`
  ]);

  const games = config.section(`🎮 ${config.toSmallCaps('play & earn games')}`, [
    `${config.PREFIX}earnhelp  ${config.PREFIX}work  ${config.PREFIX}fish  ${config.PREFIX}hunt`,
    `${config.PREFIX}mine  ${config.PREFIX}dice  ${config.PREFIX}coinflip  ${config.PREFIX}slots`,
    `${config.PREFIX}rps  ${config.PREFIX}mathquiz  ${config.PREFIX}claim  ${config.PREFIX}leaderboard`,
    `Khelo, points kamao, withdraw request bhejo`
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

  return [config.header(), '', info, '', general, '', ai, '', download, '', tools, '', fun, '', text, '', util, '', earn, '', games, '', admin, '', extra, '', auto, '', tip].join('\n');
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
    const w = walletOf(senderJid);
    const totalGroups = Object.values(botData.groups||{}).reduce((s,g)=> s + ((g.users||{})[jidKey(senderJid)]?.count||0), 0);
    return reply(`💬 Your tracked group messages: ${totalGroups}\n💰 Points: ${w.points}`);
  }
  if (cmd === 'balance' || cmd === 'wallet' || cmd === 'earn') {
    const w = walletOf(senderJid); const s = botData.settings;
    return reply([config.header(), '', config.section(`💰 ${config.toSmallCaps('wallet')}`, [config.line('points', String(w.points||0)), config.line('earned', String(w.earned||0)), config.line('withdrawn', String(w.withdrawn||0)), config.line('value', `${s.symbol}${(w.points||0)}`), config.line('min withdraw', `${s.symbol}${s.minWithdraw}`), config.line('rule', `+${s.pointsPerMessage}/msg, +${s.pointsPerCommand}/cmd, +${s.dailyBonus} daily`)]), '', s.payoutNote].join('\n'));
  }
  if (cmd === 'daily') {
    const w = walletOf(senderJid); const now = Date.now(); const day = 24*60*60*1000;
    if (w.dailyAt && (now - w.dailyAt) < day) { const left = day - (now - w.dailyAt); const h = Math.floor(left/3600000); const m = Math.floor((left%3600000)/60000); return reply(`⏳ Daily already claimed. Next in ${h}h ${m}m.`); }
    w.dailyAt = now; addPoints(senderJid, botData.settings.dailyBonus || 25, 'daily'); return reply(`✅ Daily bonus claimed: +${botData.settings.dailyBonus} points`);
  }
  if (cmd === 'setpay') {
    const parts = args.split(/\s+/); const method = (parts.shift()||'').toLowerCase(); const value = parts.join(' ').trim();
    const map = {upi:'upi',fampay:'fampay',bank:'bank',phonepe:'phonepe',amazon:'amazon',flipkart:'flipkart'};
    if (!map[method] || !value) return reply(`Usage: ${config.PREFIX}setpay <upi|fampay|bank|phonepe|amazon|flipkart> <details>`);
    const w = walletOf(senderJid); w[map[method]] = value.slice(0,120); saveBotData(); return reply(`✅ Saved ${method} details.`);
  }
  if (cmd === 'withdraw') {
    const method = (argList[0]||'').toLowerCase(); const amount = Number(argList[1]||0); const s = botData.settings; const w = walletOf(senderJid);
    const allowed = ['upi','fampay','bank','phonepe','amazon','flipkart'];
    if (!allowed.includes(method) || !amount) return reply(`Usage: ${config.PREFIX}withdraw <upi|fampay|bank|phonepe|amazon|flipkart> <points>\nMin: ${s.minWithdraw}`);
    if (amount < s.minWithdraw) return reply(`Minimum withdraw: ${s.minWithdraw} points.`);
    if ((w.points||0) < amount) return reply('Not enough points.');
    const pay = w[method]; if (!pay) return reply(`Pehle payment detail set karo: ${config.PREFIX}setpay ${method} <details>`);
    w.points -= amount; w.withdrawn = (w.withdrawn||0) + amount; const req = { id:'wd_'+Date.now(), user:jidKey(senderJid), number:shortJid(senderJid), method, amount, pay, status:'pending', at:new Date().toISOString() }; botData.withdraws.unshift(req); botData.withdraws = botData.withdraws.slice(0,200); saveBotData();
    return reply(`✅ Withdraw request submitted!\nID: ${req.id}\nMethod: ${method}\nAmount: ${s.symbol}${amount}\nStatus: pending (manual owner review)`);
  }
  if (cmd === 'withdrawstatus' || cmd === 'payouts') {
    const id = jidKey(senderJid); const list = (botData.withdraws||[]).filter(x=>x.user===id).slice(0,5);
    if (!list.length) return reply('No withdraw requests yet.');
    return reply(['💸 Your withdraw requests', ...list.map(x=>`${x.id} • ${x.method} • ${botData.settings.symbol}${x.amount} • ${x.status} • ${fmtTime(x.at)}`)].join('\n'));
  }
  if (cmd === 'redeem' || cmd === 'giftcard') {
    const type = (argList[0]||'').toLowerCase(); const amount = Number(argList[1]||0);
    if (!['amazon','flipkart'].includes(type) || !amount) return reply(`Usage: ${config.PREFIX}redeem <amazon|flipkart> <points>`);
    return handleCommand(sock, msg, from, senderJid, `${config.PREFIX}withdraw ${type} ${amount}`, isGroup, isFromMe, bot);
  }

  // GAMES (play & earn)
  if (cmd === 'earnhelp' || cmd === 'earnmenu' || cmd === 'gamemenu') {
    return reply([config.header(), '', config.section(`🎮 ${config.toSmallCaps('play & earn')}`, [
      `${config.PREFIX}daily — daily bonus`,
      `${config.PREFIX}work — kaam karo, points lo`,
      `${config.PREFIX}fish / ${config.PREFIX}hunt / ${config.PREFIX}mine`,
      `${config.PREFIX}dice [1-6] [bet]`,
      `${config.PREFIX}coinflip <heads|tails> [bet]`,
      `${config.PREFIX}slots [bet]`,
      `${config.PREFIX}rps <rock|paper|scissors> [bet]`,
      `${config.PREFIX}mathquiz  ${config.PREFIX}claim`,
      `${config.PREFIX}leaderboard  ${config.PREFIX}balance`
    ])].join('\n'));
  }
  if (cmd === 'work') { const cd = gameCd(senderJid,45); if(cd) return reply(`⏳ Work cooldown: ${cd}s`); const jobs=['coding','editing','design','delivery','teaching','bot fixing','support']; const got=randInt(8,30); addPoints(senderJid,got,'work'); return reply(`🧑‍💻 Tumne ${pick(jobs)} ka kaam kiya aur ${botData.settings.symbol}${got} points kamaye!`); }
  if (cmd === 'fish') { const cd = gameCd(senderJid,35); if(cd) return reply(`⏳ Fish cooldown: ${cd}s`); const items=[['🐟 small fish',5,12],['🐠 colourful fish',10,20],['🦈 shark',20,35],['🪝 kuch nahi',0,0]]; const it=pick(items); const got=it[2]?randInt(it[1],it[2]):0; if(got>0) addPoints(senderJid,got,'fish'); return reply(got?`${it[0]} mila! +${botData.settings.symbol}${got}`:`${it[0]} mila... 😭`); }
  if (cmd === 'hunt') { const cd = gameCd(senderJid,35); if(cd) return reply(`⏳ Hunt cooldown: ${cd}s`); const items=[['🐇 rabbit',8,16],['🦌 deer',15,28],['🐗 boar',12,24],['💨 miss',0,0]]; const it=pick(items); const got=it[2]?randInt(it[1],it[2]):0; if(got>0) addPoints(senderJid,got,'hunt'); return reply(got?`🏹 ${it[0]} pakda! +${botData.settings.symbol}${got}`:`🏹 Miss! agli baar.`); }
  if (cmd === 'mine') { const cd = gameCd(senderJid,40); if(cd) return reply(`⏳ Mine cooldown: ${cd}s`); const items=[['🪨 stone',4,10],['🪙 iron',10,18],['💎 diamond',25,45],['🥇 gold',18,32],['🕳️ empty',0,0]]; const it=pick(items); const got=it[2]?randInt(it[1],it[2]):0; if(got>0) addPoints(senderJid,got,'mine'); return reply(got?`⛏️ ${it[0]} mila! +${botData.settings.symbol}${got}`:`⛏️ Khali... kuch nahi mila.`); }
  if (cmd === 'dice') { const guess=Number(argList[0]||0); const bet=Math.max(0,Math.min(100,Number(argList[1]||10))); const roll=randInt(1,6); if(guess>=1&&guess<=6){ const w=walletOf(senderJid); if((w.points||0)<bet) return reply('Points kam hain.'); if(guess===roll){ addPoints(senderJid,bet*5,'dice-win'); return reply(`🎲 Dice: ${roll}\nSahi guess! +${botData.settings.symbol}${bet*5}`);} addPoints(senderJid,-bet,'dice-lose'); return reply(`🎲 Dice: ${roll}\nGalat guess ${guess}. -${botData.settings.symbol}${bet}`);} addPoints(senderJid,2,'dice'); return reply(`🎲 Dice: ${roll} (+2 pts)\nTip: ${config.PREFIX}dice 6 10`); }
  if (cmd === 'coinflip' || cmd === 'cf') { const pickSide=String(argList[0]||'').toLowerCase(); const bet=Math.max(0,Math.min(100,Number(argList[1]||10))); const side=Math.random()<0.5?'heads':'tails'; if(['heads','tails','h','t'].includes(pickSide)){ const user=pickSide.startsWith('h')?'heads':'tails'; const w=walletOf(senderJid); if((w.points||0)<bet) return reply('Points kam hain.'); if(user===side){ addPoints(senderJid,bet,'coin-win'); return reply(`🪙 ${side.toUpperCase()}! Jeet gaye +${botData.settings.symbol}${bet}`);} addPoints(senderJid,-bet,'coin-lose'); return reply(`🪙 ${side.toUpperCase()}! Haar gaye -${botData.settings.symbol}${bet}`);} return reply(`🪙 Coin: ${side.toUpperCase()}\nUse: ${config.PREFIX}coinflip heads 10`); }
  if (cmd === 'slots' || cmd === 'slot') { const bet=Math.max(5,Math.min(100,Number(argList[0]||10))); const w=walletOf(senderJid); if((w.points||0)<bet) return reply('Points kam hain.'); const icons=['🍒','🍋','🍉','⭐','💎','7️⃣']; const a=pick(icons),b=pick(icons),c=pick(icons); let win=0; if(a===b&&b===c) win=bet*8; else if(a===b||b===c||a===c) win=bet*2; if(win>0) addPoints(senderJid,win,'slots-win'); else addPoints(senderJid,-bet,'slots-lose'); return reply(`🎰 [ ${a} | ${b} | ${c} ]\n${win?`WIN! +${botData.settings.symbol}${win}`:`Lose -${botData.settings.symbol}${bet}`}`); }
  if (cmd === 'rps') { const user=String(argList[0]||'').toLowerCase(); const bet=Math.max(0,Math.min(100,Number(argList[1]||10))); const map={rock:'rock',r:'rock',paper:'paper',p:'paper',scissors:'scissors',s:'scissors'}; if(!map[user]) return reply(`Usage: ${config.PREFIX}rps rock|paper|scissors [bet]`); const u=map[user]; const botc=pick(['rock','paper','scissors']); if(u===botc) return reply(`✊✋✌️ You: ${u} | Bot: ${botc}\nDraw!`); const win=(u==='rock'&&botc==='scissors')||(u==='paper'&&botc==='rock')||(u==='scissors'&&botc==='paper'); const w=walletOf(senderJid); if(bet>0 && (w.points||0)<bet) return reply('Points kam hain.'); if(win){ const got=bet>0?bet:5; addPoints(senderJid,got,'rps-win'); return reply(`✊✋✌️ You: ${u} | Bot: ${botc}\nWIN! +${botData.settings.symbol}${got}`);} if(bet>0) addPoints(senderJid,-bet,'rps-lose'); return reply(`✊✋✌️ You: ${u} | Bot: ${botc}\nLose ${bet?('-'+botData.settings.symbol+bet):''}`); }
  if (cmd === 'mathquiz') { const a=randInt(5,50), b=randInt(2,30); const op=pick(['+','-']); const ans=op==='+'?a+b:a-b; const got=randInt(10,20); addPoints(senderJid,got,'mathquiz'); return reply(`🧠 Math quiz: ${a} ${op} ${b} = ?\nAnswer: ${ans}\n+${botData.settings.symbol}${got} points!`); }
  if (cmd === 'claim') { const cd=gameCd(senderJid,120); if(cd) return reply(`⏳ Claim cooldown: ${cd}s`); const got=randInt(3,12); addPoints(senderJid,got,'claim'); return reply(`🎁 Claimed +${botData.settings.symbol}${got} points!`); }
  if (cmd === 'leaderboard' || cmd === 'lb' || 'top earners' === cmd) { const arr=Object.values(botData.wallets||{}).sort((a,b)=>(b.earned||b.points||0)-(a.earned||a.points||0)).slice(0,10); if(!arr.length) return reply('No leaderboard data yet.'); return reply(['🏆 Earning Leaderboard', ...arr.map((u,i)=>`${i+1}. ${shortJid(u.id)} — ${botData.settings.symbol}${u.points||0} (earned ${u.earned||0})`)].join('\n')); }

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
    if (!isFromMe) addPoints(senderJid, body.startsWith(config.PREFIX) ? (botData.settings.pointsPerCommand||2) : (botData.settings.pointsPerMessage||1), isGroup ? 'group-message' : 'dm-message');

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
<title>Demon.v1 · Pair Code + Dashboard</title>
<style>
:root{--bg:#05060f;--line:rgba(139,92,246,.35);--purple:#8b5cf6;--cyan:#22d3ee;--green:#34d399}
*{box-sizing:border-box}body{margin:0;min-height:100vh;font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:#e5e7eb;background:radial-gradient(circle at 12% 8%,rgba(124,58,237,.38),transparent 40%),radial-gradient(circle at 88% 16%,rgba(34,211,238,.22),transparent 38%),linear-gradient(160deg,#05060f,#0b1024 55%,#05060f);padding:14px;overflow-x:hidden}
body:before{content:"";position:fixed;inset:-50%;background:conic-gradient(from 0deg,transparent,rgba(139,92,246,.11),transparent,rgba(34,211,238,.09),transparent);animation:spin 20s linear infinite;z-index:-1}
canvas#fx{position:fixed;inset:0;width:100%;height:100%;z-index:-2;pointer-events:none}@keyframes spin{to{transform:rotate(360deg)}}@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(52,211,153,.35)}50%{box-shadow:0 0 0 8px rgba(52,211,153,0)}}
.wrap{max-width:980px;margin:0 auto}.top{display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:12px}
.brand{font-size:18px;font-weight:900;background:linear-gradient(90deg,#c4b5fd,#67e8f9,#f0abfc);-webkit-background-clip:text;background-clip:text;color:transparent}.brand span{display:block;font-size:9px;letter-spacing:2px;color:#94a3b8;-webkit-text-fill-color:#94a3b8}
.pill{border:1px solid var(--line);background:rgba(15,23,42,.7);padding:6px 10px;border-radius:999px;font-size:10px;color:#a7f3d0;animation:pulse 2.5s infinite}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px}.stat{background:rgba(14,17,35,.82);border:1px solid rgba(148,163,184,.16);border-radius:14px;padding:10px;backdrop-filter:blur(10px)}
.stat .n{font-size:18px;font-weight:800;color:#fff}.stat .l{font-size:9px;letter-spacing:1px;text-transform:uppercase;color:#94a3b8;margin-top:2px}
.card{position:relative;background:linear-gradient(145deg,rgba(20,24,48,.92),rgba(9,12,27,.92));border:1px solid var(--line);border-radius:20px;padding:16px;box-shadow:0 24px 80px rgba(0,0,0,.55);overflow:hidden;margin-bottom:12px}
.hero h1{margin:0 0 4px;font-size:18px;background:linear-gradient(90deg,#fff,#c4b5fd 45%,#67e8f9);-webkit-background-clip:text;background-clip:text;color:transparent}.hero p{margin:0 0 12px;color:#9aa6c3;line-height:1.5;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}.bot{background:rgba(8,11,25,.72);border:1px solid rgba(148,163,184,.16);border-radius:14px;padding:12px}
.bothead{display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:8px}.botname{font-weight:800;color:#c4b5fd;font-size:13px}.badge{font-size:10px;padding:4px 8px;border-radius:999px;border:1px solid rgba(148,163,184,.2)}.on{color:#86efac;border-color:rgba(52,211,153,.35);background:rgba(16,185,129,.08)}.off{color:#fca5a5}
.meta{font-size:11px;color:#9aa6c3;line-height:1.6;margin-bottom:8px;min-height:30px}.code{font-size:16px;font-weight:900;letter-spacing:3px;color:#a7f3d0;min-height:20px;margin:6px 0;text-shadow:0 0 18px rgba(52,211,153,.25);word-break:break-word}
.bigcode{font-size:64px;font-weight:1000;letter-spacing:12px;color:#86efac;min-height:110px;margin:18px 0;padding:26px 18px;text-align:center;border-radius:22px;background:rgba(16,185,129,.10);border:2px solid rgba(52,211,153,.35);text-shadow:0 0 34px rgba(52,211,153,.45);word-break:break-word;display:flex;align-items:center;justify-content:center}
.bigcode.ready{animation:pop .35s ease}
@keyframes pop{0%{transform:scale(.96);opacity:.5}100%{transform:scale(1);opacity:1}}
.copyrow{display:flex;justify-content:center;margin-top:4px}
.row{display:flex;gap:8px;flex-wrap:wrap}input,select,textarea{flex:1;min-width:140px;padding:10px;border-radius:10px;border:1px solid rgba(139,92,246,.45);background:#080c19;color:#fff;font-size:13px;outline:none}select{flex:0 0 160px}
button{padding:10px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:linear-gradient(135deg,var(--purple),#6366f1 55%,var(--cyan));color:#fff;font-size:12px;font-weight:800;cursor:pointer}
button.ghost{background:transparent;border-color:rgba(248,113,113,.35);color:#fca5a5}button.small{padding:7px 9px;font-size:11px}button:disabled{opacity:.55;cursor:wait}.msg{font-size:11px;color:#fcd34d;min-height:16px;margin-top:8px;white-space:pre-wrap}
.sectionTitle{font-size:13px;font-weight:900;color:#67e8f9;margin:0 0 10px;letter-spacing:1px}.sub{font-size:11px;color:#9aa6c3;margin:-4px 0 10px;line-height:1.5}
.steps{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-top:10px}.step{background:rgba(255,255,255,.03);border:1px solid rgba(148,163,184,.12);border-radius:12px;padding:10px;font-size:11px;color:#cbd5e1;line-height:1.5}.step b{color:#c4b5fd;display:block;margin-bottom:3px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:12px}.panel{background:rgba(8,11,25,.55);border:1px solid rgba(148,163,184,.12);border-radius:14px;padding:12px}
.field{margin-bottom:8px}.field label{display:block;font-size:10px;color:#94a3b8;margin-bottom:4px;text-transform:uppercase;letter-spacing:.7px}
.list{display:flex;flex-direction:column;gap:8px;max-height:300px;overflow:auto}.wd{background:rgba(255,255,255,.03);border:1px solid rgba(148,163,184,.12);border-radius:10px;padding:10px;font-size:11px;line-height:1.6}
.footer{margin-top:12px;padding-top:10px;border-top:1px solid rgba(148,163,184,.13);font-size:11px;color:#7f8aa8;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}
@media(max-width:950px){.grid{grid-template-columns:1fr 1fr}.two,.steps{grid-template-columns:1fr 1fr}}@media(max-width:560px){body{padding:10px}.stats,.grid,.two,.steps{grid-template-columns:1fr}.hero h1{font-size:16px}.brand{font-size:16px}select{flex:1 1 100%}.bigcode{font-size:38px;letter-spacing:6px;min-height:90px;padding:20px 10px}}
</style></head><body><canvas id="fx"></canvas><div class="wrap">
<div class="top"><div class="brand">⚡ DEMON.V1 <span>PAIR CODE + DASHBOARD + SETTINGS</span></div><div class="pill">● LIVE CONTROL ROOM</div></div>
<div class="stats"><div class="stat"><div class="n" id="sTotal">0</div><div class="l">Total slots</div></div><div class="stat"><div class="n" id="sLinked">0</div><div class="l">Linked numbers</div></div><div class="stat"><div class="n" id="sOnline">0</div><div class="l">Online now</div></div><div class="stat"><div class="n" id="sUptime">-</div><div class="l">Uptime</div></div></div>

<div class="card hero"><div style="font-size:11px;color:#94a3b8;letter-spacing:1px;text-transform:uppercase;margin-bottom:6px">Enter number → get code</div>
<div class="row"><input id="pairNumber" inputmode="numeric" placeholder="Country code + number (no + / space)"/><select id="pairSlot">${slotOptions}</select><button id="pairBtn" onclick="getPair()">Get Pair Code</button><button class="ghost small" onclick="resetSelectedSlot()">Reset slot</button></div>
<div style="margin-top:14px;text-align:center;font-size:11px;color:#a7f3d0;letter-spacing:2px;text-transform:uppercase">Your WhatsApp Pair Code</div>
<div class="bigcode" id="pairCode">— — — —</div>
<div class="copyrow"><button class="ghost small" id="copyBtn" onclick="copyCode()" style="display:none">Copy code</button></div>
<div class="msg" id="pairMsg">Number daalo, Get Pair Code dabao. Code yahan bada dikhega.</div>
<div class="steps">
<div class="step"><b>1. Number</b>Country code ke saath number daalo (no +, no space).</div>
<div class="step"><b>2. Get Code</b>Button dabao. 10-20 sec wait ho sakta hai (Render free).</div>
<div class="step"><b>3. WhatsApp</b>Linked Devices → Link a device → Link with phone number.</div>
<div class="step"><b>4. Pair</b>8-digit code enter karo. Slot online ho jayega.</div>
</div></div>

<div class="card"><div class="sectionTitle">📊 DASHBOARD · 15 SLOTS</div><div class="grid" id="bots">Loading...</div><div class="footer"><span>Auto-refresh 5s • /status API • numbers code me nahi likhe gaye</span><span>Demon.v1 Legendary</span></div></div>

<div class="card"><div class="sectionTitle">⚙️ SETTINGS + 💸 EARNING / WITHDRAW</div>
<div class="sub">Earning system real workflow hai: users points kamate hain, withdraw request submit karte hain (UPI/FamPay/Bank/PhonePe/Amazon/Flipkart). Payout owner manually verify karke karta hai.</div>
<div class="two">
<div class="panel">
<div class="sectionTitle" style="font-size:14px">Bot earning settings</div>
<div class="field"><label>Points per normal message</label><input id="set_ppm" type="number" min="0"/></div>
<div class="field"><label>Points per command</label><input id="set_ppc" type="number" min="0"/></div>
<div class="field"><label>Daily bonus points</label><input id="set_daily" type="number" min="0"/></div>
<div class="field"><label>Minimum withdraw points</label><input id="set_min" type="number" min="1"/></div>
<div class="row"><div class="field" style="flex:1"><label>Currency</label><input id="set_cur" placeholder="INR"/></div><div class="field" style="flex:0 0 110px"><label>Symbol</label><input id="set_sym" placeholder="₹"/></div></div>
<div class="field"><label>Payout note (users ko dikhega)</label><textarea id="set_note" rows="3" style="width:100%;resize:vertical"></textarea></div>
<div class="row"><button onclick="saveSettings()">Save Settings</button><button class="ghost" onclick="loadSettings()">Refresh</button></div>
<div class="msg" id="setMsg"></div>
<div class="steps" style="grid-template-columns:1fr;margin-top:12px">
<div class="step"><b>User commands</b>.balance .daily .setpay upi &lt;id&gt; .withdraw upi 500 .withdrawstatus .redeem amazon 500 .chatstats .topchat .myrank</div>
</div>
</div>
<div class="panel">
<div class="sectionTitle" style="font-size:14px">Withdraw requests (owner review)</div>
<div class="sub" id="wdSummary">Loading...</div>
<div class="list" id="wdList">Loading...</div>
</div>
</div>
</div>
</div>
<script>
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]});}
async function refresh(){try{var r=await fetch('/status');var d=await r.json();
document.getElementById('sTotal').textContent=d.total||0;document.getElementById('sLinked').textContent=d.linked||0;document.getElementById('sOnline').textContent=d.online||0;document.getElementById('sUptime').textContent=d.uptime||'-';
var h='';(d.bots||[]).forEach(function(b){var on=b.status==='online';
h+='<div class="bot"><div class="bothead"><div class="botname">⚡ '+esc(b.id.toUpperCase())+'</div><div class="badge '+(on?'on':'off')+'">'+esc(b.status||'unknown')+'</div></div>';
h+='<div class="meta">Linked: <b>'+(b.linked?'yes ✅':'no')+'</b><br>Number: '+esc(b.connectedUser||'not linked')+'<br>Last: '+esc(b.lastPairingAt||'-')+'<br>Status note: '+esc(b.lastPairingError||'-')+'</div>';
h+='<div class="code">'+esc(b.lastPairingCode||'—')+'</div>';
h+='<div class="row"><button class="ghost small" onclick="resetBot(\x27'+esc(b.id)+'\x27)">Reset / new pair</button></div></div>';});
document.getElementById('bots').innerHTML=h||'No bots';}catch(e){document.getElementById('bots').innerHTML='Cannot load dashboard';}}
async function getPair(){var num=document.getElementById('pairNumber').value.trim();var slot=document.getElementById('pairSlot').value;var msg=document.getElementById('pairMsg');var code=document.getElementById('pairCode');var copy=document.getElementById('copyBtn');if(!num){msg.textContent='Pehle number daalo (example: 91XXXXXXXXXX).';return;}msg.textContent='Pair code generate ho raha hai... 10-30 sec wait karo.';code.textContent='GENERATING...';code.classList.remove('ready');copy.style.display='none';var btn=document.getElementById('pairBtn');btn.disabled=true;btn.textContent='Generating...';
try{var r=await fetch('/code?bot='+encodeURIComponent(slot)+'&number='+encodeURIComponent(num));var text=await r.text();var d=null;try{d=JSON.parse(text);}catch(_){d=null;}
if(d && d.ok && d.code){var c=String(d.code).trim();code.textContent=c;code.classList.add('ready');copy.style.display='inline-block';msg.textContent=(d.message||'Code ready. WhatsApp me enter karo.') + (d.bot?(' [slot: '+d.bot+']'):''); if(d.bot){document.getElementById('pairSlot').value=d.bot;} refresh(); return;}
var err=(d&&(d.error||d.message)) || ('Server response: '+String(text||'').slice(0,180));
code.textContent='CODE NOT READY';code.classList.remove('ready');msg.textContent='Error: '+err+'  | Tip: Reset dabao, 10 sec wait karo, phir dobara Get Pair Code dabao.';
refresh();}catch(e){code.textContent='CODE NOT READY';msg.textContent='Request failed: '+(e&&e.message?e.message:'network error')+'. Render sleeping ho to 30 sec baad dobara try karo.';}finally{btn.disabled=false;btn.textContent='Get Pair Code';}}
async function copyCode(){var t=document.getElementById('pairCode').textContent.trim();if(!t||t.indexOf('—')>-1||t==='GENERATING...')return;try{await navigator.clipboard.writeText(t);document.getElementById('pairMsg').textContent='Code copied: '+t;}catch(e){document.getElementById('pairMsg').textContent='Copy nahi hua, code manually copy karo: '+t;}}
async function resetSelectedSlot(){var slot=document.getElementById('pairSlot').value; if(slot==='auto'){document.getElementById('pairMsg').textContent='Reset ke liye auto nahi, specific slot choose karo (bot1..bot15).'; return;} return resetBot(slot);}
async function resetBot(id){if(!confirm('Reset '+id+' session? Ye number unlink ho jayega.'))return;var msg=document.getElementById('pairMsg');msg.textContent='Resetting '+id+'...';
try{var r=await fetch('/reset?bot='+encodeURIComponent(id)+'&confirm=yes');var d=await r.json();msg.textContent=d.message||d.error||'Done';document.getElementById('pairSlot').value=id;refresh();}catch(e){msg.textContent='Reset failed.';}}
async function loadSettings(){try{var r=await fetch('/settings');var d=await r.json();if(!d.ok)return;var s=d.settings||{};
document.getElementById('set_ppm').value=s.pointsPerMessage||0;document.getElementById('set_ppc').value=s.pointsPerCommand||0;document.getElementById('set_daily').value=s.dailyBonus||0;document.getElementById('set_min').value=s.minWithdraw||0;document.getElementById('set_cur').value=s.currency||'INR';document.getElementById('set_sym').value=s.symbol||'₹';document.getElementById('set_note').value=s.payoutNote||'';
document.getElementById('wdSummary').textContent='Users: '+(d.summary&&d.summary.totalUsers||0)+' • Pending: '+(d.summary&&d.summary.pendingWithdraws||0)+' • Total requests: '+(d.summary&&d.summary.totalWithdraws||0);
var list=d.withdraws||[]; if(!list.length){document.getElementById('wdList').innerHTML='<div class="wd">No withdraw requests yet.</div>';return;}
var h=''; list.forEach(function(w){h+='<div class="wd"><b>'+esc(w.id)+'</b> • '+esc(w.status)+'<br>User: '+esc(w.number||w.user)+'<br>Method: '+esc(w.method)+' • Amount: '+esc((s.symbol||'')+w.amount)+'<br>Pay to: '+esc(w.pay||'')+'<br>Time: '+esc(w.at||'')+'<div class="row" style="margin-top:8px"><button class="small" onclick="wdAction(\x27'+esc(w.id)+'\x27,\x27paid\x27)">Paid</button><button class="small ghost" onclick="wdAction(\x27'+esc(w.id)+'\x27,\x27reject\x27)">Reject</button></div></div>';});
document.getElementById('wdList').innerHTML=h;
}catch(e){document.getElementById('wdSummary').textContent='Settings load failed';}}
async function saveSettings(){var msg=document.getElementById('setMsg');msg.textContent='Saving...';
try{var body={pointsPerMessage:Number(document.getElementById('set_ppm').value||0),pointsPerCommand:Number(document.getElementById('set_ppc').value||0),dailyBonus:Number(document.getElementById('set_daily').value||0),minWithdraw:Number(document.getElementById('set_min').value||1),currency:document.getElementById('set_cur').value,symbol:document.getElementById('set_sym').value,payoutNote:document.getElementById('set_note').value};
var r=await fetch('/settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});var d=await r.json();msg.textContent=d.ok?'✅ Settings saved':'Error: '+(d.error||'failed'); if(d.ok) loadSettings();}catch(e){msg.textContent='Save failed';}}
async function wdAction(id,action){try{var r=await fetch('/withdraw-action?id='+encodeURIComponent(id)+'&action='+encodeURIComponent(action));var d=await r.json();document.getElementById('setMsg').textContent=d.ok?('Withdraw '+id+' -> '+action):('Error: '+(d.error||'failed')); loadSettings();}catch(e){document.getElementById('setMsg').textContent='Action failed';}}
(function(){var c=document.getElementById('fx');if(!c||!c.getContext)return;var x=c.getContext('2d'),ps=[],w=0,h=0;function rz(){w=c.width=window.innerWidth;h=c.height=window.innerHeight;}function init(){rz();ps=[];for(var i=0;i<30;i++)ps.push({x:Math.random()*w,y:Math.random()*h,vx:(Math.random()-.5)*.35,vy:(Math.random()-.5)*.35,r:Math.random()*2+1});}function loop(){x.clearRect(0,0,w,h);for(var i=0;i<ps.length;i++){var p=ps[i];p.x+=p.vx;p.y+=p.vy;if(p.x<0||p.x>w)p.vx*=-1;if(p.y<0||p.y>h)p.vy*=-1;x.beginPath();x.arc(p.x,p.y,p.r,0,Math.PI*2);x.fillStyle=i%2?'rgba(167,139,250,.35)':'rgba(34,211,238,.3)';x.fill();}requestAnimationFrame(loop);}init();loop();window.addEventListener('resize',init);})();
refresh();loadSettings();setInterval(refresh,5000);setInterval(loadSettings,15000);
</script></body></html>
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
      if (url.pathname === '/settings') {
        if (req.method === 'POST') {
          let body = '';
          req.on('data', (c) => { body += c; if (body.length > 20000) req.destroy(); });
          req.on('end', () => {
            try {
              const d = JSON.parse(body || '{}');
              const s = botData.settings;
              if (d.pointsPerMessage != null) s.pointsPerMessage = Math.max(0, Number(d.pointsPerMessage)||0);
              if (d.pointsPerCommand != null) s.pointsPerCommand = Math.max(0, Number(d.pointsPerCommand)||0);
              if (d.dailyBonus != null) s.dailyBonus = Math.max(0, Number(d.dailyBonus)||0);
              if (d.minWithdraw != null) s.minWithdraw = Math.max(1, Number(d.minWithdraw)||1);
              if (d.currency != null) s.currency = String(d.currency).slice(0,10);
              if (d.symbol != null) s.symbol = String(d.symbol).slice(0,5);
              if (d.payoutNote != null) s.payoutNote = String(d.payoutNote).slice(0,300);
              saveBotData();
              res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok:true, settings: botData.settings }));
            } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok:false, error:'Invalid JSON' })); }
          });
          return;
        }
        const summary = { totalUsers: Object.keys(botData.wallets||{}).length, pendingWithdraws: (botData.withdraws||[]).filter(x=>x.status==='pending').length, totalWithdraws: (botData.withdraws||[]).length };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok:true, settings: botData.settings, summary, withdraws: (botData.withdraws||[]).slice(0,30) }));
        return;
      }
      if (url.pathname === '/withdraw-action') {
        const id = String(url.searchParams.get('id') || '');
        const action = String(url.searchParams.get('action') || '');
        const w = (botData.withdraws||[]).find(x=>x.id===id);
        if (!w) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok:false, error:'Request not found' })); return; }
        if (action === 'approve' || action === 'paid' || action === 'reject') { w.status = action; w.updatedAt = new Date().toISOString(); if(action==='reject'){ const wal = walletOf(w.user+'@s.whatsapp.net'); wal.points=(wal.points||0)+Number(w.amount||0); wal.withdrawn=Math.max(0,(wal.withdrawn||0)-Number(w.amount||0)); } saveBotData(); }
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok:true, withdraw:w })); return;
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
