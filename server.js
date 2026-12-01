'use strict';

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const TEXTS = require('./texts');
const { identify, AuthError, AUTH_DISABLED } = require('./lib/auth');
const { createStore } = require('./lib/store');
const { testsStore } = require('./lib/tests-store');
const { parseTestFile, buildWorkbook, templateBuffer } = require('./lib/test-files');
const { pickNextText } = require('./text-picker');
const { VALID_TOKEN, cancelDisconnect, markDisconnected, resumePlayer } = require('./room-session');

// ---------- Настройки ----------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const RECORDS_FILE = path.join(DATA_DIR, 'records.json');

const MAX_PLAYERS = 8;          // тараканов в одном заезде
const COUNTDOWN_MS = 3000;      // 3-2-1
const AUTOSTART_MS = 15000;     // общий (быстрый) заезд стартует сам, когда собралось 2+ игроков
const FULL_ROOM_START_MS = 4000;// ...или почти сразу, если комната заполнена
const RESULTS_MS = 12000;       // сколько показываем результаты
const TICK_MS = 100;            // шаг игрового цикла
const MAX_CPS = 25;             // быстрее 25 знаков/сек (1500 зн/мин) - явный чит
const NICK_MAX = 24;   // ник — ФИО из платформы: «Иванов И.И.»
const ROOM_NAME_MAX = 22;

const COLORS = ['#d64532', '#2f6fde', '#e3a512', '#2f9e63', '#8d4bc4', '#e2702c', '#14a0a0', '#d6457a'];

// Уровни ботов: cps - знаков в секунду, acc - точность, label - подпись.
const BOT_LEVELS = {
  easy: { cps: 2.2, acc: 0.95, label: 'Лёгкий' },        // ~130 зн/мин
  medium: { cps: 4.0, acc: 0.97, label: 'Средний' },     // ~240 зн/мин
  hard: { cps: 6.0, acc: 0.985, label: 'Сложный' },      // ~360 зн/мин
  insane: { cps: 9.0, acc: 0.995, label: 'Терминатор' }, // ~540 зн/мин
};
const BOT_NAMES = ['Шустрик', 'Тапкобой', 'Усатый', 'Прусак', 'Рыжик', 'Дусти', 'Форсаж', 'Крошка', 'Турбо', 'Жужик'];

// ---------- Пользователи и результаты (Postgres при DATABASE_URL, иначе файл) ----------
const store = createStore({ databaseUrl: process.env.DATABASE_URL, dataDir: DATA_DIR });
// Тестированию нужна база (история результатов, должности); без неё раздел отвечает «нет базы»
const tests = store.pool ? testsStore(store.pool) : null;
let recordsCache = [];
const refreshRecords = async () => { recordsCache = await store.records(10); return recordsCache; };
const topRecords = () => recordsCache;

// ---------- HTTP ----------
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.send('ok'));
app.get('/api/records', (req, res) => res.json(topRecords()));

// Пользователь платформы по токену (заголовок Authorization: Bearer …)
const authed = (fn, { admin = false } = {}) => async (req, res) => {
  try {
    const user = await store.user(await identify(req.get('authorization')));
    if (admin && !user.isAdmin) return res.status(403).json({ error: 'Это раздел администратора «Развития».' });
    res.json(await fn(user, req));
  } catch (e) {
    if (e instanceof AuthError) return res.status(401).json({ error: e.message });
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера. Попробуй ещё раз.' });
  }
};
app.get('/api/me', authed(async (user) => ({ ...user, position: tests ? await tests.positionOf(user.id) : null, storage: store.kind, devAuth: AUTH_DISABLED })));
app.get('/api/races/mine', authed((user) => store.myResults(user.id)));

