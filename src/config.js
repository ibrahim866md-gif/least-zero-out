/**
 * Configurable Rules for Least / Zero Out.
 * Edit values here to change the default rules for all newly created rooms.
 * Hosts can also customize most of these directly in the room lobby before starting.
 */

export const DEFAULT_RULES = {
  // Player limits
  minPlayers: 2,
  maxPlayers: 5,

  // Deck & dealing
  deckCount: 1, // Number of standard 52-card decks shuffled together
  cardsPerPlayer: 7, // Starting hand size dealt to each player

  // Power Card (every card matching this rank has value 0)
  powerCardEnabled: true,
  powerCardValue: 0,

  // Card point values by rank
  rankValues: {
    A: 1,
    '2': 2,
    '3': 3,
    '4': 4,
    '5': 5,
    '6': 6,
    '7': 7,
    '8': 8,
    '9': 9,
    '10': 10,
    J: 11,
    Q: 12,
    K: 13,
  },

  // Turn mechanics
  allowQuickMatchDiscard: true, // Discard card matching top discard rank WITHOUT drawing
  allowGroupOnQuickMatch: true, // Allow discarding multiple cards of that matching rank on quick match
  allowGroupDiscard: true, // Allow discarding 2+ cards of the same rank after drawing
  allowDrawFromDiscard: false, // Default false: players draw from the draw pile only
  autoZeroOutOnEmptyHand: true, // Immediately end the round with 0 pts if a player empties their hand

  // Calling LEAST
  leastThreshold: 7, // Player can call LEAST when hand total is strictly below this (e.g., < 7 => 0..6)
  leastComparison: 'lt', // 'lt' (< threshold) or 'lte' (<= threshold)

  // Scoring & penalties
  // 'binary' = +1 (winner), 0 (others), caller tie with some -> caller 0 & tied opponent +1,
  //            caller tie with ALL players -> caller -1 & others 0,
  //            deck empty tie -> everybody 0
  // 'points' = classic cumulative remaining card points (lowest total wins)
  scoringMode: 'binary',
  endRoundOnDeckEmpty: true, // When the draw pile finishes, end round & compare hands
  wrongCallPenalty: 0, // Used only in 'points' mode if someone ties/beats the caller
  tieBreaksAgainstCaller: false, // Used only in 'points' mode
  starterMode: 'winner', // 'winner' (prev round winner starts) or 'rotate' (next seat clockwise)

  // Optional match target (informational badge when reached; players can always keep playing or reset)
  matchPointLimit: 0, // 0 = endless rounds; e.g., 100 = mark match winner once someone hits 100+
};

/**
 * Generates a canonical group key from a list of players (sorted lowercased names)
 * so the same group of friends automatically resumes their previous scoreboard.
 */
export function computeGroupKey(players = []) {
  const names = players
    .map((p) => String(typeof p === 'string' ? p : p?.name || '').trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean)
    .sort();
  if (names.length < 2) return null;
  return names.join('|');
}

export const ROOM_CODE_LENGTH = 6;
// Excludes ambiguous characters: 0, O, 1, I
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const SUITS = ['S', 'H', 'D', 'C'];
export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

/**
 * Safely merge user/host-supplied rule overrides with DEFAULT_RULES.
 */
export function sanitizeRules(overrides = {}) {
  const base = {
    ...DEFAULT_RULES,
    rankValues: { ...DEFAULT_RULES.rankValues },
  };

  if (!overrides || typeof overrides !== 'object') {
    return base;
  }

  const clampInt = (val, min, max, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };

  if ('minPlayers' in overrides) {
    base.minPlayers = clampInt(overrides.minPlayers, 2, 5, base.minPlayers);
  }
  if ('maxPlayers' in overrides) {
    base.maxPlayers = clampInt(overrides.maxPlayers, base.minPlayers, 5, base.maxPlayers);
  }
  if ('cardsPerPlayer' in overrides) {
    base.cardsPerPlayer = clampInt(overrides.cardsPerPlayer, 3, 10, base.cardsPerPlayer);
  }
  if ('deckCount' in overrides) {
    base.deckCount = clampInt(overrides.deckCount, 1, 2, base.deckCount);
  }
  if ('powerCardEnabled' in overrides) {
    base.powerCardEnabled = Boolean(overrides.powerCardEnabled);
  }
  if ('allowQuickMatchDiscard' in overrides) {
    base.allowQuickMatchDiscard = Boolean(overrides.allowQuickMatchDiscard);
  }
  if ('allowGroupOnQuickMatch' in overrides) {
    base.allowGroupOnQuickMatch = Boolean(overrides.allowGroupOnQuickMatch);
  }
  if ('allowGroupDiscard' in overrides) {
    base.allowGroupDiscard = Boolean(overrides.allowGroupDiscard);
  }
  if ('allowDrawFromDiscard' in overrides) {
    base.allowDrawFromDiscard = Boolean(overrides.allowDrawFromDiscard);
  }
  if ('autoZeroOutOnEmptyHand' in overrides) {
    base.autoZeroOutOnEmptyHand = Boolean(overrides.autoZeroOutOnEmptyHand);
  }
  if ('leastThreshold' in overrides) {
    base.leastThreshold = clampInt(overrides.leastThreshold, 1, 25, base.leastThreshold);
  }
  if ('leastComparison' in overrides && (overrides.leastComparison === 'lt' || overrides.leastComparison === 'lte')) {
    base.leastComparison = overrides.leastComparison;
  }
  if ('scoringMode' in overrides && (overrides.scoringMode === 'binary' || overrides.scoringMode === 'points')) {
    base.scoringMode = overrides.scoringMode;
  }
  if ('endRoundOnDeckEmpty' in overrides) {
    base.endRoundOnDeckEmpty = Boolean(overrides.endRoundOnDeckEmpty);
  }
  if ('wrongCallPenalty' in overrides) {
    base.wrongCallPenalty = clampInt(overrides.wrongCallPenalty, 0, 50, base.wrongCallPenalty);
  }
  if ('tieBreaksAgainstCaller' in overrides) {
    base.tieBreaksAgainstCaller = Boolean(overrides.tieBreaksAgainstCaller);
  }
  if ('starterMode' in overrides && (overrides.starterMode === 'winner' || overrides.starterMode === 'rotate')) {
    base.starterMode = overrides.starterMode;
  }
  if ('matchPointLimit' in overrides) {
    base.matchPointLimit = clampInt(overrides.matchPointLimit, 0, 500, base.matchPointLimit);
  }
  if (overrides.rankValues && typeof overrides.rankValues === 'object') {
    for (const rank of RANKS) {
      if (rank in overrides.rankValues) {
        base.rankValues[rank] = clampInt(overrides.rankValues[rank], 0, 25, base.rankValues[rank]);
      }
    }
  }

  return base;
}

/**
 * Generates a human-friendly room code using crypto randomness when available.
 */
export function generateRoomCode(length = ROOM_CODE_LENGTH) {
  let code = '';
  const bytes = new Uint8Array(length);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  for (let i = 0; i < length; i++) {
    code += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return code;
}

export function normalizeRoomCode(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, ROOM_CODE_LENGTH);
}
