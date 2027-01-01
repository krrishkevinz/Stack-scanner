import express from "express";
import cors from "cors";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const app = express();
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");

app.disable("x-powered-by");
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// Only the files in ./public are served. server.js and package.json are not public.
app.use(express.static(PUBLIC_DIR, { index: false }));

// ---------------------------------------------------------------------------
// Config from environment
// ---------------------------------------------------------------------------
const APP_PASSWORD = process.env.APP_PASSWORD || "";
if (!APP_PASSWORD) {
  console.warn("WARNING: APP_PASSWORD is not set. Login is disabled until it is set in the environment.");
}
const SERVER_API_KEY = String(process.env.TWELVE_DATA_API_KEY || "").trim();
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const TELEGRAM_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();
const SCAN_INTERVAL_MINUTES = Math.max(5, Number(process.env.SCAN_INTERVAL_MINUTES) || 15);
const SCAN_TIMEFRAMES = String(process.env.SCAN_TIMEFRAMES || "15min,1h")
  .split(",").map(s => s.trim()).filter(Boolean);
const SCAN_PAIRS = String(process.env.SCAN_PAIRS || "EUR/USD,GBP/USD,USD/CHF,USD/CAD,AUD/USD,NZD/USD,EUR/JPY,GBP/JPY")
  .split(",").map(s => s.trim()).filter(Boolean);
const ATR_SL_MULTIPLIER = Number(process.env.ATR_SL_MULTIPLIER) > 0 ? Number(process.env.ATR_SL_MULTIPLIER) : 1.5;
const REWARD_RISK = 2; // TP distance = 2 x SL distance
const NEWS_FILTER_ENABLED = String(process.env.NEWS_FILTER || "on").toLowerCase() !== "off";
const SESSION_FILTER_ENABLED = String(process.env.SESSION_FILTER || "on").toLowerCase() !== "off";
const NEWS_WINDOW_MIN = 30;

// Optional stricter signal rules (research defaults: all off / 3, see README).
function envNum(name, def) {
  const v = process.env[name];
  if (v === undefined || String(v).trim() === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function envOn(name, def = false) {
  const v = process.env[name];
  if (v === undefined || String(v).trim() === "") return def;
  return ["1", "true", "on", "yes"].includes(String(v).trim().toLowerCase());
}
const RULES = {
  minAgree: Math.min(7, Math.max(1, Math.round(envNum("SIGNAL_MIN_AGREE", 3)))),
  minScore: Math.max(0, envNum("SIGNAL_MIN_SCORE", 0)),
  rsiSellMin: envNum("SIGNAL_RSI_SELL_MIN", 0),   // no SELL if selected-TF RSI is below this (0 = off)
  rsiBuyMax: envNum("SIGNAL_RSI_BUY_MAX", 100),    // no BUY if selected-TF RSI is above this (100 = off)
  requireHtf: envOn("SIGNAL_REQUIRE_HTF_AGREE", false),
  skipAsian: envOn("SIGNAL_SKIP_ASIAN", false)
};
const NEXT_TF = { "1min": "5min", "5min": "15min", "15min": "30min", "30min": "1h", "1h": "4h", "4h": "1day", "1day": null };
const TF_LABEL = { "1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1h": "1h", "4h": "4h", "1day": "1D" };

// ---------------------------------------------------------------------------
// Login / sessions
// ---------------------------------------------------------------------------
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const sessions = new Map(); // token -> expiry timestamp

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function newSession() {
  const token = crypto.randomBytes(32).toString("hex");
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  return token;
}

function validSession(token) {
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) {
    sessions.delete(token);
    return false;
  }
  return true;
}

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;
const loginFails = new Map();

function loginBlocked(ip) {
  const rec = loginFails.get(ip);
  if (!rec) return false;
  if (Date.now() - rec.start > LOGIN_WINDOW_MS) {
    loginFails.delete(ip);
    return false;
  }
  return rec.count >= LOGIN_MAX_FAILS;
}

function recordLoginFail(ip) {
  const rec = loginFails.get(ip);
  if (!rec || Date.now() - rec.start > LOGIN_WINDOW_MS) {
    loginFails.set(ip, { start: Date.now(), count: 1 });
  } else {
    rec.count++;
  }
}

function bearer(req) {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

function requireAuth(req, res, next) {
  if (!validSession(bearer(req))) {
    return res.status(401).json({ error: "Login required", loginRequired: true });
  }
  next();
}

// ---------------------------------------------------------------------------
// Indicators and the signal rule
// ---------------------------------------------------------------------------
const TIMEFRAMES = ["1min", "5min", "15min", "30min", "1h", "4h", "1day"];
const TF_MINUTES = { "1min": 1, "5min": 5, "15min": 15, "30min": 30, "1h": 60, "4h": 240, "1day": 1440 };
const LOOKBACK = 100; // candles analysed per timeframe (same live and in backtest)
const SYMBOL_RE = /^[A-Z0-9]{2,10}\/[A-Z0-9]{2,10}$/;

function normaliseSymbol(value) {
  const s = String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  if (SYMBOL_RE.test(s)) return s;
  if (/^[A-Z]{6}$/.test(s)) return s.slice(0, 3) + "/" + s.slice(3);
  return null;
}

function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }
  return result;
}

