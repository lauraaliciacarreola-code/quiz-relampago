'use strict';
/*
 * Quiz Relámpago: servidor del juego.
 * Sin dependencias: solo Node.js (versión 16 o más nueva).
 *
 *   node server.js
 *
 * El estado de las partidas vive en memoria. El servidor calcula los puntos,
 * mide el tiempo de respuesta y reparte los cambios en vivo con Server-Sent Events.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');

const MAX_GAMES = 100;
const MAX_PLAYERS = 300;
const MAX_QUESTIONS = 50;
const MAX_IMAGES = 50;
const MAX_IMG_BYTES = 6 * 1024 * 1024;
const GAME_TTL_MS = 6 * 60 * 60 * 1000;
const ENDED_TTL_MS = 30 * 60 * 1000;

const games = new Map();      // pin -> game
const imageIndex = new Map(); // id  -> {pin, buf, type}

/* ---------- utilidades ---------- */
function rid(bytes) { return crypto.randomBytes(bytes).toString('hex'); }
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function clip(s, n) {
  return String(s === null || s === undefined ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
}
function cleanName(s) {
  const t = String(s === null || s === undefined ? '' : s)
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠-⁯﻿]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 16);
  return t || 'Jugador';
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function httpErr(status, code) { return Object.assign(new Error(code), { status, code }); }

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { over = true; chunks.length = 0; if (size > limit * 4) req.destroy(); return; }
      if (!over) chunks.push(c);
    });
    req.on('end', () => (over ? reject(httpErr(413, 'too_large')) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}
async function readJson(req, limit) {
  const buf = await readBody(req, limit);
  try {
    const v = JSON.parse(buf.toString('utf8'));
    if (!v || typeof v !== 'object') throw new Error('x');
    return v;
  } catch (e) { throw httpErr(400, 'bad_json'); }
}
function sniffImage(buf) {
  if (buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

/* ---------- cuestionario ---------- */
function validateQuiz(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = clip(raw.title, 60) || 'Quiz';
  if (!Array.isArray(raw.questions) || raw.questions.length < 1 || raw.questions.length > MAX_QUESTIONS) return null;
  const questions = [];
  for (const x of raw.questions) {
    if (!x || typeof x !== 'object' || !Array.isArray(x.o) || x.o.length !== 4) return null;
    const o = x.o.map((v) => clip(v, 60));
    const q = clip(x.q, 140);
    const c = x.c;
    if (!q || !o[0] || !o[1] || !Number.isInteger(c) || c < 0 || c > 3 || !o[c]) return null;
    const t = Number(x.t);
    questions.push({ q, o, c, t: Number.isFinite(t) ? clamp(Math.round(t), 5, 120) : 20, ex: clip(x.ex, 110), img: '' });
  }
  return { title, questions };
}

/* ---------- vistas que se envían a cada cliente ---------- */
function curQ(g) { return g.quiz.questions[g.qi]; }
function pubQ(q) { return { t: q.q, o: q.o, d: q.t, i: q.img || '' }; }
function remMs(g) { return Math.max(0, curQ(g).t * 1000 - (Date.now() - g.qStart)); }
function connected(g) { return Array.from(g.players.values()).filter((p) => p.clients.size > 0); }
function rankPlayers(g) {
  const arr = Array.from(g.players.values());
  arr.sort((a, b) => (b.total - a.total) || a.name.localeCompare(b.name));
  arr.forEach((p, i) => { p.rank = i + 1; });
  g.ranked = arr;
}
function topList(g, k) { return g.ranked.slice(0, k).map((p) => [p.name, p.total, p.rank]); }
function nextImage(g) {
  const nq = g.quiz.questions[g.qi + 1];
  return nq && nq.img ? nq.img : '';
}
function baseView(g) {
  return { ph: g.ph, qi: g.qi, n: g.quiz.questions.length, title: g.quiz.title, pn: g.players.size };
}
function hostView(g) {
  const v = baseView(g);
  v.pin = g.pin;
  const here = Array.from(g.players.values()).filter((p) => p.clients.size > 0 || (g.ph === 'q' && p.answer));
  v.act = here.length;
  if (g.ph === 'lobby') v.players = connected(g).map((p) => p.name).slice(0, MAX_PLAYERS);
  if (g.ph === 'q') {
    v.q = pubQ(curQ(g)); v.remMs = remMs(g);
    v.ac = Array.from(g.players.values()).filter((p) => p.answer).length;
  }
  if (g.ph === 'rev') {
    const q = curQ(g);
    v.q = pubQ(q); v.cor = q.c; v.ex = q.ex; v.dist = g.dist; v.okc = g.okc;
  }
  if (g.ph === 'lb') v.top = topList(g, 5);
  if (g.ph === 'end') v.top = topList(g, 10);
  return v;
}
function playerView(g, p) {
  const v = baseView(g);
  if (g.ph !== 'lobby' && !p.rank) rankPlayers(g);
  if (g.ph === 'q') {
    v.q = pubQ(curQ(g)); v.remMs = remMs(g);
    v.mine = p.answer ? p.answer.c : null;
  }
  if (g.ph !== 'q' && g.ph !== 'end') v.nx = nextImage(g);
  if (g.ph === 'rev') {
    const q = curQ(g);
    v.cor = q.c; v.ca = q.o[q.c]; v.ex = q.ex;
  }
  if (g.ph === 'rev' || g.ph === 'lb' || g.ph === 'end') {
    v.me = { ok: p.ok, last: p.last, total: p.total, rank: p.rank, streak: p.streak };
  }
  if (g.ph === 'lb') v.top = topList(g, 5);
  if (g.ph === 'end') v.top = topList(g, 3);
  return v;
}

/* ---------- envío en vivo (SSE) ---------- */
function sse(res, obj) {
  try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { /* conexión cerrada */ }
}
function pushHost(g) {
  if (!g.hostClients.size) return;
  const v = hostView(g);
  g.hostClients.forEach((res) => sse(res, v));
}
function pushPlayer(g, p) {
  if (!p.clients.size) return;
  const v = playerView(g, p);
  p.clients.forEach((res) => sse(res, v));
}
function pushAll(g) {
  pushHost(g);
  g.players.forEach((p) => pushPlayer(g, p));
}

/* ---------- lógica del juego ---------- */
function allAnswered(g) {
  const here = connected(g);
  return here.length > 0 && here.every((p) => p.answer);
}
function nextQuestion(g) {
  g.qi += 1; g.ph = 'q'; g.qStart = Date.now();
  g.players.forEach((p) => { p.answer = null; });
  clearTimeout(g.timer);
  g.timer = setTimeout(() => reveal(g), curQ(g).t * 1000 + 400);
  pushAll(g);
}
function reveal(g) {
  if (g.ph !== 'q') return;
  clearTimeout(g.timer);
  const q = curQ(g), dur = q.t * 1000;
  g.dist = [0, 0, 0, 0]; g.okc = 0;
  g.players.forEach((p) => {
    const a = p.answer;
    if (a) {
      g.dist[a.c] += 1;
      if (a.c === q.c) {
        p.streak += 1;
        const base = Math.round(1000 * (1 - (a.ms / dur) / 2));
        const bonus = p.streak >= 2 ? Math.min(p.streak - 1, 5) * 50 : 0;
        p.last = base + bonus; p.total += p.last; p.ok = 1; g.okc += 1;
      } else { p.streak = 0; p.last = 0; p.ok = 0; }
    } else { p.streak = 0; p.last = 0; p.ok = -1; }
  });
  g.ph = 'rev'; rankPlayers(g); pushAll(g);
}
function showBoard(g) { g.ph = 'lb'; rankPlayers(g); pushAll(g); }
function endGame(g) { g.ph = 'end'; g.endedAt = Date.now(); rankPlayers(g); pushAll(g); }
function closeGame(g) {
  clearTimeout(g.timer);
  g.hostClients.forEach((res) => { sse(res, { closed: true }); try { res.end(); } catch (e) {} });
  g.players.forEach((p) => p.clients.forEach((res) => { sse(res, { closed: true }); try { res.end(); } catch (e) {} }));
  g.imgs.forEach((id) => imageIndex.delete(id));
  games.delete(g.pin);
}
function purgeIdle() {
  const now = Date.now();
  Array.from(games.values()).forEach((g) => {
    if (now - g.touched > GAME_TTL_MS || (g.endedAt && now - g.endedAt > ENDED_TTL_MS)) closeGame(g);
  });
}
setInterval(purgeIdle, 10 * 60 * 1000).unref();

/* ---------- rutas ---------- */
function getGame(pin) { return games.get(String(pin || '')); }

async function create(req, res) {
  const body = await readJson(req, 300 * 1024);
  const quiz = validateQuiz(body.quiz);
  if (!quiz) return send(res, 400, { error: 'bad_quiz' });
  purgeIdle();
  if (games.size >= MAX_GAMES) return send(res, 503, { error: 'busy' });
  let pin;
  do { pin = String(crypto.randomInt(100000, 1000000)); } while (games.has(pin));
  const g = {
    pin, token: rid(16), quiz, ph: 'lobby', qi: -1, qStart: 0, timer: null,
    dist: [0, 0, 0, 0], okc: 0, ranked: [], players: new Map(), hostClients: new Set(),
    imgs: new Set(), touched: Date.now(), endedAt: 0
  };
  games.set(pin, g);
  send(res, 200, { pin, token: g.token });
}

async function join(req, res) {
  const b = await readJson(req, 4096);
  const g = getGame(b.pin);
  if (!g) return send(res, 404, { error: 'no_game' });
  if (g.players.size >= MAX_PLAYERS) return send(res, 409, { error: 'full' });
  const taken = new Set(Array.from(g.players.values()).map((p) => p.name));
  const base = cleanName(b.name);
  let name = base, k = 2;
  while (taken.has(name)) name = base.slice(0, 13) + ' ' + (k++);
  const p = {
    pid: rid(6), token: rid(12), name, total: 0, streak: 0, last: 0, ok: -1, rank: 0,
    answer: null, clients: new Set()
  };
  g.players.set(p.pid, p);
  g.touched = Date.now();
  send(res, 200, { pid: p.pid, token: p.token, name });
}

function events(req, res, url) {
  const g = getGame(url.searchParams.get('pin'));
  if (!g) return send(res, 404, { error: 'no_game' });
  const hostTok = url.searchParams.get('host');
  let player = null;
  if (hostTok) {
    if (!safeEq(hostTok, g.token)) return send(res, 403, { error: 'forbidden' });
  } else {
    player = g.players.get(url.searchParams.get('pid') || '');
    if (!player || !safeEq(url.searchParams.get('token') || '', player.token)) return send(res, 403, { error: 'forbidden' });
  }
  req.socket.setTimeout(0);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff'
  });
  res.write('retry: 2000\n\n');
  g.touched = Date.now();
  if (player) player.clients.add(res); else g.hostClients.add(res);
  sse(res, player ? playerView(g, player) : hostView(g));
  if (player) pushHost(g);
  const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 20000);
  req.on('close', () => {
    clearInterval(beat);
    if (player) {
      player.clients.delete(res);
      if (g.ph === 'q' && allAnswered(g)) reveal(g); else pushHost(g);
    } else g.hostClients.delete(res);
  });
}