// ---------- Админка ----------
const bad = (message) => Object.assign(new Error(message), { status: 400 });
const intId = (v) => { const n = Number(v); if (!Number.isInteger(n) || n <= 0) throw bad('Неверный номер.'); return n; };
app.get('/api/admin/users', authed(() => store.adminUsers(), { admin: true }));
app.post('/api/admin/users/:id', express.json({ limit: '20kb' }), authed(async (user, req) => {
  const id = intId(req.params.id);
  const b = req.body || {};
  const coinsDelta = b.coinsDelta === undefined ? 0 : Math.trunc(Number(b.coinsDelta));
  if (!Number.isFinite(coinsDelta) || Math.abs(coinsDelta) > 100000) throw bad('Монеток — целое число до 100 000.');
  const reason = String(b.reason || '').trim().slice(0, 200);
  if (coinsDelta && !reason) throw bad('Укажи, за что начисляешь или списываешь монетки.');
  if (b.isAdmin !== undefined && typeof b.isAdmin !== 'boolean') throw bad('Неверный признак администратора.');
  if (b.isAdmin === false && id === user.id) throw bad('Снять права администратора с себя нельзя.');
  if (b.positionId !== undefined) await needTests().setUserPosition(id, b.positionId === null ? null : intId(b.positionId));
  if (coinsDelta || b.isAdmin !== undefined) await store.adminUpdateUser(id, { coinsDelta, reason, isAdmin: b.isAdmin }, user.id);
  return { ok: true };
}, { admin: true }));
app.get('/api/admin/coins', authed(() => store.adminCoinLog(), { admin: true }));
app.get('/api/admin/races', authed(() => store.adminRaces(), { admin: true }));
app.delete('/api/admin/races/:id', authed(async (_user, req) => {
  await store.adminDeleteRace(intId(req.params.id));
  io.emit('records', await refreshRecords());
  return { ok: true };
}, { admin: true }));

// ---------- Тестирование ----------
const needTests = () => { if (!tests) throw Object.assign(new Error('Тестирование работает только с базой данных.'), { status: 503 }); return tests; };
const json = express.json({ limit: '200kb' });
app.get('/api/tests', authed((user) => needTests().list(user.id)));
app.get('/api/tests/dashboard', authed((user) => needTests().dashboard(user.id)));
app.get('/api/tests/mine', authed((user) => needTests().mine(user.id)));
app.post('/api/tests/:id/start', authed((user, req) => needTests().start(user.id, intId(req.params.id))));
app.post('/api/attempts/:id/answers', json, authed((user, req) => needTests().saveAnswers(user.id, intId(req.params.id), (req.body || {}).answers)));
app.post('/api/attempts/:id/finish', json, authed((user, req) => needTests().finish(user.id, intId(req.params.id), (req.body || {}).answers)));
app.get('/api/attempts/:id', authed((user, req) => needTests().attempt(intId(req.params.id), user.id, user.isAdmin)));

// Поля теста из формы админки
function testMeta(b) {
  const title = String(b.title || '').trim().slice(0, 200);
  if (!title) throw bad('Укажи название теста.');
  const opt = (v, min, max, label) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw bad(`${label}: целое число от ${min} до ${max}.`);
    return n;
  };
  const positionIds = b.positionIds === undefined ? undefined : (Array.isArray(b.positionIds) ? b.positionIds : []).map(intId);
  return {
    title, description: String(b.description || '').trim().slice(0, 2000),
    timeLimitMin: opt(b.timeLimitMin, 1, 600, 'Время на тест, мин'), passPercent: opt(b.passPercent, 1, 100, 'Проходной балл') ?? 70,
    questionCount: opt(b.questionCount, 1, 500, 'Вопросов в попытке'), showAnswers: b.showAnswers !== false, published: b.published === true, positionIds,
  };
}
app.get('/api/admin/positions', authed(() => needTests().positions(), { admin: true }));
app.post('/api/admin/positions', json, authed(async (_u, req) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 80);
  if (!name) throw bad('Укажи название должности.');
  await needTests().savePosition(req.body.id ? intId(req.body.id) : null, name);
  return { ok: true };
}, { admin: true }));
app.delete('/api/admin/positions/:id', authed(async (_u, req) => { await needTests().deletePosition(intId(req.params.id)); return { ok: true }; }, { admin: true }));
app.get('/api/admin/tests', authed(() => needTests().adminTests(), { admin: true }));
app.get('/api/admin/tests/:id', authed((_u, req) => needTests().adminTest(intId(req.params.id)), { admin: true }));
app.post('/api/admin/tests', express.json({ limit: '3mb' }), authed((user, req) => needTests().saveTest(null, testMeta(req.body || {}), (req.body || {}).questions || [], user.id), { admin: true }));
app.put('/api/admin/tests/:id', express.json({ limit: '3mb' }), authed((user, req) => needTests().saveTest(intId(req.params.id), testMeta(req.body || {}), (req.body || {}).questions, user.id), { admin: true }));
app.delete('/api/admin/tests/:id', authed(async (_u, req) => { await needTests().deleteTest(intId(req.params.id)); return { ok: true }; }, { admin: true }));
// Загрузка теста файлом (base64): новый черновик или замена вопросов существующего теста
app.post('/api/admin/tests/import', express.json({ limit: '20mb' }), authed(async (user, req) => {
  const b = req.body || {};
  const buffer = Buffer.from(String(b.data || ''), 'base64');
  if (!buffer.length) throw bad('Файл пустой.');
  const parsed = await parseTestFile(String(b.fileName || ''), buffer);
  const t = needTests();
  if (b.testId) {
    const id = intId(b.testId);
    const cur = await t.adminTest(id);
    await t.saveTest(id, { ...cur, published: false }, parsed.questions, user.id);
    return { id, count: parsed.questions.length, warnings: parsed.warnings, replaced: true };
  }
  const name = String(b.fileName || '').replace(/\.(xlsx|docx)$/i, '');
  const meta = testMeta({ ...parsed, title: parsed.title || name || 'Новый тест', published: false });
  const { id } = await t.saveTest(null, meta, parsed.questions, user.id);
  return { id, count: parsed.questions.length, warnings: parsed.warnings };
}, { admin: true }));
app.get('/api/admin/results', authed((_u, req) => needTests().results({ testId: req.query.test ? intId(req.query.test) : null, userId: req.query.user ? intId(req.query.user) : null }), { admin: true }));
app.delete('/api/admin/results/:id', authed(async (_u, req) => { await needTests().deleteAttempt(intId(req.params.id)); return { ok: true }; }, { admin: true }));
app.post('/api/admin/results/clear', json, authed((_u, req) => {
  const b = req.body || {};
  if (!b.testId && !b.userId && b.all !== true) throw bad('Укажи, что чистить: тест, сотрудника или всю историю.');
  return needTests().clearAttempts({ testId: b.testId ? intId(b.testId) : null, userId: b.userId ? intId(b.userId) : null });
}, { admin: true }));