function wilderRsi(values, period = 14) {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const change = values[i] - values[i - 1];
    if (change > 0) gains += change;
    else losses -= change;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const change = values[i] - values[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function pipSize(symbol) {
  const s = symbol.toUpperCase();
  if (s.includes("JPY")) return 0.01;
  if (s.startsWith("XAU")) return 0.1;
  return 0.0001;
}

function pricePrecision(price, symbol) {
  if (symbol && symbol.toUpperCase().includes("JPY")) return 3;
  if (price > 500) return 2;
  if (price > 50) return 3;
  if (price > 5) return 4;
  return 5;
}

// candlesNewestFirst: array as returned by Twelve Data (latest first).
function analyse(candlesNewestFirst) {
  const data = [...candlesNewestFirst].reverse();
  const closes = data.map(c => Number(c.close));
  const highs = data.map(c => Number(c.high));
  const lows = data.map(c => Number(c.low));

  if (closes.length < 55 || closes.some(v => !Number.isFinite(v))) {
    throw new Error("Not enough valid candle data");
  }

  const fast = ema(closes, 20);
  const slow = ema(closes, 50);
  const momentum = closes.at(-1) - closes.at(-6);
  const rsi = wilderRsi(closes, 14);
  const last = closes.at(-1);

  let atr = 0;
  for (let i = Math.max(1, data.length - 14); i < data.length; i++) {
    atr += Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    );
  }
  atr /= 14;

  const emaGap = Math.abs(fast - slow);
  const deadFlat = emaGap < atr * 0.05;
  const rsiBlocksBuy = rsi > 75;
  const rsiBlocksSell = rsi < 25;

  let score = 0;
  if (fast > slow) score += 2;
  if (fast < slow) score -= 2;
  if (last > fast) score++;
  if (last < fast) score--;
  if (momentum > 0) score += 2;
  if (momentum < 0) score -= 2;
  if (rsi > 52 && rsi < 70) score++;
  if (rsi < 48 && rsi > 30) score--;

  let direction = "MIXED";
  if (score > 0 && !rsiBlocksBuy) direction = "BUY";
  if (score < 0 && !rsiBlocksSell) direction = "SELL";
  if (deadFlat) direction = "MIXED";

  const recentHigh = Math.max(...highs.slice(-20));
  const recentLow = Math.min(...lows.slice(-20));

  return {
    direction, score, last, fast, slow,
    momentum, rsi, atr,
    recentHigh, recentLow,
    deadFlat
  };
}

// The live rule: selected TF points one way AND at least 3 of the 7 TFs agree.
function combineRule(directions, selected) {
  const buys = directions.filter(d => d.direction === "BUY").length;
  const sells = directions.filter(d => d.direction === "SELL").length;
  const mixed = directions.filter(d => d.direction === "MIXED").length;
  const sel = directions.find(d => d.timeframe === selected);
  let signal = "NO SETUP";
  if (sel && sel.direction === "BUY" && buys >= 3) signal = "BUY";
  else if (sel && sel.direction === "SELL" && sells >= 3) signal = "SELL";
  return { signal, buys, sells, mixed, selectedDirection: sel ? sel.direction : "MIXED" };
}

// Applies the base rule plus the optional stricter rules. analyses: [{timeframe, direction, score, rsi}].
// sessionLabel: session at the decision time. Returns {signal, reason, buys, sells, mixed}.
function evaluateSetup(analyses, selected, sessionLabel) {
  const base = combineRule(analyses, selected);
  const { buys, sells } = base;
  const sel = analyses.find(d => d.timeframe === selected);
  let signal = "NO SETUP";
  if (sel && sel.direction === "BUY" && buys >= RULES.minAgree) signal = "BUY";
  else if (sel && sel.direction === "SELL" && sells >= RULES.minAgree) signal = "SELL";

  if (signal === "NO SETUP") {
    let reason;
    if (base.signal !== "NO SETUP" && RULES.minAgree > 3) {
      const n = base.signal === "BUY" ? buys : sells;
      reason = "No setup: only " + n + " of 7 timeframes agree (" + RULES.minAgree + " required)";
    } else {
      reason = "No confirmed setup. The selected timeframe is flat/mixed, RSI is extreme, or fewer than " + RULES.minAgree + " timeframes agree.";
    }
    return { ...base, signal, reason };
  }

  if (RULES.minScore > 0 && Math.abs(sel.score) < RULES.minScore) {
    return { ...base, signal: "NO SETUP", candidate: signal, reason: "No setup: score too weak (" + sel.score + ", needs at least " + RULES.minScore + ")" };
  }
  if (signal === "SELL" && RULES.rsiSellMin > 0 && sel.rsi < RULES.rsiSellMin) {
    return { ...base, signal: "NO SETUP", candidate: signal, reason: "No setup: RSI near oversold (" + sel.rsi.toFixed(1) + ")" };
  }
  if (signal === "BUY" && RULES.rsiBuyMax < 100 && sel.rsi > RULES.rsiBuyMax) {
    return { ...base, signal: "NO SETUP", candidate: signal, reason: "No setup: RSI near overbought (" + sel.rsi.toFixed(1) + ")" };
  }
  if (RULES.requireHtf && NEXT_TF[selected]) {
    const higher = analyses.find(d => d.timeframe === NEXT_TF[selected]);
    if (!higher || higher.direction !== signal) {
      return { ...base, signal: "NO SETUP", candidate: signal, reason: "No setup: " + TF_LABEL[NEXT_TF[selected]] + " disagrees" };
    }
  }
  if (RULES.skipAsian && sessionLabel === "Asian") {
    return { ...base, signal: "NO SETUP", candidate: signal, reason: "No setup: Asian session" };
  }
  return { ...base, signal, reason: null };
}

// ---------------------------------------------------------------------------
// Candle time helpers (all requests ask Twelve Data for UTC timestamps)
// ---------------------------------------------------------------------------
function parseUtc(dt) {
  const s = String(dt).trim();
  const iso = s.length === 10 ? s + "T00:00:00Z" : s.replace(" ", "T") + "Z";
  return Date.parse(iso);
}

function tfMs(tf) {
  return TF_MINUTES[tf] * 60 * 1000;
}

// Adds open time (t) and close time (closeT) in ms. Input newest first, output oldest first.
function toChronological(values, tf) {
  const out = values.map(c => {
    const t = parseUtc(c.datetime);
    return {
      t,
      closeT: t + tfMs(tf),
      datetime: c.datetime,
      open: Number(c.open),
      high: Number(c.high),
      low: Number(c.low),
      close: Number(c.close)
    };
  }).filter(c => Number.isFinite(c.t));
  out.sort((a, b) => a.t - b.t);
  return out;
}

function closedOnly(chrono, now = Date.now()) {
  return chrono.filter(c => c.closeT <= now);
}

// Newest-first view of the last LOOKBACK candles, which is what analyse() expects.
function newestFirstWindow(chronoSlice) {
  return chronoSlice.slice(-LOOKBACK).reverse();
}

class DataError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Twelve Data access with cache + pacing (free plan: 8 credits / minute)
// ---------------------------------------------------------------------------
const candleCache = new Map();
function cacheTtl(outputsize) {
  return outputsize > 200 ? 10 * 60 * 1000 : 60 * 1000;
}

const MAX_CALLS_PER_MIN = Math.max(1, Number(process.env.TWELVE_DATA_MAX_PER_MIN) || 7);
const callTimes = [];
let paceChain = Promise.resolve();

function pace() {
  const run = paceChain.then(async () => {
    for (;;) {
      const now = Date.now();
      while (callTimes.length && now - callTimes[0] > 60000) callTimes.shift();
      if (callTimes.length < MAX_CALLS_PER_MIN) {
        callTimes.push(now);
        return;
      }
      await new Promise(r => setTimeout(r, 60000 - (now - callTimes[0]) + 50));
    }
  });
  paceChain = run.catch(() => {});
  return run;
}

async function getCandles(symbol, interval, apiKey, outputsize = LOOKBACK) {
  const cacheKey = symbol + "|" + interval + "|" + outputsize + "|" +
    crypto.createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
  const cached = candleCache.get(cacheKey);
  if (cached && Date.now() - cached.at < cacheTtl(outputsize)) return cached.values;

  await pace();

  const url = new URL("https://api.twelvedata.com/time_series");
  url.searchParams.set("symbol", symbol);
  url.searchParams.set("interval", interval);
  url.searchParams.set("outputsize", String(outputsize));
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("apikey", apiKey);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

  let response, text;
  try {
    response = await fetch(url, { signal: controller.signal });
    text = await response.text();
  } catch (error) {
    if (error.name === "AbortError") throw new DataError("Twelve Data request timed out", 504);
    throw new DataError("Could not reach Twelve Data: " + error.message, 502);
  } finally {
    clearTimeout(timeout);
  }

  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }

  if (!response.ok || !data || data.status === "error" || !Array.isArray(data.values)) {
    const code = data && data.code ? Number(data.code) : response.status;
    let message = data && data.message
      ? "Twelve Data: " + data.message
      : "Twelve Data returned HTTP " + response.status + " for " + symbol + " " + interval;
    if (code === 401) message = "Twelve Data rejected the API key. Check the key in Settings or the TWELVE_DATA_API_KEY setting on the server.";
    if (code === 429) message = "Twelve Data API limit reached. Wait a minute and try again.";
    const status = code === 429 ? 429 : code === 401 ? 401 : 502;
    throw new DataError(message, status);
  }

  candleCache.set(cacheKey, { at: Date.now(), values: data.values });
  if (candleCache.size > 300) {
    for (const [k, v] of candleCache) {
      if (Date.now() - v.at >= cacheTtl(Number(k.split("|")[2]))) candleCache.delete(k);
    }
  }
  return data.values;
}