async function answer(req, res) {
  const b = await readJson(req, 2048);
  const g = getGame(b.pin);
  if (!g) return send(res, 404, { error: 'no_game' });
  const p = g.players.get(String(b.pid || ''));
  if (!p || !safeEq(String(b.token || ''), p.token)) return send(res, 403, { error: 'forbidden' });
  if (g.ph !== 'q' || b.qi !== g.qi) return send(res, 409, { error: 'closed' });
  const q = curQ(g), c = b.c;
  if (!Number.isInteger(c) || c < 0 || c > 3 || !q.o[c]) return send(res, 400, { error: 'bad_choice' });
  if (!p.answer) {
    p.answer = { c, ms: clamp(Date.now() - g.qStart, 0, q.t * 1000) };
    g.touched = Date.now();
  }
  send(res, 200, { ok: true });
  if (allAnswered(g)) reveal(g); else pushHost(g);
}

async function hostAction(req, res) {
  const b = await readJson(req, 2048);
  const g = getGame(b.pin);
  if (!g) return send(res, 404, { error: 'no_game' });
  if (!safeEq(String(b.token || ''), g.token)) return send(res, 403, { error: 'forbidden' });
  g.touched = Date.now();
  switch (b.action) {
    case 'start': if (g.ph === 'lobby' && connected(g).length > 0) nextQuestion(g); break;
    case 'reveal': if (g.ph === 'q') reveal(g); break;
    case 'board': if (g.ph === 'rev') showBoard(g); break;
    case 'next':
      if (g.ph === 'lb') { if (g.qi + 1 >= g.quiz.questions.length) endGame(g); else nextQuestion(g); }
      break;
    case 'close': closeGame(g); break;
    default: return send(res, 400, { error: 'bad_action' });
  }
  send(res, 200, { ok: true });
}