// Excel: шаблон и выгрузка теста (файл, а не JSON — свой обработчик)
const sendXlsx = (fn) => async (req, res) => {
  try {
    const user = await store.user(await identify(req.get('authorization')));
    if (!user.isAdmin) return res.status(403).json({ error: 'Это раздел администратора «Развития».' });
    const { name, buffer } = await fn(req);
    res.set({ 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, 'Cache-Control': 'no-store' });
    res.send(Buffer.from(buffer));
  } catch (e) {
    if (e instanceof AuthError) return res.status(401).json({ error: e.message });
    if (e.status) return res.status(e.status).json({ error: e.message });
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера. Попробуй ещё раз.' });
  }
};
app.get('/api/admin/tests-template', sendXlsx(async () => ({ name: 'Шаблон теста.xlsx', buffer: await templateBuffer() })));
app.get('/api/admin/tests/:id/export', sendXlsx(async (req) => {
  const t = await needTests().adminTest(intId(req.params.id));
  return { name: `${t.title.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80)}.xlsx`, buffer: await buildWorkbook(t) };
}));

const server = http.createServer(app);
const io = new Server(server, {
  // На занятых устройствах даем немного больше времени на ответ PING.
  pingInterval: 25000,
  pingTimeout: 30000,
});
io.engine.on('connection_error', (err) => {
  console.warn('[engine.io] Ошибка соединения:', err.code, err.message);
});

// Сокет пускаем только с проверенным пользователем платформы: ник берётся из ФИО
io.use(async (socket, next) => {
  try {
    socket.data.user = await store.user(await identify(socket.handshake.auth && socket.handshake.auth.token));
    next();
  } catch (e) {
    next(new Error(e instanceof AuthError ? e.message : 'Сервер не смог проверить вход. Обнови страницу.'));
  }
});

// ---------- Комнаты ----------
const rooms = new Map();
let quickSeq = 0;
let lobbyDirty = true; // нужно разослать свежий список открытых комнат

function genCode() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 4 }, () => abc[Math.floor(Math.random() * abc.length)]).join('');
  } while (rooms.has(code));
  return code;
}