function sendError(res, error) {
  const status = error instanceof DataError ? error.status : 502;
  res.status(status).json({ error: error.message || "Market data request failed" });
}

// ---------------------------------------------------------------------------
// Session filter (UTC)
// ---------------------------------------------------------------------------
// Forex week: opens Sunday 22:00 UTC, closes Friday 22:00 UTC (approximate, ignores DST).
function sessionAt(ms) {
  const d = new Date(ms);
  const day = d.getUTCDay();
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  const weekend = day === 6 || (day === 5 && mins >= 22 * 60) || (day === 0 && mins < 22 * 60);

  let label;
  if (mins < 7 * 60) label = "Asian";
  else if (mins < 12 * 60) label = "London";
  else if (mins < 16 * 60) label = "London/NY overlap";
  else if (mins < 21 * 60) label = "New York";
  else label = "Late NY / low liquidity";

  let blocked = false;
  let reason = "";
  if (weekend) {
    blocked = true;
    reason = "Weekend: the forex market is closed";
    label = "Weekend (market closed)";
  } else if (mins >= 21 * 60 || mins < 60) {
    blocked = true;
    reason = "Low-liquidity hours (21:00-01:00 UTC, around the daily rollover)";
  }
  return { label, blocked, reason, utc: d.toISOString() };
}

// ---------------------------------------------------------------------------
// News filter (Forex Factory weekly calendar, public JSON, no key)
// ---------------------------------------------------------------------------
const NEWS_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json";
let newsCache = { at: 0, events: null, error: null };

