'use strict';

const MAX_MESSAGES = 5_000;
const KEEP_AFTER_TRIM = 4_000;
const ESTIMATED_ROW_HEIGHT = 62;
const OVERSCAN_PX = 520;
const MAX_PENDING_EVENTS = 2_000;
const MAX_EVENTS_PER_FLUSH = 100;
const FLUSH_DELAY_MS = 35;
const LOCAL_HISTORY_LIMIT_PER_ROOM = 5_000;
const HISTORY_DB_NAME = 'nexus-local-history';
const HISTORY_DB_VERSION = 1;

const dom = {
  status: document.getElementById('connectionStatus'),
  roomInput: document.getElementById('roomInput'),
  usernameInput: document.getElementById('usernameInput'),
  joinButton: document.getElementById('joinButton'),
  roomCaption: document.getElementById('roomCaption'),
  viewport: document.getElementById('messagesViewport'),
  topSpacer: document.getElementById('spacerTop'),
  rows: document.getElementById('messageRows'),
  bottomSpacer: document.getElementById('spacerBottom'),
  composer: document.getElementById('composer'),
  messageInput: document.getElementById('messageInput'),
  sendButton: document.getElementById('sendButton'),
  clearRoomHistoryButton: document.getElementById('clearRoomHistoryButton'),
  clearAllHistoryButton: document.getElementById('clearAllHistoryButton'),
  localStorageStatus: document.getElementById('localStorageStatus'),
  voiceRoomInput: document.getElementById('voiceRoomInput'),
  joinVoiceButton: document.getElementById('joinVoiceButton'),
  leaveVoiceButton: document.getElementById('leaveVoiceButton'),
  muteButton: document.getElementById('muteButton'),
  voiceStatus: document.getElementById('voiceStatus'),
  voiceParticipants: document.getElementById('voiceParticipants'),
  remoteAudios: document.getElementById('remoteAudios'),
  deafenButton: document.getElementById('deafenButton'),
  audioUnlockButton: document.getElementById('audioUnlockButton'),
  voiceCount: document.getElementById('voiceCount'),
  voiceDock: document.getElementById('voiceDock'),
  voiceDockTitle: document.getElementById('voiceDockTitle'),
  voiceDockSubtitle: document.getElementById('voiceDockSubtitle'),
  chatWelcome: document.getElementById('chatWelcome'),
  mainChannelTitle: document.getElementById('mainChannelTitle'),
  chatSectionTitle: document.getElementById('chatSectionTitle'),
  profileAvatar: document.getElementById('profileAvatar')
};

const state = {
  socket: null,
  room: 'general',
  username: localStorage.getItem('nexus-display-name') || 'Игрок',
  roomVersion: 0,
  roomLoadPromise: Promise.resolve(),
  reconnectDelay: 1_000,
  reconnectTimer: 0,
  heartbeatTimer: 0,
  pendingEvents: [],
  pendingHead: 0,
  flushTimer: 0,
  voice: {
    room: null,
    selfId: null,
    localStream: null,
    micMuted: false,
    deafened: false,
    audioPlaybackBlocked: false,
    turnAvailable: false,
    speaking: false,
    speakingTimer: 0,
    audioContext: null,
    analyser: null,
    analyserBuffer: null,
    peers: new Map(),
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }]
  }
};

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit'
});

function setStatus(message, stateName) {
  dom.status.textContent = message;
  if (stateName) dom.status.dataset.state = stateName;
  else delete dom.status.dataset.state;
}

function setElementHeight(element, pixels) {
  const value = `${Math.max(0, pixels)}px`;
  if (element.style.height !== value) element.style.height = value;
}

/*
 * IndexedDB хранит историю на устройстве пользователя, не блокируя основной поток.
 * В отличие от localStorage, она подходит для тысяч записей и асинхронных транзакций.
 */
class LocalHistoryStore {
  constructor() {
    this.dbPromise = null;
  }

  open() {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) {
        reject(new Error('IndexedDB не поддерживается этим браузером.'));
        return;
      }

      const request = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('messages')) {
          const store = db.createObjectStore('messages', { keyPath: 'id' });
          store.createIndex('room', 'room', { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('Не удалось открыть локальную историю.'));
      request.onblocked = () => reject(new Error('Закройте другие вкладки NEXUS для обновления локального хранилища.'));
    });
    return this.dbPromise;
  }

  async loadRoom(room) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('messages', 'readonly');
      const request = tx.objectStore('messages').index('room').getAll(IDBKeyRange.only(room));
      request.onsuccess = () => {
        const messages = request.result.sort((a, b) => a.ts - b.ts);
        resolve(messages.map(({ room: _room, ...message }) => message));
      };
      request.onerror = () => reject(request.error || new Error('Не удалось прочитать локальную историю.'));
    });
  }

  async saveMessages(room, messages) {
    if (!messages.length) return;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      const store = tx.objectStore('messages');
      for (const message of messages) {
        if (!message || !message.id) continue;
        store.put({
          id: String(message.id),
          room,
          user: String(message.user || 'Гость'),
          text: String(message.text || '').slice(0, 2_000),
          ts: Number(message.ts) || Date.now()
        });
      }

      // Ограничение на комнату не даёт локальной истории расти бесконечно.
      const request = store.index('room').getAll(IDBKeyRange.only(room));
      request.onsuccess = () => {
        const records = request.result.sort((a, b) => a.ts - b.ts);
        const excess = records.length - LOCAL_HISTORY_LIMIT_PER_ROOM;
        for (let i = 0; i < excess; i += 1) store.delete(records[i].id);
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Не удалось сохранить локальную историю.'));
      tx.onabort = () => reject(tx.error || new Error('Сохранение локальной истории отменено.'));
    });
  }

  async clearRoom(room) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      const store = tx.objectStore('messages');
      const cursorRequest = store.index('room').openKeyCursor(IDBKeyRange.only(room));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Не удалось очистить комнату.'));
    });
  }

  async clearAll() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      tx.objectStore('messages').clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Не удалось очистить историю.'));
    });
  }
}

const localHistory = new LocalHistoryStore();

