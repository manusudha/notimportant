// JP Power alert bot
// Checks price signals (rally, volume, levels, RSI, 20-day average) and news/filings,
// then pushes alerts to your phone through ntfy (https://ntfy.sh).
// No dependencies: Node 20+ has fetch built in.

import { readFile, writeFile } from "node:fs/promises";

const CONFIG = {
  yahooSymbol: "JPPOWER.NS",
  bseCode: "532627",
  ntfyServer: process.env.NTFY_SERVER || "https://ntfy.sh",
  ntfyTopic: process.env.NTFY_TOPIC, // keep this secret: anyone with the name can read it
  movePct: 3, // alert when price is up (or down) this % vs previous close
  volumeMultiple: 2, // alert when today's volume > 2x the 20-day average
  levelsUp: [13.5, 14.6], // resistance levels: alert when price crosses above
  levelsDown: [12.4], // support levels: alert when price falls below
  newsQuery: '"Jaiprakash Power" OR "JP Power" OR JPPOWER',
  maxSingleNewsAlerts: 4, // more than this at once gets bundled into one notification
  stateFile: new URL("./state.json", import.meta.url),
};

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// ---------- time helpers (everything in IST) ----------

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
    weekday: get("weekday"),
  };
}

function isMarketOpen(now = istParts()) {
  if (now.weekday === "Sat" || now.weekday === "Sun") return false;
  return now.minutes >= 9 * 60 + 15 && now.minutes <= 15 * 60 + 35;
}

// ---------- state: remembers what was already sent ----------

async function loadState() {
  try {
    return JSON.parse(await readFile(CONFIG.stateFile, "utf8"));
  } catch {
    return { initialized: false, sent: {} };
  }
}

async function saveState(state) {
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [key, time] of Object.entries(state.sent)) {
    if (time < weekAgo) delete state.sent[key];
  }
  await writeFile(CONFIG.stateFile, JSON.stringify(state, null, 2) + "\n");
}

// ---------- push notification ----------

async function notify({ title, message, priority = 4, tags = [], click }) {
  if (!CONFIG.ntfyTopic) {
    console.log(`[dry run, no NTFY_TOPIC] ${title}\n  ${message}`);
    return;
  }
  // Publishing as JSON (not headers) so ₹ and other non-ASCII text work in titles.
  const res = await fetch(CONFIG.ntfyServer, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: CONFIG.ntfyTopic, title, message, priority, tags, click }),
  });
  if (!res.ok) throw new Error(`ntfy ${res.status}: ${await res.text()}`);
  console.log(`Sent: ${title}`);
}

// ---------- indicators ----------

const average = (arr) => arr.reduce((sum, v) => sum + v, 0) / arr.length;

function smaAt(closes, endIndex, period) {
  if (endIndex + 1 < period) return null;
  return average(closes.slice(endIndex + 1 - period, endIndex + 1));
}

// Wilder's RSI, same method TradingView uses. Returns one value per candle.
function rsiSeries(closes, period = 14) {
  const out = Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    gain += Math.max(change, 0);
    loss += Math.max(-change, 0);
  }
  gain /= period;
  loss /= period;
  const toRsi = () => (loss === 0 ? 100 : 100 - 100 / (1 + gain / loss));
  out[period] = toRsi();
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
    out[i] = toRsi();
  }
  return out;
}

// ---------- price check ----------

async function getDailyCandles() {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${CONFIG.yahooSymbol}?interval=1d&range=6mo`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const result = (await res.json()).chart.result[0];
  const q = result.indicators.quote[0];
  return result.timestamp
    .map((t, i) => ({
      date: istParts(new Date(t * 1000)).date,
      close: q.close[i],
      volume: q.volume[i],
    }))
    .filter((c) => c.close != null);
}

async function checkPrice() {
  const candles = await getDailyCandles();
  if (candles.length < 30) throw new Error("Not enough price history");

  const closes = candles.map((c) => c.close);
  const n = candles.length - 1; // today's (live) candle
  const today = candles[n];
  const prev = candles[n - 1];
  const price = today.close;
  const pct = ((price - prev.close) / prev.close) * 100;
  const rsi = rsiSeries(closes);
  const smaNow = smaAt(closes, n, 20);
  const smaPrev = smaAt(closes, n - 1, 20);
  const avgVol = average(candles.slice(n - 20, n).map((c) => c.volume || 0));

  const summary = `₹${price.toFixed(2)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) · RSI ${rsi[n].toFixed(0)}`;
  const chart = "https://www.tradingview.com/chart/?symbol=NSE%3AJPPOWER";
  const alerts = [];
  // Keyed by the candle's date, so a holiday doesn't re-send yesterday's signal
  const add = (id, title, priority, tags) =>
    alerts.push({ key: `price:${today.date}:${id}`, title, message: summary, priority, tags, click: chart });

  if (pct >= CONFIG.movePct) add("rally", `🚀 JP Power rally: up ${pct.toFixed(1)}% today`, 5, ["rocket"]);
  if (pct <= -CONFIG.movePct) add("drop", `🔻 JP Power down ${Math.abs(pct).toFixed(1)}% today`, 5, ["warning"]);

  if (avgVol > 0 && today.volume >= CONFIG.volumeMultiple * avgVol) {
    const x = (today.volume / avgVol).toFixed(1);
    add("volume", `📊 JP Power volume spike: ${x}x the 20-day average`, 5, ["bar_chart"]);
  }

  for (const level of CONFIG.levelsUp) {
    if (prev.close < level && price >= level) add(`up-${level}`, `⬆️ JP Power broke above ₹${level}`, 5, ["chart_with_upwards_trend"]);
  }
  for (const level of CONFIG.levelsDown) {
    if (prev.close > level && price <= level) add(`down-${level}`, `⬇️ JP Power fell below support ₹${level}`, 5, ["chart_with_downwards_trend"]);
  }

  const [rPrev, rNow] = [rsi[n - 1], rsi[n]];
  if (rPrev < 50 && rNow >= 50) add("rsi-50", "📈 JP Power RSI crossed above 50 (momentum turning up)", 4, ["chart_with_upwards_trend"]);
  if (rPrev > 30 && rNow <= 30) add("rsi-30", "📉 JP Power RSI below 30 (oversold)", 4, ["warning"]);
  if (rPrev < 70 && rNow >= 70) add("rsi-70", "🔥 JP Power RSI above 70 (overbought)", 4, ["fire"]);

  if (smaPrev && smaNow) {
    if (prev.close < smaPrev && price >= smaNow) add("sma-up", `📈 JP Power crossed above its 20-day average (₹${smaNow.toFixed(2)})`, 4, ["chart_with_upwards_trend"]);
    if (prev.close > smaPrev && price <= smaNow) add("sma-down", `📉 JP Power fell below its 20-day average (₹${smaNow.toFixed(2)})`, 4, ["chart_with_downwards_trend"]);
  }

  console.log(`Price: ${summary} · vol ${today.volume} vs avg ${Math.round(avgVol)} · SMA20 ${smaNow?.toFixed(2)}`);
  return alerts;
}

// ---------- news check (Google News RSS) ----------

const decode = (s) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decode(m[1]) : "";
};

async function checkNews() {
  const q = encodeURIComponent(`${CONFIG.newsQuery} when:2d`);
  const url = `https://news.google.com/rss/search?q=${q}&hl=en-IN&gl=IN&ceid=IN:en`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Google News ${res.status}`);
  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  console.log(`News: ${items.length} recent articles`);
  return items.map((item) => ({
    key: `news:${tag(item, "link")}`,
    kind: "news",
    title: "📰 JP Power news",
    message: `${tag(item, "title")}`,
    priority: 4,
    tags: ["newspaper"],
    click: tag(item, "link"),
  }));
}