async function loadNews() {
  const now = Date.now();
  // The weekly calendar rarely changes: refresh every 2 hours. After an error (often HTTP 429,
  // the feed's rate limit on shared hosting IPs) wait 30 minutes before trying again.
  if (newsCache.errorAt && now - newsCache.errorAt < 30 * 60 * 1000) return newsCache;
  if (newsCache.events && now - newsCache.at < 2 * 60 * 60 * 1000) return newsCache;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await fetch(NEWS_URL, { signal: controller.signal, headers: { "User-Agent": "Mozilla/5.0 (stack-scanner)" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const arr = await r.json();
    if (!Array.isArray(arr)) throw new Error("unexpected format");
    const events = arr
      .filter(e => String(e.impact).toLowerCase() === "high")
      .map(e => ({ title: String(e.title || ""), currency: String(e.country || "").toUpperCase(), time: Date.parse(e.date) }))
      .filter(e => Number.isFinite(e.time));
    newsCache = { at: now, events, error: null, from: arr.length ? Date.parse(arr[0].date) : null, to: arr.length ? Date.parse(arr[arr.length - 1].date) : null };
  } catch (error) {
    // Keep the last good calendar (if any) so a rate limit doesn't switch the news filter off.
    if (newsCache.events && now - newsCache.at < 7 * 24 * 60 * 60 * 1000) {
      newsCache = { ...newsCache, error: null, errorAt: now, stale: true };
    } else {
      newsCache = { at: now, events: null, error: error.message, errorAt: now };
    }
  } finally {
    clearTimeout(timeout);
  }
  return newsCache;
}

async function newsAt(symbol, ms) {
  if (!NEWS_FILTER_ENABLED) return { status: "off", blocked: false, note: "News filter turned off on the server" };
  const news = await loadNews();
  if (!news.events) {
    return { status: "unavailable", blocked: false, note: "News feed unavailable (" + news.error + "); news not checked" };
  }
  const [base, quote] = symbol.split("/");
  const win = NEWS_WINDOW_MIN * 60 * 1000;
  const hit = news.events.find(e => (e.currency === base || e.currency === quote) && Math.abs(e.time - ms) <= win);
  const inWeek = news.from && news.to ? ms >= news.from - 86400000 && ms <= news.to + 86400000 : true;
  if (hit) {
    return {
      status: "blocked", blocked: true,
      note: "High-impact news: " + hit.currency + " " + hit.title + " at " + new Date(hit.time).toISOString().slice(0, 16).replace("T", " ") + " UTC"
    };
  }
  if (!inWeek) return { status: "out-of-range", blocked: false, note: "News calendar only covers this week; news not checked" };
  return { status: "clear", blocked: false, note: "No high-impact news within ±" + NEWS_WINDOW_MIN + " min" };
}

async function marketFilters(symbol, ms) {
  const session = sessionAt(ms);
  const news = await newsAt(symbol, ms);
  const reasons = [];
  if (SESSION_FILTER_ENABLED && session.blocked) reasons.push(session.reason);
  if (news.blocked) reasons.push(news.note);
  return { session, news, blocked: reasons.length > 0, reasons };
}

// ---------------------------------------------------------------------------
// Stops, spread, position size
// ---------------------------------------------------------------------------
function defaultSpreadPips(symbol) {
  const majors = ["EUR/USD", "GBP/USD", "USD/JPY", "USD/CHF", "AUD/USD", "USD/CAD", "NZD/USD"];
  if (majors.includes(symbol)) return symbol === "USD/CHF" || symbol === "USD/CAD" || symbol === "NZD/USD" ? 2 : 1;
  return 3;
}

function computeStops(signal, entry, atr, symbol) {
  const pip = pipSize(symbol);
  let slDist = ATR_SL_MULTIPLIER * atr;
  // Never let the stop be tighter than 2 pips.
  slDist = Math.max(slDist, 2 * pip);
  const tpDist = REWARD_RISK * slDist;
  const stopLoss = signal === "BUY" ? entry - slDist : entry + slDist;
  const takeProfit = signal === "BUY" ? entry + tpDist : entry - tpDist;
  return { slDist, tpDist, stopLoss, takeProfit, slPips: slDist / pip, tpPips: tpDist / pip };
}

// Approximate USD value of 1 pip for 1 standard lot (100,000 units), USD account.
async function pipValueUsdPerLot(symbol, price, apiKey) {
  const [base, quote] = symbol.split("/");
  const pip = pipSize(symbol);
  const perLotQuote = pip * 100000; // value of 1 pip in the quote currency
  let note = "";
  if (quote === "USD") return { value: perLotQuote, note: "pip value is exact for pairs quoted in USD" };
  if (base === "USD") return { value: perLotQuote / price, note: "pip value converted at the current " + symbol + " price" };

  // Cross: need quote -> USD.
  try {
    if (quote === "JPY" || quote === "CHF" || quote === "CAD") {
      const c = await getCandles("USD/" + quote, "1h", apiKey, 2);
      const p = Number(c[0].close);
      return { value: perLotQuote / p, note: "approximate, converted via USD/" + quote };
    }
    const c = await getCandles(quote + "/USD", "1h", apiKey, 2);
    const p = Number(c[0].close);
    return { value: perLotQuote * p, note: "approximate, converted via " + quote + "/USD" };
  } catch {
    note = "approximate: could not load a USD conversion rate";
    if (quote === "JPY") return { value: perLotQuote / 150, note: note + " (assumed USD/JPY 150)" };
    return { value: perLotQuote, note: note + " (treated quote currency as USD)" };
  }
}

async function positionSize(symbol, entry, slPips, balance, riskPct, apiKey) {
  if (!(balance > 0) || !(riskPct > 0) || !(slPips > 0)) return null;
  const riskAmount = balance * riskPct / 100;
  const pv = await pipValueUsdPerLot(symbol, entry, apiKey);
  const rawLots = riskAmount / (slPips * pv.value);
  const lots = Math.floor(rawLots * 100) / 100;
  return {
    balance, riskPct,
    riskAmount: Math.round(riskAmount * 100) / 100,
    lots,
    miniLots: Math.floor(lots * 10 * 10) / 10,
    microLots: Math.floor(lots * 100),
    units: Math.floor(lots * 100000),
    pipValuePerLot: Math.round(pv.value * 100) / 100,
    tooSmall: lots < 0.01,
    note: "Approximate, assumes a USD account; " + pv.note + ". Rounded down to 0.01 lot." +
      (lots < 0.01 ? " Below the usual 0.01 minimum lot: the risk would be higher than " + riskPct + "% at 0.01 lot." : "")
  };
}


// ---------------------------------------------------------------------------
// Strategy: London open breakout (15m candles)
// Asian range 00:00-07:00 UTC. Enter on the first break of the range high/low
// between 07:00 and 10:00 UTC. SL on the opposite side of the range, TP at 1R.
// Close any open trade at 21:00 UTC. Skip days whose Asian range is more than
// 1.5x the median of the previous 20 Asian ranges. One trade per day.
// ---------------------------------------------------------------------------
const DEFAULT_STRATEGY = String(process.env.STRATEGY || "scanner").trim().toLowerCase() === "london" ? "london" : "scanner";

function resolveStrategy(value) {
  const s = String(value || "").trim().toLowerCase();
  if (s === "london" || s === "scanner") return s;
  return DEFAULT_STRATEGY;
}

function londonSpreadPips(symbol) {
  return symbol === "USD/JPY" ? 1.5 : defaultSpreadPips(symbol);
}

const L_HOUR = 3600000;
function utcDayStart(ms) { return Math.floor(ms / 86400000) * 86400000; }

// Groups closed 15m candles by UTC day and computes each day's Asian range.
function londonDays(chrono) {
  const days = new Map();
  for (const c of chrono) {
    const k = utcDayStart(c.t);
    if (!days.has(k)) days.set(k, []);
    days.get(k).push(c);
  }
  const out = [];
  for (const k of [...days.keys()].sort((a, b) => a - b)) {
    const bars = days.get(k);
    const dow = new Date(k).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const asian = bars.filter(b => b.t < k + 7 * L_HOUR);
    const day = { k, bars, asian, complete: false, hi: null, lo: null, range: null, skipWide: false, median: null };
    // Asian session complete once a candle at or after 07:00 exists, or the day is over.
    const asianDone = bars.some(b => b.t >= k + 7 * L_HOUR);
    if (asian.length >= 20 && asianDone) {
      day.complete = true;
      day.hi = Math.max(...asian.map(b => b.high));
      day.lo = Math.min(...asian.map(b => b.low));
      day.range = day.hi - day.lo;
    }
    out.push(day);
  }
  const done = out.filter(d => d.complete);
  for (let i = 0; i < done.length; i++) {
    if (i < 20) { done[i].skipWide = true; done[i].warmup = true; continue; }
    const prior = done.slice(i - 20, i).map(d => d.range).sort((a, b) => a - b);
    const median = prior[10];
    done[i].median = median;
    done[i].skipWide = !(done[i].range > 0) || done[i].range > 1.5 * median;
  }
  return out;
}

// Finds the day's breakout trade, if any, and follows it until SL, TP or 21:00 UTC.
// untilMs: only candles closed by this time are considered.
function londonTradeForDay(day, symbol) {
  if (!day.complete) return { state: "asian" };
  if (day.warmup) return { state: "warmup" };
  if (day.skipWide) return { state: "wide" };
  const k = day.k;
  const win = day.bars.filter(b => b.t >= k + 7 * L_HOUR && b.t < k + 10 * L_HOUR);
  let dir = null, entry = null, idx = -1;
  for (let j = 0; j < win.length; j++) {
    const b = win[j];
    const up = b.high > day.hi, dn = b.low < day.lo;
    if (up && dn) return { state: "both" };
    if (up) { dir = "BUY"; entry = Math.max(day.hi, b.open); idx = j; break; }
    if (dn) { dir = "SELL"; entry = Math.min(day.lo, b.open); idx = j; break; }
  }
  const windowOver = day.bars.some(b => b.t >= k + 10 * L_HOUR);
  if (!dir) return { state: windowOver ? "nobreak" : "waiting" };
  const risk = dir === "BUY" ? entry - day.lo : day.hi - entry;
  if (!(risk > 0)) return { state: "nobreak" };
  const sl = dir === "BUY" ? entry - risk : entry + risk;
  const tp = dir === "BUY" ? entry + risk : entry - risk;
  const after = day.bars.filter(b => b.t >= win[idx].t && b.t < k + 21 * L_HOUR);
  let outcome = "OPEN", exit = null, exitT = null;
  for (let j = 0; j < after.length; j++) {
    const b = after[j];
    if (dir === "BUY") {
      if (b.low <= sl) { outcome = "SL"; exit = sl; exitT = b.t; break; }
      if (j > 0 && b.high >= tp) { outcome = "TP"; exit = tp; exitT = b.t; break; }
    } else {
      if (b.high >= sl) { outcome = "SL"; exit = sl; exitT = b.t; break; }
      if (j > 0 && b.low <= tp) { outcome = "TP"; exit = tp; exitT = b.t; break; }
    }
  }
  const dayClosed = day.bars.some(b => b.t >= k + 21 * L_HOUR);
  if (outcome === "OPEN" && dayClosed && after.length) {
    outcome = "EOD"; exit = after.at(-1).close; exitT = after.at(-1).t;
  }
  return { state: "trade", dir, entry, sl, tp, risk, breakT: win[idx].t, outcome, exit, exitT };
}

async function computeLondonSignal(symbol, apiKey, opts = {}) {
  const balance = Number(opts.balance) || 0;
  const riskPct = opts.riskPct === undefined || opts.riskPct === "" ? 1 : Number(opts.riskPct);
  const raw = await getCandles(symbol, "15min", apiKey, 5000);
  const chrono = closedOnly(toChronological(raw, "15min"));
  const days = londonDays(chrono);
  const now = Date.now();
  const today = utcDayStart(now);
  const pip = pipSize(symbol);
  const precision = pricePrecision(chrono.length ? chrono.at(-1).close : 1, symbol);
  const session = sessionAt(now);
  const fmt = v => v.toFixed(precision);

  const day = days.find(d => d.k === today);
  const base = { symbol, strategy: "london", timeframe: "15min", session: session.label };
  const readingsBase = d => ([
    { name: "Asian range high", value: d && d.hi !== null ? fmt(d.hi) : "—" },
    { name: "Asian range low", value: d && d.lo !== null ? fmt(d.lo) : "—" },
    { name: "Asian range size", value: d && d.range !== null ? (d.range / pip).toFixed(1) + " pips" : "—" },
    { name: "Median of last 20 ranges", value: d && d.median ? (d.median / pip).toFixed(1) + " pips" : "—" },
    { name: "Entry window", value: "07:00-10:00 UTC" },
    { name: "Exit", value: "SL other side of range, TP 1R, close 21:00 UTC" },
    { name: "Session", value: session.label },
    { name: "Strategy", value: "London open breakout" }
  ]);
  const noSetup = (reason, d) => ({ status: 422, body: { ...base, readings: readingsBase(d), forecasts: [], error: reason, reason } });

  const dow = new Date(today).getUTCDay();
  if (dow === 0 || dow === 6) return noSetup("No setup: weekend, the forex market is closed", null);
  if (!day) return noSetup("No setup: no 15-minute candles for today yet", null);
  const tr = londonTradeForDay(day, symbol);
  if (tr.state === "asian") return noSetup("No setup: Asian range still forming (until 07:00 UTC)", day);
  if (tr.state === "warmup") return noSetup("No setup: not enough history for the range filter", day);
  if (tr.state === "wide") return noSetup("No setup: Asian range too wide (" + (day.range / pip).toFixed(1) + " pips vs median " + (day.median / pip).toFixed(1) + ")", day);
  if (tr.state === "both") return noSetup("No setup: both sides of the Asian range broke in the same candle", day);
  if (tr.state === "waiting") return noSetup("No setup: waiting for a break of the Asian range (07:00-10:00 UTC)", day);
  if (tr.state === "nobreak") return noSetup("No setup: no break of the Asian range between 07:00 and 10:00 UTC", day);
  if (tr.outcome !== "OPEN") {
    const label = tr.outcome === "TP" ? "take profit hit" : tr.outcome === "SL" ? "stop loss hit" : "closed at 21:00 UTC";
    return noSetup("No setup: today's " + tr.dir + " breakout is finished (" + label + ")", day);
  }

  const signal = tr.dir;
  const slPips = tr.risk / pip;
  const sizing = await positionSize(symbol, tr.entry, slPips, balance, riskPct, apiKey);
  const readings = readingsBase(day);
  readings[6] = { name: "Session", value: session.label + " · breakout at " + new Date(tr.breakT).toISOString().slice(11, 16) + " UTC" };
  return {
    status: 200,
    body: {
      ...base,
      candleTime: new Date(tr.breakT).toISOString(),
      signal,
      confidence: 60,
      entry: fmt(tr.entry),
      stopLoss: fmt(tr.sl),
      takeProfit: fmt(tr.tp),
      stopPips: slPips.toFixed(1),
      targetPips: slPips.toFixed(1),
      stopMethod: "SL = opposite side of the Asian range, TP = 1 x SL, exit by 21:00 UTC",
      positionSize: sizing,
      signalTime: new Date(now).toISOString(),
      readings,
      forecasts: []
    }
  };
}

async function runLondonBacktest(req, res) {
  try {
    const params = (req.method === "GET" ? req.query : req.body) || {};
    const symbol = normaliseSymbol(params.symbol || "EUR/USD");
    const apiKey = String(params.apiKey || params.apikey || SERVER_API_KEY).trim();
    if (!symbol) return res.status(400).json({ error: "A symbol like EUR/USD is required" });
    if (!apiKey) return res.status(400).json({ error: "API key required" });
    const spreadPips = params.spread === undefined || params.spread === "" ? londonSpreadPips(symbol) : Number(params.spread);
    if (!Number.isFinite(spreadPips) || spreadPips < 0 || spreadPips > 100) return res.status(400).json({ error: "Spread must be between 0 and 100 pips" });

    const raw = await getCandles(symbol, "15min", apiKey, 5000);
    const chrono = closedOnly(toChronological(raw, "15min"));
    const days = londonDays(chrono);
    const pip = pipSize(symbol);
    const spread = spreadPips * pip;
    const trades = [];
    let skipped = 0;
    for (const day of days) {
      const tr = londonTradeForDay(day, symbol);
      if (tr.state === "wide" || tr.state === "both") { skipped++; continue; }
      if (tr.state !== "trade") continue;
      const closed = tr.outcome !== "OPEN";
      const exit = closed ? tr.exit : null;
      const net = closed ? (tr.dir === "BUY" ? exit - tr.entry : tr.entry - exit) - spread : 0;
      trades.push({
        time: new Date(tr.breakT).toISOString(),
        direction: tr.dir,
        entry: tr.entry,
        sl: tr.sl,
        tp: tr.tp,
        outcome: tr.outcome === "TP" ? "WIN" : tr.outcome === "SL" ? "LOSS" : tr.outcome,
        netPips: closed ? Number((net / pip).toFixed(1)) : null,
        r: closed ? Number((net / tr.risk).toFixed(3)) : null
      });
    }
    const closedT = trades.filter(t => t.outcome !== "OPEN");
    const wins = closedT.filter(t => t.netPips > 0).length;
    const losses = closedT.length - wins;
    const netPips = closedT.reduce((s, t) => s + t.netPips, 0);
    const totalR = closedT.reduce((s, t) => s + t.r, 0);
    let cum = 0, peak = 0, dd = 0;
    for (const t of closedT) { cum += t.r; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); }
    const first = days.find(d => d.complete && !d.warmup);
    res.json({
      symbol,
      strategy: "london",
      timeframe: "15min",
      rule: "London open breakout: Asian range 00:00-07:00 UTC, first break between 07:00 and 10:00 UTC, SL on the opposite side of the range, TP 1R, exit by 21:00 UTC, skip ranges wider than 1.5x the median of the previous 20.",
      spreadPips,
      periodFrom: first ? new Date(first.k).toISOString() : null,
      periodTo: chrono.length ? new Date(chrono.at(-1).closeT).toISOString() : null,
      skippedByFilters: skipped,
      totalTrades: closedT.length,
      wins, losses,
      tpHits: closedT.filter(t => t.outcome === "WIN").length,
      slHits: closedT.filter(t => t.outcome === "LOSS").length,
      timeouts: closedT.filter(t => t.outcome === "EOD").length,
      open: trades.length - closedT.length,
      winRate: (closedT.length ? (wins / closedT.length) * 100 : 0).toFixed(1) + "%",
      expectancyR: closedT.length ? (totalR / closedT.length).toFixed(3) : "0.000",
      totalR: totalR.toFixed(2),
      netPips: netPips.toFixed(1),
      maxDrawdownR: dd.toFixed(1),
      trades: trades.slice(-50),
      note: "Uses 15-minute candles. Wins = closed trades with net pips > 0 after spread. 'timeout' = closed at 21:00 UTC. If SL and TP are both touched in one candle, SL is assumed first. One request gives about 7 weeks of 15-minute data, so treat small samples with caution. Past results do not predict future results."
    });
  } catch (error) {
    sendError(res, error);
  }
}

// ---------------------------------------------------------------------------
// Live signal computation (shared by the UI and the Telegram scanner)
// ---------------------------------------------------------------------------
async function computeSignal(symbol, selected, apiKey, opts = {}) {
  const balance = Number(opts.balance) || 0;
  const riskPct = opts.riskPct === undefined || opts.riskPct === "" ? 1 : Number(opts.riskPct);

  const series = {};
  for (const tf of TIMEFRAMES) {
    const raw = await getCandles(symbol, tf, apiKey, LOOKBACK);
    series[tf] = closedOnly(toChronological(raw, tf));
  }

  const results = [];
  for (const tf of TIMEFRAMES) {
    results.push({ timeframe: tf, analysis: analyse(newestFirstWindow(series[tf])) });
  }

  const selectedResult = results.find(x => x.timeframe === selected);
  const a = selectedResult.analysis;
  const now = Date.now();
  const filters = await marketFilters(symbol, now);
  const rule = evaluateSetup(results.map(r => ({ timeframe: r.timeframe, direction: r.analysis.direction, score: r.analysis.score, rsi: r.analysis.rsi })), selected, filters.session.label);
  const { buys, sells, mixed } = rule;

  const lastClosed = series[selected].at(-1);

  const forecasts = results.map(item => ({
    timeframe: item.timeframe,
    direction: item.analysis.direction,
    score: item.analysis.score,
    rsi: item.analysis.rsi
  }));

  const base = {
    symbol, timeframe: selected,
    candleTime: lastClosed ? new Date(lastClosed.t).toISOString() : null,
    session: filters.session.label,
    news: filters.news.note,
    forecasts
  };

  if (rule.signal === "NO SETUP") {
    return {
      ...base, status: 422, body: {
        ...base,
        blocked: Boolean(rule.candidate),
        blockedSignal: rule.candidate,
        reason: rule.reason,
        error: rule.reason
      }
    };
  }

  if (filters.blocked) {
    return {
      ...base, status: 422, body: {
        ...base, blocked: true, blockedSignal: rule.signal,
        error: "Signal " + rule.signal + " blocked: " + filters.reasons.join("; ") + "."
      }
    };
  }

  const signal = rule.signal;
  const alignedCount = signal === "BUY" ? buys : sells;
  const confidence = Math.min(95, Math.max(55, Math.round(55 + alignedCount * 4 + Math.abs(a.score) * 3)));

  const entry = a.last;
  const stops = computeStops(signal, entry, a.atr, symbol);
  const precision = pricePrecision(entry, symbol);
  const pip = pipSize(symbol);
  const sizing = await positionSize(symbol, entry, stops.slPips, balance, riskPct, apiKey);

  const readings = [
    { name: "Trend", value: a.direction === "MIXED" ? "Mixed" : a.direction },
    { name: "EMA 20/50", value: a.fast > a.slow ? "Bullish" : "Bearish" },
    { name: "Momentum", value: a.momentum > 0 ? "Positive" : "Negative" },
    { name: "RSI", value: a.rsi.toFixed(1) },
    { name: "Move in selected timeframe", value: ((a.momentum / a.last) * 100).toFixed(3) + "%" },
    { name: "Level above / below", value: a.recentHigh.toFixed(precision) + " / " + a.recentLow.toFixed(precision) },
    { name: "Session", value: filters.session.label + " · " + filters.news.note },
    { name: "Summary", value: buys + " bullish / " + sells + " bearish / " + mixed + " mixed timeframes" }
  ];

  return {
    ...base, status: 200, body: {
      ...base,
      signal, confidence,
      entry: entry.toFixed(precision),
      stopLoss: stops.stopLoss.toFixed(precision),
      takeProfit: stops.takeProfit.toFixed(precision),
      stopPips: (stops.slDist / pip).toFixed(1),
      targetPips: (stops.tpDist / pip).toFixed(1),
      atr: a.atr.toFixed(precision + 1),
      stopMethod: "SL = " + ATR_SL_MULTIPLIER + " x ATR(14) of " + selected + ", TP = " + REWARD_RISK + " x SL",
      positionSize: sizing,
      signalTime: new Date(now).toISOString(),
      readings, forecasts
    }
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    ok: true,
    passwordConfigured: Boolean(APP_PASSWORD),
    serverApiKeyConfigured: Boolean(SERVER_API_KEY),
    telegramConfigured: Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
    defaultStrategy: DEFAULT_STRATEGY,
    scanner: scannerState.enabled ? { enabled: true, intervalMinutes: SCAN_INTERVAL_MINUTES, lastRun: scannerState.lastRun, lastResult: scannerState.lastResult } : { enabled: false }
  });
});

