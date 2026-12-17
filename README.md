# JP Power alerts

Pushes a notification (with your own ringtone) to your phone when JP Power (NSE: JPPOWER):

- moves 3%+ up or down in a day
- trades more than 2x its 20-day average volume
- breaks above ₹13.5 or ₹14.6, or falls below ₹12.4
- RSI crosses above 50, below 30, or above 70
- crosses its 20-day moving average
- gets a new BSE/NSE filing or news article

## 1. Phone setup (ntfy)

1. Install the **ntfy** app (Android: Play Store / F-Droid; iPhone: App Store).
2. Tap **+** and subscribe to a topic with a long random name, for example `jppower-rahul-8f3k2q9x`. Anyone who knows the name can read it, so don't use something guessable.
3. Set the ringtone:
   - **Android:** in the topic's settings, open notification settings. ntfy uses a separate channel for each priority. Set a loud sound for **Urgent (5)** (price signals and filings) and **High (4)** (news and RSI/average signals). You can also let Urgent bypass Do Not Disturb.
   - **iPhone:** iOS doesn't allow custom sounds per app, so alerts use your normal notification sound.

## 2. GitHub setup (runs for free, even when your laptop is off)

1. Create a **public** GitHub repo and push these files. Public repos get unlimited free Actions minutes; a private repo would use up the free 2,000 minutes/month at this frequency.
2. In the repo go to **Settings → Secrets and variables → Actions → New repository secret**. Name: `NTFY_TOPIC`, value: your topic name. It stays secret even in a public repo.
3. Go to **Actions → JP Power alerts → Run workflow** once. You should get "✅ JP Power alerts are live".

After that it runs by itself: every 5 minutes during market hours and every 30 minutes otherwise. GitHub's scheduler can run 5–15 minutes late when it's busy.

## Test locally

```bash
NTFY_TOPIC=your-topic npm run test-push          # sends one test notification
NTFY_TOPIC=your-topic FORCE_PRICE=1 node index.js # full check, even outside market hours
node index.js                                      # dry run: prints alerts instead of sending
```

## Change the rules

Edit `CONFIG` at the top of `index.js`: `movePct`, `volumeMultiple`, `levelsUp`, `levelsDown`, `newsQuery`.

## How it works

| Piece | What it does |
|---|---|
| Yahoo Finance chart API | 6 months of daily candles; the last candle is today's live one |
| `rsiSeries()` | Wilder's 14-day RSI, the same method TradingView uses |
| Google News RSS | News from all outlets mentioning Jaiprakash Power / JP Power |
| BSE announcements API | Official filings (the same filings go to NSE) |
| `state.json` | Remembers what was already sent, so each alert fires only once (price signals once per day) |
| `Promise.allSettled` | If one source fails, the others still run |
