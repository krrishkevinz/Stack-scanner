import express from "express";
import dotenv from "dotenv";
import fetch from "node-fetch";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_BASE = process.env.FOREX_API_BASE || "https://api.twelvedata.com";
const SCAN_INTERVAL_MIN = Number(process.env.SCAN_INTERVAL_MINUTES || 30);
const THRESHOLD_PCT = Number(process.env.ALERT_THRESHOLD_PCT || 0.25);
const COOLDOWN_MIN = Number(process.env.ALERT_COOLDOWN_MINUTES || 30);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALERTS_FILE = path.join(__dirname, "alerts.json");
const SETTINGS_FILE = path.join(__dirname, "settings.json");

const DEFAULT_PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "AUD/USD",
  "USD/CAD"
];

// ---------- Runtime Settings ----------
let runtimeSettings = {
  apiKey: process.env.FOREX_API_KEY || "",
  apiBase: API_BASE,
  pairs: DEFAULT_PAIRS,
  thresholdPct: THRESHOLD_PCT,
  cooldownMin: COOLDOWN_MIN,
  scanIntervalMin: SCAN_INTERVAL_MIN,
  timeframeMinutes: 5
};

if (fs.existsSync(SETTINGS_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8"));
    runtimeSettings = { ...runtimeSettings, ...saved };
  } catch {}
}

function saveSettingsToDisk() {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(runtimeSettings, null, 2));
}

// ---------- Storage ----------
let pool = null;
if (process.env.DATABASE_URL) {
  pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes("render.com")
      ? { rejectUnauthorized: false }
      : false
  });
}