// ---------- exchange filings (BSE; the same filings also go to NSE) ----------

async function checkBseFilings(now) {
  const to = now.date.replaceAll("-", "");
  const from = istParts(new Date(Date.now() - 3 * 24 * 60 * 60 * 1000)).date.replaceAll("-", "");
  const url =
    "https://api.bseindia.com/BseIndiaAPI/api/AnnSubCategoryGetData/w" +
    `?pageno=1&strCat=-1&strPrevDate=${from}&strScrip=${CONFIG.bseCode}&strSearch=P&strToDate=${to}&strType=C&subcategory=-1`;
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Referer: "https://www.bseindia.com/", Origin: "https://www.bseindia.com" },
  });
  if (!res.ok) throw new Error(`BSE ${res.status}`);
  const rows = (await res.json()).Table || [];
  console.log(`Filings: ${rows.length} in the last 3 days`);
  return rows.map((r) => ({
    key: `bse:${r.NEWSID}`,
    title: "📄 JP Power exchange filing",
    message: r.HEADLINE || r.NEWSSUB || "New announcement",
    priority: 5,
    tags: ["page_facing_up"],
    click: r.ATTACHMENTNAME
      ? `https://www.bseindia.com/xml-data/corpfiling/AttachLive/${r.ATTACHMENTNAME}`
      : `https://www.bseindia.com/stock-share-price/x/x/${CONFIG.bseCode}/corp-announcements/`,
  }));
}

// ---------- main ----------

async function main() {
  const state = await loadState();
  const now = istParts();

  if (process.env.TEST_PUSH === "1" || process.argv.includes("--test")) {
    await notify({ title: "JP Power alerts: test", message: "If you hear your ringtone, setup works.", priority: 5, tags: ["bell"] });
    return;
  }

  const checks = [checkNews(), checkBseFilings(now)];
  if (isMarketOpen(now) || process.env.FORCE_PRICE === "1" || process.argv.includes("--force-price")) checks.push(checkPrice());

  // allSettled: one source failing (e.g. BSE blocking) doesn't stop the others
  const results = await Promise.allSettled(checks);
  const candidates = [];
  for (const r of results) {
    if (r.status === "fulfilled") candidates.push(...r.value);
    else console.error("Check failed:", r.reason?.message);
  }

  const fresh = candidates.filter((a) => !state.sent[a.key]);
  for (const a of fresh) state.sent[a.key] = Date.now();

  if (!state.initialized) {
    // First run: mark everything already out there as seen instead of flooding your phone
    state.initialized = true;
    await notify({
      title: "✅ JP Power alerts are live",
      message: `Watching price signals, news and filings. ${fresh.length} existing items marked as seen.`,
      priority: 3,
      tags: ["white_check_mark"],
    });
  } else {
    const news = fresh.filter((a) => a.kind === "news");
    const others = fresh.filter((a) => a.kind !== "news");
    for (const a of others) await notify(a);
    if (news.length > CONFIG.maxSingleNewsAlerts) {
      await notify({
        title: `📰 ${news.length} new JP Power stories`,
        message: news.map((a) => `• ${a.message}`).join("\n"),
        priority: 4,
        tags: ["newspaper"],
        click: "https://news.google.com/search?q=Jaiprakash%20Power&hl=en-IN&gl=IN",
      });
    } else {
      for (const a of news) await notify(a);
    }
  }

  await saveState(state);
  console.log(`Done: ${fresh.length} new alert(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