async function upload(req, res, url) {
  const g = getGame(url.searchParams.get('pin'));
  if (!g) return send(res, 404, { error: 'no_game' });
  if (!safeEq(url.searchParams.get('token') || '', g.token)) return send(res, 403, { error: 'forbidden' });
  const qi = Number(url.searchParams.get('q'));
  const q = url.searchParams.has('q') ? g.quiz.questions[qi] : null;
  if (!Number.isInteger(qi) || !q) return send(res, 400, { error: 'bad_question' });
  if (g.imgs.size >= MAX_IMAGES && !q.img) return send(res, 409, { error: 'too_many_images' });
  const buf = await readBody(req, MAX_IMG_BYTES);
  const type = sniffImage(buf);
  if (!type) return send(res, 415, { error: 'unsupported_type' });
  if (q.img) { imageIndex.delete(q.img); g.imgs.delete(q.img); }
  const id = rid(12);
  imageIndex.set(id, { pin: g.pin, buf, type });
  g.imgs.add(id);
  q.img = id;
  g.touched = Date.now();
  send(res, 200, { id });
}

function serveImage(res, id) {
  const m = imageIndex.get(id);
  if (!m) return send(res, 404, { error: 'not_found' });
  res.writeHead(200, {
    'Content-Type': m.type,
    'Content-Length': m.buf.length,
    'Cache-Control': 'public, max-age=86400, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox"
  });
  res.end(m.buf);
}