let memoryAlerts = [];
if (fs.existsSync(ALERTS_FILE)) {
  try {
    memoryAlerts = JSON.parse(fs.readFileSync(ALERTS_FILE, "utf8"));
  } catch {
    memoryAlerts = [];
  }
}

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alerts (
      id SERIAL PRIMARY KEY,
      pair TEXT NOT NULL,
      direction TEXT NOT NULL,
      price DOUBLE PRECISION NOT NULL,
      pct_move DOUBLE PRECISION NOT NULL,
      time TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function saveAlert(alert) {
  if (pool) {
    await pool.query(
      "INSERT INTO alerts (pair, direction, price, pct_move, time) VALUES ($1,$2,$3,$4,$5)",
      [alert.pair, alert.direction, alert.price, alert.pctMove, alert.time]
    );
  } else {
    memoryAlerts.unshift(alert);
    memoryAlerts = memoryAlerts.slice(0, 500);
    fs.writeFileSync(ALERTS_FILE, JSON.stringify(memoryAlerts, null, 2));
  }
}

async function getAlerts(limit = 100) {
  if (pool) {
    const res = await pool.query(
      `SELECT pair, direction, price, pct_move AS "pctMove", time
       FROM alerts ORDER BY time DESC LIMIT $1`,
      [limit]
    );
    return res.rows;
  }
  return memoryAlerts.slice(0, limit);
}

// ---------- Twelve Data time_series fetch ----------
async function getPriceChange(pair) {
  const apiKey = runtimeSettings.apiKey;
  if (!apiKey) throw new Error("API key is not set. Add it in Settings.");

  const interval = "1min";
  const outputsize = Math.max(2, runtimeSettings.timeframeMinutes + 1);

  const url =
    `${runtimeSettings.apiBase}/time_series` +
    `?symbol=${encodeURIComponent(pair)}` +
    `&interval=${interval}` +
    `&outputsize=${outputsize}` +
    `&apikey=${apiKey}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const data = await res.json();

  if (!data.values || !Array.isArray(data.values) || data.values.length === 0) {
    if (data.code) throw new Error(data.message || `Twelve Data error ${data.code}`);
    throw new Error(`No time_series data for ${pair}`);
  }

  const latest = parseFloat(data.values[0].close);
  const idx = Math.min(runtimeSettings.timeframeMinutes, data.values.length - 1);
  const earlier = parseFloat(data.values[idx].close);

  if (Number.isNaN(latest) || Number.isNaN(earlier)) {
    throw new Error(`Bad close prices for ${pair}`);
  }

  const pctMove = ((latest - earlier) / earlier) * 100;
  return { price: latest, pctMove: Number(pctMove.toFixed(4)) };
}

// ---------- Scan ----------
const lastAlertTime = {};

async function scanPairs() {
  const pairs = runtimeSettings.pairs;
  const results = [];

  for (const pair of pairs) {
    try {
      const { price, pctMove } = await getPriceChange(pair);

      let direction = "FLAT";
      if (pctMove >= runtimeSettings.thresholdPct) direction = "BULL";
      else if (pctMove <= -runtimeSettings.thresholdPct) direction = "BEAR";

      const result = {
        pair,
        price,
        pctMove,
        direction,
        time: new Date().toISOString()
      };
      results.push(result);

      if (direction !== "FLAT") {
        const now = Date.now();
        const cooldownMs = runtimeSettings.cooldownMin * 60 * 1000;
        if (!lastAlertTime[pair] || now - lastAlertTime[pair] > cooldownMs) {
          await saveAlert({
            pair,
            direction,
            price,
            pctMove,
            time: result.time
          });
          lastAlertTime[pair] = now;
        }
      }
    } catch (err) {
      results.push({
        pair,
        error: err.message,
        time: new Date().toISOString()
      });
    }

    await new Promise(r => setTimeout(r, 200));
  }

  return results;
}

// ---------- Routes ----------
app.use(express.static(path.join(__dirname, "public")));

app.get("/api/settings", (req, res) => {
  res.json({
    apiKeySet: Boolean(runtimeSettings.apiKey),
    apiKeyMasked: runtimeSettings.apiKey
      ? runtimeSettings.apiKey.slice(0, 4) + "..." + runtimeSettings.apiKey.slice(-4)
      : "",
    apiBase: runtimeSettings.apiBase,
    pairs: runtimeSettings.pairs,
    thresholdPct: runtimeSettings.thresholdPct,
    cooldownMin: runtimeSettings.cooldownMin,
    scanIntervalMin: runtimeSettings.scanIntervalMin,
    timeframeMinutes: runtimeSettings.timeframeMinutes
  });
});

app.post("/api/settings", (req, res) => {
  const body = req.body || {};

  if (typeof body.apiKey === "string" && body.apiKey.trim() !== "") {
    runtimeSettings.apiKey = body.apiKey.trim();
  }
  if (typeof body.apiBase === "string" && body.apiBase.trim() !== "") {
    runtimeSettings.apiBase = body.apiBase.trim().replace(/\/+$/, "");
  }
  if (Array.isArray(body.pairs) && body.pairs.length > 0) {
    runtimeSettings.pairs = body.pairs
      .map(p => String(p).trim().toUpperCase())
      .filter(Boolean);
  }
  if (!Number.isNaN(Number(body.thresholdPct)) && body.thresholdPct !== undefined) {
    runtimeSettings.thresholdPct = Number(body.thresholdPct);
  }
  if (!Number.isNaN(Number(body.cooldownMin)) && body.cooldownMin !== undefined) {
    runtimeSettings.cooldownMin = Number(body.cooldownMin);
  }
  if (!Number.isNaN(Number(body.scanIntervalMin)) && body.scanIntervalMin !== undefined) {
    runtimeSettings.scanIntervalMin = Number(body.scanIntervalMin);
  }
  if (!Number.isNaN(Number(body.timeframeMinutes)) && body.timeframeMinutes !== undefined) {
    runtimeSettings.timeframeMinutes = Math.max(1, Number(body.timeframeMinutes));
  }

  saveSettingsToDisk();
  res.json({ ok: true });
});

app.get("/api/scan", async (req, res) => {
  try {
    const results = await scanPairs();
    const alerts = await getAlerts(50);
    res.json({ results, alerts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/alerts", async (req, res) => {
  try {
    const alerts = await getAlerts(200);
    res.json({ alerts });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/health", (req, res) => res.json({ ok: true }));

// ---------- Boot ----------
initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Forex scanner on port ${PORT}`));
    scanPairs().catch(err => console.error("Initial scan:", err.message));
  })
  .catch(err => {
    console.error("DB init failed, continuing without DB:", err.message);
    app.listen(PORT, () => console.log(`Forex scanner on port ${PORT}`));
  });

setInterval(() => {
  scanPairs().catch(err => console.error("Auto-scan error:", err.message));
}, runtimeSettings.scanIntervalMin * 60 * 1000);
