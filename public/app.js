import { createCardElement, escapeHtml } from './cards.js';
import { VoiceCallManager } from './voice.js';

const STORAGE_NAME_KEY = 'lzo_player_name';
const STORAGE_TOKEN_PREFIX = 'lzo_token_';
const STORAGE_LAST_ROOM_KEY = 'lzo_last_room';
const STORAGE_SOUND_KEY = 'lzo_sound_enabled';

const appState = {
  ws: null,
  roomCode: null,
  playerId: null,
  token: null,
  room: null,
  selectedCardIds: new Set(),
  lastTurnMarker: null,
  lastRoundEndedAt: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  intentionalClose: false,
  pingTimer: null,
  soundEnabled: localStorage.getItem(STORAGE_SOUND_KEY) !== 'false',
  rulesEditorOpen: false,
  chatMessages: [],
  unreadChatCount: 0,
  speakingIds: new Set(),
};

const voiceManager = new VoiceCallManager({
  sendSignal: (payload) => sendMsg(payload),
  onStatusChange: () => renderVoiceControls(),
  onSpeakingChange: (speakingSet) => {
    appState.speakingIds = speakingSet;
    if (appState.room) {
      if (appState.room.phase === 'lobby') renderLobby(appState.room);
      else renderGame(appState.room);
    }
  },
  onError: (message) => showToast(message, true),
});

// --- DOM helper ---
const $ = (id) => document.getElementById(id);

// --- Web Audio SFX (zero external files needed) ---
let audioCtx = null;
function playTone(freq, duration = 0.08, type = 'sine', gainPeak = 0.07, delay = 0) {
  if (!appState.soundEnabled) return;
  try {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    const now = audioCtx.currentTime + delay;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  } catch {
    // Ignore audio errors on restricted devices
  }
}

const sfx = {
  tap: () => playTone(520, 0.05, 'triangle', 0.045),
  draw: () => playTone(380, 0.07, 'sine', 0.055),
  discard: () => {
    playTone(460, 0.06, 'triangle', 0.055);
    playTone(620, 0.07, 'triangle', 0.04, 0.04);
  },
  yourTurn: () => {
    playTone(587, 0.09, 'sine', 0.06);
    playTone(784, 0.13, 'sine', 0.055, 0.08);
  },
  roundWin: () => {
    playTone(523, 0.12, 'triangle', 0.06, 0);
    playTone(659, 0.12, 'triangle', 0.06, 0.1);
    playTone(784, 0.22, 'triangle', 0.07, 0.2);
  },
  error: () => playTone(200, 0.14, 'sawtooth', 0.04),
};

// --- Toast & Banner ---
let toastTimer = null;
function showToast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('toast-error', isError);
  el.classList.remove('hidden');
  if (isError) sfx.error();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 3600 : 2400);
}

function setConnBanner(visible, text = 'Reconnecting to room…') {
  const banner = $('conn-banner');
  $('conn-banner-text').textContent = text;
  banner.classList.toggle('hidden', !visible);
}

// --- View Switching ---
function showView(name) {
  $('view-home').classList.toggle('hidden', name !== 'home');
  $('view-lobby').classList.toggle('hidden', name !== 'lobby');
  $('view-game').classList.toggle('hidden', name !== 'game');
}

function openModal(id) {
  $(id)?.classList.remove('hidden');
}

function closeModal(id) {
  $(id)?.classList.add('hidden');
}

// --- Storage helpers ---
// Use sessionStorage for active per-tab token so two tabs in the same browser
// can play as separate players, while refreshes & Android tab reloads still reconnect!
function getTabToken(code) {
  return sessionStorage.getItem(STORAGE_TOKEN_PREFIX + code) || null;
}

function getResumeToken(code) {
  return getTabToken(code) || localStorage.getItem(STORAGE_TOKEN_PREFIX + code) || null;
}

function setStoredToken(code, token) {
  sessionStorage.setItem(STORAGE_TOKEN_PREFIX + code, token);
  localStorage.setItem(STORAGE_TOKEN_PREFIX + code, token);
  localStorage.setItem(STORAGE_LAST_ROOM_KEY, code);
}

function clearStoredToken(code) {
  if (!code) return;
  sessionStorage.removeItem(STORAGE_TOKEN_PREFIX + code);
  localStorage.removeItem(STORAGE_TOKEN_PREFIX + code);
}

function normalizeCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

function shareUrlForRoom(code) {
  return `${window.location.origin}/?room=${encodeURIComponent(code)}`;
}

function updateUrlRoomParam(code) {
  const url = new URL(window.location.href);
  if (code) {
    url.searchParams.set('room', code);
  } else {
    url.searchParams.delete('room');
  }
  window.history.replaceState({}, '', url.toString());
}

// --- WebSocket Connection ---
function clearTimers() {
  clearTimeout(appState.reconnectTimer);
  appState.reconnectTimer = null;
  clearInterval(appState.pingTimer);
  appState.pingTimer = null;
}

function disconnectSocket({ intentional = true } = {}) {
  appState.intentionalClose = intentional;
  if (intentional) {
    voiceManager.leaveCall({ notifyServer: false });
  }
  clearTimers();
  if (appState.ws) {
    try {
      appState.ws.close(1000, 'Client disconnect');
    } catch {
      // Ignore
    }
    appState.ws = null;
  }
  setConnBanner(false);
}

function sendMsg(payload) {
  if (!appState.ws || appState.ws.readyState !== WebSocket.OPEN) {
    showToast('Connection lost. Reconnecting…', true);
    return false;
  }
  appState.ws.send(JSON.stringify(payload));
  return true;
}

