"""Data jobs run after the news update. A failure in one never stops the others
or the news update. Everything here is stored as raw data: no signals, no scores.

- OANDA: completed EUR/CHF candles (H1 for 100 days, M15 for ~5 days) with tick volume
  -> oanda_volume.json, for the live chart, the volume profile and the order zones
- OANDA: client position book (snapshot near spot + hourly long/short history) -> oanda_positions.json
- OANDA: 5-second mid candles -> levels.json (price levels monitor: ticks and time at each 10-pip
  level, per minute for 36 h and per hour for 8 days, minute high/low/close for level tests)
- ECB Data Portal + SNB Data Portal: euro area and Swiss 2Y/10Y yields and their spreads,
  ECB deposit rate, SNB policy rate, SARON, HICP, Swiss CPI and the ECB Survey of Professional
  Forecasters (HICP) -> macro.json
- SNB Data Portal: weekly sight deposits and monthly foreign currency investments -> snb.json
- EUR/CHF, SNB and ECB analysis from analyst publishers (RSS feeds, Google News for the rest)
  -> analysis.json (listed as published: no clustering, no AI summary)
"""
import calendar
import csv
import html
import io
import json
import os
import re
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import quote_plus

import feedparser
import requests

from aggregator import entry_timestamp

HTTP_HEADERS = {"User-Agent": "Mozilla/5.0"}
BROWSER_HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                                 "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"}

OANDA_API = "https://api-fxpractice.oanda.com/v3/instruments/EUR_CHF"
VOLUME_FILE = "oanda_volume.json"
H1_KEEP_DAYS = 100            # enough for the 3-month volume profile
H1_FIRST_COUNT = 2400         # first run: ~140 calendar days of hourly candles (trimmed to 100)
H1_UPDATE_COUNT = 300         # later runs: the last ~2 weeks, merged into the stored history
M15_COUNT = 500               # ~5 trading days of 15-minute candles
M15_KEEP_DAYS = 8

POSITIONS_FILE = "oanda_positions.json"
POSITIONS_KEEP_DAYS = 100
POSITIONS_SNAPSHOT_RANGE = 0.015   # buckets within +-1.5 % of spot in the stored snapshot
POSITIONS_BACKFILL_STEP_H = 4      # backfilled history: one snapshot every 4 hours
POSITIONS_BACKFILL_PER_RUN = 24    # past snapshots requested per run until the history is complete

LEVELS_FILE = "levels.json"
LEVEL_STEP = 0.0010            # 10-pip levels; a level is stored as its band index (band = [i, i+1) * step)
LEVELS_KEEP_MINUTES_H = 36     # minute rows: level tests of the last 24 h and the 4 h / 24 h tables
LEVELS_KEEP_HOURS_D = 8        # hourly rows: the 1-week table
LEVELS_S5_COUNT = 5000         # OANDA's maximum per request: ~7 h of 5-second candles
LEVELS_MAX_REQUESTS = 12       # first run: 36 h in ~6 requests (fewer candles when the price stands still)

MACRO_FILE = "macro.json"
MACRO_REFRESH_HOURS = 6       # daily data; no need to fetch every 15 min
MACRO_HISTORY_DAYS = 400
ECB_API = "https://data-api.ecb.europa.eu/service/data/"
SNB_API = "https://data.snb.ch/api/cube/"
ECB_SERIES = {
    # Euro area AAA government bond yield curve (spot rates), daily
    "eu_2y": "YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_2Y",
    "eu_10y": "YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_10Y",
    "ecb_dfr": "FM/D.U2.EUR.4F.KR.DFR.LEV",           # deposit facility rate, daily
    # HICP headline, annual rate (ECOICOP 2 dataflow; the old ICP/M.U2.N.000000.4.ANR ended in 2025-12)
    "eu_hicp": "HICP/M.U2.N.000000.4D0.ANR",
}

SNB_FILE = "snb.json"
SNB_REFRESH_HOURS = 6         # weekly data (Friday reference date, published Monday 10:00 CET)
SNB_KEEP_WEEKS = 104
SNB_FX_MONTHS = 36


def utc_now_str():
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M")


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    with open(path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, separators=(",", ":"))


