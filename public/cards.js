/**
 * Playing card renderer for Least / Zero Out.
 */

const SUIT_SYMBOLS = {
  S: '♠',
  H: '♥',
  D: '♦',
  C: '♣',
};

const RED_SUITS = new Set(['H', 'D']);

export function createCardElement(card, options = {}) {
  const {
    mini = false,
    selected = false,
    matchHint = false,
    showPowerBadge = true,
    showNewBadge = false,
    showValue = false,
    onClick = null,
  } = options;

  const el = document.createElement(onClick ? 'button' : 'div');
  if (onClick) {
    el.type = 'button';
    el.addEventListener('click', onClick);
  }

  const classes = ['playing-card'];
  if (RED_SUITS.has(card.suit)) classes.push('red');
  if (mini) classes.push('card-mini');
  if (card.isPowerCard) classes.push('is-power');
  if (selected) classes.push('is-selected');
  if (matchHint) classes.push('is-match-hint');
  el.className = classes.join(' ');

  const suitSym = SUIT_SYMBOLS[card.suit] || '?';

  el.innerHTML = `
    ${card.isPowerCard && showPowerBadge ? '<span class="card-badge-power">⚡0</span>' : ''}
    ${showNewBadge ? '<span class="card-badge-new">NEW</span>' : ''}
    <div class="card-corner">
      <span class="card-rank">${escapeHtml(card.rank)}</span>
      <span class="card-suit-sm">${suitSym}</span>
    </div>
    <div class="card-center-suit">${suitSym}</div>
    ${showValue && !mini ? `<span class="card-value-pill">${card.value ?? ''}pt</span>` : ''}
    <div class="card-corner card-corner-bottom">
      <span class="card-rank">${escapeHtml(card.rank)}</span>
      <span class="card-suit-sm">${suitSym}</span>
    </div>
  `;

  el.setAttribute('aria-label', `${card.rank} of ${suitName(card.suit)}${card.isPowerCard ? ' (Power Card, 0 points)' : ''}`);
  return el;
}

export function suitName(suit) {
  switch (suit) {
    case 'S': return 'Spades';
    case 'H': return 'Hearts';
    case 'D': return 'Diamonds';
    case 'C': return 'Clubs';
    default: return '';
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
