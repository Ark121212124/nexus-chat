'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHmac } = require('node:crypto');
const { WebSocket, WebSocketServer } = require('ws');

// 0.0.0.0 нужен для доступа с других компьютеров/через reverse proxy.
const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PAYLOAD = 32 * 1024;
const MAX_TEXT_LENGTH = 2_000;
const MAX_USERNAME_LENGTH = 24;
const MAX_ROOM_LENGTH = 32;
const MAX_VOICE_PARTICIPANTS = 6; // Mesh WebRTC остаётся предсказуемым для небольшой игровой команды.
const MIN_MESSAGE_INTERVAL_MS = 180;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

// Сервер ничего не сохраняет: он только маршрутизирует текст и WebRTC-сигналы.
const chatRooms = new Map();
const voiceRooms = new Map();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

function send(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function sendError(ws, message) {
  send(ws, { type: 'error', message });
}

function normalizeRoom(value) {
  const room = String(value || '').trim().toLowerCase();
  return room && room.length <= MAX_ROOM_LENGTH && /^[a-z0-9_-]+$/.test(room) ? room : null;
}

function normalizeUsername(value) {
  const username = String(value || 'Гость')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, MAX_USERNAME_LENGTH);
  return username || 'Гость';
}

function getMembers(map, room) {
  let members = map.get(room);
  if (!members) {
    members = new Set();
    map.set(room, members);
  }
  return members;
}

function leaveChatRoom(ws) {
  if (!ws.chatRoom) return;
  const members = chatRooms.get(ws.chatRoom);
  if (members) {
    members.delete(ws);
    if (members.size === 0) chatRooms.delete(ws.chatRoom);
  }
  ws.chatRoom = null;
}

function joinChatRoom(ws, payload) {
  const room = normalizeRoom(payload.room);
  if (!room) {
    sendError(ws, 'Название комнаты: латинские буквы, цифры, дефис или подчёркивание (до 32 символов).');
    return;
  }

  leaveChatRoom(ws);
  ws.chatRoom = room;
  ws.username = normalizeUsername(payload.username);
  getMembers(chatRooms, room).add(ws);
  send(ws, { type: 'joined', room });
}

function publishMessage(ws, payload) {
  if (!ws.chatRoom) return sendError(ws, 'Сначала подключитесь к текстовой комнате.');

  const now = Date.now();
  if (now - ws.lastMessageAt < MIN_MESSAGE_INTERVAL_MS) return;

  const text = String(payload.text || '').replace(/\u0000/g, '').trim().slice(0, MAX_TEXT_LENGTH);
  if (!text) return;
  ws.lastMessageAt = now;

  const message = { id: randomUUID(), user: ws.username, text, ts: now };
  const frame = JSON.stringify({ type: 'message', room: ws.chatRoom, message });
  const members = chatRooms.get(ws.chatRoom);
  if (!members) return;

  for (const member of members) {
    if (member.readyState === WebSocket.OPEN) member.send(frame);
  }
}

function leaveVoiceRoom(ws) {
  if (!ws.voiceRoom) return;
  const room = ws.voiceRoom;
  const members = voiceRooms.get(room);
  if (members) {
    members.delete(ws);
    const frame = JSON.stringify({ type: 'voice-peer-left', room, peerId: ws.peerId });
    for (const member of members) {
      if (member.readyState === WebSocket.OPEN) member.send(frame);
    }
    if (members.size === 0) voiceRooms.delete(room);
  }
  ws.voiceRoom = null;
}

