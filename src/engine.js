import { DEFAULT_RULES, RANKS, SUITS, computeGroupKey, sanitizeRules } from './config.js';

const AVATAR_COLORS = ['#10b981', '#38bdf8', '#f59e0b', '#f472b6', '#a78bfa'];

function randomInt(max) {
  if (max <= 1) return 0;
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    const limit = Math.floor(0xffffffff / max) * max;
    let value;
    do {
      globalThis.crypto.getRandomValues(buf);
      value = buf[0];
    } while (value >= limit);
    return value % max;
  }
  return Math.floor(Math.random() * max);
}

export function randomId(prefix = 'p') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${randomInt(1e9).toString(36)}`;
}

export function shuffle(cards) {
  const arr = cards.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function createDeck(deckCount = 1) {
  const deck = [];
  for (let d = 1; d <= deckCount; d++) {
    for (const suit of SUITS) {
      for (const rank of RANKS) {
        deck.push({
          id: `${d}_${suit}_${rank}`,
          suit,
          rank,
        });
      }
    }
  }
  return shuffle(deck);
}

export function getCardValue(card, rules, powerCard) {
  if (!card) return 0;
  if (rules.powerCardEnabled && powerCard && card.rank === powerCard.rank) {
    return rules.powerCardValue;
  }
  const val = rules.rankValues?.[card.rank];
  return Number.isFinite(val) ? val : 0;
}

export function getHandTotal(hand, rules, powerCard) {
  return hand.reduce((sum, card) => sum + getCardValue(card, rules, powerCard), 0);
}

export function canCallLeastWithTotal(total, rules) {
  if (rules.leastComparison === 'lte') {
    return total <= rules.leastThreshold;
  }
  return total < rules.leastThreshold;
}

export function createRoomState(roomCode, ruleOverrides = {}) {
  return {
    roomCode,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    phase: 'lobby', // 'lobby' | 'playing' | 'round_over'
    roundNumber: 0,
    rules: sanitizeRules(ruleOverrides),
    players: [], // Ordered by seat
    round: null,
    lastRoundStarterIndex: -1,
    roundHistory: [],
    scoreboardResumedFrom: 0, // > 0 when resumed from a previous game of the same players
    groupKey: null,
    version: 1,
    events: [], // Recent public action log entries
  };
}

export function exportScoreboardSnapshot(state) {
  const groupKey = computeGroupKey(state.players);
  if (!groupKey) return null;
  const scores = {};
  for (const p of state.players) {
    const key = p.name.trim().toLowerCase().replace(/\s+/g, ' ');
    scores[key] = {
      name: p.name,
      totalScore: p.totalScore || 0,
      roundsWon: p.roundsWon || 0,
      lastRoundScore: p.lastRoundScore ?? null,
    };
  }
  return {
    groupKey,
    playerNames: state.players.map((p) => p.name),
    roundNumber: state.roundNumber || 0,
    scores,
    roundHistory: (state.roundHistory || []).slice(-20),
    updatedAt: Date.now(),
  };
}

export function applyScoreboardSnapshot(state, snapshot) {
  if (!snapshot || !snapshot.scores || !snapshot.roundNumber) return false;
  const expectedKey = computeGroupKey(state.players);
  if (!expectedKey || snapshot.groupKey !== expectedKey) return false;

  let applied = false;
  for (const p of state.players) {
    const key = p.name.trim().toLowerCase().replace(/\s+/g, ' ');
    const saved = snapshot.scores[key];
    if (saved) {
      p.totalScore = Number(saved.totalScore) || 0;
      p.roundsWon = Number(saved.roundsWon) || 0;
      p.lastRoundScore = saved.lastRoundScore ?? null;
      applied = true;
    }
  }
  if (!applied) return false;

  state.roundNumber = Number(snapshot.roundNumber) || 0;
  state.roundHistory = Array.isArray(snapshot.roundHistory) ? snapshot.roundHistory.slice(-20) : [];
  state.scoreboardResumedFrom = state.roundNumber;
  state.groupKey = expectedKey;
  pushEvent(
    state,
    `Resumed previous scoreboard (${state.roundNumber} round${state.roundNumber === 1 ? '' : 's'} played)!`,
    'info'
  );
  touch(state);
  return true;
}

function touch(state) {
  state.updatedAt = Date.now();
  state.version = (state.version || 0) + 1;
}

function pushEvent(state, message, type = 'info') {
  state.events = state.events || [];
  state.events.push({
    id: randomId('ev'),
    ts: Date.now(),
    type,
    message,
  });
  if (state.events.length > 25) {
    state.events = state.events.slice(-25);
  }
}

export function sanitizeName(raw) {
  const cleaned = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
  return cleaned;
}

export function joinOrReconnectPlayer(state, { name, token, isCreate = false }) {
  const cleanName = sanitizeName(name);

  // Try reconnect by existing secret token first
  if (token) {
    const existing = state.players.find((p) => p.token === token);
    if (existing) {
      existing.connected = true;
      existing.lastSeen = Date.now();
      if (cleanName && state.phase === 'lobby') {
        existing.name = cleanName;
      }
      touch(state);
      return {
        ok: true,
        player: existing,
        token: existing.token,
        reconnected: true,
      };
    }
  }

  // New player joining
  if (!isCreate && state.players.length === 0) {
    return {
      ok: false,
      code: 'ROOM_NOT_FOUND',
      error: `Room ${state.roomCode} does not exist. Check the code or create a new room.`,
    };
  }

  if (!cleanName) {
    return {
      ok: false,
      code: 'INVALID_NAME',
      error: 'Please enter your name (1–18 characters).',
    };
  }

  if (state.phase !== 'lobby') {
    return {
      ok: false,
      code: 'GAME_IN_PROGRESS',
      error: 'This round has already started. Ask the host to wait or start a new room.',
    };
  }

  if (state.players.length >= state.rules.maxPlayers) {
    return {
      ok: false,
      code: 'ROOM_FULL',
      error: `Room is full (max ${state.rules.maxPlayers} players).`,
    };
  }

  // Make display names unique within the room
  let finalName = cleanName;
  const lowerNames = new Set(state.players.map((p) => p.name.toLowerCase()));
  if (lowerNames.has(finalName.toLowerCase())) {
    let suffix = 2;
    while (lowerNames.has(`${cleanName.slice(0, 15)} ${suffix}`.toLowerCase())) {
      suffix++;
    }
    finalName = `${cleanName.slice(0, 15)} ${suffix}`;
  }

  const newToken = randomId('tok');
  const playerId = randomId('p');
  const seat = state.players.length;
  const isHost = state.players.length === 0;

  const player = {
    id: playerId,
    token: newToken,
    name: finalName,
    avatarColor: AVATAR_COLORS[seat % AVATAR_COLORS.length],
    seat,
    isHost,
    connected: true,
    joinedAt: Date.now(),
    lastSeen: Date.now(),
    hand: [],
    totalScore: 0,
    lastRoundScore: null,
    roundsWon: 0,
  };

  state.players.push(player);
  pushEvent(state, `${finalName} joined the room.`, 'join');
  touch(state);

  return {
    ok: true,
    player,
    token: newToken,
    reconnected: false,
  };
}

export function setPlayerConnected(state, playerId, connected) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player) return false;
  if (player.connected === connected) return false;
  player.connected = connected;
  player.lastSeen = Date.now();
  touch(state);
  return true;
}

export function removePlayer(state, playerId, { kickedByHost = false } = {}) {
  const idx = state.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return { ok: false, error: 'Player not found.' };

  const [removed] = state.players.splice(idx, 1);

  // Re-index seats
  state.players.forEach((p, i) => {
    p.seat = i;
  });

  // Promote host if needed
  if (removed.isHost && state.players.length > 0) {
    const nextHost = state.players.find((p) => p.connected) || state.players[0];
    state.players.forEach((p) => {
      p.isHost = p.id === nextHost.id;
    });
    pushEvent(state, `${nextHost.name} is now the host.`, 'host');
  }

  // If game was in progress, handle turn index / player count safely
  if (state.phase === 'playing' && state.round) {
    if (state.players.length < state.rules.minPlayers) {
      state.phase = 'lobby';
      state.round = null;
      state.players.forEach((p) => {
        p.hand = [];
      });
      pushEvent(
        state,
        `${removed.name} left. Returned to lobby (need at least ${state.rules.minPlayers} players).`,
        'leave'
      );
    } else {
      // Return cards into draw pile (shuffled)
      if (removed.hand.length > 0) {
        state.round.drawPile = shuffle([...state.round.drawPile, ...removed.hand]);
      }
      if (idx < state.round.currentPlayerIndex) {
        state.round.currentPlayerIndex -= 1;
      } else if (idx === state.round.currentPlayerIndex) {
        state.round.currentPlayerIndex = state.round.currentPlayerIndex % state.players.length;
        state.round.turnStep = 'action';
        state.round.lastDrawnCardId = null;
      }
      pushEvent(state, `${removed.name} ${kickedByHost ? 'was removed' : 'left the game'}.`, 'leave');
    }
  } else {
    pushEvent(state, `${removed.name} ${kickedByHost ? 'was removed' : 'left the room'}.`, 'leave');
  }

  touch(state);
  return { ok: true, removed };
}

export function updateRules(state, playerId, overrides) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player || !player.isHost) {
    return { ok: false, error: 'Only the host can change game rules.' };
  }
  if (state.phase !== 'lobby' && state.phase !== 'round_over') {
    return { ok: false, error: 'Rules can only be changed between rounds.' };
  }

  const nextRules = sanitizeRules({
    ...state.rules,
    ...overrides,
    rankValues: {
      ...state.rules.rankValues,
      ...(overrides?.rankValues || {}),
    },
  });

  if (nextRules.maxPlayers < state.players.length) {
    return {
      ok: false,
      error: `Cannot set max players below current player count (${state.players.length}).`,
    };
  }

  state.rules = nextRules;
  pushEvent(state, `${player.name} updated the room rules.`, 'rules');
  touch(state);
  return { ok: true };
}

export function startRound(state, playerId, { isNextRound = false } = {}) {
  const player = state.players.find((p) => p.id === playerId);
  if (!player || !player.isHost) {
    return { ok: false, error: 'Only the host can start the round.' };
  }
  if (state.players.length < state.rules.minPlayers) {
    return {
      ok: false,
      error: `Need at least ${state.rules.minPlayers} players to start.`,
    };
  }
  if (!isNextRound && state.phase !== 'lobby') {
    return { ok: false, error: 'Game has already started.' };
  }
  if (isNextRound && state.phase !== 'round_over') {
    return { ok: false, error: 'Current round is not finished yet.' };
  }

  // Ensure enough cards exist for dealing + power card + initial discard + draw buffer
  const needed =
    state.players.length * state.rules.cardsPerPlayer + (state.rules.powerCardEnabled ? 2 : 1) + 1;
  const effectiveDeckCount = needed > 52 * state.rules.deckCount ? 2 : state.rules.deckCount;

  const deck = createDeck(effectiveDeckCount);

  // Deal cards round-robin
  for (const p of state.players) {
    p.hand = [];
  }
  for (let c = 0; c < state.rules.cardsPerPlayer; c++) {
    for (const p of state.players) {
      p.hand.push(deck.pop());
    }
  }

  const powerCard = state.rules.powerCardEnabled ? deck.pop() : null;
  const starterDiscard = deck.pop();

  // Decide starter player index
  let starterIndex = 0;
  if (state.roundNumber === 0) {
    starterIndex = 0;
  } else if (state.rules.starterMode === 'winner' && state.round?.result?.winnerIds?.length > 0) {
    const winIdx = state.players.findIndex((p) => p.id === state.round.result.winnerIds[0]);
    starterIndex = winIdx >= 0 ? winIdx : (state.lastRoundStarterIndex + 1) % state.players.length;
  } else {
    starterIndex = (state.lastRoundStarterIndex + 1) % state.players.length;
  }

  state.roundNumber += 1;
  state.lastRoundStarterIndex = starterIndex;
  state.phase = 'playing';
  state.round = {
    powerCard,
    drawPile: deck,
    discardPile: [starterDiscard],
    currentPlayerIndex: starterIndex,
    turnStep: 'action', // 'action' | 'discard'
    turnNumber: 1,
    lastDrawnCardId: null,
    lastAction: null,
    reshuffleCount: 0,
    result: null,
  };

  const starterName = state.players[starterIndex]?.name || 'Player 1';
  const powerNote = powerCard ? ` Power Card: ${powerCard.rank} (= ${state.rules.powerCardValue}).` : '';
  pushEvent(state, `Round ${state.roundNumber} started!${powerNote} ${starterName} goes first.`, 'round');
  touch(state);
  return { ok: true };
}

function getCurrentPlayer(state) {
  if (!state.round || state.phase !== 'playing') return null;
  return state.players[state.round.currentPlayerIndex] || null;
}

function getTopDiscard(state) {
  const pile = state.round?.discardPile || [];
  return pile.length > 0 ? pile[pile.length - 1] : null;
}

function ensureDrawPile(state) {
  if (!state.round) return false;
  if (state.round.drawPile.length > 0) return true;
  if (state.round.discardPile.length <= 1) return false;

  const top = state.round.discardPile.pop();
  const recycled = shuffle(state.round.discardPile);
  state.round.discardPile = [top];
  state.round.drawPile = recycled;
  state.round.reshuffleCount += 1;
  pushEvent(state, 'Discard pile reshuffled into the draw pile.', 'deck');
  return state.round.drawPile.length > 0;
}

function advanceTurn(state) {
  state.round.currentPlayerIndex = (state.round.currentPlayerIndex + 1) % state.players.length;
  state.round.turnStep = 'action';
  state.round.turnNumber += 1;
  state.round.lastDrawnCardId = null;
}

function finishRound(state, { callerId, reason }) {
  const { rules } = state;
  const { powerCard } = state.round;
  const isBinary = rules.scoringMode !== 'points';

  const rawScores = state.players.map((p) => {
    const rawTotal = getHandTotal(p.hand, rules, powerCard);
    return {
      playerId: p.id,
      name: p.name,
      avatarColor: p.avatarColor,
      rawTotal,
      penalty: 0,
      roundScore: 0,
      outcome: 'zero', // 'win' (+1) | 'zero' (0) | 'penalty' (-1)
      hand: p.hand.map((c) => ({
        ...c,
        value: getCardValue(c, rules, powerCard),
        isPowerCard: Boolean(rules.powerCardEnabled && powerCard && c.rank === powerCard.rank),
      })),
    };
  });

  const minRaw = Math.min(...rawScores.map((s) => s.rawTotal));
  const lowestPlayers = rawScores.filter((s) => s.rawTotal === minRaw);
  const callerScore = callerId ? rawScores.find((s) => s.playerId === callerId) : null;
  const allTiedAtMin = lowestPlayers.length === rawScores.length;

  let callerCaught = false;
  let outcomeSummary = '';
  let winnerIds = [];

  if (isBinary) {
    // EXACT +1 / 0 / -1 SCORING SYSTEM:
    // - Deck finishes (nobody called LEAST): unique lowest gets +1, everyone else 0; 2+ tie -> everybody 0
    // - Caller called LEAST (or Zero Out):
    //     * Caller unique lowest -> caller +1, others 0
    //     * Caller tied with ALL players -> caller -1, everyone else 0
    //     * Caller tied with some (not all) -> caller 0, tied other player(s) +1, rest 0
    //     * Someone strictly lower beat caller -> lowest non-caller(s) +1, everyone else 0
    if (reason === 'deck_empty' || !callerScore) {
      if (lowestPlayers.length === 1) {
        lowestPlayers[0].roundScore = 1;
        lowestPlayers[0].outcome = 'win';
        winnerIds = [lowestPlayers[0].playerId];
        outcomeSummary = `Deck finished — ${lowestPlayers[0].name} had the lowest (${minRaw} pts) and earns +1!`;
      } else {
        winnerIds = [];
        const tiedNames = lowestPlayers.map((s) => s.name).join(' & ');
        outcomeSummary = `Deck finished in a tie (${tiedNames} at ${minRaw} pts) — everybody gets 0!`;
      }
    } else if (lowestPlayers.length === 1 && lowestPlayers[0].playerId === callerScore.playerId) {
      // Caller is the sole winner
      callerScore.roundScore = 1;
      callerScore.outcome = 'win';
      winnerIds = [callerScore.playerId];
      outcomeSummary = `${callerScore.name} had the lowest (${minRaw} pts) and earns +1!`;
    } else if (callerScore.rawTotal === minRaw && allTiedAtMin) {
      // Caller tied with ALL other players -> caller gets -1, everyone else 0
      callerCaught = true;
      callerScore.roundScore = -1;
      callerScore.outcome = 'penalty';
      callerScore.penalty = -1;
      winnerIds = [];
      outcomeSummary = `${callerScore.name} tied with EVERY player (${minRaw} pts) — ${callerScore.name} gets -1, all others 0!`;
    } else if (callerScore.rawTotal === minRaw) {
      // Caller tied with some (at least one other player, NOT all players) -> caller 0, tied opponent(s) +1
      callerCaught = true;
      const otherTied = lowestPlayers.filter((s) => s.playerId !== callerScore.playerId);
      for (const s of otherTied) {
        s.roundScore = 1;
        s.outcome = 'win';
      }
      winnerIds = otherTied.map((s) => s.playerId);
      const otherNames = otherTied.map((s) => s.name).join(' & ');
      outcomeSummary = `${callerScore.name} tied with ${otherNames} (${minRaw} pts) — ${callerScore.name} gets 0, ${otherNames} ${otherTied.length > 1 ? 'get' : 'gets'} +1!`;
    } else {
      // Someone strictly beat the caller
      callerCaught = true;
      for (const s of lowestPlayers) {
        s.roundScore = 1;
        s.outcome = 'win';
      }
      winnerIds = lowestPlayers.map((s) => s.playerId);
      const winNames = lowestPlayers.map((s) => s.name).join(' & ');
      outcomeSummary = `${winNames} beat ${callerScore.name} (${minRaw} vs ${callerScore.rawTotal} pts) — ${winNames} ${lowestPlayers.length > 1 ? 'get' : 'gets'} +1!`;
    }
  } else {
    // Optional classic points mode (lowest cumulative points wins)
    for (const s of rawScores) {
      s.roundScore = s.rawTotal;
    }
    if (reason === 'least' && callerScore && rules.wrongCallPenalty > 0) {
      const othersAtOrBelow = rawScores.filter(
        (s) =>
          s.playerId !== callerId &&
          (rules.tieBreaksAgainstCaller ? s.rawTotal <= callerScore.rawTotal : s.rawTotal < callerScore.rawTotal)
      );
      if (othersAtOrBelow.length > 0) {
        callerCaught = true;
        callerScore.penalty = rules.wrongCallPenalty;
        callerScore.roundScore = callerScore.rawTotal + rules.wrongCallPenalty;
      }
    }
    const minFinal = Math.min(...rawScores.map((s) => s.roundScore));
    winnerIds = rawScores.filter((s) => s.roundScore === minFinal).map((s) => s.playerId);
    for (const s of rawScores) {
      s.outcome = winnerIds.includes(s.playerId) ? 'win' : 'zero';
    }
    const winNames = rawScores.filter((s) => winnerIds.includes(s.playerId)).map((s) => s.name).join(' & ');
    outcomeSummary = `${winNames} won Round ${state.roundNumber} with ${minFinal} pts!`;
  }

  // Update cumulative totals
  for (const s of rawScores) {
    const p = state.players.find((pl) => pl.id === s.playerId);
    if (p) {
      p.lastRoundScore = s.roundScore;
      p.totalScore += s.roundScore;
      if (winnerIds.includes(p.id)) {
        p.roundsWon += 1;
      }
      s.totalScore = p.totalScore;
      s.isWinner = winnerIds.includes(p.id);
    }
  }

  const callerName = callerId ? state.players.find((p) => p.id === callerId)?.name || 'A player' : 'Deck';
  const winnerNames = rawScores.filter((s) => s.isWinner).map((s) => s.name);

  // Check optional match target
  let matchEnded = false;
  let matchWinnerIds = [];
  if (rules.matchPointLimit > 0) {
    if (isBinary) {
      const topScore = Math.max(...state.players.map((p) => p.totalScore));
      if (topScore >= rules.matchPointLimit) {
        matchEnded = true;
        matchWinnerIds = state.players.filter((p) => p.totalScore === topScore).map((p) => p.id);
      }
    } else if (state.players.some((p) => p.totalScore >= rules.matchPointLimit)) {
      matchEnded = true;
      const bestMatchScore = Math.min(...state.players.map((p) => p.totalScore));
      matchWinnerIds = state.players.filter((p) => p.totalScore === bestMatchScore).map((p) => p.id);
    }
  }

  const sortedScores = isBinary
    ? rawScores.sort((a, b) => b.roundScore - a.roundScore || a.rawTotal - b.rawTotal)
    : rawScores.sort((a, b) => a.roundScore - b.roundScore || a.rawTotal - b.rawTotal);

  const result = {
    roundNumber: state.roundNumber,
    scoringMode: isBinary ? 'binary' : 'points',
    reason, // 'least' | 'zero_out' | 'deck_empty'
    callerId: callerId || null,
    callerName,
    callerCaught,
    minRaw,
    winnerIds,
    winnerNames,
    outcomeSummary,
    matchEnded,
    matchWinnerIds,
    scores: sortedScores,
    powerCard,
    endedAt: Date.now(),
  };

  state.round.result = result;
  state.phase = 'round_over';
  state.groupKey = computeGroupKey(state.players);
  state.roundHistory.push({
    roundNumber: state.roundNumber,
    reason,
    callerName,
    winnerNames,
    outcomeSummary,
    powerRank: powerCard?.rank || null,
    scores: sortedScores.map((s) => ({
      name: s.name,
      rawTotal: s.rawTotal,
      roundScore: s.roundScore,
      totalScore: s.totalScore,
    })),
  });
  if (state.roundHistory.length > 25) {
    state.roundHistory = state.roundHistory.slice(-25);
  }

  pushEvent(state, outcomeSummary, 'win');
  touch(state);
}

function validateCardSelection(player, cardIds) {
  if (!Array.isArray(cardIds) || cardIds.length === 0) {
    return { ok: false, error: 'Select at least one card to discard.' };
  }
  const uniqueIds = new Set(cardIds);
  if (uniqueIds.size !== cardIds.length) {
    return { ok: false, error: 'Duplicate card selection is not allowed.' };
  }
  const cards = [];
  for (const id of cardIds) {
    const found = player.hand.find((c) => c.id === id);
    if (!found) {
      return { ok: false, error: 'You do not hold one of the selected cards.' };
    }
    cards.push(found);
  }
  const targetRank = cards[0].rank;
  if (!cards.every((c) => c.rank === targetRank)) {
    return { ok: false, error: 'All discarded cards in a group must have the same rank.' };
  }
  return { ok: true, cards, rank: targetRank };
}

export function performQuickDiscard(state, playerId, cardIds) {
  if (state.phase !== 'playing' || !state.round) {
    return { ok: false, error: 'No active round.' };
  }
  const current = getCurrentPlayer(state);
  if (!current || current.id !== playerId) {
    return { ok: false, error: 'It is not your turn.' };
  }
  if (state.round.turnStep !== 'action') {
    return { ok: false, error: 'You already drew a card. Discard one or a matching rank group.' };
  }
  if (!state.rules.allowQuickMatchDiscard) {
    return { ok: false, error: 'Matching without drawing is disabled in this room.' };
  }

  const topDiscard = getTopDiscard(state);
  if (!topDiscard) {
    return { ok: false, error: 'No previous discard card to match.' };
  }

  const sel = validateCardSelection(current, cardIds);
  if (!sel.ok) return sel;

  if (sel.rank !== topDiscard.rank) {
    return {
      ok: false,
      error: `Quick discard must match the top discard rank (${topDiscard.rank}). Otherwise draw a card first.`,
    };
  }
  if (sel.cards.length > 1 && !state.rules.allowGroupOnQuickMatch) {
    return { ok: false, error: 'Only 1 matching card can be quick-discarded in this room.' };
  }

  const idSet = new Set(cardIds);
  current.hand = current.hand.filter((c) => !idSet.has(c.id));
  state.round.discardPile.push(...sel.cards);
  state.round.lastAction = {
    playerId: current.id,
    playerName: current.name,
    kind: 'quick_discard',
    rank: sel.rank,
    count: sel.cards.length,
    cards: sel.cards,
    ts: Date.now(),
  };

  const plural = sel.cards.length > 1 ? `${sel.cards.length}× ${sel.rank}` : `${sel.rank}`;
  pushEvent(state, `${current.name} matched ${plural} without drawing!`, 'move');

  if (current.hand.length === 0 && state.rules.autoZeroOutOnEmptyHand) {
    finishRound(state, { callerId: current.id, reason: 'zero_out' });
    return { ok: true, endedRound: true };
  }

  if (state.rules.endRoundOnDeckEmpty && state.round.drawPile.length === 0) {
    finishRound(state, { callerId: null, reason: 'deck_empty' });
    return { ok: true, endedRound: true };
  }

  advanceTurn(state);
  touch(state);
  return { ok: true, endedRound: false };
}

export function performDraw(state, playerId, source = 'deck') {
  if (state.phase !== 'playing' || !state.round) {
    return { ok: false, error: 'No active round.' };
  }
  const current = getCurrentPlayer(state);
  if (!current || current.id !== playerId) {
    return { ok: false, error: 'It is not your turn.' };
  }
  if (state.round.turnStep !== 'action') {
    return { ok: false, error: 'You already drew a card this turn.' };
  }

  let drawnCard = null;
  if (source === 'discard') {
    if (!state.rules.allowDrawFromDiscard) {
      return { ok: false, error: 'Drawing from the discard pile is disabled in this room.' };
    }
    if (state.round.discardPile.length === 0) {
      return { ok: false, error: 'Discard pile is empty.' };
    }
    drawnCard = state.round.discardPile.pop();
  } else {
    if (state.round.drawPile.length === 0) {
      if (state.rules.endRoundOnDeckEmpty) {
        finishRound(state, { callerId: null, reason: 'deck_empty' });
        return { ok: true, endedRound: true };
      }
      if (!ensureDrawPile(state)) {
        finishRound(state, { callerId: null, reason: 'deck_empty' });
        return { ok: true, endedRound: true };
      }
    }
    drawnCard = state.round.drawPile.pop();
  }

  current.hand.push(drawnCard);
  state.round.turnStep = 'discard';
  state.round.lastDrawnCardId = drawnCard.id;
  state.round.lastAction = {
    playerId: current.id,
    playerName: current.name,
    kind: source === 'discard' ? 'draw_discard' : 'draw_deck',
    card: source === 'discard' ? drawnCard : null, // Never leak deck-drawn card!
    ts: Date.now(),
  };

  pushEvent(
    state,
    `${current.name} drew a card${source === 'discard' ? ` (${drawnCard.rank}) from discard` : ''}.`,
    'move'
  );
  touch(state);
  return { ok: true, drawnCard };
}

export function performDiscard(state, playerId, cardIds) {
  if (state.phase !== 'playing' || !state.round) {
    return { ok: false, error: 'No active round.' };
  }
  const current = getCurrentPlayer(state);
  if (!current || current.id !== playerId) {
    return { ok: false, error: 'It is not your turn.' };
  }
  if (state.round.turnStep !== 'discard') {
    return {
      ok: false,
      error: 'Draw a card first (or quick-discard a card matching the top discard rank).',
    };
  }

  const sel = validateCardSelection(current, cardIds);
  if (!sel.ok) return sel;

  if (sel.cards.length > 1 && !state.rules.allowGroupDiscard) {
    return { ok: false, error: 'Group discarding is disabled in this room.' };
  }

  const idSet = new Set(cardIds);
  current.hand = current.hand.filter((c) => !idSet.has(c.id));
  state.round.discardPile.push(...sel.cards);
  state.round.lastAction = {
    playerId: current.id,
    playerName: current.name,
    kind: 'discard',
    rank: sel.rank,
    count: sel.cards.length,
    cards: sel.cards,
    ts: Date.now(),
  };

  const plural = sel.cards.length > 1 ? `${sel.cards.length}× ${sel.rank}` : `${sel.rank}`;
  pushEvent(state, `${current.name} discarded ${plural}.`, 'move');

  if (current.hand.length === 0 && state.rules.autoZeroOutOnEmptyHand) {
    finishRound(state, { callerId: current.id, reason: 'zero_out' });
    return { ok: true, endedRound: true };
  }

  // If the deck just ran out after this turn, end round immediately & compare hands!
  if (state.rules.endRoundOnDeckEmpty && state.round.drawPile.length === 0) {
    finishRound(state, { callerId: null, reason: 'deck_empty' });
    return { ok: true, endedRound: true };
  }

  advanceTurn(state);
  touch(state);
  return { ok: true, endedRound: false };
}

export function performCallLeast(state, playerId) {
  if (state.phase !== 'playing' || !state.round) {
    return { ok: false, error: 'No active round.' };
  }
  const current = getCurrentPlayer(state);
  if (!current || current.id !== playerId) {
    return { ok: false, error: 'You can only call LEAST on your turn.' };
  }
  if (state.round.turnStep !== 'action') {
    return { ok: false, error: 'You must call LEAST before drawing a card on your turn.' };
  }

  const total = getHandTotal(current.hand, state.rules, state.round.powerCard);
  if (!canCallLeastWithTotal(total, state.rules)) {
    const op = state.rules.leastComparison === 'lte' ? `${state.rules.leastThreshold} or less` : `below ${state.rules.leastThreshold}`;
    return {
      ok: false,
      error: `Your hand total is ${total}. It must be ${op} to call LEAST.`,
    };
  }

  finishRound(state, { callerId: current.id, reason: 'least' });
  return { ok: true };
}

export function performSkipDisconnected(state, hostId, targetPlayerId) {
  const host = state.players.find((p) => p.id === hostId);
  if (!host || !host.isHost) {
    return { ok: false, error: 'Only the host can skip a disconnected player.' };
  }
  if (state.phase !== 'playing' || !state.round) {
    return { ok: false, error: 'No active round.' };
  }
  const current = getCurrentPlayer(state);
  if (!current || current.id !== targetPlayerId) {
    return { ok: false, error: 'That player is not taking a turn right now.' };
  }
  if (current.connected) {
    return { ok: false, error: 'Cannot skip a player who is currently connected.' };
  }

  // If disconnected player had already drawn, automatically discard their last drawn card or highest card
  if (state.round.turnStep === 'discard' && current.hand.length > 0) {
    const dropId =
      state.round.lastDrawnCardId && current.hand.some((c) => c.id === state.round.lastDrawnCardId)
        ? state.round.lastDrawnCardId
        : current.hand[current.hand.length - 1].id;
    const dropCard = current.hand.find((c) => c.id === dropId);
    current.hand = current.hand.filter((c) => c.id !== dropId);
    state.round.discardPile.push(dropCard);
    pushEvent(state, `Host skipped disconnected player ${current.name} (auto-discarded ${dropCard.rank}).`, 'skip');
  } else {
    pushEvent(state, `Host skipped disconnected player ${current.name}.`, 'skip');
  }

  advanceTurn(state);
  touch(state);
  return { ok: true };
}

export function resetMatch(state, hostId) {
  const host = state.players.find((p) => p.id === hostId);
  if (!host || !host.isHost) {
    return { ok: false, error: 'Only the host can reset the match.' };
  }
  state.phase = 'lobby';
  state.roundNumber = 0;
  state.round = null;
  state.roundHistory = [];
  state.scoreboardResumedFrom = 0;
  state.lastRoundStarterIndex = -1;
  state.players.forEach((p) => {
    p.hand = [];
    p.totalScore = 0;
    p.lastRoundScore = null;
    p.roundsWon = 0;
  });
  pushEvent(state, `${host.name} started a fresh scoreboard (0–0).`, 'reset');
  touch(state);
  return { ok: true };
}

/**
 * Produces a strictly sanitized view for a single player.
 * Other players' private cards, the draw pile order, and all tokens are NEVER included.
 */
export function serializeRoomForPlayer(state, playerId) {
  const me = state.players.find((p) => p.id === playerId) || null;
  const current = state.phase === 'playing' && state.round ? getCurrentPlayer(state) : null;
  const topDiscard = state.round ? getTopDiscard(state) : null;
  const powerCard = state.round?.powerCard || null;

  const players = state.players.map((p) => ({
    id: p.id,
    name: p.name,
    avatarColor: p.avatarColor,
    seat: p.seat,
    isHost: p.isHost,
    connected: p.connected,
    cardCount: p.hand.length,
    totalScore: p.totalScore,
    lastRoundScore: p.lastRoundScore,
    roundsWon: p.roundsWon,
    isYou: p.id === playerId,
    isTurn: Boolean(current && current.id === p.id),
  }));

  const yourHand = me
    ? me.hand
        .map((card) => ({
          ...card,
          value: getCardValue(card, state.rules, powerCard),
          isPowerCard: Boolean(state.rules.powerCardEnabled && powerCard && card.rank === powerCard.rank),
          isNewlyDrawn: Boolean(
            state.phase === 'playing' &&
              state.round?.turnStep === 'discard' &&
              current?.id === playerId &&
              state.round?.lastDrawnCardId === card.id
          ),
        }))
        .sort((a, b) => {
          const rankOrder = RANKS.indexOf(a.rank) - RANKS.indexOf(b.rank);
          if (rankOrder !== 0) return rankOrder;
          return SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit);
        })
    : [];

  const yourHandTotal = me ? getHandTotal(me.hand, state.rules, powerCard) : 0;
  const canQuickMatchRanks =
    state.phase === 'playing' &&
    state.rules.allowQuickMatchDiscard &&
    current?.id === playerId &&
    state.round?.turnStep === 'action' &&
    topDiscard
      ? yourHand.some((c) => c.rank === topDiscard.rank)
        ? [topDiscard.rank]
        : []
      : [];

  return {
    roomCode: state.roomCode,
    version: state.version,
    phase: state.phase,
    roundNumber: state.roundNumber,
    scoreboardResumedFrom: state.scoreboardResumedFrom || 0,
    rules: state.rules,
    youId: playerId,
    isHost: Boolean(me?.isHost),
    players,
    yourHand,
    yourHandTotal,
    canCallLeast: Boolean(
      state.phase === 'playing' &&
        current?.id === playerId &&
        state.round?.turnStep === 'action' &&
        canCallLeastWithTotal(yourHandTotal, state.rules)
    ),
    canQuickMatch: canQuickMatchRanks.length > 0,
    round: state.round
      ? {
          powerCard,
          topDiscard: topDiscard
            ? {
                ...topDiscard,
                value: getCardValue(topDiscard, state.rules, powerCard),
                isPowerCard: Boolean(state.rules.powerCardEnabled && powerCard && topDiscard.rank === powerCard.rank),
              }
            : null,
          recentDiscards: state.round.discardPile.slice(-4).map((c) => ({
            ...c,
            isPowerCard: Boolean(state.rules.powerCardEnabled && powerCard && c.rank === powerCard.rank),
          })),
          drawPileCount: state.round.drawPile.length,
          discardPileCount: state.round.discardPile.length,
          currentPlayerId: current?.id || null,
          currentPlayerName: current?.name || null,
          turnStep: state.round.turnStep,
          turnNumber: state.round.turnNumber,
          reshuffleCount: state.round.reshuffleCount,
          lastAction: state.round.lastAction,
          result: state.round.result,
        }
      : null,
    roundHistory: state.roundHistory,
    events: state.events.slice(-8),
  };
}
