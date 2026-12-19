# Least / Zero Out — Free Online Multiplayer Card Game

A mobile-first, real-time online multiplayer card game for **2–5 players** built on a **100% free, no-credit-card architecture**: **Cloudflare Workers + Static Assets + SQLite-backed Durable Objects**.

---

## 1. Diagnosis: Why the Previous Netlify Site Failed

Testing `https://stellar-melba-eb5e92.netlify.app/` directly returned:

```text
HTTP/1.1 401 Unauthorized
Server: Netlify
```

And the HTML body redirected visitors to:

```text
https://app.netlify.com/edge-access?domain=stellar-melba-eb5e92.netlify.app&requested_path=%2F&site_id=f2c36130-75bc-4521-8bf2-5988ebe26d0d
```

**Root causes identified:**
1. **Private project login wall (primary issue):** On Netlify's newer credit-based plans, newly created sites can default to **Private (team-login required)**. It looks "LIVE" to the owner (who is signed into Netlify), while friends without a Netlify account hit an access/login redirect or Page Not Found error.
2. **PeerJS P2P failure on mobile networks (multiplayer issue):** WebRTC peer-to-peer connections routinely fail across Android 4G/5G carrier NAT (symmetric NAT / CGNAT) without a paid TURN relay server, break when the host's phone locks, and cannot hide private cards from tech-savvy players.

---

## 2. Why We Chose Cloudflare Workers + Durable Objects (Free Tier Comparison)

| Service | Free Tier Limits (Verified) | Credit Card Required? | Sleeps / Pauses? | Native Authoritative WebSockets? |
| :--- | :--- | :--- | :--- | :--- |
| **Cloudflare Workers + Static Assets + Durable Objects (SQLite)** ✅ | Unlimited static requests; **100,000 DO requests/day** (incoming WS messages counted at **20:1**, outgoing free); **13,000 GB-s/day** compute (Hibernation API); **5 GB** SQLite storage | **No** | **No** | **Yes** (single deployment, same HTTPS origin!) |
| **Netlify (new credit plans)** | **300 credits/month** total across deploys (15), bandwidth (20/GB), requests (2/10k), compute (10/GB-hr); hard pause when exhausted; Netlify Server capped at 1 instance | No | Pauses at 300 credits | Limited (1 instance, consumes credits continuously) |
| **Supabase Free** | 200 concurrent Realtime connections; 2M messages/mo; 500 MB DB | No | **Yes** — pauses after **7 days of inactivity** | Broadcast/Presence only (needs separate server/Edge Function for private hands & anti-cheat) |
| **Firebase Realtime DB (Spark)** | **100 simultaneous connections**; 1 GB stored; 10 GB/mo download | No | No | Needs Cloud Functions (requires Blaze billing card!) for authoritative server-side shuffling & privacy |

**Known free-tier limitations of Cloudflare Workers + Durable Objects:**
- Daily limits reset at **00:00 UTC**: 100,000 Durable Object requests/day (at a 20:1 incoming WebSocket ratio, that equals roughly **~2,000,000 incoming moves per day** for free!), 13,000 GB-s compute duration/day, and 5 GB SQLite storage total.
- If the daily cap is ever hit, requests return errors until midnight UTC (no surprise charges on a cardless free account).
- Individual room state is capped to the SQLite backend (standard for all free DO accounts) and uses WebSocket Hibernation so idle rooms consume near-zero compute.

---

## 3. Architecture & Features

