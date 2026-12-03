# Rano EUR/CHF

A static site (GitHub Pages) with three tabs:

- **Market**: EUR/CHF chart (OANDA candles, live quote) with OANDA + VOL order zones (bands, lines and a zone list), an optional volume profile, small charts below it (OANDA retail positioning, CFTC COT EUR vs. CHF, EU–CH 2Y yield spread, SNB sight deposits), broker quotes, OANDA retail positioning, and a TradingView chart (Capital.com EURCHF) for 1m/5m intraday.
- **Macro**: cross-asset dashboard (FX, Bund/Confederation yields and spreads, OAT/BTP spreads, equities and risk, policy rates and inflation), SNB monitor (weekly sight deposits, FX investments), and the CFTC Commitments of Traders report for Euro FX and Swiss franc futures.
- **News**: EUR/CHF-relevant news grouped into stories with short factual AI summaries. Search, filter, sort, and pin stories (pins are saved in your browser). EUR/CHF, SNB and ECB analysis from analyst publishers appears between the news as clearly labelled cards, as published (publisher teaser, no AI summary).

No AI analysis, signals or predictions. Human analysts' commentary is shown as such, clearly labelled and never summarised.

## Using the chart

- **Layers** (button above the chart): choose what is drawn on the EUR/CHF chart (order zones, volume profile, volume zones) and which small charts appear below it. Quick choices: Price only / Key levels / Everything.
- **Settings**: zone size (default 0.0020 = 20 pips) and price range (default ±200 pips), volume period for the zones, volume profile period.
- Prices are shown with 4 decimals (broker quotes 5), differences in pips (1 pip = 0.0001).
- Choices are saved in your browser (`eurchf_*` keys, separate from the gold terminal on the same domain). On phones the menus open from the bottom and the tabs sit at the bottom of the screen.

## Data sources

| What | Source | Updated |
|---|---|---|
| Live spot | OANDA:EURCHF via TradingView's scanner | every 3 s, in the browser |
| Candles (15m, 1H; 4H/1D built from 1H) | OANDA v3 REST API, mid prices (`oanda_volume.json`) | each workflow run |
| Order zones | OANDA client order book, ±2 % around spot (`oanda_book.json`) + OANDA tick volume (`oanda_volume.json`) | OANDA every 20 min |
| Volume profile | OANDA hourly tick volume (`oanda_volume.json`); spot FX has no exchange-wide volume | each workflow run |
| Retail positioning | OANDA client position book: snapshot ±1.5 % and hourly long/short history (`oanda_positions.json`) | each workflow run |
| Broker quotes | OANDA, Forex.com, Pepperstone, ICE, Capital.com via TradingView's scanner | every 5 s, in the browser |
| Cross-asset quotes | TradingView's scanner | every 30 s, in the browser |
| Yields, spreads, policy rates, inflation | ECB Data Portal (euro area AAA 2Y/10Y, deposit rate, HICP) and SNB Data Portal (Confederation 2Y/10Y `rendeiduebd`, policy rate & SARON `snbgwdzid`, CPI `plkoprinfla`) (`macro.json`) | every 6 h |
| SNB sight deposits & FX investments | SNB Data Portal, cubes `snbgwdchfsgw` and `snbbipo` (`snb.json`) | weekly (Mondays), checked every 6 h |
| COT report | CFTC Public Reporting API, TFF futures only (Euro FX 099741, Swiss franc 092741) | weekly (Fridays), in the browser |
| News | SNB and ECB RSS, CNBC, Euronews, Investing.com (Investing.com and Euronews only with franc, Swiss or euro-area terms), Google News searches (`data.json`) | each workflow run |
| Analysis & commentary | ING Think, FXEmpire, Investing.com (RSS), Google News for FXStreet, Saxo, Commerzbank, Danske Bank, MUFG (`analysis.json`) | each workflow run |

Anything fetched by the visitor's browser can be blocked by a provider for the visitor's country; the page then shows that source as unavailable.

## How the update works

`.github/workflows/update_news.yml` runs `aggregator.py` (started every 15 min by cron-job.org, or manually):

1. Fetch the feeds in `FEEDS`; keep articles matching `KEYWORDS`, drop SEO/forecast filler (`FILLER_RE`). Google News results are only accepted from `GOOGLE_NEWS_PUBLISHERS`.
2. Group articles about the same event (MiniLM sentence embeddings, `SIM_THRESHOLD`).
3. Gemini writes a factual headline, summary and key points for new or updated stories, assigns one of five topics and marks off-topic ones (hidden by default on the site).
4. Save the OANDA order book; then the jobs in `extras.py`: OANDA candles and position book, ECB/SNB macro data, SNB sight deposits, analysis feeds.
5. Commit the data files.

## Secrets (Settings → Secrets and variables → Actions)

| Secret | Required | What for |
|---|---|---|
| `GEMINI_API_KEY` | yes | news summaries |
| `OANDA_API_KEY` | yes | OANDA order book, position book and candles (practice account is enough) |

## Run locally

```bash
pip install -r requirements.txt
GEMINI_API_KEY=... OANDA_API_KEY=... python aggregator.py
python -m http.server 8000   # open http://localhost:8000
```
