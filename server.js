require('dotenv').config();

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { Apinator } = require('@apinator/server');

const {
  APINATOR_APP_ID,
  APINATOR_KEY,
  APINATOR_SECRET,
  APINATOR_CLUSTER = 'us',
  SMTP_HOST,
  SMTP_PORT = '587',
  SMTP_USER,
  SMTP_PASS,
  SMTP_FROM,
  ADMIN_USERS = '',
  PORT = 3000,
} = process.env;

const ADMINS = new Set(ADMIN_USERS.split(',').map((s) => s.trim()).filter(Boolean));
if (ADMINS.size) console.log(`[setup] Admins: ${[...ADMINS].join(', ')}`);
else console.warn('[setup] No admins configured — set ADMIN_USERS in .env to enable moderation.');

if (!APINATOR_APP_ID || !APINATOR_KEY || !APINATOR_SECRET) {
  console.warn('[setup] Missing APINATOR_APP_ID / APINATOR_KEY / APINATOR_SECRET — copy .env.example to .env and fill them in.');
}

const apinator = new Apinator({
  appId: APINATOR_APP_ID || '',
  key: APINATOR_KEY || '',
  secret: APINATOR_SECRET || '',
  cluster: APINATOR_CLUSTER,
});

const CHANNEL = 'chat-lobby';
const app = express();
app.use(express.json());

// ---- Mail transport ----
const smtpReady = !!(SMTP_HOST && SMTP_USER && SMTP_PASS);
if (!smtpReady) console.warn('[setup] SMTP not configured — email verification codes will be unavailable.');
const mailer = smtpReady ? nodemailer.createTransport({
  host: SMTP_HOST,
  port: Number(SMTP_PORT),
  secure: Number(SMTP_PORT) === 465,
  auth: { user: SMTP_USER, pass: SMTP_PASS },
}) : null;

// ---- Community guidelines ----
const GUIDELINES = [
  { title: '友善交流', text: '尊重每一位成员，禁止人身攻击、辱骂、歧视与恶意引战。' },
  { title: '禁止广告', text: '不得发布商业广告、推广链接、刷屏或诱导加群。' },
  { title: '内容健康', text: '禁止发布色情、暴力、违法及可能危害他人的内容。' },
  { title: '保护隐私', text: '未经允许不得公开他人个人信息、聊天记录或照片。' },
  { title: '遵守管理', text: '遵守管理员的合理管理决定。违规者可能被警告、禁言或封禁。' },
];

// ---- In-memory auth (accounts reset on server restart) ----
const users = new Map();   // username -> { salt, hash, email, warnings, mutedUntil, banned, agreedAt }
const tokens = new Map();  // token -> username
const codes = new Map();   // email -> { code, expires }
const sliders = new Map(); // challengeId -> { gapX, expires }
const auditLog = [];       // moderation actions record

// ---- Friends & DM ----
const friends = new Map();   // username -> Set of friend usernames
const friendReqs = new Map(); // to -> Set of from usernames
function friendSet(name) {
  if (!friends.has(name)) friends.set(name, new Set());
  return friends.get(name);
}
function reqSet(name) {
  if (!friendReqs.has(name)) friendReqs.set(name, new Set());
  return friendReqs.get(name);
}
// Canonical private channel name for two users (order-independent).
function dmChannel(a, b) {
  return `private-dm-${[a, b].sort().join('-')}`;
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function makeToken() {
  return crypto.randomBytes(32).toString('hex');
}

function currentUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return tokens.get(token) || null;
}

function isAdmin(username) {
  return ADMINS.has(username);
}

function moderationStatus(user) {
  if (!user) return { banned: false, muted: false, warnings: 0 };
  return {
    banned: !!user.banned,
    muted: !!user.mutedUntil && user.mutedUntil > Date.now(),
    warnings: user.warnings || 0,
  };
}

// ---- Slider puzzle captcha (self-contained SVG, no external service) ----
const SLIDER_W = 300;   // track width
const SLIDER_H = 150;   // track height
const PIECE = 42;       // puzzle piece size