function updateLocalStorageLabel() {
  if (!navigator.storage || typeof navigator.storage.estimate !== 'function') {
    dom.localStorageStatus.textContent = 'История хранится в браузере';
    return;
  }

  navigator.storage.estimate().then(({ usage, quota }) => {
    const usedMb = (Number(usage) || 0) / (1024 * 1024);
    const quotaMb = (Number(quota) || 0) / (1024 * 1024);
    dom.localStorageStatus.textContent = quotaMb
      ? `Хранилище браузера: ${usedMb.toFixed(1)} / ${quotaMb.toFixed(0)} МБ`
      : `Хранилище браузера: ${usedMb.toFixed(1)} МБ`;
  }).catch(() => {
    dom.localStorageStatus.textContent = 'История хранится в браузере';
  });
}

function mergeMessages(first, second) {
  const byId = new Map();
  for (const message of first.concat(second)) {
    if (message && message.id) byId.set(String(message.id), message);
  }
  return Array.from(byId.values())
    .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
    .slice(-MAX_MESSAGES);
}

/*
 * Fenwick tree (binary indexed tree): высота и позиция сообщения вычисляются за O(log N).
 * Благодаря измерению фактической высоты поддерживаются короткие и многострочные сообщения.
 */
class FenwickTree {
  constructor(capacity) {
    this.capacity = capacity;
    this.tree = new Float64Array(capacity + 1);
    this.values = new Float64Array(capacity);
    this.length = 0;
  }

  reset(values) {
    this.tree.fill(0);
    this.values.fill(0);
    this.length = 0;
    for (const value of values) this.append(value);
  }

  append(value) {
    if (this.length >= this.capacity) return false;
    const index = this.length++;
    this.values[index] = value;
    this.add(index, value);
    return true;
  }

  add(index, delta) {
    for (let i = index + 1; i <= this.capacity; i += i & -i) this.tree[i] += delta;
  }

  set(index, value) {
    if (index < 0 || index >= this.length) return 0;
    const delta = value - this.values[index];
    if (delta !== 0) {
      this.values[index] = value;
      this.add(index, delta);
    }
    return delta;
  }

  prefix(count) {
    let sum = 0;
    for (let i = Math.min(count, this.length); i > 0; i -= i & -i) sum += this.tree[i];
    return sum;
  }

  total() {
    return this.prefix(this.length);
  }

  indexAt(offset) {
    if (this.length === 0) return 0;
    if (offset <= 0) return 0;
    if (offset >= this.total()) return this.length - 1;
    let index = 0;
    let accumulated = 0;
    let bit = 1;
    while ((bit << 1) <= this.length) bit <<= 1;
    for (; bit > 0; bit >>= 1) {
      const next = index + bit;
      if (next <= this.length && accumulated + this.tree[next] <= offset) {
        index = next;
        accumulated += this.tree[next];
      }
    }
    return Math.min(index, this.length - 1);
  }
}

function createMessageElement(message, index) {
  const article = document.createElement('article');
  article.className = message.user === state.username ? 'message is-own' : 'message';
  article.dataset.index = String(index);

  const header = document.createElement('div');
  header.className = 'message-header';

  const author = document.createElement('strong');
  author.className = 'message-author';
  author.textContent = String(message.user || 'Гость');

  const time = document.createElement('time');
  time.className = 'message-time';
  const timestamp = Number(message.ts);
  const date = new Date(Number.isFinite(timestamp) ? timestamp : Date.now());
  time.dateTime = date.toISOString();
  time.textContent = timeFormatter.format(date);

  const body = document.createElement('div');
  body.className = 'message-body';
  body.textContent = String(message.text || '');

  header.append(author, time);
  article.append(header, body);
  return article;
}

class MessageVirtualizer {
  constructor(viewport, topSpacer, rows, bottomSpacer) {
    this.viewport = viewport;
    this.topSpacer = topSpacer;
    this.rows = rows;
    this.bottomSpacer = bottomSpacer;
    this.items = [];
    this.heights = new FenwickTree(MAX_MESSAGES);
    this.nodes = new Map();
    this.renderQueued = false;
    this.followingBottom = true;
    this.resizeObserver = new ResizeObserver((entries) => this.measureRows(entries));

    this.viewport.addEventListener('scroll', () => {
      this.followingBottom = this.isNearBottom();
      this.scheduleRender();
    }, { passive: true });
    window.addEventListener('resize', () => this.scheduleRender(), { passive: true });
  }

  isNearBottom() {
    return this.viewport.scrollHeight - this.viewport.clientHeight - this.viewport.scrollTop < 90;
  }

  clearRenderedNodes() {
    this.resizeObserver.disconnect();
    this.nodes.clear();
    this.rows.replaceChildren();
  }

  reset(messages, scrollToBottom = true) {
    this.clearRenderedNodes();
    this.items = messages.slice(-MAX_MESSAGES);
    dom.chatWelcome.hidden = this.items.length > 0;
    this.heights.reset(this.items.map(() => ESTIMATED_ROW_HEIGHT));
    this.followingBottom = scrollToBottom;
    this.render();
    if (scrollToBottom) this.scrollToBottom();
  }

  append(messages) {
    if (!messages.length) return;
    const shouldFollow = this.isNearBottom();
    if (this.items.length + messages.length > MAX_MESSAGES) {
      this.items = this.items.concat(messages).slice(-KEEP_AFTER_TRIM);
      this.clearRenderedNodes();
      this.heights.reset(this.items.map(() => ESTIMATED_ROW_HEIGHT));
    } else {
      for (const message of messages) {
        this.items.push(message);
        this.heights.append(ESTIMATED_ROW_HEIGHT);
      }
    }
    dom.chatWelcome.hidden = this.items.length > 0;
    this.followingBottom = shouldFollow;
    if (shouldFollow) this.scrollToBottom();
    else this.render();
  }

  scrollToBottom() {
    this.followingBottom = true;
    this.viewport.scrollTop = Math.max(0, this.heights.total() - this.viewport.clientHeight);
    this.render();
  }

  scheduleRender() {
    if (this.renderQueued) return;
    this.renderQueued = true;
    requestAnimationFrame(() => {
      this.renderQueued = false;
      this.render();
    });
  }