function connectToRoom({ roomCode, name, isCreate = false, tokenOverride = null, useResumeToken = false }) {
  disconnectSocket({ intentional: true });
  appState.intentionalClose = false;
  appState.roomCode = roomCode;
  appState.token =
    tokenOverride !== null
      ? tokenOverride
      : useResumeToken
        ? getResumeToken(roomCode)
        : null;

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws?room=${encodeURIComponent(roomCode)}`;

  setConnBanner(true, 'Connecting to table…');

  const ws = new WebSocket(wsUrl);
  appState.ws = ws;

  ws.addEventListener('open', () => {
    appState.reconnectAttempts = 0;
    setConnBanner(false);
    ws.send(
      JSON.stringify({
        type: 'join',
        name,
        token: appState.token,
        isCreate,
      })
    );

    // Lightweight keepalive ping (handled with zero wake cost on Cloudflare DO auto-response)
    clearInterval(appState.pingTimer);
    appState.pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send('ping');
      }
    }, 25000);
  });

  ws.addEventListener('message', (event) => {
    if (event.data === 'pong') return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'pong') return;

    if (msg.type === 'joined') {
      appState.playerId = msg.playerId;
      appState.token = msg.token;
      appState.roomCode = msg.roomCode;
      voiceManager.setMyPlayerId(msg.playerId);
      setStoredToken(msg.roomCode, msg.token);
      updateUrlRoomParam(msg.roomCode);
      if (Array.isArray(msg.chatHistory)) {
        appState.chatMessages = msg.chatHistory;
        appState.unreadChatCount = 0;
        renderChatMessages();
        renderChatBadges();
      }
      if (msg.reconnected) {
        showToast('Reconnected to your seat!');
      }
      return;
    }

    if (msg.type === 'chat' && msg.entry) {
      appState.chatMessages.push(msg.entry);
      if (appState.chatMessages.length > 40) appState.chatMessages = appState.chatMessages.slice(-40);
      renderChatMessages();
      const chatOpen = !$('modal-chat').classList.contains('hidden');
      if (!chatOpen && msg.entry.playerId !== appState.playerId) {
        appState.unreadChatCount += 1;
        renderChatBadges();
      }
      return;
    }

    if (msg.type === 'reaction') {
      showFloatingReaction(msg.name, msg.reaction);
      return;
    }

    if (msg.type === 'rtc_peer_joined') {
      voiceManager.handlePeerJoined(msg.playerId);
      return;
    }

    if (msg.type === 'rtc_peer_left') {
      voiceManager.handlePeerLeft(msg.playerId);
      return;
    }

    if (msg.type === 'rtc_signal') {
      voiceManager.handleSignal(msg);
      return;
    }

    if (msg.type === 'state') {
      handleRoomState(msg.state);
      return;
    }

    if (msg.type === 'error') {
      showToast(msg.message || 'Action rejected.', true);
      if (msg.code === 'ROOM_NOT_FOUND' || msg.code === 'ROOM_FULL' || msg.code === 'GAME_IN_PROGRESS') {
        disconnectSocket({ intentional: true });
        showView('home');
      }
      return;
    }

    if (msg.type === 'kicked') {
      disconnectSocket({ intentional: true });
      clearStoredToken(appState.roomCode);
      appState.room = null;
      appState.selectedCardIds.clear();
      updateUrlRoomParam(null);
      showView('home');
      showToast(msg.message || 'You were removed from the room.', true);
      return;
    }

    if (msg.type === 'replaced') {
      disconnectSocket({ intentional: true });
      appState.room = null;
      appState.selectedCardIds.clear();
      showView('home');
      showToast('This seat was opened in another tab.', true);
      return;
    }

    if (msg.type === 'left') {
      disconnectSocket({ intentional: true });
      clearStoredToken(appState.roomCode);
      appState.room = null;
      appState.selectedCardIds.clear();
      updateUrlRoomParam(null);
      refreshResumeBox();
      showView('home');
    }
  });

  ws.addEventListener('close', () => {
    clearInterval(appState.pingTimer);
    if (appState.intentionalClose) return;
    if (!appState.roomCode) return;

    const delay = Math.min(8000, 1000 * Math.pow(1.6, appState.reconnectAttempts));
    appState.reconnectAttempts += 1;
    setConnBanner(true, `Disconnected. Reconnecting in ${Math.round(delay / 1000)}s…`);

    appState.reconnectTimer = setTimeout(() => {
      if (!appState.intentionalClose && appState.roomCode) {
        const storedName = localStorage.getItem(STORAGE_NAME_KEY) || name || 'Player';
        connectToRoom({
          roomCode: appState.roomCode,
          name: storedName,
          isCreate: false,
          tokenOverride: appState.token,
        });
      }
    }, delay);
  });

  ws.addEventListener('error', () => {
    // Close event handles retry cleanly
  });
}

// --- API Actions ---
async function handleCreateRoom() {
  const name = $('player-name-input').value.trim();
  if (!name) {
    showToast('Please enter your name first.', true);
    $('player-name-input').focus();
    return;
  }
  localStorage.setItem(STORAGE_NAME_KEY, name);
  $('btn-create-room').disabled = true;
  try {
    const res = await fetch('/api/rooms', { method: 'POST' });
    const data = await res.json();
    if (!res.ok || !data.roomCode) {
      throw new Error(data.error || 'Could not create room.');
    }
    connectToRoom({ roomCode: data.roomCode, name, isCreate: true });
  } catch (err) {
    showToast(err.message || 'Could not connect to server.', true);
  } finally {
    $('btn-create-room').disabled = false;
  }
}

async function handleJoinRoom(explicitCode = null, { useResumeToken = false } = {}) {
  const name = $('player-name-input').value.trim();
  const code = normalizeCode(explicitCode || $('room-code-input').value);
  if (!name) {
    showToast('Please enter your name first.', true);
    $('player-name-input').focus();
    return;
  }
  if (code.length < 4) {
    showToast('Enter a valid 6-character room code.', true);
    $('room-code-input').focus();
    return;
  }
  localStorage.setItem(STORAGE_NAME_KEY, name);

  // Quick existence check so typos give an instant friendly message
  try {
    const check = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
    if (check.status === 404) {
      showToast(`Room ${code} was not found. Double-check the code.`, true);
      return;
    }
  } catch {
    // Proceed to WS attempt if status check failed temporarily
  }

  connectToRoom({ roomCode: code, name, isCreate: false, useResumeToken });
}

// --- State Sync & Rendering ---
function handleRoomState(room) {
  const prevRoom = appState.room;
  appState.room = room;

  // Prune any selected cards no longer in player's hand
  const handIds = new Set(room.yourHand.map((c) => c.id));
  for (const id of [...appState.selectedCardIds]) {
    if (!handIds.has(id)) appState.selectedCardIds.delete(id);
  }

  // Trigger subtle audio cue when it becomes your turn
  if (room.phase === 'playing' && room.round) {
    const marker = `${room.roundNumber}_${room.round.turnNumber}_${room.round.currentPlayerId}`;
    if (marker !== appState.lastTurnMarker) {
      appState.lastTurnMarker = marker;
      if (room.round.currentPlayerId === room.youId && prevRoom) {
        sfx.yourTurn();
        if (navigator.vibrate) navigator.vibrate(40);
      }
    }
  }

  // Sync WebRTC voice mesh with whoever is currently in voice
  voiceManager.syncPeers(room.players);
  renderVoiceControls();

  if (room.phase === 'lobby') {
    closeModal('modal-round-over');
    showView('lobby');
    renderLobby(room);
  } else {
    showView('game');
    renderGame(room);
    if (room.phase === 'round_over' && room.round?.result) {
      const endedAt = room.round.result.endedAt;
      if (endedAt !== appState.lastRoundEndedAt) {
        appState.lastRoundEndedAt = endedAt;
        sfx.roundWin();
      }
      renderRoundOverModal(room);
      openModal('modal-round-over');
    } else {
      closeModal('modal-round-over');
    }
  }
}

function renderRulesChips(rules) {
  const op = rules.leastComparison === 'lte' ? '≤' : '<';
  const chips = [
    rules.scoringMode === 'points' ? 'Classic Points' : '+1 / 0 / -1 Scoring',
    `${rules.cardsPerPlayer} cards dealt`,
    rules.powerCardEnabled ? 'Power Card = 0' : 'No Power Card',
    `LEAST ${op} ${rules.leastThreshold}`,
    rules.endRoundOnDeckEmpty ? 'Deck empty ends round' : 'Reshuffle deck',
    rules.allowQuickMatchDiscard ? 'Quick match ON' : 'Quick match OFF',
    rules.allowGroupDiscard ? 'Group discard ON' : 'Single discard only',
  ];
  if (rules.allowDrawFromDiscard) chips.push('Draw discard ON');
  if (rules.matchPointLimit > 0) chips.push(`Match target ${rules.matchPointLimit}`);
  return chips.map((c) => `<span class="rule-chip">${escapeHtml(c)}</span>`).join('');
}

function populateRulesForm(rules) {
  if ($('rule-scoring-mode')) $('rule-scoring-mode').value = rules.scoringMode || 'binary';
  $('rule-cards-per-player').value = rules.cardsPerPlayer;
  $('rule-least-threshold').value = rules.leastThreshold;
  $('rule-least-op').value = rules.leastComparison;
  $('rule-match-limit').value = rules.matchPointLimit;
  $('rule-max-players').value = String(rules.maxPlayers);
  $('rule-power-enabled').checked = Boolean(rules.powerCardEnabled);
  if ($('rule-deck-empty-end')) $('rule-deck-empty-end').checked = Boolean(rules.endRoundOnDeckEmpty);
  $('rule-quick-match').checked = Boolean(rules.allowQuickMatchDiscard);
  $('rule-group-discard').checked = Boolean(rules.allowGroupDiscard);
  $('rule-draw-discard').checked = Boolean(rules.allowDrawFromDiscard);
}

function renderLobby(room) {
  $('lobby-room-code').textContent = room.roomCode;
  $('lobby-code-big').textContent = room.roomCode;
  $('lobby-player-count').textContent = `${room.players.length}/${room.rules.maxPlayers}`;

  const resumedBanner = $('lobby-resumed-banner');
  if (resumedBanner) {
    const showResumed = room.scoreboardResumedFrom > 0 || room.roundNumber > 0;
    resumedBanner.classList.toggle('hidden', !showResumed);
    if (showResumed) {
      $('lobby-resumed-text').textContent =
        room.scoreboardResumedFrom > 0
          ? `Scoreboard resumed from your previous game (${room.roundNumber} round${room.roundNumber === 1 ? '' : 's'} played)!`
          : `Continuing match — ${room.roundNumber} round${room.roundNumber === 1 ? '' : 's'} played so far.`;
    }
  }

  const needMore = room.rules.minPlayers - room.players.length;
  $('lobby-wait-text').textContent =
    needMore > 0 ? `Need ${needMore} more player${needMore === 1 ? '' : 's'}` : 'Ready to play!';

  const list = $('lobby-players-list');
  list.innerHTML = '';
  for (const p of room.players) {
    const isSpeaking = appState.speakingIds.has(p.id);
    const li = document.createElement('li');
    li.className = `player-row${isSpeaking ? ' is-speaking' : ''}`;
    li.innerHTML = `
      <div class="player-avatar" style="background:${escapeHtml(p.avatarColor)}">${escapeHtml(p.name.charAt(0).toUpperCase())}</div>
      <div class="player-row-info">
        <div class="player-row-name">
          <span>${escapeHtml(p.name)}</span>
          ${p.isHost ? '<span class="chip chip-host">Host</span>' : ''}
          ${p.isYou ? '<span class="chip chip-you">You</span>' : ''}
          ${p.inVoice ? `<span class="chip ${p.muted ? 'chip-muted' : 'chip-voice'}">${p.muted ? '🔇 Muted' : '🎙 Live'}</span>` : ''}
          ${!p.connected ? '<span class="chip chip-offline">Offline</span>' : ''}
        </div>
        <div class="player-row-sub">Seat ${p.seat + 1}${room.roundNumber > 0 ? ` · ${p.totalScore} pts` : ''}</div>
      </div>
    `;
    if (room.isHost && !p.isYou) {
      const kickBtn = document.createElement('button');
      kickBtn.className = 'btn btn-danger btn-xs';
      kickBtn.type = 'button';
      kickBtn.textContent = 'Remove';
      kickBtn.addEventListener('click', () => {
        sendMsg({ type: 'kick_player', targetPlayerId: p.id });
      });
      li.appendChild(kickBtn);
    }
    list.appendChild(li);
  }

  $('lobby-rules-summary').innerHTML = renderRulesChips(room.rules);
  $('btn-toggle-rules-edit').classList.toggle('hidden', !room.isHost);
  if (!room.isHost) {
    appState.rulesEditorOpen = false;
  }
  $('rules-editor-form').classList.toggle('hidden', !appState.rulesEditorOpen);

  const startBtn = $('btn-start-game');
  startBtn.classList.toggle('hidden', !room.isHost);
  startBtn.disabled = room.players.length < room.rules.minPlayers;
  startBtn.textContent =
    room.players.length < room.rules.minPlayers
      ? `Waiting for ${room.rules.minPlayers - room.players.length} more…`
      : `Start Game (${room.players.length} Players)`;

  $('guest-waiting-pill').classList.toggle('hidden', room.isHost);
}

function renderGame(room) {
  const { round, rules } = room;
  if (!round) return;

  $('game-room-code').textContent = room.roomCode;
  $('game-round-badge').textContent = `R${room.roundNumber}`;

  const isYourTurn = room.phase === 'playing' && round.currentPlayerId === room.youId;
  const turnBanner = $('turn-banner');
  turnBanner.classList.toggle('is-your-turn', isYourTurn);

  if (room.phase === 'round_over') {
    turnBanner.textContent = 'Round Complete!';
  } else if (isYourTurn) {
    if (round.turnStep === 'action') {
      turnBanner.textContent = room.canQuickMatch
        ? `YOUR TURN · Draw or match ${round.topDiscard?.rank}!`
        : 'YOUR TURN · Draw a card';
    } else {
      turnBanner.textContent = 'YOUR TURN · Discard 1 or a rank group';
    }
  } else {
    turnBanner.textContent = `${round.currentPlayerName || 'Player'}'s turn…`;
  }

  // Opponents strip
  const oppStrip = $('opponents-strip');
  oppStrip.innerHTML = '';
  const opponents = room.players.filter((p) => !p.isYou);
  for (const opp of opponents) {
    const isSpeaking = appState.speakingIds.has(opp.id);
    const scoreClass = opp.totalScore > 0 ? ' is-positive' : opp.totalScore < 0 ? ' is-negative' : '';
    const scorePrefix = room.rules.scoringMode === 'binary' && opp.totalScore > 0 ? '+' : '';
    const scoreSuffix = room.rules.scoringMode === 'binary' ? '' : ' pts';
    const card = document.createElement('div');
    card.className = `opp-card${opp.isTurn ? ' opp-turn' : ''}${!opp.connected ? ' opp-offline' : ''}${isSpeaking ? ' opp-speaking' : ''}`;
    card.innerHTML = `
      <div class="opp-top">
        <div class="opp-avatar" style="background:${escapeHtml(opp.avatarColor)}">${escapeHtml(opp.name.charAt(0).toUpperCase())}</div>
        <span class="opp-name">${escapeHtml(opp.name)}${opp.isHost ? ' ♛' : ''}${opp.inVoice ? (opp.muted ? ' 🔇' : ' 🎙') : ''}</span>
      </div>
      <div class="opp-bottom">
        <span class="opp-cards-badge"><span class="mini-card-icon"></span>${opp.cardCount}</span>
        <span class="opp-score${scoreClass}">${scorePrefix}${opp.totalScore}${scoreSuffix}</span>
      </div>
      ${!opp.connected ? '<span class="chip chip-offline" style="width:fit-content">Offline</span>' : ''}
    `;

    // Safe recovery: allow host to skip a disconnected player who is blocking the turn
    if (room.isHost && opp.isTurn && !opp.connected && room.phase === 'playing') {
      const skipBtn = document.createElement('button');
      skipBtn.type = 'button';
      skipBtn.className = 'opp-skip-btn';
      skipBtn.textContent = 'Skip Turn';
      skipBtn.addEventListener('click', () => {
        sendMsg({ type: 'skip_disconnected', targetPlayerId: opp.id });
      });
      card.appendChild(skipBtn);
    }

    oppStrip.appendChild(card);
  }

  // Power card slot
  const powerSlot = $('power-card-slot');
  powerSlot.innerHTML = '';
  if (rules.powerCardEnabled && round.powerCard) {
    powerSlot.appendChild(
      createCardElement({ ...round.powerCard, isPowerCard: true }, { showPowerBadge: true })
    );
  } else {
    powerSlot.innerHTML = '<div class="empty-slot-placeholder">OFF</div>';
  }

  // Draw pile (+ low-deck tension warning)
  $('draw-pile-count').textContent = round.drawPileCount;
  const drawLabel = $('draw-pile-label');
  if (drawLabel) {
    const isLow = round.drawPileCount <= 3;
    drawLabel.classList.toggle('is-low-deck', isLow);
    drawLabel.innerHTML = isLow
      ? (round.drawPileCount === 0
          ? 'DECK EMPTY!'
          : `⚠ <span id="draw-pile-count">${round.drawPileCount}</span> LEFT!`)
      : `DECK (<span id="draw-pile-count">${round.drawPileCount}</span>)`;
  }
  const canDrawFromDeck = isYourTurn && round.turnStep === 'action';
  $('btn-draw-pile').disabled = !canDrawFromDeck;
  $('draw-tap-hint').classList.toggle('hidden', !canDrawFromDeck);

  // Discard pile
  $('discard-pile-count').textContent = round.discardPileCount;
  const discardSlot = $('discard-pile-slot');
  discardSlot.innerHTML = '';
  if (round.topDiscard) {
    const canDrawFromDiscard = isYourTurn && round.turnStep === 'action' && rules.allowDrawFromDiscard;
    discardSlot.appendChild(
      createCardElement(round.topDiscard, {
        showPowerBadge: true,
        onClick: canDrawFromDiscard
          ? () => {
              sfx.draw();
              sendMsg({ type: 'draw', source: 'discard' });
            }
          : null,
      })
    );
  } else {
    discardSlot.innerHTML = '<div class="empty-slot-placeholder">Empty</div>';
  }

  // Last action pill
  const latestEvent = room.events?.[room.events.length - 1];
  $('last-action-pill').textContent = latestEvent?.message || 'Game started!';

  // Hand total & LEAST hint
  const totalEl = $('your-hand-total');
  totalEl.textContent = room.yourHandTotal;
  totalEl.classList.toggle('is-least-ready', room.canCallLeast);
  const op = rules.leastComparison === 'lte' ? '≤' : '<';
  $('least-target-hint').textContent = `(${op} ${rules.leastThreshold} for LEAST)`;

  // Render player hand
  const handEl = $('player-hand');
  handEl.innerHTML = '';
  const topRank = round.topDiscard?.rank || null;

  for (const card of room.yourHand) {
    const isSelected = appState.selectedCardIds.has(card.id);
    const matchHint =
      isYourTurn &&
      round.turnStep === 'action' &&
      rules.allowQuickMatchDiscard &&
      topRank === card.rank &&
      !isSelected;

    const el = createCardElement(card, {
      selected: isSelected,
      matchHint,
      showPowerBadge: true,
      showNewBadge: card.isNewlyDrawn,
      showValue: true,
      onClick: () => handleCardTap(card),
    });
    handEl.appendChild(el);
  }

  updateSelectionAndActions(room);
}

