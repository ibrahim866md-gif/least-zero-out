import { computeGroupKey, generateRoomCode, normalizeRoomCode } from './config.js';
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
} from './engine.js';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function getRoomStub(env, code) {
  const id = env.GAME_ROOMS.idFromName(code);
  return env.GAME_ROOMS.get(id);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;

    // Health check endpoint
    if (pathname === '/api/health') {
      return json({ ok: true, runtime: 'cloudflare-workers-do' });
    }

    // ICE servers for WebRTC live voice call (free STUN always; optional CF Calls TURN via secrets)
    if (pathname === '/api/ice-servers' && request.method === 'GET') {
      const iceServers = [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ];
      if (env.TURN_TOKEN_ID && env.TURN_API_TOKEN) {
        try {
          const turnRes = await fetch(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_TOKEN_ID}/credentials/generate`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${env.TURN_API_TOKEN}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ ttl: 86400 }),
            }
          );
          if (turnRes.ok) {
            const turnData = await turnRes.json();
            if (turnData?.iceServers) {
              iceServers.push(turnData.iceServers);
            }
          }
        } catch {
          // Fall back silently to free STUN servers
        }
      }
      return json({ iceServers, turnEnabled: Boolean(env.TURN_TOKEN_ID && env.TURN_API_TOKEN) });
    }

    // Create a unique room code
    if (pathname === '/api/rooms' && request.method === 'POST') {
      let body = {};
      try {
        body = await request.json();
      } catch {
        // Empty body is fine
      }

      for (let attempt = 0; attempt < 8; attempt++) {
        const code = generateRoomCode();
        const stub = getRoomStub(env, code);
        const initRes = await stub.fetch(
          new Request('https://internal/init', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ roomCode: code, rules: body?.rules || {} }),
          })
        );
        if (initRes.status === 201) {
          return json({ ok: true, roomCode: code }, 201);
        }
      }
      return json({ ok: false, error: 'Could not allocate a unique room code. Please try again.' }, 503);
    }

    // Check room metadata before joining
    const roomMatch = pathname.match(/^\/api\/rooms\/([A-Za-z0-9]+)$/);
    if (roomMatch && request.method === 'GET') {
      const code = normalizeRoomCode(roomMatch[1]);
      if (code.length < 4) {
        return json({ exists: false, error: 'Invalid room code format.' }, 400);
      }
      const stub = getRoomStub(env, code);
      return stub.fetch(new Request('https://internal/status'));
    }

    // WebSocket endpoint for real-time gameplay
    if (pathname === '/ws') {
      const upgradeHeader = request.headers.get('Upgrade');
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade.', { status: 426 });
      }
      const code = normalizeRoomCode(url.searchParams.get('room'));
      if (code.length < 4) {
        return new Response('Invalid room code.', { status: 400 });
      }
      const stub = getRoomStub(env, code);
      return stub.fetch(request);
    }

    // Everything else is served from static assets (free & unmetered on Cloudflare)
    return env.ASSETS.fetch(request);
  },
};

/**
 * Authoritative multiplayer game room using Cloudflare Durable Objects (SQLite backend)
 * and the WebSocket Hibernation API for near-zero compute usage while idle.
 */
const ALLOWED_REACTIONS = new Set(['😂', '🔥', '😱', '👏', '⚡', '😎', 'Nice!', 'Hurry!', 'GG!']);

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.state = null;
    // Ephemeral chat buffer (persisted lightly in memory; optional reload-safe fallback)
    this.chatMessages = [];

    // Auto-reply to lightweight text pings without waking the DO from hibernation
    if (typeof this.ctx.setWebSocketAutoResponse === 'function') {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async loadState(roomCodeHint = null) {
    if (this.state) return this.state;
    const stored = await this.ctx.storage.get('state');
    if (stored) {
      this.state = stored;
      return this.state;
    }
    if (roomCodeHint) {
      this.state = createRoomState(roomCodeHint);
      return this.state;
    }
    return null;
  }

  async saveState() {
    if (!this.state) return;
    await this.ctx.storage.put('state', this.state);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Internal: initialize a fresh room if not yet used
    if (url.pathname === '/init' && request.method === 'POST') {
      const existing = await this.ctx.storage.get('state');
      if (existing && existing.players && existing.players.length > 0) {
        return json({ ok: false, exists: true }, 409);
      }
      const body = await request.json();
      const code = normalizeRoomCode(body.roomCode);
      this.state = createRoomState(code, body.rules || {});
      await this.saveState();
      return json({ ok: true, roomCode: code }, 201);
    }

    // Internal: public room status check
    if (url.pathname === '/status' && request.method === 'GET') {
      const st = await this.loadState();
      if (!st || st.players.length === 0) {
        return json({ exists: false }, 404);
      }
      return json({
        exists: true,
        roomCode: st.roomCode,
        phase: st.phase,
        playerCount: st.players.length,
        maxPlayers: st.rules.maxPlayers,
      });
    }

    // Internal: persistent scoreboard store (keyed by sorted player names)
    if (url.pathname === '/scoreboard' && request.method === 'GET') {
      const saved = await this.ctx.storage.get('scoreboard');
      if (!saved) return json({ exists: false }, 404);
      return json({ exists: true, snapshot: saved });
    }

    if (url.pathname === '/scoreboard' && request.method === 'PUT') {
      const snapshot = await request.json();
      await this.ctx.storage.put('scoreboard', snapshot);
      return json({ ok: true });
    }

    if (url.pathname === '/scoreboard' && request.method === 'DELETE') {
      await this.ctx.storage.delete('scoreboard');
      return json({ ok: true });
    }

    // WebSocket upgrade
    if (url.pathname === '/ws') {
      const code = normalizeRoomCode(url.searchParams.get('room'));
      await this.loadState(code);

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        roomCode: code,
        playerId: null,
      });

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response('Not found', { status: 404 });
  }

  sendTo(ws, payload) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Socket closed mid-send; close handler cleans it up
    }
  }

  getVoiceStatusMap() {
    const map = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() || {};
      if (meta.playerId) {
        map.set(meta.playerId, {
          inVoice: Boolean(meta.inVoice),
          muted: Boolean(meta.muted),
        });
      }
    }
    return map;
  }

  broadcastToAll(payload, excludePlayerId = null) {
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() || {};
      if (!meta.playerId) continue;
      if (excludePlayerId && meta.playerId === excludePlayerId) continue;
      this.sendTo(ws, payload);
    }
  }

  sendToPlayer(targetPlayerId, payload) {
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() || {};
      if (meta.playerId === targetPlayerId) {
        this.sendTo(ws, payload);
        return true;
      }
    }
    return false;
  }

  broadcastState() {
    if (!this.state) return;
    const voiceMap = this.getVoiceStatusMap();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      const meta = ws.deserializeAttachment() || {};
      if (!meta.playerId) continue;
      const view = serializeRoomForPlayer(this.state, meta.playerId);
      view.players = view.players.map((p) => {
        const v = voiceMap.get(p.id) || { inVoice: false, muted: false };
        return { ...p, inVoice: v.inVoice, muted: v.muted };
      });
      this.sendTo(ws, { type: 'state', state: view });
    }
  }

  kickSocketsForPlayer(targetPlayerId, reason = 'You were removed from the room by the host.') {
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() || {};
      if (meta.playerId === targetPlayerId) {
        this.sendTo(ws, { type: 'kicked', message: reason });
        ws.serializeAttachment({ ...meta, playerId: null });
        try {
          ws.close(1000, 'Kicked');
        } catch {
          // Ignore
        }
      }
    }
  }

  syncConnectedFlags() {
    if (!this.state) return;
    const activeIds = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment() || {};
      if (meta.playerId) activeIds.add(meta.playerId);
    }
    for (const p of this.state.players) {
      p.connected = activeIds.has(p.id);
    }
  }

  getScoreboardStub(groupKey) {
    if (!groupKey || !this.env?.GAME_ROOMS?.idFromName) return null;
    const id = this.env.GAME_ROOMS.idFromName(`SCOREBOARD__${groupKey}`);
    return this.env.GAME_ROOMS.get(id);
  }

  async tryResumeGroupScoreboard(st) {
    if (!st || st.phase !== 'lobby' || st.roundNumber > 0) return false;
    const groupKey = computeGroupKey(st.players);
    if (!groupKey) return false;
    const stub = this.getScoreboardStub(groupKey);
    if (!stub) return false;
    try {
      const res = await stub.fetch(new Request('https://internal/scoreboard'));
      if (!res.ok) return false;
      const data = await res.json();
      if (data?.exists && data.snapshot) {
        return applyScoreboardSnapshot(st, data.snapshot);
      }
    } catch {
      // Ignore scoreboard lookup errors gracefully
    }
    return false;
  }

  async saveGroupScoreboard(st) {
    const snapshot = exportScoreboardSnapshot(st);
    if (!snapshot) return;
    const stub = this.getScoreboardStub(snapshot.groupKey);
    if (!stub) return;
    try {
      await stub.fetch(
        new Request('https://internal/scoreboard', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(snapshot),
        })
      );
    } catch {
      // Ignore save failure gracefully
    }
  }

  async clearGroupScoreboard(st) {
    const groupKey = computeGroupKey(st.players);
    if (!groupKey) return;
    const stub = this.getScoreboardStub(groupKey);
    if (!stub) return;
    try {
      await stub.fetch(new Request('https://internal/scoreboard', { method: 'DELETE' }));
    } catch {
      // Ignore
    }
  }

  async webSocketMessage(ws, rawMessage) {
    if (typeof rawMessage !== 'string') return;
    if (rawMessage === 'ping') {
      this.sendTo(ws, { type: 'pong' });
      return;
    }

    let msg;
    try {
      msg = JSON.parse(rawMessage);
    } catch {
      this.sendTo(ws, { type: 'error', message: 'Malformed message.' });
      return;
    }

    const meta = ws.deserializeAttachment() || {};
    const st = await this.loadState(meta.roomCode);
    if (!st) {
      this.sendTo(ws, { type: 'error', message: 'Room not initialized.' });
      return;
    }

    if (msg.type === 'ping') {
      this.sendTo(ws, { type: 'pong' });
      return;
    }

    if (msg.type === 'join') {
      const res = joinOrReconnectPlayer(st, {
        name: msg.name,
        token: msg.token,
        isCreate: Boolean(msg.isCreate),
      });
      if (!res.ok) {
        this.sendTo(ws, { type: 'error', code: res.code, message: res.error });
        return;
      }

      // Close any stale duplicate socket belonging to the same playerId
      for (const other of this.ctx.getWebSockets()) {
        if (other !== ws) {
          const otherMeta = other.deserializeAttachment() || {};
          if (otherMeta.playerId === res.player.id) {
            this.sendTo(other, { type: 'replaced' });
            other.serializeAttachment({ ...otherMeta, playerId: null });
            try {
              other.close(4000, 'Reconnected on another tab');
            } catch {
              // Ignore
            }
          }
        }
      }

      ws.serializeAttachment({
        roomCode: st.roomCode,
        playerId: res.player.id,
        inVoice: false,
        muted: false,
      });

      this.syncConnectedFlags();
      if (!res.reconnected && st.phase === 'lobby' && st.players.length >= 2) {
        await this.tryResumeGroupScoreboard(st);
      }
      await this.saveState();

      this.sendTo(ws, {
        type: 'joined',
        roomCode: st.roomCode,
        playerId: res.player.id,
        token: res.token,
        reconnected: res.reconnected,
        chatHistory: this.chatMessages.slice(-40),
      });
      this.broadcastState();
      return;
    }

    // All actions below require an authenticated seat in this room
    const playerId = meta.playerId;
    if (!playerId || !st.players.some((p) => p.id === playerId)) {
      this.sendTo(ws, { type: 'error', message: 'Please join the room first.' });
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
      this.chatMessages.push(entry);
      if (this.chatMessages.length > 40) this.chatMessages = this.chatMessages.slice(-40);
      this.broadcastToAll({ type: 'chat', entry });
      return;
    }

    if (msg.type === 'reaction') {
      const reaction = String(msg.reaction || '').trim();
      if (!ALLOWED_REACTIONS.has(reaction)) return;
      const sender = st.players.find((p) => p.id === playerId);
      this.broadcastToAll({
        type: 'reaction',
        playerId,
        name: sender?.name || 'Player',
        reaction,
        ts: Date.now(),
      });
      return;
    }

    if (msg.type === 'rtc_join') {
      ws.serializeAttachment({ ...meta, inVoice: true, muted: Boolean(msg.muted) });
      this.broadcastState();
      this.broadcastToAll({ type: 'rtc_peer_joined', playerId }, playerId);
      return;
    }

    if (msg.type === 'rtc_mute') {
      ws.serializeAttachment({ ...meta, muted: Boolean(msg.muted) });
      this.broadcastState();
      return;
    }

    if (msg.type === 'rtc_leave') {
      ws.serializeAttachment({ ...meta, inVoice: false, muted: false });
      this.broadcastState();
      this.broadcastToAll({ type: 'rtc_peer_left', playerId }, playerId);
      return;
    }

    if (msg.type === 'rtc_signal') {
      const targetId = String(msg.toPlayerId || '');
      if (!targetId || targetId === playerId || !msg.data) return;
      this.sendToPlayer(targetId, {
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
      case 'reset_match':
        result = resetMatch(st, playerId);
        if (result.ok) {
          await this.clearGroupScoreboard(st);
        }
        break;
      case 'kick_player': {
        const host = st.players.find((p) => p.id === playerId);
        if (!host || !host.isHost) {
          result = { ok: false, error: 'Only the host can remove players.' };
        } else if (msg.targetPlayerId === playerId) {
          result = { ok: false, error: 'Use Leave Room to leave yourself.' };
        } else {
          result = removePlayer(st, msg.targetPlayerId, { kickedByHost: true });
          if (result.ok) {
            this.kickSocketsForPlayer(msg.targetPlayerId);
          }
        }
        break;
      }
      case 'leave': {
        result = removePlayer(st, playerId, { kickedByHost: false });
        ws.serializeAttachment({ ...meta, playerId: null });
        await this.saveState();
        this.sendTo(ws, { type: 'left' });
        this.broadcastState();
        try {
          ws.close(1000, 'Left room');
        } catch {
          // Ignore
        }
        return;
      }
      default:
        result = { ok: false, error: `Unsupported action: ${msg.type}` };
    }

    if (!result.ok) {
      this.sendTo(ws, { type: 'error', message: result.error });
      return;
    }

    this.syncConnectedFlags();
    if (st.phase === 'round_over') {
      await this.saveGroupScoreboard(st);
    }
    await this.saveState();
    this.broadcastState();
  }

  async handleSocketGone(ws) {
    const meta = ws.deserializeAttachment() || {};
    if (!meta.playerId) return;

    const st = await this.loadState(meta.roomCode);
    if (!st) return;

    // Check if another active socket already replaced this player
    const stillConnected = this.ctx.getWebSockets().some((other) => {
      if (other === ws) return false;
      const otherMeta = other.deserializeAttachment() || {};
      return otherMeta.playerId === meta.playerId;
    });

    if (!stillConnected) {
      if (meta.inVoice) {
        this.broadcastToAll({ type: 'rtc_peer_left', playerId: meta.playerId }, meta.playerId);
      }
      const changed = setPlayerConnected(st, meta.playerId, false);
      if (changed) {
        await this.saveState();
        this.broadcastState();
      }
    }
  }

  async webSocketClose(ws) {
    await this.handleSocketGone(ws);
  }

  async webSocketError(ws) {
    await this.handleSocketGone(ws);
  }
}