  measureRows(entries) {
    const anchorIndex = this.heights.indexAt(this.viewport.scrollTop);
    let scrollCorrection = 0;
    let changed = false;

    for (const entry of entries) {
      const index = Number(entry.target.dataset.index);
      if (!Number.isInteger(index) || index < 0 || index >= this.items.length) continue;
      const measuredBox = entry.borderBoxSize && entry.borderBoxSize[0];
      const height = measuredBox ? measuredBox.blockSize : entry.target.getBoundingClientRect().height;
      if (!Number.isFinite(height) || height <= 0) continue;
      const delta = this.heights.set(index, height);
      if (Math.abs(delta) > 0.5) {
        changed = true;
        if (index < anchorIndex) scrollCorrection += delta;
      }
    }

    if (!changed) return;
    if (this.followingBottom) {
      this.viewport.scrollTop = Math.max(0, this.heights.total() - this.viewport.clientHeight);
    } else if (scrollCorrection !== 0) {
      this.viewport.scrollTop = Math.max(0, this.viewport.scrollTop + scrollCorrection);
    }
    this.render();
  }

  render() {
    const count = this.items.length;
    dom.chatWelcome.hidden = count > 0;
    if (count === 0) {
      setElementHeight(this.topSpacer, 0);
      setElementHeight(this.bottomSpacer, 0);
      if (this.rows.childElementCount) this.clearRenderedNodes();
      return;
    }

    const scrollTop = this.viewport.scrollTop;
    const viewportHeight = this.viewport.clientHeight;
    const totalHeight = this.heights.total();
    const startOffset = Math.max(0, scrollTop - OVERSCAN_PX);
    const endOffset = Math.min(totalHeight, scrollTop + viewportHeight + OVERSCAN_PX);
    const start = this.heights.indexAt(startOffset);
    const end = Math.min(count, this.heights.indexAt(endOffset) + 1);

    setElementHeight(this.topSpacer, this.heights.prefix(start));
    setElementHeight(this.bottomSpacer, totalHeight - this.heights.prefix(end));

    for (const [index, node] of this.nodes) {
      if (index < start || index >= end) {
        this.resizeObserver.unobserve(node);
        node.remove();
        this.nodes.delete(index);
      }
    }

    let cursor = this.rows.firstChild;
    for (let index = start; index < end; index += 1) {
      let node = this.nodes.get(index);
      if (!node) {
        node = createMessageElement(this.items[index], index);
        this.nodes.set(index, node);
        this.resizeObserver.observe(node);
      }
      if (node !== cursor) this.rows.insertBefore(node, cursor);
      cursor = node.nextSibling;
    }
  }
}

const virtualizer = new MessageVirtualizer(dom.viewport, dom.topSpacer, dom.rows, dom.bottomSpacer);

function sendPacket(payload) {
  const socket = state.socket;
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(payload));
  return true;
}

function joinCurrentRoom() {
  const room = dom.roomInput.value.trim().toLowerCase();
  const username = dom.usernameInput.value.trim().slice(0, 24) || 'Гость';
  if (!/^[a-z0-9_-]{1,32}$/.test(room)) {
    setStatus('Некорректное имя комнаты', 'offline');
    return;
  }

  state.room = room;
  state.username = username;
  localStorage.setItem('nexus-display-name', username);
  dom.profileAvatar.textContent = Array.from(username)[0] || 'И';
  const roomNames = { general: 'Общий', 'game-chat': 'Игровой чат', clips: 'Моменты и клипы' };
  const roomDescriptions = {
    general: 'Общение команды и поиск игроков',
    'game-chat': 'Обсуждение матчей и игровых событий',
    clips: 'Делись яркими моментами и клипами'
  };
  dom.mainChannelTitle.textContent = roomNames[room] || room;
  dom.chatSectionTitle.textContent = `${roomNames[room] || room} канал`;
  dom.roomCaption.textContent = roomDescriptions[room] || 'Текстовый канал NEXUS';
  dom.messageInput.placeholder = `Написать в #${room}...`;
  for (const button of document.querySelectorAll('[data-room]')) {
    button.classList.toggle('is-active', button.dataset.room === room);
    const check = button.querySelector('.channel-check');
    if (check) check.textContent = button.dataset.room === room ? '●' : '';
  }
  state.roomVersion += 1;
  const roomVersion = state.roomVersion;
  state.serverJoined = false;
  virtualizer.reset([], true);

  // Сначала показываем локальный архив, не ожидая ответа сервера.
  state.roomLoadPromise = localHistory.loadRoom(room).then((messages) => {
    if (state.roomVersion !== roomVersion) return;
    virtualizer.reset(mergeMessages(virtualizer.items, messages), true);
    updateLocalStorageLabel();
  }).catch((error) => {
    console.warn('NEXUS local history:', error);
    dom.localStorageStatus.textContent = 'Локальная история недоступна';
  });

  if (!sendPacket({ type: 'join', room, username })) {
    setStatus('Нет соединения', 'offline');
  }
}

function sendMessage() {
  const text = dom.messageInput.value.trim();
  if (!text) return;
  if (text.length > 2_000) {
    setStatus('Сообщение слишком длинное', 'offline');
    return;
  }
  if (!sendPacket({ type: 'message', text })) {
    setStatus('Сообщение не отправлено: нет соединения', 'offline');
    return;
  }
  dom.messageInput.value = '';
}

async function clearCurrentRoomHistory() {
  if (!window.confirm(`Удалить локальную историю комнаты #${state.room} на этом устройстве?`)) return;
  try {
    state.roomVersion += 1; // Не даём незавершённому чтению старой истории вернуть удалённые сообщения.
    await localHistory.clearRoom(state.room);
    virtualizer.reset([], true);
    updateLocalStorageLabel();
  } catch (error) {
    console.error(error);
    setStatus('Не удалось очистить историю', 'offline');
  }
}

async function clearAllHistory() {
  if (!window.confirm('Удалить всю локальную историю NEXUS на этом устройстве? Это действие нельзя отменить.')) return;
  try {
    state.roomVersion += 1;
    await localHistory.clearAll();
    virtualizer.reset([], true);
    updateLocalStorageLabel();
  } catch (error) {
    console.error(error);
    setStatus('Не удалось очистить историю', 'offline');
  }
}