function handleCardTap(card) {
  sfx.tap();
  if (appState.selectedCardIds.has(card.id)) {
    appState.selectedCardIds.delete(card.id);
  } else {
    const room = appState.room;
    // Smart mobile UX: tapping a different rank switches selection to that rank immediately
    if (room && appState.selectedCardIds.size > 0) {
      const firstId = [...appState.selectedCardIds][0];
      const firstCard = room.yourHand.find((c) => c.id === firstId);
      if (firstCard && firstCard.rank !== card.rank) {
        appState.selectedCardIds.clear();
      }
    }
    appState.selectedCardIds.add(card.id);
  }
  if (appState.room) {
    renderGame(appState.room);
  }
}

function updateSelectionAndActions(room) {
  const { round, rules } = room;
  const isYourTurn = room.phase === 'playing' && round?.currentPlayerId === room.youId;
  const selectedCards = room.yourHand.filter((c) => appState.selectedCardIds.has(c.id));
  const selectedCount = selectedCards.length;
  const selectedRank = selectedCount > 0 ? selectedCards[0].rank : null;
  const topRank = round?.topDiscard?.rank || null;

  const selStatus = $('selection-status');
  if (selectedCount > 0) {
    selStatus.textContent = `${selectedCount}× ${selectedRank} selected`;
  } else if (isYourTurn && round.turnStep === 'action' && room.canQuickMatch) {
    selStatus.textContent = `You have ${topRank}! Tap to match`;
  } else if (isYourTurn && round.turnStep === 'discard') {
    selStatus.textContent = 'Select card(s) of same rank';
  } else {
    selStatus.textContent = isYourTurn ? 'Your move' : 'Wait for your turn';
  }

  const drawBtn = $('btn-action-draw');
  const quickBtn = $('btn-action-quick-match');
  const discardBtn = $('btn-action-discard');
  const leastBtn = $('btn-action-least');

  const inActionStep = isYourTurn && round.turnStep === 'action';
  const inDiscardStep = isYourTurn && round.turnStep === 'discard';

  // Quick match option (before drawing, when selected cards match top discard rank)
  const canQuickWithSelection =
    inActionStep &&
    rules.allowQuickMatchDiscard &&
    selectedCount > 0 &&
    selectedRank === topRank &&
    (selectedCount === 1 || rules.allowGroupOnQuickMatch);

  drawBtn.classList.toggle('hidden', inDiscardStep || canQuickWithSelection);
  drawBtn.disabled = !inActionStep;

  quickBtn.classList.toggle('hidden', !canQuickWithSelection);
  if (canQuickWithSelection) {
    quickBtn.textContent =
      selectedCount > 1 ? `Match ${selectedCount}× ${selectedRank}` : `Match ${selectedRank} (No Draw)`;
  }

  discardBtn.classList.toggle('hidden', !inDiscardStep);
  const canDiscardSelection =
    inDiscardStep &&
    selectedCount > 0 &&
    (selectedCount === 1 || rules.allowGroupDiscard);
  discardBtn.disabled = !canDiscardSelection;
  discardBtn.textContent =
    selectedCount > 1 ? `Discard ${selectedCount}× ${selectedRank}` : selectedCount === 1 ? `Discard ${selectedRank}` : 'Discard Selected';

  leastBtn.disabled = !room.canCallLeast;
  leastBtn.textContent = room.canCallLeast ? `Call LEAST (${room.yourHandTotal})` : 'Call LEAST';
}