function svgDataUri(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

// Issue a puzzle: gap at random x, with a background pattern and a cut-out piece.
app.get('/api/slider', (req, res) => {
  const id = crypto.randomBytes(16).toString('hex');
  const gapX = crypto.randomInt(30, SLIDER_W - PIECE - 30);
  const gapY = crypto.randomInt(25, SLIDER_H - PIECE - 25);
  const hue = crypto.randomInt(0, 360);

  const decor = [];
  for (let i = 0; i < 14; i++) {
    const x = crypto.randomInt(0, SLIDER_W);
    const y = crypto.randomInt(0, SLIDER_H);
    const r = crypto.randomInt(6, 22);
    decor.push(`<circle cx="${x}" cy="${y}" r="${r}" fill="hsla(${(hue + i * 23) % 360},70%,60%,0.35)"/>`);
  }
  const pattern = decor.join('');

  // Background with a darker square marking the gap.
  const bgSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SLIDER_W}" height="${SLIDER_H}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="hsl(${hue},45%,88%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},45%,78%)"/>
    </linearGradient></defs>
    <rect width="${SLIDER_W}" height="${SLIDER_H}" fill="url(#g)"/>
    ${pattern}
    <rect x="${gapX}" y="${gapY}" width="${PIECE}" height="${PIECE}" rx="5" fill="rgba(0,0,0,0.42)" stroke="#fff" stroke-width="2"/>
  </svg>`;

  // The draggable piece shows the same pattern region, cut out from the background.
  const pieceSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PIECE}" height="${PIECE}">
    <defs><clipPath id="c"><rect width="${PIECE}" height="${PIECE}" rx="5"/></clipPath></defs>
    <g clip-path="url(#c)" transform="translate(${-gapX},${-gapY})">
      <rect width="${SLIDER_W}" height="${SLIDER_H}" fill="hsl(${hue},45%,83%)"/>
      ${pattern}
    </g>
    <rect x="1" y="1" width="${PIECE - 2}" height="${PIECE - 2}" rx="5" fill="none" stroke="#fff" stroke-width="2"/>
  </svg>`;

  sliders.set(id, { gapX, gapY, expires: Date.now() + 2 * 60 * 1000 });
  res.json({ id, bg: svgDataUri(bgSvg), piece: svgDataUri(pieceSvg), width: SLIDER_W, height: SLIDER_H, pieceSize: PIECE });
});

// Verify slider position: client sends the piece's left/top offset.
app.post('/api/slider/verify', (req, res) => {
  const id = String(req.body?.id || '');
  const x = Number(req.body?.x);
  const y = Number(req.body?.y);
  const ch = sliders.get(id);
  if (!ch) return res.status(400).json({ error: 'puzzle expired or unknown' });
  if (ch.solved) return res.status(400).json({ error: 'puzzle already used' });
  if (Date.now() > ch.expires) return res.status(400).json({ error: 'puzzle expired' });
  if (!Number.isFinite(x) || !Number.isFinite(y)) return res.status(400).json({ error: 'invalid position' });
  if (Math.abs(x - ch.gapX) <= 10 && Math.abs(y - ch.gapY) <= 10) {
    ch.solved = true; // marked; consumed by /api/send-code
    ch.solvedAt = Date.now();
    return res.json({ ok: true, token: id });
  }
  res.status(400).json({ error: 'wrong position' });
});

// Step 1 of registration: slider check + email a 6-digit code.
app.post('/api/send-code', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const sliderToken = String(req.body?.sliderToken || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'invalid email' });
  if (!smtpReady) return res.status(503).json({ error: 'mail not configured on server' });
  const puzzle = sliders.get(sliderToken);
  if (!puzzle || !puzzle.solved || Date.now() - (puzzle.solvedAt || 0) > 60000) {
    return res.status(400).json({ error: 'slider verification required' });
  }
  sliders.delete(sliderToken);

  const existing = codes.get(email);
  if (existing && Date.now() - existing.sent < 60000) {
    return res.status(429).json({ error: 'too soon, wait 60 seconds' });
  }

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  try {
    await mailer.sendMail({
      from: SMTP_FROM || SMTP_USER,
      to: email,
      subject: '聊天室注册验证码',
      text: `你的验证码是 ${code}，5 分钟内有效。`,
    });
  } catch (err) {
    return res.status(502).json({ error: `mail send failed: ${err.message}` });
  }
  codes.set(email, { code, sent: Date.now(), expires: Date.now() + 5 * 60 * 1000 });
  res.json({ ok: true });
});

// Community guidelines (public).
app.get('/api/guidelines', (req, res) => {
  res.json({ guidelines: GUIDELINES });
});

// Step 2: verify code and create account.
app.post('/api/register', (req, res) => {
  const username = String(req.body?.username || '').trim().slice(0, 40);
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const code = String(req.body?.code || '').trim();
  const agreed = req.body?.agreeGuidelines === true;
  if (username.length < 2) return res.status(400).json({ error: 'username too short' });
  if (password.length < 8) return res.status(400).json({ error: 'password at least 8 chars' });
  if (!agreed) return res.status(400).json({ error: 'must agree to community guidelines' });
  if (users.has(username)) return res.status(409).json({ error: 'username taken' });

  const record = codes.get(email);
  if (!record || record.code !== code || Date.now() > record.expires) {
    return res.status(400).json({ error: 'invalid or expired code' });
  }
  codes.delete(email);

  const salt = crypto.randomBytes(16).toString('hex');
  users.set(username, { salt, hash: hashPassword(password, salt), email, warnings: 0, mutedUntil: 0, banned: false, agreedAt: Date.now() });
  const token = makeToken();
  tokens.set(token, username);
  res.json({ token, username, admin: isAdmin(username) });
});