function buildIceServers(ws) {
  const stunUrls = (process.env.NEXUS_STUN_URLS || process.env.NEXUS_STUN_URL || 'stun:stun.l.google.com:19302')
    .split(';').map((url) => url.trim()).filter(Boolean);
  const iceServers = stunUrls.length ? [{ urls: stunUrls }] : [];
  const turnUrls = (process.env.NEXUS_TURN_URLS || '').split(';').map((url) => url.trim()).filter(Boolean);

  if (turnUrls.length) {
    const sharedSecret = process.env.NEXUS_TURN_SHARED_SECRET;
    if (sharedSecret) {
      // Coturn REST API: браузеру выдаются временные учётные данные, а не постоянный пароль.
      const expires = Math.floor(Date.now() / 1000) + 60 * 60;
      const username = `${expires}:${ws.peerId}`;
      const credential = createHmac('sha1', sharedSecret).update(username).digest('base64');
      iceServers.push({ urls: turnUrls, username, credential });
    } else if (process.env.NEXUS_TURN_USERNAME && process.env.NEXUS_TURN_CREDENTIAL) {
      // Только для тестового/закрытого сервера: статические креды видны клиентам.
      iceServers.push({
        urls: turnUrls,
        username: process.env.NEXUS_TURN_USERNAME,
        credential: process.env.NEXUS_TURN_CREDENTIAL
      });
    }
  }
  return iceServers;
}

function getPublicVoiceState(ws) {
  return {
    micMuted: Boolean(ws.voiceState.micMuted),
    deafened: Boolean(ws.voiceState.deafened),
    speaking: Boolean(ws.voiceState.speaking) && !ws.voiceState.micMuted
  };
}

function joinVoiceRoom(ws, payload) {
  const room = normalizeRoom(payload.room);
  if (!room) return sendError(ws, 'Некорректное название голосового канала.');

  leaveVoiceRoom(ws);
  const members = getMembers(voiceRooms, room);
  if (members.size >= MAX_VOICE_PARTICIPANTS) {
    if (members.size === 0) voiceRooms.delete(room);
    sendError(ws, `В голосовом канале максимум ${MAX_VOICE_PARTICIPANTS} участников в этой версии.`);
    return;
  }
  const peers = Array.from(members, (member) => ({
    peerId: member.peerId,
    username: member.username,
    ...getPublicVoiceState(member)
  }));

  ws.voiceRoom = room;
  ws.voiceState = { micMuted: false, deafened: false, speaking: false };
  members.add(ws);

  // Одна и та же ICE-конфигурация отправляется новому участнику и всем уже
  // подключённым участникам. Иначе существующая сторона могла создать
  // RTCPeerConnection только со STUN и не получить TURN для сложных NAT.
  const iceServers = buildIceServers(ws);
  const turnAvailable = iceServers.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => typeof url === 'string' && /^turns?:/i.test(url));
  });
  const joinedFrame = JSON.stringify({
    type: 'voice-peer-joined',
    room,
    iceServers,
    turnAvailable,
    peer: { peerId: ws.peerId, username: ws.username, ...getPublicVoiceState(ws) }
  });
  for (const member of members) {
    if (member !== ws && member.readyState === WebSocket.OPEN) member.send(joinedFrame);
  }

  send(ws, { type: 'voice-peers', room, selfId: ws.peerId, peers, iceServers, turnAvailable });
}

function relayVoiceSignal(ws, payload) {
  if (!ws.voiceRoom) return sendError(ws, 'Сначала войдите в голосовой канал.');
  const targetId = String(payload.to || '');
  const signal = payload.signal;
  if (!targetId || !signal || typeof signal !== 'object') return;

  let signalSize;
  try { signalSize = JSON.stringify(signal).length; } catch { return; }
  if (signalSize > 24 * 1024) return sendError(ws, 'Слишком большой WebRTC-сигнал.');

  const members = voiceRooms.get(ws.voiceRoom);
  if (!members) return;
  for (const member of members) {
    if (member.peerId === targetId) {
      send(member, {
        type: 'voice-signal', room: ws.voiceRoom, from: ws.peerId,
        username: ws.username, signal
      });
      return;
    }
  }
}