function spawnConfetti() {
  const layer = $('confetti-layer');
  if (!layer) return;
  layer.innerHTML = '';
  const colors = ['#10b981', '#34d399', '#fbbf24', '#f59e0b', '#38bdf8', '#f472b6', '#ffffff'];
  for (let i = 0; i < 36; i++) {
    const piece = document.createElement('div');
    piece.className = 'confetti-piece';
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.background = colors[i % colors.length];
    piece.style.animationDelay = `${Math.random() * 0.45}s`;
    piece.style.animationDuration = `${2.2 + Math.random() * 1.4}s`;
    layer.appendChild(piece);
  }
  setTimeout(() => { layer.innerHTML = ''; }, 3900);
}

function renderRoundOverModal(room) {
  const res = room.round?.result;
  if (!res) return;
  const isBinary = res.scoringMode !== 'points';

  if (res.reason === 'deck_empty') {
    $('round-over-tag').textContent = '🃏 DECK FINISHED';
  } else if (res.reason === 'zero_out') {
    $('round-over-tag').textContent = '⚡ ZERO OUT!';
  } else {
    $('round-over-tag').textContent = '🏆 LEAST CALLED!';
  }

  let winnerLine = 'Round Draw — All 0!';
  if (res.winnerNames.length > 1) {
    winnerLine = `${res.winnerNames.join(' & ')} Win (+1)!`;
  } else if (res.winnerNames.length === 1) {
    winnerLine = `${res.winnerNames[0]} Wins!`;
  } else if (res.callerCaught && isBinary) {
    winnerLine = `All Tied! ${res.callerName} Gets -1`;
  }
  $('round-over-title').textContent = winnerLine;

  let sub = res.outcomeSummary || '';
  if (res.matchEnded) {
    const matchWinners = room.players
      .filter((p) => res.matchWinnerIds.includes(p.id))
      .map((p) => p.name);
    sub += ` · Match Champion: ${matchWinners.join(' & ')}!`;
  }
  $('round-over-subtitle').textContent = sub;

  const container = $('round-over-scores');
  container.innerHTML = '';

  for (const row of res.scores) {
    const isPen = isBinary && row.roundScore < 0;
    const isWin = isBinary ? row.roundScore > 0 : row.isWinner;
    const deltaLabel = isBinary
      ? (row.roundScore > 0 ? `+${row.roundScore}` : `${row.roundScore}`)
      : `+${row.roundScore} pts`;
    const deltaClass = isBinary
      ? (row.roundScore > 0 ? 'delta-win' : row.roundScore < 0 ? 'delta-penalty' : 'delta-zero')
      : (row.isWinner ? 'delta-win' : 'delta-zero');
    const totalFmt = isBinary
      ? (row.totalScore > 0 ? `+${row.totalScore}` : `${row.totalScore}`)
      : `${row.totalScore} pts`;

    const div = document.createElement('div');
    div.className = `showdown-row${isWin ? ' is-winner' : ''}${isPen ? ' is-penalty' : ''}`;
    div.innerHTML = `
      <div class="showdown-top">
        <div class="showdown-name">
          <span>${isWin ? '🏆' : isPen ? '⚠️' : '•'}</span>
          <span>${escapeHtml(row.name)}</span>
          <span class="showdown-hand-pts">(hand: ${row.rawTotal})</span>
        </div>
        <div class="showdown-pts">
          <div class="score-delta-chip ${deltaClass}">${deltaLabel}</div>
          <div class="showdown-total-pts">Scoreboard: ${totalFmt}</div>
        </div>
      </div>
      <div class="showdown-cards"></div>
    `;
    const cardsEl = div.querySelector('.showdown-cards');
    if (row.hand.length === 0) {
      cardsEl.innerHTML = '<span class="chip chip-you">Empty Hand (0 pts!)</span>';
    } else {
      for (const c of row.hand) {
        cardsEl.appendChild(createCardElement(c, { mini: true, showPowerBadge: true }));
      }
    }
    container.appendChild(div);
  }

  if (res.winnerIds.length > 0 && res.endedAt === appState.lastRoundEndedAt) {
    spawnConfetti();
  }

  $('btn-next-round').classList.toggle('hidden', !room.isHost);
  $('btn-round-to-lobby').classList.toggle('hidden', !room.isHost);
  $('round-over-wait').classList.toggle('hidden', room.isHost);
  $('btn-menu-reset')?.classList.toggle('hidden', !room.isHost);
  $('btn-menu-lobby')?.classList.toggle('hidden', !room.isHost);
}