function setVoiceStatus(message, stateName = '') {
  dom.voiceStatus.textContent = message;
  dom.voiceStatus.dataset.state = stateName;
  dom.voiceDockSubtitle.textContent = message;
}

function initials(name) {
  const parts = String(name || 'Участник').trim().split(/\s+/).slice(0, 2);
  return parts.map((part) => Array.from(part)[0] || '').join('').toUpperCase() || 'У';
}

function makeStateIcon(symbol, label, isOff, isSpeaking = false) {
  const icon = document.createElement('span');
  icon.className = `member-state-icon${isOff ? ' is-off' : ''}${isSpeaking ? ' is-speaking' : ''}`;
  icon.textContent = symbol;
  icon.title = label;
  icon.setAttribute('aria-label', label);
  return icon;
}

function renderVoiceParticipants() {
  const fragment = document.createDocumentFragment();
  const count = state.voice.room ? state.voice.peers.size + 1 : 0;
  dom.voiceCount.textContent = String(count);
  const countNode = document.querySelector(`[data-count-for="${state.voice.room || ''}"]`);
  if (countNode) countNode.textContent = String(count);
  for (const button of document.querySelectorAll('[data-voice-room]')) {
    button.classList.toggle('is-joined', Boolean(state.voice.room && button.dataset.voiceRoom === state.voice.room));
  }

  if (!state.voice.room) {
    const empty = document.createElement('div');
    empty.className = 'empty-members';
    const icon = document.createElement('span');
    icon.textContent = '◖';
    const title = document.createElement('p');
    title.textContent = 'Здесь пока тихо';
    const hint = document.createElement('small');
    hint.textContent = 'Зайди в голосовой канал, чтобы увидеть команду.';
    empty.append(icon, title, hint);
    fragment.append(empty);
    dom.voiceParticipants.replaceChildren(fragment);
    return;
  }

  const participants = [{
    username: state.username,
    micMuted: state.voice.micMuted,
    deafened: state.voice.deafened,
    speaking: state.voice.speaking,
    isSelf: true
  }, ...Array.from(state.voice.peers.values())];

  for (const participant of participants) {
    const row = document.createElement('div');
    row.className = `voice-member${participant.speaking ? ' is-speaking' : ''}`;

    const avatar = document.createElement('div');
    avatar.className = 'voice-avatar';
    avatar.textContent = initials(participant.username);

    const copy = document.createElement('div');
    copy.className = 'voice-member-copy';
    const name = document.createElement('span');
    name.className = 'voice-member-name';
    name.textContent = participant.isSelf ? `${participant.username} · вы` : participant.username;
    const status = document.createElement('span');
    status.className = 'voice-member-status';
    const connected = participant.isSelf || participant.pc?.connectionState === 'connected';
    status.textContent = participant.speaking ? 'Говорит' : (participant.micMuted ? 'Микрофон выключен' : (connected ? 'На связи' : 'Подключение…'));
    copy.append(name, status);

    const icons = document.createElement('div');
    icons.className = 'voice-member-icons';
    icons.append(
      makeStateIcon(participant.micMuted ? '🎙̸' : '🎙', participant.micMuted ? 'Микрофон выключен' : (participant.speaking ? 'Говорит' : 'Микрофон включён'), participant.micMuted, participant.speaking),
      makeStateIcon(participant.deafened ? '🔕' : '◖', participant.deafened ? 'Не слышит других' : 'Слышит канал', participant.deafened)
    );
    row.append(avatar, copy, icons);
    fragment.append(row);
  }
  dom.voiceParticipants.replaceChildren(fragment);
}

function sendVoiceState() {
  if (!state.voice.room) return;
  sendPacket({
    type: 'voice-state',
    username: state.username,
    micMuted: state.voice.micMuted,
    deafened: state.voice.deafened,
    speaking: state.voice.speaking
  });
}

function updateVoiceControls() {
  const connected = Boolean(state.voice.room);
  dom.voiceDock.hidden = !connected;
  dom.muteButton.disabled = !connected;
  dom.deafenButton.disabled = !connected;
  dom.leaveVoiceButton.disabled = !connected;
  dom.muteButton.classList.toggle('is-danger', state.voice.micMuted);
  dom.deafenButton.classList.toggle('is-danger', state.voice.deafened);
  dom.muteButton.title = state.voice.micMuted ? 'Включить микрофон' : 'Выключить микрофон';
  dom.muteButton.setAttribute('aria-label', dom.muteButton.title);
  dom.muteButton.querySelector('span:last-child').textContent = state.voice.micMuted ? 'Включить микрофон' : 'Микрофон';
  dom.muteButton.querySelector('.control-symbol').textContent = state.voice.micMuted ? '♩̸' : '♩';
  dom.deafenButton.title = state.voice.deafened ? 'Включить входящий звук' : 'Отключить входящий звук';
  dom.deafenButton.setAttribute('aria-label', dom.deafenButton.title);
  dom.deafenButton.querySelector('span:last-child').textContent = state.voice.deafened ? 'Включить звук' : 'Звук';
  dom.deafenButton.querySelector('.control-symbol').textContent = state.voice.deafened ? '◖̸' : '◖';
  dom.joinVoiceButton.disabled = connected;
  dom.joinVoiceButton.textContent = connected ? 'В голосовом канале' : 'Подключиться к голосу';
}

function applyDeafenState() {
  for (const peer of state.voice.peers.values()) peer.audio.muted = state.voice.deafened;
}

function setLocalSpeaking(speaking) {
  if (state.voice.micMuted || !state.voice.room) speaking = false;
  if (state.voice.speaking === speaking) return;
  state.voice.speaking = speaking;
  sendVoiceState();
  renderVoiceParticipants();
}