function serveIndex(res) {
  fs.readFile(INDEX_FILE, (err, data) => {
    if (err) return send(res, 500, { error: 'no_index' });
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; " +
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
        "img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html') return serveIndex(res);
      if (p === '/healthz') return send(res, 200, { ok: true, games: games.size });
      if (p.startsWith('/img/')) return serveImage(res, p.slice(5));
      if (p === '/api/events') return events(req, res, url);
    } else if (req.method === 'POST') {
      if (p === '/api/create') return await create(req, res);
      if (p === '/api/join') return await join(req, res);
      if (p === '/api/answer') return await answer(req, res);
      if (p === '/api/host') return await hostAction(req, res);
      if (p === '/api/image') return await upload(req, res, url);
    }
    send(res, 404, { error: 'not_found' });
  } catch (e) {
    if (!res.headersSent) send(res, (e && e.status) || 500, { error: (e && e.code) || 'server_error' });
    else try { res.end(); } catch (e2) {}
  }
});

server.listen(PORT, HOST, () => {
  console.log('Quiz Relámpago listo en el puerto ' + PORT);
  console.log('  En esta computadora:  http://localhost:' + PORT);
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((name) => (nets[name] || []).forEach((n) => {
    if (n.family === 'IPv4' && !n.internal) console.log('  En tu red local:      http://' + n.address + ':' + PORT);
  }));
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });

module.exports = { server };