function renderScoreboardModal() {
  const room = appState.room;
  if (!room) return;
  const isBinary = room.rules.scoringMode !== 'points';

  const sorted = [...room.players].sort((a, b) =>
    isBinary ? b.totalScore - a.totalScore : a.totalScore - b.totalScore
  );
  $('scoreboard-table').innerHTML = sorted
    .map((p, i) => {
      const formatted = isBinary
        ? (p.totalScore > 0 ? `+${p.totalScore}` : `${p.totalScore}`)
        : `${p.totalScore} pts`;
      const cls = isBinary ? (p.totalScore > 0 ? 'delta-win' : p.totalScore < 0 ? 'delta-penalty' : 'delta-zero') : '';
      return `
      <div class="score-row">
        <div class="score-row-left">
          <span>${i === 0 ? '👑' : `${i + 1}.`}</span>
          <span>${escapeHtml(p.name)}${p.isYou ? ' (You)' : ''}</span>
        </div>
        <div class="${isBinary ? `score-delta-chip ${cls}` : 'score-row-total'}">${formatted}</div>
      </div>`;
    })
    .join('');

  const hist = $('round-history-list');
  if (!room.roundHistory || room.roundHistory.length === 0) {
    hist.innerHTML = '<div class="history-item">No completed rounds yet.</div>';
  } else {
    hist.innerHTML = [...room.roundHistory]
      .reverse()
      .map(
        (h) => `
        <div class="history-item">
          <strong>Round ${h.roundNumber}</strong> · ${escapeHtml(
            h.outcomeSummary ||
              `${h.winnerNames.join(' & ')} won (${h.reason === 'zero_out' ? 'Zero Out' : h.reason === 'deck_empty' ? 'Deck Finished' : 'LEAST'})`
          )}
        </div>`
      )
      .join('');
  }
}