function startLocalSpeakingDetector() {
  stopLocalSpeakingDetector();
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || !state.voice.localStream) return;

  try {
    const context = new AudioContextClass();
    const analyser = context.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.72;
    const source = context.createMediaStreamSource(state.voice.localStream);
    const silentGain = context.createGain();
    silentGain.gain.value = 0;
    source.connect(analyser);
    analyser.connect(silentGain);
    silentGain.connect(context.destination); // Анализатор активен, но собственный микрофон не выводится в колонки.
    context.resume().catch(() => {});
    state.voice.audioContext = context;
    state.voice.analyser = analyser;
    state.voice.analyserBuffer = new Uint8Array(analyser.fftSize);
    let aboveCount = 0;
    let belowCount = 0;

    state.voice.speakingTimer = setInterval(() => {
      if (state.voice.micMuted || !state.voice.analyser) {
        aboveCount = 0;
        belowCount += 1;
        if (belowCount >= 2) setLocalSpeaking(false);
        return;
      }
      analyser.getByteTimeDomainData(state.voice.analyserBuffer);
      let sum = 0;
      for (let i = 0; i < state.voice.analyserBuffer.length; i += 1) {
        const sample = (state.voice.analyserBuffer[i] - 128) / 128;
        sum += sample * sample;
      }
      const rms = Math.sqrt(sum / state.voice.analyserBuffer.length);
      if (rms > 0.025) {
        aboveCount += 1;
        belowCount = 0;
        if (aboveCount >= 2) setLocalSpeaking(true);
      } else {
        aboveCount = 0;
        belowCount += 1;
        if (belowCount >= 3) setLocalSpeaking(false);
      }
    }, 120); // 8.3 измерения/с: достаточно для индикатора, но не создаёт постоянную анимацию.
  } catch (error) {
    console.warn('NEXUS speaking detector:', error);
  }
}

function stopLocalSpeakingDetector() {
  if (state.voice.speakingTimer) clearInterval(state.voice.speakingTimer);
  state.voice.speakingTimer = 0;
  state.voice.speaking = false;
  state.voice.analyser = null;
  state.voice.analyserBuffer = null;
  if (state.voice.audioContext) state.voice.audioContext.close().catch(() => {});
  state.voice.audioContext = null;
}

function setPeerSpeaking(peer, speaking) {
  if (peer.micMuted) speaking = false;
  if (peer.speaking === speaking) return;
  peer.speaking = speaking;
  renderVoiceParticipants();
}

function startPeerSpeakingMonitor(peer) {
  if (peer.statsTimer) clearInterval(peer.statsTimer);
  peer.statsTimer = setInterval(async () => {
    if (peer.statsBusy) return;
    if (peer.pc.connectionState !== 'connected' || peer.micMuted) {
      setPeerSpeaking(peer, false);
      return;
    }
    peer.statsBusy = true;
    try {
      const reports = await peer.pc.getStats();
      let level = null;
      reports.forEach((report) => {
        if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.mediaType === 'audio') && typeof report.audioLevel === 'number') {
          level = Math.max(level ?? 0, report.audioLevel);
        }
      });
      // audioLevel из WebRTC Stats стандартизован в диапазоне 0..1. Если браузер его не отдаёт,
      // сохраняем состояние, полученное по signaling, вместо ложного выключения индикатора.
      if (level !== null) setPeerSpeaking(peer, level > 0.025);
    } catch {
      // Браузер может не отдавать audioLevel; сама голосовая связь от этого не страдает.
    } finally {
      peer.statsBusy = false;
    }
  }, 650);
}

function sendVoiceSignal(peerId, signal) {
  return sendPacket({ type: 'voice-signal', to: peerId, signal });
}

function markAudioPlaybackBlocked() {
  state.voice.audioPlaybackBlocked = true;
  dom.audioUnlockButton.hidden = false;
  setVoiceStatus('Соединение получено, но браузер заблокировал звук. Нажми «Включить звук».', 'warning');
}

async function playRemoteAudio(peer) {
  if (!peer || !peer.audio || state.voice.deafened) return false;
  peer.audio.muted = false;
  peer.audio.volume = 1;
  try {
    await peer.audio.play();
    state.voice.audioPlaybackBlocked = false;
    dom.audioUnlockButton.hidden = true;
    return true;
  } catch (error) {
    if (error && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
      markAudioPlaybackBlocked();
    } else {
      console.warn('NEXUS remote audio playback:', error);
    }
    return false;
  }
}

async function unlockRemoteAudio() {
  // Запускаем play() на всех аудиоэлементах в одном пользовательском действии,
  // не теряя transient user activation между последовательными await.
  const playablePeers = Array.from(state.voice.peers.values()).filter((peer) => peer.audio.srcObject);
  const results = await Promise.all(playablePeers.map((peer) => playRemoteAudio(peer)));
  const allStarted = results.every(Boolean);
  if (allStarted) {
    state.voice.audioPlaybackBlocked = false;
    dom.audioUnlockButton.hidden = true;
    setVoiceStatus(`#${state.voice.room} · воспроизведение звука разрешено`, 'online');
  }
}