app.post("/api/login", (req, res) => {
  if (!APP_PASSWORD) {
    return res.status(503).json({ error: "No app password is set on the server. Set APP_PASSWORD in Render and redeploy." });
  }
  const ip = req.ip || "unknown";
  if (loginBlocked(ip)) {
    return res.status(429).json({ error: "Too many wrong passwords. Try again in 15 minutes." });
  }
  const pass = String((req.body && req.body.password) || "");
  if (safeEqual(pass, APP_PASSWORD)) {
    loginFails.delete(ip);
    res.json({ ok: true, token: newSession() });
  } else {
    recordLoginFail(ip);
    res.status(401).json({ error: "Wrong password" });
  }
});

app.get("/api/session", (req, res) => {
  res.json({ ok: validSession(bearer(req)) });
});

app.post("/api/logout", (req, res) => {
  sessions.delete(bearer(req));
  res.json({ ok: true });
});

app.post("/api/signal", requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const symbol = normaliseSymbol(body.symbol);
    const selected = body.timeframe || body.interval || "1h";
    const apiKey = String(body.apiKey || body.apikey || SERVER_API_KEY).trim();

    if (!symbol) return res.status(400).json({ error: "A symbol like EUR/USD is required" });
    if (!apiKey) {
      return res.status(400).json({ error: "Twelve Data API key is required. Add it in Settings, or set TWELVE_DATA_API_KEY on the server." });
    }
    const strategy = resolveStrategy(body.strategy);
    if (strategy === "scanner" && !TIMEFRAMES.includes(selected)) return res.status(400).json({ error: "Unsupported timeframe" });

    const out = strategy === "london"
      ? await computeLondonSignal(symbol, apiKey, { balance: body.balance, riskPct: body.riskPct })
      : await computeSignal(symbol, selected, apiKey, { balance: body.balance, riskPct: body.riskPct });
    if (out.body && !out.body.strategy) out.body.strategy = "scanner";
    res.status(out.status).json(out.body);
  } catch (error) {
    sendError(res, error);
  }
});