// auto - быстрый общий заезд (автостарт по таймеру); isPrivate - скрыт из списка (только по коду)
function createRoom(code, opts = {}) {
  const isPrivate = Boolean(opts.isPrivate);
  const auto = Boolean(opts.auto);
  const name = opts.name || (auto ? `Общий заезд ${++quickSeq}` : isPrivate ? `Комната ${code}` : `Комната ${code}`);
  const room = {
    code,
    name,
    auto,
    isPrivate,
    state: 'waiting', // waiting -> countdown -> racing -> finished -> waiting
    players: new Map(),
    hostId: null,
    text: '',
    textIndex: -1,
    textQueue: [],
    startAt: 0,
    endAt: 0,
    autoStartAt: 0,
    resetAt: 0,
    finishCount: 0,
    botSeq: 0,
    dirty: true,
  };
  rooms.set(code, room);
  lobbyDirty = true;
  return room;
}

function findPublicRoom() {
  for (const room of rooms.values()) {
    if (room.auto && !room.isPrivate && room.state === 'waiting' && room.players.size < MAX_PLAYERS) return room;
  }
  return createRoom(genCode(), { auto: true });
}

function pickText(room) {
  return pickNextText(room, TEXTS);
}

function cleanNick(raw) {
  return String(raw || '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NICK_MAX);
}

function cleanRoomName(raw) {
  return String(raw || '')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ROOM_NAME_MAX);
}