function createPeerConnection(peerId, username, initialState = {}, iceServers = state.voice.iceServers) {
  const existing = state.voice.peers.get(peerId);
  if (existing) {
    if (username) existing.username = username;
    if (Object.prototype.hasOwnProperty.call(initialState, 'micMuted')) existing.micMuted = Boolean(initialState.micMuted);
    if (Object.prototype.hasOwnProperty.call(initialState, 'deafened')) existing.deafened = Boolean(initialState.deafened);
    if (Object.prototype.hasOwnProperty.call(initialState, 'speaking')) {
      existing.speaking = Boolean(initialState.speaking) && !existing.micMuted;
    }
    // Позднее событие voice-peer-joined может принести TURN-конфигурацию.
    // Обновляем существующий peer connection до начала переговоров.
    if (Array.isArray(iceServers) && iceServers.length && existing.pc.signalingState === 'stable') {
      try {
        existing.pc.setConfiguration({ iceServers });
        existing.iceServersUpdated = true;
      } catch (error) {
        console.warn('NEXUS ICE configuration update:', error);
      }
    }
    renderVoiceParticipants();
    return existing;
  }
  if (!state.voice.localStream) return null;

  const pc = new RTCPeerConnection({
    iceServers: Array.isArray(iceServers) && iceServers.length ? iceServers : state.voice.iceServers,
    iceCandidatePoolSize: 4,
    bundlePolicy: 'max-bundle'
  });
  for (const track of state.voice.localStream.getAudioTracks()) {
    pc.addTrack(track, state.voice.localStream);
  }

  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.setAttribute('playsinline', '');
  audio.preload = 'none';
  audio.volume = 1;
  audio.dataset.peerId = peerId;
  audio.muted = state.voice.deafened;
  dom.remoteAudios.append(audio);

  const peer = {
    peerId,
    username: username || 'Участник',
    micMuted: Boolean(initialState.micMuted),
    deafened: Boolean(initialState.deafened),
    speaking: Boolean(initialState.speaking) && !Boolean(initialState.micMuted),
    pc,
    audio,
    pendingCandidates: [],
    signalQueue: Promise.resolve(),
    offerStarted: false,
    statsTimer: 0,
    statsBusy: false,
    lastInboundBytes: 0,
    lastOutboundBytes: 0
  };
  state.voice.peers.set(peerId, peer);

  pc.onicecandidate = (event) => {
    if (event.candidate) sendVoiceSignal(peerId, event.candidate.toJSON());
  };
  pc.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      audio.srcObject = event.streams[0];
    } else {
      const stream = audio.srcObject instanceof MediaStream ? audio.srcObject : new MediaStream();
      if (!stream.getTracks().some((track) => track.id === event.track.id)) stream.addTrack(event.track);
      audio.srcObject = stream;
    }
    audio.muted = state.voice.deafened;
    event.track.onunmute = () => { void playRemoteAudio(peer); };
    event.track.onmute = () => {
      if (peer.speaking) setPeerSpeaking(peer, false);
    };
    void playRemoteAudio(peer);
    setVoiceStatus(`Получен аудиопоток от ${peer.username}`, 'online');
  };
  pc.oniceconnectionstatechange = () => {
    const ice = pc.iceConnectionState;
    if (ice === 'checking') setVoiceStatus(`Проверяем маршрут до ${peer.username}…`, 'online');
    else if (ice === 'connected' || ice === 'completed') {
      setVoiceStatus(`Голосовое соединение с ${peer.username} установлено`, 'online');
    } else if (ice === 'failed') {
      setVoiceStatus(`Не удалось проложить аудиомаршрут до ${peer.username}. ${state.voice.turnAvailable ? 'Проверь доступность TURN и ICE-кандидаты.' : 'TURN не настроен: добавь TURN-сервер в Environment Render.'}`, 'warning');
    } else if (ice === 'disconnected') {
      setVoiceStatus(`Связь с ${peer.username} временно потеряна…`, 'warning');
    }
    renderVoiceParticipants();
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      setVoiceStatus(`#${state.voice.room} · связь с ${peer.username} установлена`, 'online');
      startPeerSpeakingMonitor(peer);
    } else if (pc.connectionState === 'failed') {
      setVoiceStatus(`Соединение с ${peer.username} не удалось. ${state.voice.turnAvailable ? 'Проверь настройки TURN.' : 'Добавь TURN-сервер в Environment Render.'}`, 'warning');
    } else if (pc.connectionState === 'disconnected') {
      setPeerSpeaking(peer, false);
      setVoiceStatus(`Связь с ${peer.username} прервалась. Идёт восстановление…`, 'warning');
    }
    renderVoiceParticipants();
  };
  pc.onicecandidateerror = (event) => {
    console.warn('NEXUS ICE candidate error:', {
      peer: peer.username,
      url: event.url,
      errorCode: event.errorCode,
      errorText: event.errorText
    });
  };
  pc.onicegatheringstatechange = () => {
    if (pc.iceGatheringState === 'complete' && pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
      console.info(`NEXUS ICE gathering completed for ${peer.username}; state=${pc.iceConnectionState}`);
    }
  };

  renderVoiceParticipants();
  return peer;
}

async function startVoiceOffer(peerId) {
  const peer = state.voice.peers.get(peerId);
  if (!peer || peer.offerStarted) return;
  peer.offerStarted = true;
  try {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    if (!sendVoiceSignal(peerId, {
      type: peer.pc.localDescription.type,
      sdp: peer.pc.localDescription.sdp
    })) throw new Error('WebSocket недоступен для отправки offer');
  } catch (error) {
    peer.offerStarted = false;
    console.error('NEXUS WebRTC offer:', error);
    setVoiceStatus(`Не удалось начать звонок с ${peer.username}: ${error.message}`, 'warning');
  }
}

function handleVoiceSignal(packet) {
  if (packet.room !== state.voice.room || !state.voice.localStream) return;
  const peer = createPeerConnection(packet.from, packet.username);
  if (!peer) return;

  // SDP и ICE обрабатываются строго по очереди: ICE-кандидат не сможет
  // вклиниться между setRemoteDescription и установкой отложенных кандидатов.
  peer.signalQueue = peer.signalQueue.then(async () => {
    const signal = packet.signal;
    if (!signal || typeof signal !== 'object') return;
    if (signal.type === 'offer' || signal.type === 'answer') {
      await peer.pc.setRemoteDescription(signal);
      for (const candidate of peer.pendingCandidates.splice(0)) {
        await peer.pc.addIceCandidate(candidate);
      }

      if (signal.type === 'offer') {
        const answer = await peer.pc.createAnswer();
        await peer.pc.setLocalDescription(answer);
        sendVoiceSignal(packet.from, {
          type: peer.pc.localDescription.type,
          sdp: peer.pc.localDescription.sdp
        });
      }
    } else if (signal.candidate) {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(signal);
      else peer.pendingCandidates.push(signal);
    }
  }).catch((error) => {
    console.warn('NEXUS WebRTC signaling:', error);
    setVoiceStatus(`Ошибка согласования с ${peer.username}: ${error.message}`, 'warning');
  });
}

function removeVoicePeer(peerId) {
  const peer = state.voice.peers.get(peerId);
  if (!peer) return;
  if (peer.statsTimer) clearInterval(peer.statsTimer);
  peer.pc.ontrack = null;
  peer.pc.onicecandidate = null;
  peer.pc.onicecandidateerror = null;
  peer.pc.oniceconnectionstatechange = null;
  peer.pc.onconnectionstatechange = null;
  peer.pc.onicegatheringstatechange = null;
  peer.audio.pause();
  peer.audio.srcObject = null;
  peer.audio.remove();
  peer.pc.close();
  state.voice.peers.delete(peerId);
  renderVoiceParticipants();
}