def write_rows_file(path, meta, tables):
    """JSON with one table row per line, so each update is a small git diff.
    meta: top-level fields; tables: {name: rows}."""
    head = json.dumps(meta, ensure_ascii=False, separators=(",", ":"))[:-1]
    parts = [head]
    for name, rows in tables.items():
        lines = ",\n".join(json.dumps(r, separators=(",", ":")) for r in rows)
        parts.append(',"%s":[\n%s\n]' % (name, lines))
    with open(path, "w", encoding="utf-8") as f:
        f.write("".join(parts) + "}\n")


def data_age_hours(path):
    """Age from the file's own generated_utc field (git checkouts reset file timestamps)."""
    try:
        stamp = datetime.strptime(read_json(path, {})["generated_utc"], "%Y-%m-%d %H:%M")
        return (datetime.now(timezone.utc) - stamp.replace(tzinfo=timezone.utc)).total_seconds() / 3600
    except (KeyError, TypeError, ValueError):
        return float("inf")


# ---------------------------------------------------------------- OANDA

def oanda_get(path, params=None):
    key = os.environ.get("OANDA_API_KEY")
    if not key:
        raise RuntimeError("OANDA_API_KEY missing")
    res = requests.get(f"{OANDA_API}/{path}", params=params,
                       headers={"Authorization": f"Bearer {key}"}, timeout=30)
    res.raise_for_status()
    return res.json()