function uniqueNick(room, nick) {
  const taken = new Set([...room.players.values()].map((p) => p.nick.toLowerCase()));
  if (!taken.has(nick.toLowerCase())) return nick;
  for (let i = 2; ; i++) {
    const candidate = `${nick.slice(0, NICK_MAX - 3)} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

function freeColor(room) {
  const used = new Set([...room.players.values()].map((p) => p.color));
  return COLORS.find((c) => !used.has(c)) || COLORS[room.players.size % COLORS.length];
}

function botName(room) {
  const taken = new Set([...room.players.values()].map((p) => p.nick.toLowerCase()));
  const free = BOT_NAMES.filter((n) => !taken.has(('бот ' + n).toLowerCase()));
  const pool = free.length ? free : BOT_NAMES;
  return 'Бот ' + pool[Math.floor(Math.random() * pool.length)];
}

const racers = (room) => [...room.players.values()].filter((p) => !p.spectator);
const humans = (room) => [...room.players.values()].filter((p) => !p.bot);

function resetPlayer(p) {
  Object.assign(p, { progress: 0, errors: 0, finishedAt: 0, place: 0, cpm: 0, acc: 100, time: 0, dnf: false, exact: 0 });
}

function updateAutoStart(room) {
  if (room.state !== 'waiting' || !room.auto) {
    room.autoStartAt = 0;
    return;
  }
  const now = Date.now();
  if (room.players.size < 2) room.autoStartAt = 0;
  else if (!room.autoStartAt) room.autoStartAt = now + AUTOSTART_MS;
  if (room.players.size >= MAX_PLAYERS) room.autoStartAt = Math.min(room.autoStartAt || Infinity, now + FULL_ROOM_START_MS);
  room.dirty = true;
}

function startCountdown(room) {
  if (room.state !== 'waiting' || room.players.size === 0) return;
  room.state = 'countdown';
  room.text = pickText(room);
  room.startAt = Date.now() + COUNTDOWN_MS;
  // лимит времени: щедрые 0.8 с на знак, но не меньше минуты
  room.endAt = room.startAt + Math.max(60000, room.text.length * 800);
  room.autoStartAt = 0;
  room.finishCount = 0;
  for (const p of room.players.values()) {
    p.spectator = false;
    resetPlayer(p);
  }
  room.dirty = true;
  lobbyDirty = true;
}

function finishRace(room) {
  const now = Date.now();
  room.state = 'finished';
  room.resetAt = now + RESULTS_MS;
  const minutes = Math.max(1 / 60, (Math.min(now, room.endAt) - room.startAt) / 60000);
  const unfinished = racers(room)
    .filter((p) => !p.finishedAt)
    .sort((a, b) => b.progress - a.progress);
  for (const p of unfinished) {
    p.dnf = true;
    p.place = ++room.finishCount;
    p.cpm = Math.round(p.progress / minutes);
    p.acc = p.progress ? Math.round((1000 * p.progress) / (p.progress + p.errors)) / 10 : 0;
  }
  room.dirty = true;
  lobbyDirty = true;
}

function resetRoom(room) {
  room.state = 'waiting';
  room.text = '';
  room.startAt = 0;
  room.endAt = 0;
  room.resetAt = 0;
  for (const p of room.players.values()) {
    p.spectator = false;
    p.ready = Boolean(p.bot); // боты всегда готовы, людям жать заново
    resetPlayer(p);
  }
  updateAutoStart(room);
  room.dirty = true;
  lobbyDirty = true;
}

// Боты бегут сами: подкручиваем прогресс исходя из их скорости и лёгкого колебания.
function advanceBots(room, now) {
  if (room.state !== 'racing') return;
  const dt = TICK_MS / 1000;
  for (const p of room.players.values()) {
    if (!p.bot || p.spectator || p.finishedAt) continue;
    const wob = 0.75 + 0.5 * Math.abs(Math.sin(now / 600 + p.wobblePhase));
    p.exact += p.cps * dt * wob;
    const pos = Math.min(room.text.length, Math.floor(p.exact));
    if (pos > p.progress) {
      p.progress = pos;
      room.dirty = true;
    }
    if (p.progress >= room.text.length && !p.finishedAt) {
      p.finishedAt = now;
      p.place = ++room.finishCount;
      p.time = now - room.startAt;
      p.cpm = Math.round(p.progress / (p.time / 60000));
      p.errors = Math.round((p.progress * (1 - p.accTarget)) / p.accTarget);
      p.acc = Math.round((1000 * p.progress) / (p.progress + p.errors)) / 10;
      room.dirty = true;
    }
  }
}

function roomState(room) {
  return {
    code: room.code,
    name: room.name,
    auto: room.auto,
    isPrivate: room.isPrivate,
    state: room.state,
    hostId: room.hostId,
    text: room.state === 'waiting' ? '' : room.text,
    startAt: room.startAt,
    endAt: room.endAt,
    autoStartAt: room.autoStartAt,
    resetAt: room.resetAt,
    maxPlayers: MAX_PLAYERS,
    serverNow: Date.now(),
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      connected: p.connected !== false,
      nick: p.nick,
      color: p.color,
      bot: Boolean(p.bot),
      level: p.bot ? p.level : undefined,
      ready: Boolean(p.ready),
      progress: p.progress,
      errors: p.errors,
      finished: Boolean(p.finishedAt),
      dnf: p.dnf,
      place: p.place,
      cpm: p.cpm,
      acc: p.acc,
      time: p.time,
      spectator: p.spectator,
    })),
  };
}

function publicRooms() {
  return [...rooms.values()]
    .filter((r) => !r.isPrivate)
    .map((r) => ({ code: r.code, name: r.name, count: r.players.size, max: MAX_PLAYERS, state: r.state }))
    .sort((a, b) => (a.state === 'waiting' ? 0 : 1) - (b.state === 'waiting' ? 0 : 1) || b.count - a.count);
}

function leaveRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  socket.data.roomCode = null;
  socket.leave(code);
  const room = rooms.get(code);
  if (!room) return;
  const leaving = room.players.get(socket.id);
  if (leaving) cancelDisconnect(leaving);
  room.players.delete(socket.id);
  // если людей не осталось - комнату (вместе с ботами) закрываем
  if (humans(room).length === 0) {
    rooms.delete(code);
    lobbyDirty = true;
    return;
  }
  if (room.hostId === socket.id) room.hostId = humans(room)[0].id;
  updateAutoStart(room);
  room.dirty = true;
  lobbyDirty = true;
}

// ---------- Сокеты ----------
io.on('connection', (socket) => {
  console.info('[socket.io] подключение', socket.id, 'транспорт', socket.conn.transport.name);
  socket.conn.on('upgrade', (transport) => {
    console.info('[socket.io] переключение транспорта', socket.id, transport.name);
  });
  socket.emit('records', topRecords());
  socket.emit('rooms', publicRooms());

  socket.on('rooms', () => socket.emit('rooms', publicRooms()));

  socket.on('join', (data, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    data = data || {};
    leaveRoom(socket);

    const nick = cleanNick(socket.data.user.nick) || 'Таракан';
    const sessionToken = VALID_TOKEN.test(data.sessionToken || '') ? data.sessionToken : null;

    let room;
    if (data.mode === 'create') {
      const name = cleanRoomName(data.name) || `Комната ${nick}`;
      room = createRoom(genCode(), { isPrivate: false, auto: false, name });
    } else if (data.mode === 'resume') {
      // Не создаем пустую комнату при восстановлении: старый сервер мог перезапуститься.
      const code = String(data.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      room = rooms.get(code);
      if (!room) return reply({ error: 'Прежняя комната больше не существует. Создай новый заезд.' });
    } else if (data.mode === 'code') {
      const code = String(data.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length < 3 || code.length > 8) {
        return reply({ error: 'Код комнаты: от 3 до 8 латинских букв или цифр.' });
      }
      room = rooms.get(code) || createRoom(code, { isPrivate: true, auto: false });
    } else {
      room = findPublicRoom();
    }

    // После временного обрыва возвращаем прежнего игрока, а не добавляем зрителя.
    const restored = data.mode === 'resume' ? resumePlayer(room, socket.id, sessionToken) : null;
    if (restored) {
      const oldSocket = io.sockets.sockets.get(restored.previousId);
      if (oldSocket && oldSocket !== socket) {
        oldSocket.data.roomCode = null;
        oldSocket.leave(room.code);
        oldSocket.disconnect(true);
      }
      socket.data.roomCode = room.code;
      socket.join(room.code);
      room.dirty = true;
      lobbyDirty = true;
      reply({
        ok: true, resumed: true, you: socket.id, code: room.code, name: room.name,
        nick: restored.player.nick, isPrivate: room.isPrivate, auto: room.auto,
      });
      socket.emit('state', roomState(room));
      console.info('[socket.io] игрок восстановлен', room.code, socket.id);
      return;
    }
    if (data.mode === 'resume') {
      return reply({ error: 'Место в комнате уже недоступно. Зайди в новый заезд.' });
    }
    if (room.players.size >= MAX_PLAYERS) {
      return reply({ error: `В этой комнате уже ${MAX_PLAYERS} тараканов. Создайте свою или зайдите в общий заезд.` });
    }

    const player = {
      id: socket.id,
      userId: socket.data.user.id,
      nick: uniqueNick(room, nick),
      color: freeColor(room),
      bot: false,
      ready: false,
      connected: true,
      sessionToken,
      spectator: room.state !== 'waiting', // пришёл посреди заезда - бежит в следующем
    };
    resetPlayer(player);
    room.players.set(socket.id, player);
    if (!room.hostId) room.hostId = socket.id;

    socket.data.roomCode = room.code;
    socket.join(room.code);
    updateAutoStart(room);
    room.dirty = true;
    lobbyDirty = true;

    reply({ ok: true, you: socket.id, code: room.code, name: room.name, nick: player.nick, isPrivate: room.isPrivate, auto: room.auto });
    socket.emit('state', roomState(room));
  });

  socket.on('ready', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.state !== 'waiting') return;
    const p = room.players.get(socket.id);
    if (!p) return;
    p.ready = data && data.ready !== undefined ? Boolean(data.ready) : !p.ready;
    room.dirty = true;
  });

  socket.on('start', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    startCountdown(room);
  });

  socket.on('giveup', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.state !== 'racing') return;
    const p = room.players.get(socket.id);
    if (!p || p.spectator || p.finishedAt) return;
    const now = Date.now();
    p.dnf = true;
    p.finishedAt = now;
    p.place = ++room.finishCount;
    const minutes = Math.max(1 / 60, (now - room.startAt) / 60000);
    p.cpm = Math.round(p.progress / minutes);
    p.acc = p.progress ? Math.round((1000 * p.progress) / (p.progress + p.errors)) / 10 : 0;
    room.dirty = true;
  });

  socket.on('kick', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    const id = data && data.id;
    if (!id || id === socket.id) return;
    const p = room.players.get(id);
    if (!p) return;
    if (p.bot) {
      room.players.delete(id);
      updateAutoStart(room);
      room.dirty = true;
      lobbyDirty = true;
    } else {
      const s = io.sockets.sockets.get(id);
      if (s) {
        s.emit('kicked');
        leaveRoom(s);
      } else {
        room.players.delete(id);
        if (humans(room).length === 0) rooms.delete(room.code);
        else room.dirty = true;
        lobbyDirty = true;
      }
    }
  });

  socket.on('addBot', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.state !== 'waiting') return;
    if (room.players.size >= MAX_PLAYERS) return;
    const level = data && BOT_LEVELS[data.level] ? data.level : 'medium';
    const cfg = BOT_LEVELS[level];
    const id = 'bot:' + room.code + ':' + (++room.botSeq);
    const bot = {
      id,
      nick: uniqueNick(room, botName(room)),
      color: freeColor(room),
      bot: true,
      level,
      cps: cfg.cps,
      accTarget: cfg.acc,
      wobblePhase: Math.random() * 6,
      ready: true,
      spectator: false,
    };
    resetPlayer(bot);
    room.players.set(id, bot);
    updateAutoStart(room);
    room.dirty = true;
    lobbyDirty = true;
  });

  socket.on('removeBot', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id) return;
    const id = data && data.id;
    const p = id && room.players.get(id);
    if (p && p.bot) {
      room.players.delete(id);
      updateAutoStart(room);
      room.dirty = true;
      lobbyDirty = true;
    }
  });

  socket.on('progress', (data) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || !data) return;
    const now = Date.now();
    // игровой цикл мог ещё не переключить состояние - стартуем по времени
    if (room.state === 'countdown' && now >= room.startAt) {
      room.state = 'racing';
      room.dirty = true;
    }
    if (room.state !== 'racing') return;
    // Поздний накопленный пакет не должен засчитать символы в следующем заезде.
    if (data.startAt != null && Number(data.startAt) !== room.startAt) return;

    const p = room.players.get(socket.id);
    if (!p || p.spectator || p.finishedAt) return;

    const pos = Math.floor(Number(data.pos));
    const errors = Math.max(0, Math.min(10000, Math.floor(Number(data.errors)) || 0));
    p.errors = Math.max(p.errors, errors);

    if (!Number.isFinite(pos) || pos <= p.progress || pos > room.text.length) return;
    const elapsedSec = (now - room.startAt) / 1000;
    if (pos > elapsedSec * MAX_CPS + 5) return; // слишком быстро для человека

    p.progress = pos;
    if (pos === room.text.length) {
      p.finishedAt = now;
      p.place = ++room.finishCount;
      p.time = now - room.startAt;
      p.cpm = Math.round(pos / (p.time / 60000));
      p.acc = Math.round((1000 * pos) / (pos + p.errors)) / 10;
      store.saveResult({ userId: p.userId, nick: p.nick, cpm: p.cpm, acc: p.acc, timeMs: p.time, chars: pos, place: p.place, racers: racers(room).length, room: room.auto ? null : room.code })
        .then(refreshRecords).then((list) => io.emit('records', list))
        .catch((e) => console.error('Не удалось сохранить результат:', e.message));
    }
    room.dirty = true;
  });

  socket.on('leave', () => {
    leaveRoom(socket);
    socket.emit('rooms', publicRooms());
  });
  socket.on('disconnect', (reason) => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    console.warn('[socket.io] отключение', socket.id, 'комната', code || '-', 'причина', reason);
    if (!room) return;
    if (reason === 'client namespace disconnect' || reason === 'server namespace disconnect') {
      leaveRoom(socket);
      return;
    }
    if (markDisconnected(room, socket.id, () => leaveRoom(socket))) {
      room.dirty = true;
      lobbyDirty = true;
    }
  });
});

// ---------- Игровой цикл ----------
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    if (room.state === 'waiting' && room.autoStartAt && now >= room.autoStartAt) {
      startCountdown(room);
    } else if (room.state === 'countdown' && now >= room.startAt) {
      room.state = 'racing';
      room.dirty = true;
      lobbyDirty = true;
    } else if (room.state === 'racing') {
      advanceBots(room, now);
      const rs = racers(room);
      if (rs.length === 0 || rs.every((p) => p.finishedAt) || now >= room.endAt) finishRace(room);
    } else if (room.state === 'finished' && now >= room.resetAt) {
      resetRoom(room);
    }

    if (room.dirty) {
      room.dirty = false;
      io.to(room.code).emit('state', roomState(room));
    }
  }

  if (lobbyDirty) {
    lobbyDirty = false;
    io.emit('rooms', publicRooms());
  }
}, TICK_MS);

store.init().then(() => tests && tests.init()).then(refreshRecords).then(() => {
  server.listen(PORT, () => console.log(`Развитие запущено на порту ${PORT} (хранилище: ${store.kind}${AUTH_DISABLED ? ', вход без платформы' : ''})`));
}).catch((e) => {
  console.error('Не удалось подключиться к базе:', e.message);
  process.exit(1);
});