function renderVoiceControls() {
  const inCall = voiceManager.inCall;
  const muted = voiceManager.muted;
  const count = (appState.room?.players || []).filter((p) => p.inVoice).length;

  // Lobby bar
  $('btn-lobby-voice-join')?.classList.toggle('hidden', inCall);
  $('btn-lobby-voice-mute')?.classList.toggle('hidden', !inCall);
  $('btn-lobby-voice-leave')?.classList.toggle('hidden', !inCall);
  if ($('btn-lobby-voice-mute')) {
    $('btn-lobby-voice-mute').textContent = muted ? '🔇 Unmute' : '🎙 Mute';
  }
  const lobbyCountEl = $('lobby-voice-count');
  if (lobbyCountEl) {
    lobbyCountEl.classList.toggle('hidden', count === 0);
    lobbyCountEl.textContent = `${count} in call`;
  }

  // Game topbar
  const gv = $('btn-game-voice');
  if (gv) {
    gv.classList.toggle('is-in-call', inCall);
    gv.textContent = inCall ? 'End' : '📞';
    gv.style.fontSize = inCall ? '0.62rem' : '';
    gv.title = inCall ? 'Leave voice call' : 'Join live voice call';
  }
  const gm = $('btn-game-mute');
  if (gm) {
    gm.classList.toggle('hidden', !inCall);
    gm.textContent = muted ? '🔇' : '🎙';
    gm.title = muted ? 'Unmute microphone' : 'Mute microphone';
  }

  // Chat modal voice box
  $('btn-chat-voice-join')?.classList.toggle('hidden', inCall);
  $('btn-chat-voice-mute')?.classList.toggle('hidden', !inCall);
  $('btn-chat-voice-leave')?.classList.toggle('hidden', !inCall);
  if ($('btn-chat-voice-mute')) {
    $('btn-chat-voice-mute').textContent = muted ? 'Unmute' : 'Mute';
  }
  const statusEl = $('chat-voice-status');
  if (statusEl) {
    if (inCall) {
      statusEl.textContent = `On live call (${count} in voice)${muted ? ' · Muted' : ' · Mic live'}`;
    } else if (count > 0) {
      statusEl.textContent = `${count} player${count === 1 ? '' : 's'} talking live`;
    } else {
      statusEl.textContent = 'Voice call off';
    }
  }
}

function renderChatBadges() {
  const n = appState.unreadChatCount;
  const lobbyBadge = $('lobby-chat-badge');
  if (lobbyBadge) {
    lobbyBadge.textContent = String(n);
    lobbyBadge.classList.toggle('hidden', n === 0);
  }
  const gameBadge = $('game-chat-badge');
  if (gameBadge) {
    gameBadge.classList.toggle('hidden', n === 0);
  }
}

