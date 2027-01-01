# GPT Trade Pro (Stack Scanner)

Forex signal scanner. Node/Express backend + single-page frontend in `public/index.html`.

## Run locally
    npm install
    APP_PASSWORD=choose-a-password TWELVE_DATA_API_KEY=your-key npm start
Then open http://localhost:3000

## Environment variables (set these in Render > Environment)
| Variable | Required | Default | Purpose |
|---|---|---|---|
| APP_PASSWORD | yes | none | Password for the login screen. There is no built-in default. |
| TWELVE_DATA_API_KEY | optional | none | Used when no key is entered in Settings. Required for Telegram alerts. |
| TELEGRAM_BOT_TOKEN | optional | none | Bot token from @BotFather. Telegram alerts run only if this, TELEGRAM_CHAT_ID and TWELVE_DATA_API_KEY are all set. |
| TELEGRAM_CHAT_ID | optional | none | Chat or channel that receives the alerts. |
| SCAN_INTERVAL_MINUTES | optional | 15 | Minutes between server scans (minimum 5). |
| SCAN_TIMEFRAMES | optional | 15min,1h | Timeframes the server scanner checks, comma separated. |
| SCAN_PAIRS | optional | EUR/USD,GBP/USD,USD/CHF,USD/CAD,AUD/USD,NZD/USD,EUR/JPY,GBP/JPY | Pairs the server scanner checks. |
| ATR_SL_MULTIPLIER | optional | 1.5 | Stop loss = this x ATR(14). Take profit = 2 x stop loss. |
| SESSION_FILTER | optional | on | Set to `off` to stop blocking weekend and low-liquidity signals. |
| NEWS_FILTER | optional | on | Set to `off` to stop blocking signals around high-impact news. |
| TWELVE_DATA_MAX_PER_MIN | optional | 7 | Maximum Twelve Data requests per minute (free plan allows 8). |

## Telegram alerts and Render free plan
The Render free plan sleeps after 15 minutes with no traffic, and the server-side scanner stops while it sleeps. To keep alerts running, create a free pinger (for example at cron-job.org) that requests `https://YOUR-APP.onrender.com/api/health` every 10 minutes, or use a paid instance that stays awake.

The free Twelve Data plan allows 8 requests per minute and 800 per day. Each pair/timeframe check uses 7 requests. With the defaults (8 pairs x 2 timeframes = 16 checks, 112 requests per scan), a 15-minute interval uses about 10,700 requests per day, which is far over the daily limit. For alerts on the free data plan, scan fewer pairs/timeframes or use a longer interval, or use a Twelve Data plan with a higher daily limit.

## Render settings
- Build command: npm install
- Start command: npm start
- Root directory: the folder that contains package.json and server.js

## Endpoints
- GET  /              the app
- GET  /api/health    status
- POST /api/login     {password} -> {ok, token}
- GET  /api/session   checks the token (Authorization: Bearer <token>)
- POST /api/signal    {symbol, timeframe, apiKey?, balance?, riskPct?}  (login token required)
- GET/POST /api/backtest  ?symbol=&timeframe=&spread=&filters=1|0&apiKey=  (login token required)
- POST /api/history/check {signals:[...], apiKey?}  (login token required)