function handleVoicePacket(packet) {
  if (packet.type === 'voice-peers' && packet.room === state.voice.room) {
    state.voice.selfId = packet.selfId;
    if (Array.isArray(packet.iceServers) && packet.iceServers.length) state.voice.iceServers = packet.iceServers;
    state.voice.turnAvailable = Boolean(packet.turnAvailable) || state.voice.iceServers.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      return urls.some((url) => typeof url === 'string' && /^turns?:/i.test(url));
    });
    const peers = Array.isArray(packet.peers) ? packet.peers : [];
    setVoiceStatus(`#${state.voice.room} · участников: ${peers.length + 1}${state.voice.turnAvailable ? '' : ' · TURN не настроен (может мешать связь через разные сети)'}`, state.voice.turnAvailable ? 'online' : '');
    for (const peer of peers) {
      createPeerConnection(peer.peerId, peer.username, peer);
      // Новичок создаёт offer; существующие участники отвечают, избегая одновременных offer.
      startVoiceOffer(peer.peerId);
    }
    sendVoiceState();
    renderVoiceParticipants();
  } else if (packet.type === 'voice-peer-joined' && packet.room === state.voice.room) {
    if (Array.isArray(packet.iceServers) && packet.iceServers.length) state.voice.iceServers = packet.iceServers;
    if (packet.turnAvailable) state.voice.turnAvailable = true;
    createPeerConnection(packet.peer.peerId, packet.peer.username, packet.peer, packet.iceServers || state.voice.iceServers);
    setVoiceStatus(`${packet.peer.username || 'Участник'} подключается к голосовому…`, 'online');
  } else if (packet.type === 'voice-peer-left' && packet.room === state.voice.room) {
    removeVoicePeer(packet.peerId);
    setVoiceStatus(`#${state.voice.room} · участников: ${state.voice.peers.size + 1}`, 'online');
  } else if (packet.type === 'voice-state' && packet.room === state.voice.room) {
    const peer = state.voice.peers.get(packet.peerId);
    if (!peer) return;
    if (packet.username) peer.username = packet.username;
    peer.micMuted = Boolean(packet.micMuted);
    peer.deafened = Boolean(packet.deafened);
    peer.speaking = Boolean(packet.speaking) && !peer.micMuted;
    if (peer.micMuted) peer.speaking = false;
    renderVoiceParticipants();
  } else if (packet.type === 'voice-signal') {
    void handleVoiceSignal(packet);
  }
}

async function joinVoiceChannel() {
  const room = dom.voiceRoomInput.value.trim().toLowerCase();
  if (!/^[a-z0-9_-]{1,32}$/.test(room)) {
    setVoiceStatus('Название канала: латинские буквы, цифры, _ или -.', 'warning');
    return;
  }
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
    setVoiceStatus('Сначала дождитесь подключения к серверу.', 'warning');
    return;
  }
  if (state.voice.room === room) return;
  if (state.voice.room) await leaveVoiceChannel();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setVoiceStatus('Микрофон доступен только на localhost или HTTPS. Открой приложение через защищённый адрес.', 'warning');
    return;
  }

  dom.joinVoiceButton.disabled = true;
  setVoiceStatus('Запрашиваем доступ к микрофону…');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });

    // room задаём до отправки: voice-события могут прийти сразу после server ack.
    state.voice.room = room;
    state.voice.localStream = stream;
    state.voice.micMuted = false;
    state.voice.deafened = false;
    state.voice.audioPlaybackBlocked = false;
    dom.audioUnlockButton.hidden = true;
    state.voice.speaking = false;
    dom.voiceDockTitle.textContent = `Голосовой канал · #${room}`;
    updateVoiceControls();
    renderVoiceParticipants();
    startLocalSpeakingDetector();

    if (!sendPacket({ type: 'voice-join', room })) {
      await leaveVoiceChannel(false);
      setVoiceStatus('Нет соединения с сервером.', 'warning');
      return;
    }
    setVoiceStatus(`Подключаемся к #${room}…`, 'online');
  } catch (error) {
    console.warn('NEXUS microphone:', error);
    const reason = error && error.name === 'NotAllowedError'
      ? 'Нет доступа к микрофону. Разреши его в настройках браузера.'
      : error && error.name === 'NotFoundError'
        ? 'Микрофон не найден. Подключи устройство записи.'
        : 'Не удалось включить микрофон.';
    setVoiceStatus(reason, 'warning');
  } finally {
    dom.joinVoiceButton.disabled = Boolean(state.voice.room);
  }
}

async function leaveVoiceChannel(notifyServer = true) {
  if (notifyServer && state.voice.room) sendPacket({ type: 'voice-leave' });
  stopLocalSpeakingDetector();
  for (const peerId of Array.from(state.voice.peers.keys())) removeVoicePeer(peerId);
  if (state.voice.localStream) state.voice.localStream.getTracks().forEach((track) => track.stop());

  state.voice.room = null;
  state.voice.selfId = null;
  state.voice.localStream = null;
  state.voice.micMuted = false;
  state.voice.deafened = false;
  state.voice.audioPlaybackBlocked = false;
  state.voice.turnAvailable = false;
  dom.audioUnlockButton.hidden = true;
  state.voice.speaking = false;
  dom.joinVoiceButton.disabled = false;
  dom.joinVoiceButton.textContent = 'Подключиться к голосу';
  dom.voiceDock.hidden = true;
  dom.voiceParticipants.replaceChildren();
  updateVoiceControls();
  renderVoiceParticipants();
  setVoiceStatus('Ты пока не в голосовом канале');
}

function toggleMicrophone() {
  const stream = state.voice.localStream;
  if (!stream) return;
  state.voice.micMuted = !state.voice.micMuted;
  for (const track of stream.getAudioTracks()) track.enabled = !state.voice.micMuted;
  if (state.voice.micMuted) setLocalSpeaking(false);
  updateVoiceControls();
  sendVoiceState();
  renderVoiceParticipants();
}

function toggleDeafen() {
  if (!state.voice.room) return;
  state.voice.deafened = !state.voice.deafened;
  applyDeafenState();
  if (!state.voice.deafened) {
    for (const peer of state.voice.peers.values()) {
      if (peer.audio.srcObject) void playRemoteAudio(peer);
    }
  }
  updateVoiceControls();
  sendVoiceState();
  renderVoiceParticipants();
}