app.post('/api/login', (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const user = users.get(username);
  if (!user) return res.status(401).json({ error: 'invalid credentials' });

  const hash = Buffer.from(hashPassword(password, user.salt), 'hex');
  const stored = Buffer.from(user.hash, 'hex');
  if (hash.length !== stored.length || !crypto.timingSafeEqual(hash, stored)) {
    return res.status(401).json({ error: 'invalid credentials' });
  }
  if (user.banned) return res.status(403).json({ error: 'account banned' });
  const token = makeToken();
  tokens.set(token, username);
  res.json({ token, username, admin: isAdmin(username) });
});

app.get('/api/me', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'not logged in' });
  const user = users.get(username);
  const mod = moderationStatus(user);
  if (mod.banned) return res.status(403).json({ error: 'account banned' });
  res.json({ username, admin: isAdmin(username), ...mod });
});

app.post('/api/logout', (req, res) => {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) tokens.delete(auth.slice(7));
  res.json({ ok: true });
});

// ---- Friends & DM API ----
// Apinator private-channel authorization. Only participants of a DM channel may subscribe.
app.post('/api/realtime/auth', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const socketId = String(req.body?.socket_id || '');
  const channel = String(req.body?.channel_name || '');
  if (!socketId || !channel) return res.status(400).json({ error: 'missing socket_id or channel_name' });

  if (channel.startsWith('private-dm-')) {
    const parts = channel.slice('private-dm-'.length).split('-');
    if (parts.length !== 2 || !parts.includes(username)) {
      return res.status(403).json({ error: 'not a participant' });
    }
    const other = parts.find((p) => p !== username);
    if (!friendSet(username).has(other)) return res.status(403).json({ error: 'not friends' });
  } else if (channel.startsWith('private-')) {
    return res.status(403).json({ error: 'unknown private channel' });
  } else {
    return res.status(400).json({ error: 'public channels need no auth' });
  }
  res.json(apinator.authenticateChannel(socketId, channel));
});

// List friends, incoming requests, and online-ish status.
app.get('/api/friends', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  res.json({
    friends: [...friendSet(username)].sort(),
    requests: [...reqSet(username)].sort(),
  });
});

// Send a friend request by username.
app.post('/api/friends/request', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const target = String(req.body?.username || '').trim();
  if (!target || target === username) return res.status(400).json({ error: 'invalid username' });
  if (!users.has(target)) return res.status(404).json({ error: 'user not found' });
  if (friendSet(username).has(target)) return res.status(400).json({ error: 'already friends' });
  if (reqSet(target).has(username)) return res.status(400).json({ error: 'request already sent' });
  if (reqSet(username).has(target)) { // mutual request -> auto become friends
    friendSet(username).add(target); friendSet(target).add(username);
    reqSet(username).delete(target); reqSet(target).delete(username);
    return res.json({ ok: true, friends: true });
  }
  reqSet(target).add(username);
  res.json({ ok: true, friends: false });
});

// Accept a friend request.
app.post('/api/friends/accept', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const from = String(req.body?.username || '').trim();
  if (!reqSet(username).has(from)) return res.status(400).json({ error: 'no pending request' });
  reqSet(username).delete(from);
  friendSet(username).add(from); friendSet(from).add(username);
  res.json({ ok: true });
});

// Decline a friend request.
app.post('/api/friends/decline', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const from = String(req.body?.username || '').trim();
  reqSet(username).delete(from);
  res.json({ ok: true });
});

// Remove a friend.
app.post('/api/friends/remove', (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const target = String(req.body?.username || '').trim();
  friendSet(username).delete(target);
  friendSet(target).delete(username);
  res.json({ ok: true });
});

// Send a DM: server triggers to the private channel; both parties receive it.
app.post('/api/dm/send', async (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const to = String(req.body?.to || '').trim();
  const text = String(req.body?.text || '').trim().slice(0, 2000);
  if (!friendSet(username).has(to)) return res.status(403).json({ error: 'not friends' });
  if (!text) return res.status(400).json({ error: 'empty message' });
  const user = users.get(username);
  if (user?.banned) return res.status(403).json({ error: 'account banned' });
  if (user?.mutedUntil > Date.now()) return res.status(403).json({ error: 'muted' });

  try {
    await apinator.trigger({
      name: 'dm', channel: dmChannel(username, to),
      data: JSON.stringify({ from: username, to, text, at: Date.now() }),
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message || 'publish failed' });
  }
});