// ---------------------------------------------------------------------------
// Honest backtest: same rule as live, all 7 TFs aligned by time, no lookahead
// ---------------------------------------------------------------------------
const BACKTEST_SIZE = 5000;
const MAX_HOLD_MINUTES = { "1min": 30, "5min": 200, "15min": 600, "30min": 1200, "1h": 3600, "4h": 14400, "1day": 72000 };

async function runBacktest(req, res) {
  try {
    const params = (req.method === "GET" ? req.query : req.body) || {};
    if (resolveStrategy(params.strategy) === "london") return runLondonBacktest(req, res);
    const symbol = normaliseSymbol(params.symbol || "EUR/USD");
    const selected = params.timeframe || "1h";
    const apiKey = String(params.apiKey || params.apikey || SERVER_API_KEY).trim();
    const spreadPips = params.spread === undefined || params.spread === "" ? defaultSpreadPips(symbol || "") : Number(params.spread);
    const useFilters = String(params.filters ?? "1") !== "0";

    if (!symbol) return res.status(400).json({ error: "A symbol like EUR/USD is required" });
    if (!TIMEFRAMES.includes(selected)) return res.status(400).json({ error: "Unsupported timeframe" });
    if (!apiKey) return res.status(400).json({ error: "API key required" });
    if (!Number.isFinite(spreadPips) || spreadPips < 0 || spreadPips > 100) return res.status(400).json({ error: "Spread must be between 0 and 100 pips" });

    const series = {};
    for (const tf of TIMEFRAMES) {
      const raw = await getCandles(symbol, tf, apiKey, BACKTEST_SIZE);
      series[tf] = closedOnly(toChronological(raw, tf));
    }

    const news = useFilters ? await loadNews() : { events: null };
    const pip = pipSize(symbol);
    const spread = spreadPips * pip;
    const sel = series[selected];
    const maxHold = Math.max(1, Math.round(MAX_HOLD_MINUTES[selected] / TF_MINUTES[selected]));

    // Pointer per timeframe: number of candles closed by the decision time.
    const ptr = {};
    TIMEFRAMES.forEach(tf => { ptr[tf] = 0; });

    const trades = [];
    let skippedFilters = 0;
    let blockedByRules = 0;
    let busyUntil = -1;
    let firstDecision = null, lastDecision = null;
    let evaluated = 0;

    for (let i = 0; i < sel.length; i++) {
      const decisionT = sel[i].closeT;
      const windows = {};
      let ready = true;
      for (const tf of TIMEFRAMES) {
        const arr = series[tf];
        while (ptr[tf] < arr.length && arr[ptr[tf]].closeT <= decisionT) ptr[tf]++;
        if (ptr[tf] < 55) { ready = false; }
        windows[tf] = arr.slice(Math.max(0, ptr[tf] - LOOKBACK), ptr[tf]);
      }
      if (!ready) continue;
      if (i <= busyUntil) continue;
      if (i >= sel.length - 1) break; // need at least one later candle to trade into

      evaluated++;
      if (firstDecision === null) firstDecision = decisionT;
      lastDecision = decisionT;

      const dirs = TIMEFRAMES.map(tf => {
        const x = analyse(newestFirstWindow(windows[tf]));
        return { timeframe: tf, direction: x.direction, score: x.score, rsi: x.rsi };
      });
      const rule = evaluateSetup(dirs, selected, sessionAt(decisionT).label);
      if (rule.signal === "NO SETUP") {
        if (rule.candidate) blockedByRules++;
        continue;
      }

      if (useFilters) {
        const s = sessionAt(decisionT);
        // Daily candles close at 00:00 UTC, which is always inside the low-liquidity window,
        // so for 1day only the weekend check applies.
        const sessionBlocked = selected === "1day" ? s.label.startsWith("Weekend") : s.blocked;
        if (SESSION_FILTER_ENABLED && sessionBlocked) { skippedFilters++; continue; }
        if (news.events) {
          const [b, q] = symbol.split("/");
          const win = NEWS_WINDOW_MIN * 60000;
          if (news.events.some(e => (e.currency === b || e.currency === q) && Math.abs(e.time - decisionT) <= win)) { skippedFilters++; continue; }
        }
      }

      const a = analyse(newestFirstWindow(windows[selected]));
      const direction = rule.signal;
      const entry = a.last;
      const stops = computeStops(direction, entry, a.atr, symbol);

      let outcome = "TIMEOUT";
      let exitPrice = null;
      let exitIndex = Math.min(i + maxHold, sel.length - 1);
      for (let k = i + 1; k <= i + maxHold && k < sel.length; k++) {
        const h = sel[k].high;
        const l = sel[k].low;
        if (direction === "BUY") {
          if (l <= stops.stopLoss) { outcome = "LOSS"; exitPrice = stops.stopLoss; exitIndex = k; break; }
          if (h >= stops.takeProfit) { outcome = "WIN"; exitPrice = stops.takeProfit; exitIndex = k; break; }
        } else {
          if (h >= stops.stopLoss) { outcome = "LOSS"; exitPrice = stops.stopLoss; exitIndex = k; break; }
          if (l <= stops.takeProfit) { outcome = "WIN"; exitPrice = stops.takeProfit; exitIndex = k; break; }
        }
      }
      const ranOut = outcome === "TIMEOUT" && i + maxHold >= sel.length;
      if (ranOut) { outcome = "OPEN"; }
      if (outcome === "TIMEOUT" || outcome === "OPEN") exitPrice = sel[exitIndex].close;
      busyUntil = exitIndex;

      const gross = direction === "BUY" ? exitPrice - entry : entry - exitPrice;
      const net = gross - spread;
      const r = net / stops.slDist;
      trades.push({
        time: new Date(decisionT).toISOString(),
        direction,
        entry: Number(entry.toFixed(pricePrecision(entry, symbol))),
        sl: Number(stops.stopLoss.toFixed(pricePrecision(entry, symbol))),
        tp: Number(stops.takeProfit.toFixed(pricePrecision(entry, symbol))),
        outcome: outcome === "TIMEOUT" ? (net > 0 ? "TIMEOUT+" : "TIMEOUT-") : outcome,
        netPips: Number((net / pip).toFixed(1)),
        r: Number(r.toFixed(3))
      });
    }

    const closed = trades.filter(t => t.outcome !== "OPEN");
    const wins = closed.filter(t => t.netPips > 0).length;
    const losses = closed.filter(t => t.netPips <= 0).length;
    const tpHits = closed.filter(t => t.outcome === "WIN").length;
    const slHits = closed.filter(t => t.outcome === "LOSS").length;
    const timeouts = closed.filter(t => t.outcome.startsWith("TIMEOUT")).length;
    const open = trades.length - closed.length;
    const netPips = closed.reduce((s, t) => s + t.netPips, 0);
    const totalR = closed.reduce((s, t) => s + t.r, 0);

    res.json({
      symbol,
      timeframe: selected,
      rule: "Selected timeframe points BUY/SELL and at least " + RULES.minAgree + " of 7 timeframes agree; same RSI (25/75) and flat-market filters as live, plus the configured stricter rules.",
      spreadPips,
      filtersApplied: useFilters,
      periodFrom: firstDecision ? new Date(firstDecision).toISOString() : null,
      periodTo: lastDecision ? new Date(lastDecision).toISOString() : null,
      decisionPoints: evaluated,
      skippedByFilters: skippedFilters,
      blockedByStricterRules: blockedByRules,
      rules: { ...RULES },
      totalTrades: closed.length,
      wins, losses, tpHits, slHits, timeouts, open,
      winRate: (closed.length ? (wins / closed.length) * 100 : 0).toFixed(1) + "%",
      expectancyR: closed.length ? (totalR / closed.length).toFixed(3) : "0.000",
      totalR: totalR.toFixed(2),
      netPips: netPips.toFixed(1),
      trades: trades.slice(-50),
      note: "Wins = closed trades with net pips > 0 after spread. Timeouts exit at the close of the last allowed candle. " +
        "If SL and TP are both touched in one candle, SL is assumed first. Entry at the close of the signal candle. " +
        "Higher-timeframe candles are used only after they closed. Only closed candles are used. " +
        "News filter only covers events in this week's calendar. Small samples are not reliable. Past results do not predict future results."
    });
  } catch (error) {
    sendError(res, error);
  }
}