function updateProfileName() {
  const username = dom.usernameInput.value.trim().slice(0, 24) || 'Гость';
  state.username = username;
  localStorage.setItem('nexus-display-name', username);
  dom.profileAvatar.textContent = initials(username);
  if (state.socket && state.socket.readyState === WebSocket.OPEN) {
    sendPacket({ type: 'join', room: state.room, username });
    sendVoiceState();
  }
  renderVoiceParticipants();
}

function handleIncomingPacket(packet) {
  if (!packet || typeof packet !== 'object') return null;
  if (packet.type === 'heartbeat-ack') return null;
  if (packet.type === 'error') {
    const message = String(packet.message || 'Ошибка сервера');
    setStatus(message, 'offline');
    if (message.toLowerCase().includes('голос')) {
      setVoiceStatus(message, 'warning');
      if (message.includes('максимум') && state.voice.room) void leaveVoiceChannel(false);
    }
    return null;
  }
  if (packet.type === 'joined' && packet.room === state.room) return { kind: 'joined' };
  if (packet.type === 'message' && packet.room === state.room && packet.message) {
    return { kind: 'message', message: packet.message };
  }
  if (typeof packet.type === 'string' && packet.type.startsWith('voice-')) return { kind: 'voice', packet };
  return null;
}

function enqueueIncoming(data) {
  if (typeof data !== 'string') return;
  if (state.pendingEvents.length - state.pendingHead >= MAX_PENDING_EVENTS) {
    setStatus('Слишком большой поток сообщений', 'offline');
    return;
  }
  state.pendingEvents.push(data);
  if (!state.flushTimer) state.flushTimer = setTimeout(flushIncoming, FLUSH_DELAY_MS);
}

function flushIncoming() {
  state.flushTimer = 0;
  const stopAt = Math.min(state.pendingEvents.length, state.pendingHead + MAX_EVENTS_PER_FLUSH);
  const appendBatch = [];

  while (state.pendingHead < stopAt) {
    const raw = state.pendingEvents[state.pendingHead++];
    let packet;
    try {
      packet = JSON.parse(raw);
    } catch {
      continue;
    }
    const result = handleIncomingPacket(packet);
    if (!result) continue;

    if (result.kind === 'joined') {
      setStatus('Подключено', 'online');
      dom.sendButton.disabled = false;
      state.serverJoined = true;
    } else if (result.kind === 'message') {
      appendBatch.push(result.message);
    } else if (result.kind === 'voice') {
      handleVoicePacket(result.packet);
    }
  }

  if (appendBatch.length) {
    const room = state.room;
    virtualizer.append(appendBatch);
    localHistory.saveMessages(room, appendBatch)
      .then(updateLocalStorageLabel)
      .catch((error) => {
        console.warn('NEXUS local history save:', error);
        dom.localStorageStatus.textContent = 'Не удалось сохранить историю';
      });
  }

  if (state.pendingHead >= state.pendingEvents.length) {
    state.pendingEvents.length = 0;
    state.pendingHead = 0;
  } else {
    if (state.pendingHead > 512) {
      state.pendingEvents.splice(0, state.pendingHead);
      state.pendingHead = 0;
    }
    state.flushTimer = setTimeout(flushIncoming, 16);
  }
}

function connect() {
  setStatus('Подключение…');
  dom.sendButton.disabled = true;
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${scheme}//${location.host}/ws`);
  state.socket = socket;

  socket.addEventListener('open', () => {
    if (state.socket !== socket) return;
    state.reconnectDelay = 1_000;
    setStatus('Подключено', 'online');
    clearInterval(state.heartbeatTimer);
    // Heartbeat — небольшое сообщение раз в 25 секунд, чтобы reverse proxy не закрывал idle WSS.
    state.heartbeatTimer = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'heartbeat', ts: Date.now() }));
      }
    }, 25_000);
    joinCurrentRoom();
  });
  socket.addEventListener('message', (event) => enqueueIncoming(event.data));
  socket.addEventListener('close', () => {
    if (state.socket !== socket) return;
    clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = 0;
    dom.sendButton.disabled = true;
    setStatus('Соединение потеряно · переподключение…', 'offline');
    if (state.voice.room) void leaveVoiceChannel(false);
    const delay = state.reconnectDelay;
    state.reconnectDelay = Math.min(state.reconnectDelay * 2, 30_000);
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connect, delay);
  });
  socket.addEventListener('error', () => {});
}

dom.joinButton.addEventListener('click', joinCurrentRoom);
dom.composer.addEventListener('submit', (event) => {
  event.preventDefault();
  sendMessage();
});
dom.messageInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    sendMessage();
  }
});
dom.clearRoomHistoryButton.addEventListener('click', clearCurrentRoomHistory);
dom.clearAllHistoryButton.addEventListener('click', clearAllHistory);
dom.joinVoiceButton.addEventListener('click', joinVoiceChannel);
dom.leaveVoiceButton.addEventListener('click', () => leaveVoiceChannel());
dom.muteButton.addEventListener('click', toggleMicrophone);
dom.deafenButton.addEventListener('click', toggleDeafen);
dom.audioUnlockButton.addEventListener('click', () => { void unlockRemoteAudio(); });
dom.usernameInput.value = state.username;
dom.profileAvatar.textContent = initials(state.username);
dom.usernameInput.addEventListener('change', updateProfileName);
dom.usernameInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    dom.usernameInput.blur();
  }
});

for (const button of document.querySelectorAll('[data-room]')) {
  button.addEventListener('click', () => {
    dom.roomInput.value = button.dataset.room;
    joinCurrentRoom();
  });
}
for (const button of document.querySelectorAll('[data-voice-room]')) {
  button.addEventListener('click', () => {
    const room = button.dataset.voiceRoom;
    dom.voiceRoomInput.value = room;
    if (state.voice.room === room) void leaveVoiceChannel();
    else void joinVoiceChannel();
  });
}

localHistory.open()
  .then(updateLocalStorageLabel)
  .catch((error) => {
    console.warn('NEXUS IndexedDB unavailable:', error);
    dom.localStorageStatus.textContent = 'Локальная история недоступна';
  });

connect();