```text
least-zero-out/
├── wrangler.toml              # Cloudflare Workers + Static Assets + SQLite Durable Object config
├── package.json               # Scripts & Wrangler devDependency (ZERO runtime dependencies!)
├── src/
│   ├── config.js              # All configurable default game rules & room code helpers
│   ├── engine.js              # Pure authoritative rules engine shared by CF DO & local Node server
│   └── worker.js              # Cloudflare Worker + GameRoom Durable Object (WS Hibernation + SQLite)
├── server.js                  # Zero-dependency local Node.js HTTP + WebSocket server for local play & QA
├── public/
│   ├── index.html             # Mobile-first Home, Lobby, Game Table, Showdown & Rules modals
│   ├── styles.css             # Dark navy + emerald green felt theme, large thumb-friendly controls
│   ├── cards.js               # Crisp playing card component with ⚡0 Power Card badges
│   ├── app.js                 # WebSocket client, auto-reconnect, Web Audio FX, share links
│   └── manifest.json          # Web app manifest (no app install required)
├── test/
│   ├── engine.test.js         # Unit tests for every card rule & edge case
│   ├── multiplayer.test.js    # Real 5-player WebSocket integration test
│   └── worker.test.js         # Cloudflare Worker Durable Object & hibernation reload test
└── DEPLOYMENT_GUIDE.md        # Beginner-friendly deployment guide (zero coding required)
```

### Key Reliability & Security Features
- **Authoritative Server:** Every turn, draw, discard, rank group, quick match, Power Card zeroing, and LEAST call is validated on the server.
- **Strict Card Privacy:** Players NEVER receive other players' cards or the draw pile order over the network until the round ends (showdown).
- **Automatic Reconnect:** Each player receives a secret session token stored in `localStorage`. Locking an Android phone or refreshing Chrome automatically restores their exact seat and hand.
- **Host Recovery Tools:** Host can remove players in the lobby, customize rules between rounds, or click **Skip Turn** on a disconnected player so a dropped phone never freezes a game.
- **Configurable Rules:** Edit `src/config.js` to change defaults permanently, or tap **Customize** inside any lobby to adjust rules per room before starting.
- **Live Player Communications (Built-In, Free):**
  - **Live Voice Call (2–5 players):** Peer-to-peer WebRTC audio mesh using our own room WebSocket for signaling (`public/voice.js`) — zero PeerJS cloud, zero paid SDKs! Includes **Join/Leave Call**, **Mute/Unmute**, and **live green speaking rings** around whoever is talking. Uses free unlimited Cloudflare & Google STUN servers by default, plus an optional `/api/ice-servers` hook for **Cloudflare Calls TURN** (1,000 GB/month free egress if you ever add `TURN_TOKEN_ID` and `TURN_API_TOKEN` secrets for ultra-strict 4G/5G carrier firewalls).
  - **Room Chat & Quick Reactions:** Real-time text chat drawer (with unread badge) and one-tap floating reactions (`😂`, `🔥`, `😱`, `👏`, `Nice!`, `Hurry!`, `GG!`) that always work even when mic is muted or unavailable.
- **Direct WhatsApp Invite Links:** Every room gets a 6-character unambiguous code (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`) plus a `?room=CODE` shareable link.

---

## 4. Game Rules (Default — All Configurable!)

- **Players:** 2–5 players per private room.
- **Deck:** Standard 52-card deck (`A = 1`, `2–10 = face value`, `J = 11`, `Q = 12`, `K = 13`).
- **Setup:** 7 cards dealt per player, 1 face-up **Power Card** (every card of that rank is worth **0 points**), 1 face-up starter discard.
- **On Your Turn:**
  1. **Match without drawing:** Discard 1 or more cards matching the top discard rank (ends turn immediately).
  2. **Draw & Discard:** Draw 1 card from the draw pile, then discard 1 card or a group of cards sharing the same rank.
  3. **Call LEAST:** Before drawing, call LEAST when your hand total is **below 7** (0–6).
- **Zero Out:** Emptying your hand automatically ends the round immediately with 0 points!
- **Scoring:** Reveal all hands; lowest score wins the round. Cumulative scores are tracked across rounds.

---

## 5. Local Running & Automated Tests

```bash
# Run the game locally (no npm install required!)
node server.js
# Open http://localhost:8787

# Run all automated tests (unit + 5-player real WebSocket + Cloudflare DO test)
npm test
```

See [DEPLOYMENT_GUIDE.md](./DEPLOYMENT_GUIDE.md) for step-by-step free HTTPS deployment instructions.