function renderChatMessages() {
  const box = $('chat-messages');
  if (!box) return;
  if (appState.chatMessages.length === 0) {
    box.innerHTML = '<div class="chat-empty">No messages yet. Say hi to your table!</div>';
    return;
  }
  box.innerHTML = appState.chatMessages
    .map((m) => {
      const mine = m.playerId === appState.playerId;
      return `
        <div class="chat-msg${mine ? ' is-mine' : ''}">
          ${mine ? '' : `<span class="chat-msg-sender" style="color:${escapeHtml(m.avatarColor || '#34d399')}">${escapeHtml(m.name)}</span>`}
          <span class="chat-msg-text">${escapeHtml(m.text)}</span>
        </div>
      `;
    })
    .join('');
  box.scrollTop = box.scrollHeight;
}

function showFloatingReaction(senderName, reaction) {
  const layer = $('reaction-float-layer');
  if (!layer) return;
  const bubble = document.createElement('div');
  bubble.className = 'reaction-bubble';
  const offset = (Math.random() - 0.5) * 44; // Spread horizontally
  bubble.style.left = `calc(50% + ${offset}%)`;
  bubble.textContent = `${senderName}: ${reaction}`;
  layer.appendChild(bubble);
  setTimeout(() => bubble.remove(), 2250);
}

function openChatModal() {
  appState.unreadChatCount = 0;
  renderChatBadges();
  renderChatMessages();
  renderVoiceControls();
  openModal('modal-chat');
}

function refreshResumeBox() {
  const lastRoom = localStorage.getItem(STORAGE_LAST_ROOM_KEY);
  const hasToken = lastRoom && getResumeToken(lastRoom);
  $('resume-box').classList.toggle('hidden', !hasToken);
  if (hasToken) {
    $('resume-room-code').textContent = lastRoom;
  }
}

async function copyRoomCode() {
  const code = appState.room?.roomCode;
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    showToast(`Copied room code: ${code}`);
  } catch {
    showToast(`Room code: ${code}`);
  }
}

async function shareRoomLink() {
  const code = appState.room?.roomCode;
  if (!code) return;
  const url = shareUrlForRoom(code);
  if (navigator.share) {
    try {
      await navigator.share({
        title: 'Join my Least / Zero Out game!',
        text: `Join my card game room (${code}) on Least / Zero Out:`,
        url,
      });
      return;
    } catch {
      // User cancelled or share failed — fallback to copy
    }
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast('Invite link copied! Paste it in WhatsApp or chat.');
  } catch {
    showToast(`Share link: ${url}`);
  }
}

