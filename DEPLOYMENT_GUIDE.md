# Step-by-Step Deployment Guide (Zero Coding Required!)

This guide puts **Least / Zero Out** online permanently at a **free HTTPS link** (like `https://least-zero-out.yourname.workers.dev`) using **Cloudflare Workers Free Tier**.

- **Cost:** $0 (NO credit card required)
- **Player accounts required:** None! Friends just open your link and enter a name.
- **Works on:** Android Chrome, iPhone Safari, Windows/Mac/Linux browsers, 4G/5G, and Wi-Fi.
- **Does NOT sleep or pause** after 7 days of inactivity.

---

## Option A — Easiest Method (No Command Line): GitHub + "Deploy to Cloudflare" Button

1. **Create a free GitHub account** at [https://github.com/signup](https://github.com/signup) (if you don't already have one).
2. **Create a free Cloudflare account** at [https://dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) (no credit card needed).
3. **Upload the project folder to GitHub:**
   - Sign in to GitHub and click **New repository** (the green button).
   - Name it `least-zero-out`, leave it **Public** (or Private if you connect GitHub in step 4), and click **Create repository**.
   - Click **uploading an existing file**.
   - Unzip `least-zero-out.zip` on your computer.
   - Open the unzipped `least-zero-out` folder and drag **all files and subfolders inside it** (`package.json`, `wrangler.toml`, `server.js`, `src`, `public`, `test`, etc.) into GitHub's upload box.
     > **Important:** Upload the contents *inside* `least-zero-out` so `wrangler.toml` sits directly at the top level of the GitHub repo!
   - Click **Commit changes**.
4. **Deploy to Cloudflare from the browser:**
   - Log in to [https://dash.cloudflare.com](https://dash.cloudflare.com).
   - In the left menu, click **Workers & Pages** → **Create** → **Import a repository** (under **Continue with GitHub**).
   - Authorize Cloudflare to see your `least-zero-out` repository and select it.
   - Leave the default settings (`wrangler.toml` configures everything automatically!).
     - Build command: *(leave blank — no build step needed!)*
     - Deploy command: `npx wrangler deploy`
   - Click **Save and Deploy**.
5. **Get your permanent HTTPS link:**
   - Wait ~30–60 seconds.
   - Cloudflare gives you a permanent HTTPS URL such as:
     `https://least-zero-out.<your-subdomain>.workers.dev`
   - Open it on your phone and share it on WhatsApp!

> **Tip:** Every time you edit a rule in `src/config.js` on GitHub and click **Commit changes**, Cloudflare automatically updates your live game within 1 minute.

---

## Option B — One-Command Terminal Method (If You Have Node.js Installed)

1. Install Node.js LTS from [https://nodejs.org](https://nodejs.org).
2. Unzip `least-zero-out.zip` and open a Terminal / PowerShell window inside the `least-zero-out` folder.
3. Run these 3 commands:
   ```bash
   npm install
   npx wrangler login
   npx wrangler deploy
   ```
   - `npx wrangler login` opens your browser so you can approve access to your free Cloudflare account.
   - `npx wrangler deploy` uploads the frontend + multiplayer server + SQLite room database and prints your live `https://...workers.dev` URL!

---

## Option C — Test on Your Own Wi-Fi Right Now (No Accounts at All)

If you want to play locally with friends on the same Wi-Fi without uploading anything:
1. Open Terminal / PowerShell inside the `least-zero-out` folder.
2. Run:
   ```bash
   node server.js
   ```
3. Open `http://localhost:8787` on your computer.
   - Friends on the same Wi-Fi can open `http://<your-computer-ip>:8787`.
   - Zero `npm install` needed!

---

## Troubleshooting

### "My friend gets 'Page Not Found' or a Login screen!"
- Make sure you deployed to **Cloudflare Workers**, NOT a private Netlify project.
- On Netlify's newer free plans, new projects default to **Private (requires Netlify login)**. If you ever use Netlify for a static site, you must go to **Project configuration → Access & security → Project visibility** and change it to **Public**.

### "How do I change card values or rules later?"
- **Quick per-room changes (no redeployment):** The room host can tap **Customize** inside the room lobby before starting to change cards per player, Power Card toggle, quick match, group discard, draw-from-discard, LEAST threshold (`< 7`, `≤ 7`, etc.), wrong-call penalty, max players, and match point limit.
- **Permanent default changes:** Edit `src/config.js` (every rule is clearly commented). Save and push to GitHub (or run `npx wrangler deploy`).

### "A friend's phone locked and they disconnected!"
- They just unlock their phone and reopen the browser tab — the game **automatically reconnects** them into their exact seat and cards using a saved session token.
- If they don't come back, the host can tap **Skip Turn** on their offline player card so the game never gets stuck!
