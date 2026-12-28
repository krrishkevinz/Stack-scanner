import express from "express";
import dotenv from "dotenv";
import fetch from "node-fetch";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.FOREX_API_KEY;
const API_BASE = process.env.FOREX_API_BASE || "https://api.twelvedata.com";
const SCAN_INTERVAL_MIN = Number(process.env.SCAN_INTERVAL_MINUTES || 30);
const THRESHOLD_PCT = Number(process.env.ALERT_THRESHOLD_PCT || 0.25);
const COOLDOWN_MIN = Number(process.env.ALERT_COOLDOWN_MINUTES || 30);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ALERTS_FILE = path.join(__dirname, "alerts.json");

const PAIRS = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "AUD/USD",
  "USD/CAD"
];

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

// ---------- Twelve Data batch price fetch ----------
async function getPricesBatch(pairs) {
  if (!API_KEY) throw new Error("FOREX_API_KEY is not set");

  const symbolParam = pairs.join(",");
  const url = `${API_BASE}/price?symbol=${encodeURIComponent(symbolParam)}&apikey=${API_KEY}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Twelve Data HTTP ${res.status}`);
  const data = await res.json();

  const out = {};

  if (data.price && pairs.length === 1) {
    const n = parseFloat(data.price);
    if (!Number.isNaN(n)) out[pairs[0]] = n;
    return out;
  }

  for (const pair of pairs) {
    const entry = data[pair];
    if (entry && entry.price) {
      const n = parseFloat(entry.price);
      if (!Number.isNaN(n)) out[pair] = n;
    } else if (entry && entry.code) {
      console.error(`Twelve Data error for ${pair}: ${entry.message}`);
    }
  }

  return out;
}

// ---------- Scan ----------
const lastPrices = {};
const lastAlertTime = {};

async function scanPairs() {
  const results = [];

  let prices;
  try {
    prices = await getPricesBatch(PAIRS);
  } catch (err) {
    return PAIRS.map(pair => ({
      pair,
      error: err.message,
      time: new Date().toISOString()
    }));
  }

  for (const pair of PAIRS) {
    const price = prices[pair];
    if (!price) {
      results.push({
        pair,
        error: "No price returned",
        time: new Date().toISOString()
      });
      continue;
    }

    const prev = lastPrices[pair];
    let pctMove = 0;
    let direction = "FLAT";

    if (prev) {
      pctMove = ((price - prev) / prev) * 100;
      if (pctMove >= THRESHOLD_PCT) direction = "BULL";
      else if (pctMove <= -THRESHOLD_PCT) direction = "BEAR";
    }

    lastPrices[pair] = price;

    const result = {
      pair,
      price,
      pctMove: Number(pctMove.toFixed(4)),
      direction,
      time: new Date().toISOString()
    };
    results.push(result);

    if (direction !== "FLAT") {
      const now = Date.now();
      const cooldownMs = COOLDOWN_MIN * 60 * 1000;
      if (!lastAlertTime[pair] || now - lastAlertTime[pair] > cooldownMs) {
        await saveAlert({
          pair,
          direction,
          price,
          pctMove: result.pctMove,
          time: result.time
        });
        lastAlertTime[pair] = now;
      }
    }
  }

  return results;
}

// ---------- Routes ----------
app.use(express.static(path.join(__dirname, "public")));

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
}, SCAN_INTERVAL_MIN * 60 * 1000);
