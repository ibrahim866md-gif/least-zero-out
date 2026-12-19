/**
 * Zero-dependency Local Node.js Server for Least / Zero Out.
 * Runs the EXACT same authoritative game engine (src/engine.js) as Cloudflare Durable Objects.
 *
 * Usage:
 *   node server.js
 *   Then open http://localhost:8787
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeGroupKey, generateRoomCode, normalizeRoomCode } from './src/config.js';
import {
  applyScoreboardSnapshot,
  createRoomState,
  exportScoreboardSnapshot,
  joinOrReconnectPlayer,
  performCallLeast,
  performDiscard,
  performDraw,
  performQuickDiscard,
  performSkipDisconnected,
  removePlayer,
  resetMatch,
  serializeRoomForPlayer,
  setPlayerConnected,
  startRound,
  updateRules,
} from './src/engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

// In-memory room store: Map<roomCode, { state, clients: Set<WsClient>, chatMessages: Array }>
const ALLOWED_REACTIONS = new Set(['😂', '🔥', '😱', '👏', '⚡', '😎', 'Nice!', 'Hurry!', 'GG!']);
const SCOREBOARDS_FILE = path.join(__dirname, 'scoreboards.json');
const rooms = new Map();
const groupScoreboards = new Map();

function loadScoreboardsFromDisk() {
  try {
    if (fs.existsSync(SCOREBOARDS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(SCOREBOARDS_FILE, 'utf8'));
      for (const [k, v] of Object.entries(parsed || {})) {
        groupScoreboards.set(k, v);
      }
    }
  } catch {
    // Start fresh if corrupted
  }
}

function saveScoreboardsToDisk() {
  try {
    const obj = Object.fromEntries(groupScoreboards.entries());
    fs.writeFileSync(SCOREBOARDS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    // Ignore disk write issues
  }
}

loadScoreboardsFromDisk();

function getOrCreateRoom(code, ruleOverrides = {}) {
  let room = rooms.get(code);
  if (!room) {
    room = {
      state: createRoomState(code, ruleOverrides),
      clients: new Set(),
      chatMessages: [],
    };
    rooms.set(code, room);
  }
  return room;
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

// --- Minimal, rock-solid RFC 6455 WebSocket wrapper (zero external dependencies) ---

function encodeWsFrame(payload, opcode = 0x1) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function attachWsHandlers(socket, roomCode) {
  const client = {
    socket,
    roomCode,
    playerId: null,
    inVoice: false,
    muted: false,
    closed: false,
    send(payload) {
      if (this.closed || socket.destroyed) return;
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      try {
        socket.write(encodeWsFrame(text, 0x1));
      } catch {
        this.close();
      }
    },
    close(code = 1000, reason = '') {
      if (this.closed) return;
      this.closed = true;
      if (!socket.destroyed) {
        try {
          const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
          const payload = Buffer.alloc(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          socket.write(encodeWsFrame(payload, 0x8));
        } catch {
          // Ignore write errors on close
        }
        socket.end();
      }
    },
  };

  const room = getOrCreateRoom(roomCode);
  room.clients.add(client);

  let buffer = Buffer.alloc(0);
  let fragmentedChunks = [];
  let fragmentedOpcode = null;

  const cleanup = () => {
    if (client.closed) return;
    client.closed = true;
    room.clients.delete(client);
    if (client.playerId) {
      const stillConnected = [...room.clients].some((c) => c.playerId === client.playerId);
      if (!stillConnected) {
        if (client.inVoice) {
          broadcastToAll(room, { type: 'rtc_peer_left', playerId: client.playerId }, client.playerId);
        }
        const changed = setPlayerConnected(room.state, client.playerId, false);
        if (changed) broadcastRoom(room);
      }
    }
  };

  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) break;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) break;
        payloadLen = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      if (payloadLen > 1024 * 1024) {
        client.close(1009, 'Message too large');
        cleanup();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + payloadLen) break;

      const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buffer.subarray(offset + maskLen, offset + maskLen + payloadLen));
      buffer = buffer.subarray(offset + maskLen + payloadLen);

      if (masked && maskKey) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i % 4];
        }
      }

      if (opcode === 0x8) {
        cleanup();
        if (!socket.destroyed) socket.end();
        return;
      }
      if (opcode === 0x9) {
        if (!socket.destroyed) socket.write(encodeWsFrame(payload, 0xa));
        continue;
      }
      if (opcode === 0xa) {
        continue;
      }

      if (opcode === 0x0) {
        fragmentedChunks.push(payload);
        if (fin && fragmentedOpcode === 0x1) {
          const text = Buffer.concat(fragmentedChunks).toString('utf8');
          fragmentedChunks = [];
          fragmentedOpcode = null;
          handleClientMessage(room, client, text);
        }
      } else if (opcode === 0x1) {
        if (fin) {
          handleClientMessage(room, client, payload.toString('utf8'));
        } else {
          fragmentedOpcode = 0x1;
          fragmentedChunks = [payload];
        }
      }
    }
  });

  socket.on('end', cleanup);
  socket.on('close', cleanup);
  socket.on('error', cleanup);
}

function broadcastToAll(room, payload, excludePlayerId = null) {
  for (const c of room.clients) {
    if (!c.playerId || c.closed) continue;
    if (excludePlayerId && c.playerId === excludePlayerId) continue;
    c.send(payload);
  }
}

function sendToPlayer(room, targetPlayerId, payload) {
  for (const c of room.clients) {
    if (c.playerId === targetPlayerId && !c.closed) {
      c.send(payload);
      return true;
    }
  }
  return false;
}

function broadcastRoom(room) {
  const voiceMap = new Map();
  for (const c of room.clients) {
    if (c.playerId && !c.closed) {
      voiceMap.set(c.playerId, { inVoice: Boolean(c.inVoice), muted: Boolean(c.muted) });
    }
  }
  for (const c of room.clients) {
    if (!c.playerId || c.closed) continue;
    const view = serializeRoomForPlayer(room.state, c.playerId);
    view.players = view.players.map((p) => {
      const v = voiceMap.get(p.id) || { inVoice: false, muted: false };
      return { ...p, inVoice: v.inVoice, muted: v.muted };
    });
    c.send({ type: 'state', state: view });
  }
}

function handleClientMessage(room, client, raw) {
  if (raw === 'ping') {
    client.send('pong');
    return;
  }

  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    client.send({ type: 'error', message: 'Malformed message.' });
    return;
  }

  const st = room.state;

  if (msg.type === 'ping') {
    client.send({ type: 'pong' });
    return;
  }

  if (msg.type === 'join') {
    const res = joinOrReconnectPlayer(st, {
      name: msg.name,
      token: msg.token,
      isCreate: Boolean(msg.isCreate),
    });
    if (!res.ok) {
      client.send({ type: 'error', code: res.code, message: res.error });
      return;
    }

    // Close stale duplicate socket for same player
    for (const other of [...room.clients]) {
      if (other !== client && other.playerId === res.player.id) {
        other.send({ type: 'replaced' });
        other.playerId = null;
        other.close(4000, 'Reconnected elsewhere');
      }
    }

    client.playerId = res.player.id;
    client.inVoice = false;
    client.muted = false;
    if (!res.reconnected && st.phase === 'lobby' && st.roundNumber === 0 && st.players.length >= 2) {
      const gKey = computeGroupKey(st.players);
      if (gKey && groupScoreboards.has(gKey)) {
        applyScoreboardSnapshot(st, groupScoreboards.get(gKey));
      }
    }
    client.send({
      type: 'joined',
      roomCode: st.roomCode,
      playerId: res.player.id,
      token: res.token,
      reconnected: res.reconnected,
      chatHistory: room.chatMessages.slice(-40),
    });
    broadcastRoom(room);
    return;
  }

  const playerId = client.playerId;
  if (!playerId || !st.players.some((p) => p.id === playerId)) {
    client.send({ type: 'error', message: 'Please join the room first.' });
    return;
  }

  // --- Live Communications: Chat, Quick Reactions & WebRTC Voice Signaling ---
  if (msg.type === 'chat') {
    const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (!text) return;
    const sender = st.players.find((p) => p.id === playerId);
    const entry = {
      id: `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      playerId,
      name: sender?.name || 'Player',
      avatarColor: sender?.avatarColor || '#10b981',
      text,
      ts: Date.now(),
    };
    room.chatMessages.push(entry);
    if (room.chatMessages.length > 40) room.chatMessages = room.chatMessages.slice(-40);
    broadcastToAll(room, { type: 'chat', entry });
    return;
  }

  if (msg.type === 'reaction') {
    const reaction = String(msg.reaction || '').trim();
    if (!ALLOWED_REACTIONS.has(reaction)) return;
    const sender = st.players.find((p) => p.id === playerId);
    broadcastToAll(room, {
      type: 'reaction',
      playerId,
      name: sender?.name || 'Player',
      reaction,
      ts: Date.now(),
    });
    return;
  }

  if (msg.type === 'rtc_join') {
    client.inVoice = true;
    client.muted = Boolean(msg.muted);
    broadcastRoom(room);
    broadcastToAll(room, { type: 'rtc_peer_joined', playerId }, playerId);
    return;
  }

  if (msg.type === 'rtc_mute') {
    client.muted = Boolean(msg.muted);
    broadcastRoom(room);
    return;
  }

  if (msg.type === 'rtc_leave') {
    client.inVoice = false;
    client.muted = false;
    broadcastRoom(room);
    broadcastToAll(room, { type: 'rtc_peer_left', playerId }, playerId);
    return;
  }

  if (msg.type === 'rtc_signal') {
    const targetId = String(msg.toPlayerId || '');
    if (!targetId || targetId === playerId || !msg.data) return;
    sendToPlayer(room, targetId, {
      type: 'rtc_signal',
      fromPlayerId: playerId,
      data: msg.data,
    });
    return;
  }

  let result = { ok: false, error: 'Unknown action.' };
  switch (msg.type) {
    case 'update_rules':
      result = updateRules(st, playerId, msg.rules);
      break;
    case 'start_game':
      result = startRound(st, playerId, { isNextRound: false });
      break;
    case 'next_round':
      result = startRound(st, playerId, { isNextRound: true });
      break;
    case 'quick_discard':
      result = performQuickDiscard(st, playerId, msg.cardIds);
      break;
    case 'draw':
      result = performDraw(st, playerId, msg.source || 'deck');
      break;
    case 'discard':
      result = performDiscard(st, playerId, msg.cardIds);
      break;
    case 'call_least':
      result = performCallLeast(st, playerId);
      break;
    case 'skip_disconnected':
      result = performSkipDisconnected(st, playerId, msg.targetPlayerId);
      break;
    case 'back_to_lobby': {
      const host = st.players.find((p) => p.id === playerId);
      if (!host || !host.isHost) {
        result = { ok: false, error: 'Only the host can return to the lobby.' };
      } else {
        st.phase = 'lobby';
        st.round = null;
        st.players.forEach((p) => { p.hand = []; });
        result = { ok: true };
      }
      break;
    }
    case 'reset_match': {
      const gKey = computeGroupKey(st.players);
      result = resetMatch(st, playerId);
      if (result.ok && gKey) {
        groupScoreboards.delete(gKey);
        saveScoreboardsToDisk();
      }
      break;
    }
    case 'kick_player': {
      const host = st.players.find((p) => p.id === playerId);
      if (!host || !host.isHost) {
        result = { ok: false, error: 'Only the host can remove players.' };
      } else if (msg.targetPlayerId === playerId) {
        result = { ok: false, error: 'Use Leave Room to leave yourself.' };
      } else {
        result = removePlayer(st, msg.targetPlayerId, { kickedByHost: true });
        if (result.ok) {
          for (const other of [...room.clients]) {
            if (other.playerId === msg.targetPlayerId) {
              other.send({ type: 'kicked', message: 'You were removed from the room by the host.' });
              other.playerId = null;
              other.close(1000, 'Kicked');
            }
          }
        }
      }
      break;
    }
    case 'leave':
      removePlayer(st, playerId, { kickedByHost: false });
      client.playerId = null;
      client.send({ type: 'left' });
      broadcastRoom(room);
      client.close(1000, 'Left');
      return;
    default:
      result = { ok: false, error: `Unsupported action: ${msg.type}` };
  }

  if (!result.ok) {
    client.send({ type: 'error', message: result.error });
    return;
  }

  if (st.phase === 'round_over') {
    const snap = exportScoreboardSnapshot(st);
    if (snap) {
      groupScoreboards.set(snap.groupKey, snap);
      saveScoreboardsToDisk();
    }
  }

  broadcastRoom(room);
}

// --- HTTP server ---

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function serveStatic(req, res, pathname) {
  let reqPath = pathname === '/' ? '/index.html' : pathname;
  reqPath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, reqPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      // Fallback to index.html for SPA routes
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
        if (err2) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(html);
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME_TYPES[ext] || 'application/octet-stream',
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(content);
  });
}

export function createAppServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const { pathname } = url;

    if (pathname === '/api/health') {
      return sendJson(res, { ok: true, runtime: 'node-local', rooms: rooms.size });
    }

    if (pathname === '/api/ice-servers' && req.method === 'GET') {
      return sendJson(res, {
        iceServers: [
          { urls: 'stun:stun.cloudflare.com:3478' },
          { urls: 'stun:stun.l.google.com:19302' },
          { urls: 'stun:stun1.l.google.com:19302' },
        ],
        turnEnabled: false,
      });
    }

    if (pathname === '/api/rooms' && req.method === 'POST') {
      const body = await readBody(req);
      let code = generateRoomCode();
      while (rooms.has(code) && rooms.get(code).state.players.length > 0) {
        code = generateRoomCode();
      }
      getOrCreateRoom(code, body?.rules || {});
      return sendJson(res, { ok: true, roomCode: code }, 201);
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)$/);
    if (roomMatch && req.method === 'GET') {
      const code = normalizeRoomCode(roomMatch[1]);
      const room = rooms.get(code);
      if (!room || room.state.players.length === 0) {
        return sendJson(res, { exists: false }, 404);
      }
      return sendJson(res, {
        exists: true,
        roomCode: room.state.roomCode,
        phase: room.state.phase,
        playerCount: room.state.players.length,
        maxPlayers: room.state.rules.maxPlayers,
      });
    }

    serveStatic(req, res, pathname);
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    const code = normalizeRoomCode(url.searchParams.get('room'));
    if (!key || code.length < 4) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );

    attachWsHandlers(socket, code);
  });

  return server;
}

// Start server if executed directly
const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const server = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log(`\n  Least / Zero Out multiplayer server running at:`);
    console.log(`  → http://localhost:${PORT}\n`);
  });
}