function relayVoiceState(ws, payload) {
  if (!ws.voiceRoom) return;
  const previousUsername = ws.username;
  if (typeof payload.username === 'string') ws.username = normalizeUsername(payload.username);
  const next = {
    micMuted: Boolean(payload.micMuted),
    deafened: Boolean(payload.deafened),
    speaking: Boolean(payload.speaking) && !Boolean(payload.micMuted)
  };
  const previous = ws.voiceState;
  if (previousUsername === ws.username && previous.micMuted === next.micMuted && previous.deafened === next.deafened && previous.speaking === next.speaking) return;
  ws.voiceState = next;

  const members = voiceRooms.get(ws.voiceRoom);
  if (!members) return;
  const frame = JSON.stringify({
    type: 'voice-state', room: ws.voiceRoom, peerId: ws.peerId,
    username: ws.username, ...getPublicVoiceState(ws)
  });
  for (const member of members) {
    if (member !== ws && member.readyState === WebSocket.OPEN) member.send(frame);
  }
}

const httpServer = http.createServer((req, res) => {
  // Платформы хостинга (в том числе Render) используют health check для проверки запуска.
  if (req.url === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok: true, service: 'nexus' }));
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname);
  } catch {
    res.writeHead(400); res.end('Bad Request'); return;
  }
  if (pathname === '/') pathname = '/index.html';

  const filePath = path.resolve(PUBLIC_DIR, `.${pathname.replace(/\\/g, '/')}`);
  const relativePath = path.relative(PUBLIC_DIR, filePath);
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }

  fs.readFile(filePath, (error, data) => {
    if (error) {
      res.writeHead(error.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(error.code === 'ENOENT' ? 'Not Found' : 'Internal Server Error');
      return;
    }
    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

httpServer.on('upgrade', (req, socket, head) => {
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { socket.destroy(); return; }
  if (pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) {
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
      }
    } catch { socket.destroy(); return; }
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.peerId = randomUUID();
  ws.chatRoom = null;
  ws.voiceRoom = null;
  ws.username = 'Гость';
  ws.lastMessageAt = 0;
  ws.voiceState = { micMuted: false, deafened: false, speaking: false };

  ws.on('message', (raw) => {
    let payload;
    try { payload = JSON.parse(raw.toString()); } catch { sendError(ws, 'Некорректный формат события.'); return; }
    if (!payload || typeof payload !== 'object') return;
    switch (payload.type) {
      // Клиент отправляет heartbeat раз в 25 секунд: это удерживает долгие WSS-сессии
      // активными на reverse proxy и обнаруживает зависшее сетевое соединение.
      case 'heartbeat': send(ws, { type: 'heartbeat-ack', ts: Date.now() }); break;
      case 'join': joinChatRoom(ws, payload); break;
      case 'message': publishMessage(ws, payload); break;
      case 'voice-join': joinVoiceRoom(ws, payload); break;
      case 'voice-leave': leaveVoiceRoom(ws); break;
      case 'voice-signal': relayVoiceSignal(ws, payload); break;
      case 'voice-state': relayVoiceState(ws, payload); break;
      default: sendError(ws, 'Неизвестный тип события.');
    }
  });
  ws.on('close', () => { leaveChatRoom(ws); leaveVoiceRoom(ws); });
  ws.on('error', () => { leaveChatRoom(ws); leaveVoiceRoom(ws); });
});

// Контроль полуживых соединений. WebSocket ping/pong почти не создаёт нагрузки.
const wsHeartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      leaveChatRoom(client);
      leaveVoiceRoom(client);
      client.terminate();
      continue;
    }
    client.isAlive = false;
    try { client.ping(); } catch { client.terminate(); }
  }
}, WS_HEARTBEAT_INTERVAL_MS);
wsHeartbeat.unref();

httpServer.listen(PORT, HOST, () => {
  console.log(`NEXUS запущен: http://${HOST}:${PORT}`);
});

function shutdown() {
  clearInterval(wsHeartbeat);
  for (const client of wss.clients) client.close(1001, 'Server shutting down');
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5_000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