app.post("/api/backtest", requireAuth, runBacktest);
app.get("/api/backtest", requireAuth, runBacktest);

// ---------------------------------------------------------------------------
// Signal history outcomes
// ---------------------------------------------------------------------------
async function checkHistory(req, res) {
  try {
    const body = req.body || {};
    const apiKey = String(body.apiKey || body.apikey || SERVER_API_KEY).trim();
    const list = Array.isArray(body.signals) ? body.signals.slice(0, 100) : [];
    if (!apiKey) return res.status(400).json({ error: "API key required" });

    const groups = new Map();
    const results = list.map((s, idx) => {
      const symbol = normaliseSymbol(s.symbol);
      const tf = TIMEFRAMES.includes(s.timeframe) ? s.timeframe : null;
      const time = Date.parse(s.time);
      const entry = Number(s.entry), sl = Number(s.stopLoss), tp = Number(s.takeProfit);
      const direction = s.signal === "SELL" ? "SELL" : "BUY";
      const strat = s.strategy === "london" ? "london" : "scanner";
      const ok = symbol && tf && Number.isFinite(time) && [entry, sl, tp].every(Number.isFinite);
      const item = { id: s.id ?? idx, symbol, timeframe: tf, time, entry, sl, tp, direction, ok, strat };
      if (ok) {
        const key = symbol + "|" + tf;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
      }
      return item;
    });

    const errors = {};
    for (const [key, items] of groups) {
      const [symbol, tf] = key.split("|");
      let chrono;
      try {
        chrono = closedOnly(toChronological(await getCandles(symbol, tf, apiKey, BACKTEST_SIZE), tf));
      } catch (e) {
        errors[key] = e.message;
        continue;
      }
      const earliest = chrono.length ? chrono[0].t : Infinity;
      for (const it of items) {
        if (it.time < earliest) { it.outcome = "UNKNOWN"; it.detail = "Signal is older than the available candle history"; continue; }
        // Candles that opened at or after the signal time.
        // London breakout trades are closed at 21:00 UTC on the day of the signal.
        const londonEnd = it.strat === "london" ? utcDayStart(it.time) + 21 * 3600000 : Infinity;
        const after = chrono.filter(c => c.t >= it.time && c.t < londonEnd);
        let outcome = "OPEN";
        let hitTime = null;
        for (const c of after) {
          if (it.direction === "BUY") {
            if (c.low <= it.sl) { outcome = "LOSS"; hitTime = c.t; break; }
            if (c.high >= it.tp) { outcome = "WIN"; hitTime = c.t; break; }
          } else {
            if (c.high >= it.sl) { outcome = "LOSS"; hitTime = c.t; break; }
            if (c.low <= it.tp) { outcome = "WIN"; hitTime = c.t; break; }
          }
        }
        if (outcome === "OPEN" && it.strat === "london") {
          // London breakout trades are closed at 21:00 UTC on the day of the signal.
          const dayEnd = utcDayStart(it.time) + 21 * 3600000;
          const lastBefore = chrono.filter(c => c.t < dayEnd).at(-1);
          if (chrono.some(c => c.t >= dayEnd) && lastBefore && lastBefore.t >= it.time) {
            outcome = "EOD";
            hitTime = lastBefore.t;
            const pipE = pipSize(symbol);
            const mv = it.direction === "BUY" ? lastBefore.close - it.entry : it.entry - lastBefore.close;
            it.eodPips = Number((mv / pipE).toFixed(1));
          }
        }
        it.outcome = outcome;
        it.hitTime = hitTime ? new Date(hitTime).toISOString() : null;
        const lastC = chrono.at(-1);
        it.lastPrice = lastC ? lastC.close : null;
        const pip = pipSize(symbol);
        if (lastC) {
          const move = it.direction === "BUY" ? lastC.close - it.entry : it.entry - lastC.close;
          it.openPips = Number((move / pip).toFixed(1));
        }
      }
    }

    res.json({
      results: results.map(it => ({
        id: it.id,
        outcome: !it.ok ? "INVALID" : it.outcome || "UNKNOWN",
        detail: it.detail || (it.symbol && it.timeframe ? errors[it.symbol + "|" + it.timeframe] : "Invalid signal record") || null,
        hitTime: it.hitTime || null,
        lastPrice: it.lastPrice ?? null,
        eodPips: it.eodPips ?? null,
        openPips: it.openPips ?? null
      }))
    });
  } catch (error) {
    sendError(res, error);
  }
}
app.post("/api/history/check", requireAuth, checkHistory);