def oanda_time_ms(value):
    """OANDA timestamps: RFC 3339 with nanoseconds ("2026-12-01T21:00:00.000000000Z") or UNIX seconds."""
    value = str(value)
    if re.fullmatch(r"\d+(?:\.\d+)?", value):
        return int(float(value) * 1000)
    base = value.rstrip("Z").split(".")[0]
    return int(datetime.strptime(base, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp() * 1000)


def oanda_iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def fetch_candles(granularity, count):
    """Completed mid-price candles: [ts_ms, open, high, low, close, tick_volume]."""
    body = oanda_get("candles", {"granularity": granularity, "count": count, "price": "M"})
    rows = []
    for c in body.get("candles", []):
        if not c.get("complete"):
            continue  # the current candle is still changing
        m = c["mid"]
        rows.append([oanda_time_ms(c["time"]), round(float(m["o"]), 5), round(float(m["h"]), 5),
                     round(float(m["l"]), 5), round(float(m["c"]), 5), int(c.get("volume", 0))])
    return rows


def update_oanda_volume():
    old = read_json(VOLUME_FILE, {})
    now_ms = time.time() * 1000
    h1 = {r[0]: r for r in old.get("h1", [])}
    enough = h1 and now_ms - min(h1) > (H1_KEEP_DAYS - 2) * 86400000 and now_ms - max(h1) < 10 * 86400000
    for r in fetch_candles("H1", H1_UPDATE_COUNT if enough else H1_FIRST_COUNT):
        h1[r[0]] = r
    m15 = {r[0]: r for r in old.get("m15", [])}
    for r in fetch_candles("M15", M15_COUNT):
        m15[r[0]] = r
    h1_rows = sorted(r for t, r in h1.items() if t >= now_ms - H1_KEEP_DAYS * 86400000)
    m15_rows = sorted(r for t, r in m15.items() if t >= now_ms - M15_KEEP_DAYS * 86400000)
    if not h1_rows:
        raise ValueError("no OANDA H1 candles")
    write_rows_file(VOLUME_FILE, {
        "instrument": "EUR_CHF", "source": "OANDA v3 REST API (practice), mid prices",
        "unit": "tick volume (number of price updates in the candle)", "generated_utc": utc_now_str(),
        "columns": ["ts_ms", "open", "high", "low", "close", "volume"]}, {"h1": h1_rows, "m15": m15_rows})
    print(f"OANDA candles: {len(h1_rows)} H1, {len(m15_rows)} M15, latest close {h1_rows[-1][4]}")


def position_point(book):
    """[hour_ms, price, long_pct, short_pct]: share of OANDA client positions that are long / short,
    summed over all price buckets (the two add up to ~100)."""
    hour = oanda_time_ms(book["time"]) // 3600000 * 3600000
    longs = sum(float(b["longCountPercent"]) for b in book["buckets"])
    shorts = sum(float(b["shortCountPercent"]) for b in book["buckets"])
    return [hour, round(float(book["price"]), 5), round(longs, 2), round(shorts, 2)]


def fx_market_open(ms):
    """Rough FX trading week: Sunday 21:00 UTC to Friday 21:00 UTC (books don't change on weekends)."""
    t = datetime.fromtimestamp(ms / 1000, timezone.utc)
    wd, h = t.weekday(), t.hour
    return not (wd == 5 or (wd == 4 and h >= 21) or (wd == 6 and h < 21))


def update_oanda_positions():
    old = read_json(POSITIONS_FILE, {})
    rows = {r[0]: r for r in old.get("rows", [])}
    book = oanda_get("positionBook")["positionBook"]
    rows[position_point(book)[0]] = position_point(book)
    price = float(book["price"])
    snapshot = {"time": book["time"], "price": price, "bucket_width": float(book["bucketWidth"]),
                "range_pct": POSITIONS_SNAPSHOT_RANGE * 100,
                "buckets": [{"price": float(b["price"]), "long_pct": float(b["longCountPercent"]),
                             "short_pct": float(b["shortCountPercent"])}
                            for b in book["buckets"]
                            if abs(float(b["price"]) - price) / price <= POSITIONS_SNAPSHOT_RANGE]}

    # Backfill: OANDA serves past snapshots (?time=), so the 7D/30D history doesn't take a month
    # to build up. A few per run, newest gaps first, one every POSITIONS_BACKFILL_STEP_H hours.
    step = POSITIONS_BACKFILL_STEP_H * 3600000
    now_hour = int(time.time() // 3600 * 3600000)
    start = now_hour - POSITIONS_KEEP_DAYS * 86400000
    have = {t // step for t in rows}
    missing = [t for t in range(now_hour // step * step, start, -step) if t // step not in have and fx_market_open(t)]
    for t in missing[:POSITIONS_BACKFILL_PER_RUN]:
        try:
            past = oanda_get("positionBook", {"time": oanda_iso(t)})["positionBook"]
        except Exception as ex:
            print(f"OANDA position history stopped at {oanda_iso(t)}: {ex}")
            break
        p = position_point(past)
        rows[p[0]] = p
        time.sleep(0.1)

    kept = sorted(r for t, r in rows.items() if t >= start)
    write_rows_file(POSITIONS_FILE, {
        "instrument": "EUR_CHF", "source": "OANDA v3 REST API (practice), client position book",
        "generated_utc": utc_now_str(), "snapshot": snapshot,
        "columns": ["ts_ms", "price", "long_pct", "short_pct"]}, {"rows": kept})
    last = kept[-1]
    print(f"OANDA positions: {len(kept)} points, latest {last[2]}% long / {last[3]}% short")


# ---------------------------------------------------------------- price levels (OANDA 5-second candles)
#
# Spot FX trades over the counter: there is no public trade tape, so no traded volume and no buy/sell
# side. What OANDA provides is the number of price updates (ticks) per candle. Each 5-second candle's
# ticks count at the 10-pip level of its close; the time until the next candle (at most 60 s) counts
# there too, since OANDA leaves out candles without ticks (the price stood still).

def level_of(price):
    return int(price / LEVEL_STEP + 1e-6)  # EUR/CHF is positive; the epsilon keeps 0.9300 at 930


def fetch_s5_candles(since_ms, until_ms):
    """Completed 5-second mid candles in [since_ms, until_ms): [(ts_ms, high, low, close, ticks)], oldest first."""
    out, frm = [], since_ms
    for _ in range(LEVELS_MAX_REQUESTS):
        body = oanda_get("candles", {"granularity": "S5", "price": "M", "from": oanda_iso(frm),
                                     "count": LEVELS_S5_COUNT})
        page = body.get("candles", [])
        for c in page:
            ts = oanda_time_ms(c["time"])
            if c.get("complete") and since_ms <= ts < until_ms and (not out or ts > out[-1][0]):
                m = c["mid"]
                out.append((ts, float(m["h"]), float(m["l"]), float(m["c"]), int(c.get("volume", 0))))
        if len(page) < LEVELS_S5_COUNT:
            break
        last = oanda_time_ms(page[-1]["time"])
        if last >= until_ms:
            break
        frm = last + 5000
        time.sleep(0.1)
    return out


def build_minute_rows(candles, until_ms):
    """[minute_ms, high, low, close, [[level, ticks, seconds], ...]] per minute with candles."""
    minutes = {}
    for i, (ts, high, low, close, ticks) in enumerate(candles):
        m = ts // 60000 * 60000
        row = minutes.get(m)
        if row is None:
            row = minutes[m] = [m, high, low, close, {}]
        row[1], row[2], row[3] = max(row[1], high), min(row[2], low), close
        nxt = candles[i + 1][0] if i + 1 < len(candles) else until_ms
        cell = row[4].setdefault(level_of(close), [0, 0.0])
        cell[0] += ticks
        cell[1] += min(60.0, (min(nxt, until_ms) - ts) / 1000)
    return [[m, round(h, 5), round(l, 5), round(c, 5), sorted([lvl, t, round(sec)] for lvl, (t, sec) in cells.items())]
            for m, h, l, c, cells in (minutes[k] for k in sorted(minutes))]


def update_levels():
    stored = read_json(LEVELS_FILE, {})
    # completed minutes only, with a few seconds for the last 5-second candle to be marked complete
    until = (int(time.time() * 1000) - 10000) // 60000 * 60000
    since = stored.get("until_ms") or until - LEVELS_KEEP_MINUTES_H * 3600000
    since = max(since, until - LEVELS_KEEP_MINUTES_H * 3600000)
    if until - since < 60000:
        return
    candles = fetch_s5_candles(since, until)
    new_rows = build_minute_rows(candles, until)

    minutes = [r for r in stored.get("minutes", []) if r[0] < since] + new_rows
    minutes = [r for r in minutes if r[0] >= until - LEVELS_KEEP_MINUTES_H * 3600000]
    hours = {(r[0], r[1]): r[2:] for r in stored.get("hours", [])}
    for m, _, _, _, cells in new_rows:
        for lvl, ticks, secs in cells:
            cell = hours.setdefault((m // 3600000 * 3600000, lvl), [0, 0])
            cell[0] += ticks
            cell[1] += secs
    cutoff = until - LEVELS_KEEP_HOURS_D * 86400000
    hour_rows = sorted([h, lvl, *v] for (h, lvl), v in hours.items() if h >= cutoff)
    write_rows_file(LEVELS_FILE, {
        "generated_utc": utc_now_str(), "instrument": "EUR_CHF", "until_ms": until, "level_step": LEVEL_STEP,
        "source": "OANDA v3 REST API (practice), 5-second mid candles",
        "note": "ticks = number of price updates at OANDA (candle volume), not traded volume; "
                "level = band index, the band is [level, level + 1) * level_step",
        "minute_columns": ["ts_ms", "high", "low", "close", [["level", "ticks", "seconds"]]],
        "hour_columns": ["ts_ms", "level", "ticks", "seconds"]},
        {"minutes": minutes, "hours": hour_rows})
    print(f"Price levels: {len(candles)} S5 candles in {len(new_rows)} minutes; "
          f"{len(minutes)} minutes, {len(hour_rows)} hourly levels stored")


# ---------------------------------------------------------------- ECB and SNB data portals

def ecb_series(key, start):
    """{period: value} of one ECB series. Daily periods are YYYY-MM-DD, monthly YYYY-MM."""
    res = requests.get(ECB_API + key, params={"format": "csvdata", "detail": "dataonly", "startPeriod": start},
                       headers=HTTP_HEADERS, timeout=60)
    res.raise_for_status()
    out = {}
    for row in csv.DictReader(io.StringIO(res.text)):
        if row.get("OBS_VALUE"):
            out[row["TIME_PERIOD"]] = float(row["OBS_VALUE"])
    return out


def snb_cube(cube, dim_sel, from_date):
    """{(dimension codes...): {date: value}} from an SNB data portal cube (CSV, ';'-separated)."""
    res = requests.get(f"{SNB_API}{cube}/data/csv/en", params={"dimSel": dim_sel, "fromDate": from_date},
                       headers=HTTP_HEADERS, timeout=60)
    res.raise_for_status()
    rows = [r for r in csv.reader(io.StringIO(res.text.lstrip("﻿")), delimiter=";") if r]
    start = next(i for i, r in enumerate(rows) if r[0] == "Date") + 1
    out = {}
    for r in rows[start:]:
        if r[-1].strip():  # some cubes list every day but only carry values on reference dates
            out.setdefault(tuple(r[1:-1]), {})[r[0]] = float(r[-1])
    return out


def latest(points):
    if not points:
        return None
    d = max(points)
    return {"date": d, "value": points[d]}


def ecb_spf():
    """ECB Survey of Professional Forecasters, euro area HICP inflation, average point forecast:
    the latest survey round's forecasts for the next two calendar years and the longer term, each
    with the value from the round before. Quarterly; series keys SPF/Q.U2.HICP.POINT.<horizon>.Q.AVG."""
    year = datetime.now(timezone.utc).year
    res = requests.get(ECB_API + "SPF/Q.U2.HICP.POINT..Q.AVG",
                       params={"format": "csvdata", "detail": "dataonly", "startPeriod": f"{year - 2}-Q1"},
                       headers=HTTP_HEADERS, timeout=60)
    res.raise_for_status()
    by_horizon = {}
    for row in csv.DictReader(io.StringIO(res.text)):
        if row.get("OBS_VALUE"):
            by_horizon.setdefault(row["FCT_HORIZON"], {})[row["TIME_PERIOD"]] = float(row["OBS_VALUE"])
    rounds = sorted({p for obs in by_horizon.values() for p in obs})
    if not rounds:
        raise ValueError("no SPF data")
    latest_round = rounds[-1]
    round_year = int(latest_round[:4])
    out = []
    for h in (str(round_year + 1), str(round_year + 2), "LT"):
        obs = by_horizon.get(h, {})
        if latest_round not in obs:
            continue
        before = [p for p in sorted(obs) if p < latest_round]
        out.append({"horizon": h, "value": round(obs[latest_round], 2),
                    "prev": round(obs[before[-1]], 2) if before else None,
                    "prev_round": before[-1] if before else None})
    return {"round": latest_round, "rows": out}


def update_macro():
    if read_json(MACRO_FILE, {}).get("rows") and data_age_hours(MACRO_FILE) < MACRO_REFRESH_HOURS:
        return
    start = (datetime.now(timezone.utc) - timedelta(days=MACRO_HISTORY_DAYS)).date().isoformat()
    ecb = {name: ecb_series(key, start[:7] if name == "eu_hicp" else start) for name, key in ECB_SERIES.items()}
    yields = snb_cube("rendeiduebd", "D0(CHF),D1(2J,10J)", start)        # Swiss Confederation bonds, daily
    rates = snb_cube("snbgwdzid", "D0(LZ,SARON)", start)                 # SNB policy rate, SARON, daily
    cpi = snb_cube("plkoprinfla", "D0(TLK)", start[:7])                  # Swiss CPI, annual change, monthly
    ch = {"ch_2y": yields.get(("CHF", "2J"), {}), "ch_10y": yields.get(("CHF", "10J"), {})}
    if not ecb["eu_2y"] or not ch["ch_2y"]:
        raise ValueError("ECB or SNB yield data missing")

    def val(series, d):
        v = series.get(d)
        return None if v is None else round(v, 4)

    def spread(a, b):
        return None if a is None or b is None else round(a - b, 4)

    rows = []
    for d in sorted(set(ecb["eu_2y"]) | set(ecb["eu_10y"]) | set(ch["ch_2y"]) | set(ch["ch_10y"])):
        if d < start:
            continue
        e2, c2, e10, c10 = val(ecb["eu_2y"], d), val(ch["ch_2y"], d), val(ecb["eu_10y"], d), val(ch["ch_10y"], d)
        rows.append({"date": d, "eu_2y": e2, "ch_2y": c2, "spread_2y": spread(e2, c2),
                     "eu_10y": e10, "ch_10y": c10, "spread_10y": spread(e10, c10)})

    try:
        spf = ecb_spf()
    except Exception as ex:  # optional: the rest of the macro data is still saved
        print(f"ECB SPF failed: {ex}")
        spf = read_json(MACRO_FILE, {}).get("spf")

    series = {
        "ecb_dfr": ("ECB deposit facility rate", ecb["ecb_dfr"]),
        "snb_rate": ("SNB policy rate", rates.get(("LZ",), {})),
        "saron": ("SARON", rates.get(("SARON",), {})),
        "eu_hicp": ("Euro area HICP inflation (YoY)", ecb["eu_hicp"]),
        "ch_cpi": ("Swiss CPI inflation (YoY)", cpi.get(("TLK",), {})),
    }
    write_json(MACRO_FILE, {
        "generated_utc": utc_now_str(),
        "sources": {
            "eu_2y, eu_10y": "ECB Data Portal, euro area AAA government bond yield curve (spot rates)",
            "ch_2y, ch_10y": "SNB Data Portal, cube rendeiduebd (spot rates on Swiss Confederation bonds)",
            "ecb_dfr, eu_hicp": "ECB Data Portal", "snb_rate, saron": "SNB Data Portal, cube snbgwdzid",
            "ch_cpi": "SNB Data Portal, cube plkoprinfla (SFSO national CPI)",
            "spf": "ECB Data Portal, Survey of Professional Forecasters, HICP inflation, average point forecast"},
        "unit": "%",
        "rows": rows,
        "spf": spf,
        "latest": {k: latest(pts) for k, (_, pts) in series.items()},
        "series": {k: {"label": label, "unit": "%", "points": [[d, v] for d, v in sorted(pts.items())]}
                   for k, (label, pts) in series.items()},
    })
    last = next((r for r in reversed(rows) if r["spread_2y"] is not None), {})
    print(f"Macro: {len(rows)} days, 2Y spread {last.get('spread_2y')} on {last.get('date')}")


def update_snb():
    if read_json(SNB_FILE, {}).get("weeks") and data_age_hours(SNB_FILE) < SNB_REFRESH_HOURS:
        return
    now = datetime.now(timezone.utc)
    # 52 extra weeks so the year-on-year change exists for every stored week
    start = (now - timedelta(weeks=SNB_KEEP_WEEKS + 56)).date().isoformat()
    sight = snb_cube("snbgwdchfsgw", "D0(TG,GI,UEB)", start)
    total, domestic, other = sight.get(("TG",), {}), sight.get(("GI",), {}), sight.get(("UEB",), {})
    dates = sorted(total)
    if not dates:
        raise ValueError("no SNB sight deposit data")

    def delta(series, i, back):
        if i < back:
            return None
        a, b = series.get(dates[i]), series.get(dates[i - back])
        return None if a is None or b is None else round(a - b, 1)

    weeks = [{"date": d, "total": total[d], "domestic": domestic.get(d), "other": other.get(d),
              "wow_delta": delta(total, i, 1), "delta_4w": delta(total, i, 4), "yoy_delta": delta(total, i, 52),
              "domestic_wow_delta": delta(domestic, i, 1), "domestic_delta_4w": delta(domestic, i, 4)}
             for i, d in enumerate(dates)][-SNB_KEEP_WEEKS:]

    fx_start = (now - timedelta(days=SNB_FX_MONTHS * 31)).strftime("%Y-%m")
    fx = snb_cube("snbbipo", "D0(D)", fx_start).get(("D",), {})
    write_json(SNB_FILE, {
        "generated_utc": utc_now_str(),
        "source": "SNB Data Portal, cubes snbgwdchfsgw (sight deposits) and snbbipo (balance sheet)",
        "unit": "CHF million",
        "note": "Weekly data, dated by the Friday reference date; published on Mondays.",
        "weeks": weeks,
        "fx_investments": {"label": "SNB foreign currency investments (month end)", "unit": "CHF million",
                           "points": [[d, round(v, 1)] for d, v in sorted(fx.items())]},
    })
    w = weeks[-1]
    print(f"SNB: sight deposits {w['total']:.0f} CHF mn on {w['date']} (w/w {w['wow_delta']})")


# ---------------------------------------------------------------- analysis & commentary
#
# EUR/CHF, SNB and ECB analysis written by analysts, listed as published (no clustering, no AI summary).
# Publishers with an RSS feed are read directly (with a teaser text); the rest come via Google News (title only).

ANALYSIS_FILE = "analysis.json"
ANALYSIS_KEEP_DAYS = 7
ANALYSIS_TEASER_CHARS = 320

# (publisher, RSS feed, only items by this author or None); Investing.com feeds have no teaser
ANALYSIS_FEEDS = [
    ("ING Think", "https://think.ing.com/rss/", None),
    ("FXEmpire", "https://www.fxempire.com/api/v1/en/articles/rss/forecasts", None),
    ("Investing.com", "https://www.investing.com/rss/forex.rss", None),            # forex analysis & opinion
    ("Investing.com", "https://www.investing.com/rss/news_1.rss", "Investing.com"),  # own reports, not wires
]
# Google News for publishers without a usable feed (FXStreet blocks direct access)
ANALYSIS_QUERIES = [
    '(EUR/CHF OR "Swiss franc" OR SNB OR ECB) (site:fxstreet.com OR site:home.saxo)',
    '(EUR/CHF OR "Swiss franc" OR SNB OR ECB) (Commerzbank OR "Danske Bank" OR MUFG)',
    '"EUR/CHF" (outlook OR analysis OR "week ahead" OR weekly)',
]
# publisher names as Google News reports them -> name shown on the site
ANALYSIS_PUBLISHERS = {
    "investing.com": "Investing.com", "fxstreet": "FXStreet", "fxempire": "FXEmpire", "ing think": "ING Think",
    "saxo": "Saxo", "commerzbank": "Commerzbank", "danske bank": "Danske Bank", "mufg": "MUFG",
    "mufg research": "MUFG", "investinglive": "investingLive", "forexlive": "investingLive",
    "reuters": "Reuters", "bloomberg": "Bloomberg", "cnbc": "CNBC", "financial times": "Financial Times",
    "marketscreener": "MarketScreener",
}
ANALYSIS_TOPIC_RE = re.compile(
    r"\b(eur/?chf|usd/?chf|chf|swiss francs?|snb|swiss national bank|schlegel|switzerland|swiss"
    r"|ecb|european central bank|lagarde|eurozone|euro ?area)\b", re.IGNORECASE)
# landing pages, ads, SEO price pages, filings and equity market wraps are not analysis
ANALYSIS_JUNK_RE = re.compile(r"trade (?:forex|eur/chf) on|news, analysis & commentary|methodology"
                              r"|price today|live price|price chart|live rate|how to buy|best way to buy"
                              r"|^form \d|\|.*\|"
                              r"|\b(ftse|tsx|asx|nikkei|dax|stoxx|sensex|nifty)\b",
                              re.IGNORECASE)
AI_DISCLAIMER_RE = re.compile(r"AI-generated content[^.]*\.?|For informational and educational purposes only\.?"
                              r"|Not investment advice\.?", re.IGNORECASE)


def title_key(title):
    return re.sub(r"[^a-z0-9]", "", title.lower())[:120]


def clean_teaser(text):
    s = html.unescape(html.unescape(text or ""))
    s = re.sub(r"<[^>]+>", " ", s)
    s = re.sub(r"\.[a-z][\w-]*[^{}]*\{[^}]*\}", " ", s)          # inline CSS that leaks into descriptions
    s = re.sub(r"([a-z0-9][.!?”\"])([A-Z])", r"\1 \2", s)          # "published.The" -> "published. The"
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) > ANALYSIS_TEASER_CHARS:
        s = s[:ANALYSIS_TEASER_CHARS].rsplit(" ", 1)[0].rstrip(",;:") + "…"
    return s


def analysis_publisher(name):
    key = re.sub(r"\s+(uk|india|south africa|nigeria|australia|canada)$", "", name.strip().lower())
    return ANALYSIS_PUBLISHERS.get(key)


def collect_feeds(add):
    for source, url, only_author in ANALYSIS_FEEDS:
        try:
            res = requests.get(url, headers=BROWSER_HEADERS, timeout=20)
            res.raise_for_status()
            for e in feedparser.parse(res.content).entries:
                if only_author and (e.get("author") or "").strip() != only_author:
                    continue
                title = html.unescape(e.get("title", "")).strip()
                raw = e.get("summary", "") or e.get("description", "")
                ai = bool(re.search(r"AI-generated", raw, re.IGNORECASE))
                teaser = clean_teaser(AI_DISCLAIMER_RE.sub(" ", raw))
                ts = entry_timestamp(e)
                if ts is None:
                    continue  # without a date the article can't be placed in the list
                add(title, source, e.get("link", ""), ts,
                    teaser=teaser, author=(e.get("author") or "").strip(), ai=ai, topic_text=f"{title} {teaser}")
        except Exception as ex:
            print(f"Analysis feed {source} failed: {type(ex).__name__}")


def collect_google_news(add):
    for q in ANALYSIS_QUERIES:
        url = ("https://news.google.com/rss/search?q=" + quote_plus(f"{q} when:2d")
               + "&hl=en-US&gl=US&ceid=US:en")
        try:
            res = requests.get(url, headers=HTTP_HEADERS, timeout=20)
            if res.status_code == 429:
                time.sleep(8)
                res = requests.get(url, headers=HTTP_HEADERS, timeout=20)
            res.raise_for_status()
            for e in feedparser.parse(res.content).entries:
                raw_source = (e.get("source") or {}).get("title") or ""
                source = analysis_publisher(raw_source)
                title = html.unescape(e.get("title", "")).strip()
                if title.endswith(f" - {raw_source}"):
                    title = title[: -len(raw_source) - 3].strip()
                parsed = e.get("published_parsed")
                if source:
                    add(title, source, e.get("link", ""), calendar.timegm(parsed) if parsed else time.time())
        except Exception as ex:
            print(f"Analysis Google News query failed: {type(ex).__name__}")
        time.sleep(1.5)  # Google News rate-limits bursts


def update_analysis():
    old = read_json(ANALYSIS_FILE, {})
    # items saved by another site (the gold terminal) are dropped; the junk and topic filters are
    # re-applied to stored items too, so filter changes take effect immediately
    stored = {} if old.get("site") != "eurchf" else {
        i["key"]: i for i in old.get("items", [])
        if not ANALYSIS_JUNK_RE.search(i["title"]) and ANALYSIS_TOPIC_RE.search(f"{i['title']} {i.get('teaser', '')}")}
    added = 0

    def add(title, source, link, ts, teaser="", author="", ai=False, kind="", topic_text=None):
        nonlocal added
        if not title or ANALYSIS_JUNK_RE.search(title) or not ANALYSIS_TOPIC_RE.search(topic_text or title):
            return
        key = title_key(title)
        old_item = stored.get(key)
        if old_item and (old_item.get("teaser") or not teaser):
            return  # already have it (same story via several sources): keep the version with a teaser
        stored[key] = {"key": key, "title": title, "source": source, "link": link,
                       "ts": int(min(ts, time.time())), "teaser": teaser, "author": author,
                       "ai": ai, "kind": kind}
        added += 0 if old_item else 1

    collect_feeds(add)
    collect_google_news(add)
    cutoff = time.time() - ANALYSIS_KEEP_DAYS * 86400
    items = sorted((i for i in stored.values() if i["ts"] >= cutoff), key=lambda i: -i["ts"])
    write_json(ANALYSIS_FILE, {"site": "eurchf", "generated_utc": utc_now_str(), "items": items})
    with_teaser = sum(1 for i in items if i.get("teaser"))
    print(f"Analysis: {len(items)} articles in the last {ANALYSIS_KEEP_DAYS} days ({added} new, {with_teaser} with teaser)")


def run_all():
    jobs = [update_macro, update_snb, update_analysis]
    if os.environ.get("OANDA_API_KEY"):
        jobs[:0] = [update_oanda_volume, update_oanda_positions, update_levels]
    else:
        print("OANDA_API_KEY missing: OANDA candles, positions and price levels skipped")
    for job in jobs:
        try:
            job()
        except Exception as ex:
            print(f"{job.__name__} failed: {ex}")


if __name__ == "__main__":
    run_all()