// ---- Moderation (admin only) ----
function requireAdmin(req, res) {
  const username = currentUser(req);
  if (!username) { res.status(401).json({ error: 'login required' }); return null; }
  if (!isAdmin(username)) { res.status(403).json({ error: 'admin only' }); return null; }
  return username;
}

function logAction(admin, action, target, detail) {
  auditLog.push({ at: Date.now(), admin, action, target, detail });
  if (auditLog.length > 200) auditLog.shift();
}

// List all users with their moderation status.
app.get('/api/admin/users', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const list = [...users.entries()].map(([name, u]) => ({
    username: name,
    email: u.email,
    admin: isAdmin(name),
    ...moderationStatus(u),
  }));
  res.json({ users: list });
});

// Warn a user; auto-mute for 1 day after 3 warnings.
app.post('/api/admin/warn', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const target = String(req.body?.username || '').trim();
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  const user = users.get(target);
  if (!user) return res.status(404).json({ error: 'user not found' });
  if (isAdmin(target)) return res.status(400).json({ error: 'cannot moderate admin' });

  user.warnings = (user.warnings || 0) + 1;
  let autoMuted = false;
  if (user.warnings >= 3) {
    user.mutedUntil = Date.now() + 24 * 60 * 60 * 1000;
    autoMuted = true;
  }
  logAction(admin, 'warn', target, reason);
  res.json({ ok: true, warnings: user.warnings, autoMuted });
});

// Mute a user for a given number of minutes (default 10).
app.post('/api/admin/mute', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const target = String(req.body?.username || '').trim();
  const minutes = Math.min(10080, Math.max(1, Number(req.body?.minutes) || 10));
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  const user = users.get(target);
  if (!user) return res.status(404).json({ error: 'user not found' });
  if (isAdmin(target)) return res.status(400).json({ error: 'cannot moderate admin' });

  user.mutedUntil = Date.now() + minutes * 60 * 1000;
  logAction(admin, 'mute', target, `${minutes}min — ${reason}`);
  res.json({ ok: true, mutedUntil: user.mutedUntil });
});

// Unmute a user.
app.post('/api/admin/unmute', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const target = String(req.body?.username || '').trim();
  const user = users.get(target);
  if (!user) return res.status(404).json({ error: 'user not found' });
  user.mutedUntil = 0;
  logAction(admin, 'unmute', target, '');
  res.json({ ok: true });
});

// Ban / unban a user.
app.post('/api/admin/ban', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const target = String(req.body?.username || '').trim();
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  const user = users.get(target);
  if (!user) return res.status(404).json({ error: 'user not found' });
  if (isAdmin(target)) return res.status(400).json({ error: 'cannot moderate admin' });

  user.banned = true;
  for (const [t, name] of tokens) if (name === target) tokens.delete(t); // revoke sessions
  logAction(admin, 'ban', target, reason);
  res.json({ ok: true });
});

app.post('/api/admin/unban', (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const target = String(req.body?.username || '').trim();
  const user = users.get(target);
  if (!user) return res.status(404).json({ error: 'user not found' });
  user.banned = false;
  user.warnings = 0;
  logAction(admin, 'unban', target, '');
  res.json({ ok: true });
});

// Moderation history.
app.get('/api/admin/log', (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json({ log: auditLog.slice().reverse() });
});

// Public config: safe to expose the app key to the browser.
app.get('/api/config', (req, res) => {
  res.json({
    appKey: APINATOR_KEY || '',
    cluster: APINATOR_CLUSTER,
    mail: smtpReady,
  });
});

// Send a chat message: login required; identity comes from the token, not the client.
app.post('/api/send', async (req, res) => {
  const username = currentUser(req);
  if (!username) return res.status(401).json({ error: 'login required' });
  const user = users.get(username);
  const mod = moderationStatus(user);
  if (mod.banned) return res.status(403).json({ error: 'account banned' });
  if (mod.muted) {
    const mins = Math.ceil((user.mutedUntil - Date.now()) / 60000);
    return res.status(403).json({ error: `muted, ${mins} min remaining` });
  }
  const text = String(req.body?.text || '').trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: 'empty message' });

  try {
    await apinator.trigger({
      name: 'message',
      channel: CHANNEL,
      data: JSON.stringify({ user: username, text, at: Date.now(), admin: isAdmin(username) }),
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err.message || 'publish failed' });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Chat running at http://localhost:${PORT}`);
});