// ---------------------------------------------------------------------------
// Telegram alerts + server-side scanner
// ---------------------------------------------------------------------------
const scannerState = { enabled: false, lastRun: null, lastResult: null, running: false };
const sentAlerts = new Map(); // key -> time

async function sendTelegram(text) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await fetch("https://api.telegram.org/bot" + TELEGRAM_BOT_TOKEN + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text }),
      signal: controller.signal
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) throw new Error("Telegram error: " + (j.description || r.status));
    return true;
  } finally {
    clearTimeout(timeout);
  }
}

async function scannerRun() {
  if (scannerState.running) return;
  scannerState.running = true;
  const started = Date.now();
  let found = 0, sent = 0, errors = 0;
  try {
    for (const pairRaw of SCAN_PAIRS) {
      const symbol = normaliseSymbol(pairRaw);
      if (!symbol) continue;
      for (const tf of (DEFAULT_STRATEGY === "london" ? ["15min"] : SCAN_TIMEFRAMES)) {
        if (!TIMEFRAMES.includes(tf)) continue;
        try {
          const out = DEFAULT_STRATEGY === "london"
            ? await computeLondonSignal(symbol, SERVER_API_KEY, { balance: 0 })
            : await computeSignal(symbol, tf, SERVER_API_KEY, { balance: 0 });
          if (out.status !== 200) continue;
          found++;
          const b = out.body;
          // One alert per pair + timeframe + direction + candle.
          const key = symbol + "|" + tf + "|" + b.signal + "|" + b.candleTime;
          if (sentAlerts.has(key)) continue;
          const text = [
            b.signal + " " + symbol + " (" + (DEFAULT_STRATEGY === "london" ? "London open breakout" : tf) + ")",
            "Confidence: " + b.confidence + "%",
            "Entry: " + b.entry,
            "SL: " + b.stopLoss + " (" + b.stopPips + " pips)",
            "TP: " + b.takeProfit + " (" + b.targetPips + " pips)",
            "Session: " + b.session,
            "Signal only, not financial advice."
          ].join("\n");
          await sendTelegram(text);
          sentAlerts.set(key, Date.now());
          sent++;
        } catch (e) {
          errors++;
          console.error("Scanner error for " + symbol + " " + tf + ": " + e.message);
        }
      }
    }
    for (const [k, t] of sentAlerts) if (Date.now() - t > 3 * 86400000) sentAlerts.delete(k);
    scannerState.lastResult = "signals " + found + ", alerts sent " + sent + ", errors " + errors + ", took " + Math.round((Date.now() - started) / 1000) + "s";
  } finally {
    scannerState.lastRun = new Date().toISOString();
    scannerState.running = false;
    console.log("Scanner run: " + scannerState.lastResult);
  }
}

if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID && SERVER_API_KEY) {
  scannerState.enabled = true;
  setTimeout(scannerRun, 15000);
  setInterval(scannerRun, SCAN_INTERVAL_MINUTES * 60000);
  console.log("Telegram scanner enabled, every " + SCAN_INTERVAL_MINUTES + " min.");
} else if (TELEGRAM_BOT_TOKEN || TELEGRAM_CHAT_ID) {
  console.warn("Telegram scanner not started: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID and TWELVE_DATA_API_KEY must all be set.");
}

app.use("/api", (req, res) => {
  res.status(404).json({ error: "Unknown API route" });
});

app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON body" });
  }
  console.error(err);
  res.status(500).json({ error: "Server error" });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log("GPT Trade Pro running on port " + PORT);
});