// --- Wire up events ---
function init() {
  // Pre-fill stored player name
  const savedName = localStorage.getItem(STORAGE_NAME_KEY);
  if (savedName) $('player-name-input').value = savedName;

  // Update sound icon
  $('btn-toggle-sound').textContent = appState.soundEnabled ? '🔊' : '🔇';

  // Home tabs
  const setTab = (tab) => {
    const isCreate = tab === 'create';
    $('tab-create').classList.toggle('active', isCreate);
    $('tab-join').classList.toggle('active', !isCreate);
    $('tab-create').setAttribute('aria-selected', String(isCreate));
    $('tab-join').setAttribute('aria-selected', String(!isCreate));
    $('panel-create').classList.toggle('hidden', !isCreate);
    $('panel-join').classList.toggle('hidden', isCreate);
  };
  $('tab-create').addEventListener('click', () => setTab('create'));
  $('tab-join').addEventListener('click', () => setTab('join'));

  // Room code auto-uppercase
  $('room-code-input').addEventListener('input', (e) => {
    e.target.value = normalizeCode(e.target.value);
  });

  // Home buttons
  $('btn-create-room').addEventListener('click', handleCreateRoom);
  $('btn-join-room').addEventListener('click', () => handleJoinRoom());
  $('room-code-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleJoinRoom();
  });
  $('player-name-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      if (!$('panel-join').classList.contains('hidden')) handleJoinRoom();
      else handleCreateRoom();
    }
  });
  $('btn-resume-room').addEventListener('click', () => {
    const code = localStorage.getItem(STORAGE_LAST_ROOM_KEY);
    if (code) handleJoinRoom(code, { useResumeToken: true });
  });

  // Check URL ?room=ABC234 for direct WhatsApp invite links
  const urlParams = new URLSearchParams(window.location.search);
  const invitedCode = normalizeCode(urlParams.get('room'));
  if (invitedCode.length >= 4) {
    setTab('join');
    $('room-code-input').value = invitedCode;
    // Only auto-reconnect if THIS specific tab already owns a seat (e.g. refresh / mobile tab reload)
    const tabToken = getTabToken(invitedCode);
    if (tabToken && savedName) {
      connectToRoom({ roomCode: invitedCode, name: savedName, isCreate: false, tokenOverride: tabToken });
    }
  }
  refreshResumeBox();

  // Lobby buttons
  $('btn-copy-code').addEventListener('click', copyRoomCode);
  $('btn-share-link').addEventListener('click', shareRoomLink);
  $('btn-lobby-leave').addEventListener('click', () => {
    sendMsg({ type: 'leave' });
  });
  $('btn-start-game').addEventListener('click', () => {
    sendMsg({ type: 'start_game' });
  });

  // Rules customization
  $('btn-toggle-rules-edit').addEventListener('click', () => {
    if (!appState.room) return;
    appState.rulesEditorOpen = !appState.rulesEditorOpen;
    if (appState.rulesEditorOpen) populateRulesForm(appState.room.rules);
    $('rules-editor-form').classList.toggle('hidden', !appState.rulesEditorOpen);
  });
  $('btn-cancel-rules').addEventListener('click', () => {
    appState.rulesEditorOpen = false;
    $('rules-editor-form').classList.add('hidden');
  });
  $('rules-editor-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const rules = {
      scoringMode: $('rule-scoring-mode')?.value || 'binary',
      cardsPerPlayer: Number($('rule-cards-per-player').value),
      leastThreshold: Number($('rule-least-threshold').value),
      leastComparison: $('rule-least-op').value,
      matchPointLimit: Number($('rule-match-limit').value),
      maxPlayers: Number($('rule-max-players').value),
      powerCardEnabled: $('rule-power-enabled').checked,
      endRoundOnDeckEmpty: Boolean($('rule-deck-empty-end')?.checked),
      allowQuickMatchDiscard: $('rule-quick-match').checked,
      allowGroupDiscard: $('rule-group-discard').checked,
      allowDrawFromDiscard: $('rule-draw-discard').checked,
    };
    sendMsg({ type: 'update_rules', rules });
    appState.rulesEditorOpen = false;
    $('rules-editor-form').classList.add('hidden');
  });

  $('btn-reset-scores-lobby')?.addEventListener('click', () => {
    sendMsg({ type: 'reset_match' });
    appState.rulesEditorOpen = false;
    $('rules-editor-form').classList.add('hidden');
    showToast('Scoreboard reset to 0–0.');
  });

  // Game actions
  const doDrawDeck = () => {
    sfx.draw();
    sendMsg({ type: 'draw', source: 'deck' });
  };
  $('btn-draw-pile').addEventListener('click', doDrawDeck);
  $('btn-action-draw').addEventListener('click', doDrawDeck);

  $('btn-action-quick-match').addEventListener('click', () => {
    const ids = [...appState.selectedCardIds];
    if (ids.length === 0) return;
    sfx.discard();
    sendMsg({ type: 'quick_discard', cardIds: ids });
    appState.selectedCardIds.clear();
  });

  $('btn-action-discard').addEventListener('click', () => {
    const ids = [...appState.selectedCardIds];
    if (ids.length === 0) return;
    sfx.discard();
    sendMsg({ type: 'discard', cardIds: ids });
    appState.selectedCardIds.clear();
  });

  $('btn-action-least').addEventListener('click', () => {
    sendMsg({ type: 'call_least' });
  });

  // Topbar & modals
  $('btn-toggle-sound').addEventListener('click', () => {
    appState.soundEnabled = !appState.soundEnabled;
    localStorage.setItem(STORAGE_SOUND_KEY, String(appState.soundEnabled));
    $('btn-toggle-sound').textContent = appState.soundEnabled ? '🔊' : '🔇';
    showToast(appState.soundEnabled ? 'Sound ON' : 'Sound OFF');
  });

  $('btn-open-scores').addEventListener('click', () => {
    renderScoreboardModal();
    openModal('modal-scores');
  });
  $('btn-game-menu').addEventListener('click', () => {
    $('btn-menu-reset')?.classList.toggle('hidden', !appState.room?.isHost);
    $('btn-menu-lobby')?.classList.toggle('hidden', !appState.room?.isHost);
    openModal('modal-menu');
  });
  $('btn-open-help-home').addEventListener('click', () => openModal('modal-help'));
  $('btn-lobby-help').addEventListener('click', () => openModal('modal-help'));
  $('btn-game-help').addEventListener('click', () => openModal('modal-help'));

  $('btn-menu-copy').addEventListener('click', () => {
    copyRoomCode();
    closeModal('modal-menu');
  });
  $('btn-menu-share').addEventListener('click', () => {
    shareRoomLink();
    closeModal('modal-menu');
  });
  $('btn-menu-lobby')?.addEventListener('click', () => {
    sendMsg({ type: 'back_to_lobby' });
    closeModal('modal-menu');
  });
  $('btn-menu-reset').addEventListener('click', () => {
    sendMsg({ type: 'reset_match' });
    closeModal('modal-menu');
    showToast('Scoreboard reset to 0–0.');
  });
  $('btn-menu-leave').addEventListener('click', () => {
    closeModal('modal-menu');
    voiceManager.leaveCall({ notifyServer: true });
    sendMsg({ type: 'leave' });
  });

  // Live Voice Call controls
  const doJoinVoice = async () => {
    const ok = await voiceManager.joinCall();
    if (ok) showToast('Joined live voice call!');
  };
  const doToggleMute = () => {
    const muted = voiceManager.toggleMute();
    showToast(muted ? 'Microphone muted' : 'Microphone live');
  };
  const doLeaveVoice = () => {
    voiceManager.leaveCall({ notifyServer: true });
    showToast('Left voice call');
  };

  $('btn-lobby-voice-join')?.addEventListener('click', doJoinVoice);
  $('btn-lobby-voice-mute')?.addEventListener('click', doToggleMute);
  $('btn-lobby-voice-leave')?.addEventListener('click', doLeaveVoice);
  $('btn-chat-voice-join')?.addEventListener('click', doJoinVoice);
  $('btn-chat-voice-mute')?.addEventListener('click', doToggleMute);
  $('btn-chat-voice-leave')?.addEventListener('click', doLeaveVoice);
  $('btn-game-voice')?.addEventListener('click', () => {
    if (voiceManager.inCall) doLeaveVoice();
    else doJoinVoice();
  });
  $('btn-game-mute')?.addEventListener('click', doToggleMute);

  // Live Chat & Reactions
  $('btn-lobby-chat')?.addEventListener('click', openChatModal);
  $('btn-game-chat')?.addEventListener('click', openChatModal);
  $('chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const text = input.value.trim();
    if (!text) return;
    sendMsg({ type: 'chat', text });
    input.value = '';
  });
  document.querySelectorAll('[data-reaction]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sfx.tap();
      sendMsg({ type: 'reaction', reaction: btn.dataset.reaction });
    });
  });

  $('btn-next-round').addEventListener('click', () => {
    appState.selectedCardIds.clear();
    sendMsg({ type: 'next_round' });
  });
  $('btn-round-to-lobby').addEventListener('click', () => {
    closeModal('modal-round-over');
    sendMsg({ type: 'back_to_lobby' });
  });

  // Close buttons & backdrop dismiss
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-overlay').forEach((overlay) => {
    if (overlay.id === 'modal-round-over') return; // Keep showdown open until next action
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) closeModal(overlay.id);
    });
  });

  // Reconnect quickly when returning to mobile browser tab
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && appState.roomCode && !appState.intentionalClose) {
      if (!appState.ws || appState.ws.readyState === WebSocket.CLOSED) {
        const storedName = localStorage.getItem(STORAGE_NAME_KEY) || 'Player';
        connectToRoom({
          roomCode: appState.roomCode,
          name: storedName,
          isCreate: false,
          tokenOverride: appState.token,
        });
      }
    }
  });
}

init();
