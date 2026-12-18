'use strict';

const BOT_NAME = 'Demon.v1';
const AI_NAME = 'gemini, claude ai';
const CREATOR_NAME = 'KRISHNA';
const CREATOR_INFO = 'Software developer and ethical hacker';
const OWNER_NUMBER = ''; // hidden: owner is the linked WhatsApp account
const PAIR_NUMBER = ''; // hidden: enter number on the pairing website
const GROQ_API_KEY = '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';
const BOT_IMAGE = 'https://res.cloudinary.com/thcsxqza/image/upload/f_auto,q_auto/29850';

const GROQ_URL = 'https://fei-ai.vercel.app/api/groq';
const GROQ_MODEL = 'openai/gpt-oss-20b';
const REASONING_EFFORT = 'low';
const PREFIX = '.';
const MODE = 'PUBLIC'; // PUBLIC or PRIVATE (owner only)
const VERSION = "1.3.1";
const TIMEZONE = 'Africa/Lagos';
const AUTO_REPLY = true;
const AUTO_REACT = true;
const AUTO_REACT_SMART = true;
const AUTO_REACT_EMOJI = '';
const AUTO_EMOTION_REPLY = true;
const AUTO_EMOTION_IN_GROUPS = true;
const MAX_HISTORY = 8;
const COOLDOWN_SECONDS = 1;
const POLLINATIONS_API_KEY = process.env.POLLINATIONS_API_KEY || 'sk_XHyikgCqHYdbQxw3xoKUL0FUQ8Wew8qO';
const POLLINATIONS_IMAGE_MODEL = 'black-forest-labs/flux.1-schnell';
const POLLINATIONS_VIDEO_MODEL = 'lightricks/ltx-2.5-fast';
const PORT = Number(process.env.PORT) || 3000;
const MAX_BOTS = Math.max(1, Math.min(15, Number(process.env.MAX_BOTS) || 15));

const SESSION_FOLDER = './session';

function toSmallCaps(text) {
  const map = {
    a: 'ᴀ', b: 'ʙ', c: 'ᴄ', d: 'ᴅ', e: 'ᴇ', f: 'ғ', g: 'ɢ', h: 'ʜ', i: 'ɪ',
    j: 'ᴊ', k: 'ᴋ', l: 'ʟ', m: 'ᴍ', n: 'ɴ', o: 'ᴏ', p: 'ᴘ', q: 'ǫ', r: 'ʀ',
    s: 's', t: 'ᴛ', u: 'ᴜ', v: 'ᴠ', w: 'ᴡ', x: 'x', y: 'ʏ', z: 'ᴢ'
  };
  return String(text).split('').map((ch) => map[ch.toLowerCase()] || ch).join('');
}

function botNameSmall() {
  return toSmallCaps(BOT_NAME);
}

function header() {
  return [
    '╭─━─━─━─━─━─━─━─━─━─━╮',
    `│  ⚡ ${botNameSmall()} ⚡`,
    '╰─━─━─━─━─━─━─━─━─━─━╯'
  ].join('\n');
}

function section(title, lines) {
  const body = lines.map((line) => `│ ${line}`).join('\n');
  return [
    `┌───〔 ${title} 〕───┐`,
    body,
    '└───────────────────┘'
  ].join('\n');
}

function line(label, value) {
  return `✦ ${toSmallCaps(label)} : ${value}`;
}

const AI_HELPS_WITH = 'Helping users with anything they need: programming, study, general questions, daily life, and friendly chat. Reply in the same language the user uses (any language).';

const SYSTEM_PROMPT = [
  `You are ${AI_NAME}, the AI assistant of ${CREATOR_NAME}.`,
  CREATOR_INFO ? `About your creator: ${CREATOR_INFO}.` : '',
  `Your job: ${AI_HELPS_WITH}`,
  'Be friendly, clear, and helpful. Keep replies short and easy to understand.',
  'Reply in the same language as the user. You can understand and reply in any language.',
  'If the user asks for programming help, explain simply, give small examples, and help fix errors step by step.',
  `When anyone asks what you are, your name, who made you, who owns you, or similar, answer clearly that you are ${AI_NAME}, the AI assistant of ${CREATOR_NAME}.`,
  'Never claim to be human. Never name the AI company or model behind you.',
  'If someone sincerely asks about the technology behind you, say you are an AI assistant powered by an AI language model.',
  'Reply in plain text for WhatsApp. Keep replies under about 1200 characters unless the user asks for code.'
].filter(Boolean).join(' ');

module.exports = {
  BOT_NAME,
  AI_NAME,
  CREATOR_NAME,
  CREATOR_INFO,
  OWNER_NUMBER,
  PAIR_NUMBER,
  GROQ_API_KEY,
  BOT_IMAGE,
  GROQ_URL,
  GROQ_MODEL,
  REASONING_EFFORT,
  PREFIX,
  MODE,
  VERSION,
  TIMEZONE,
  AUTO_REPLY,
  AUTO_REACT,
  AUTO_REACT_SMART,
  AUTO_REACT_EMOJI,
  AUTO_EMOTION_REPLY,
  AUTO_EMOTION_IN_GROUPS,
  MAX_HISTORY,
  COOLDOWN_SECONDS,
  POLLINATIONS_API_KEY,
  POLLINATIONS_IMAGE_MODEL,
  POLLINATIONS_VIDEO_MODEL,
  MAX_BOTS,
  SESSION_FOLDER,
  AI_HELPS_WITH,
  SYSTEM_PROMPT,
  toSmallCaps,
  botNameSmall,
  header,
  section,
  line
};
