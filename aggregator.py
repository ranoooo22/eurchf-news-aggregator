"""News pipeline for the EUR/CHF terminal.

Every run (triggered every 15 min):
  1. Fetch RSS feeds (official SNB/ECB feeds, publisher feeds, Google News searches).
  2. Keep articles that mention EUR/CHF-relevant topics (keyword filter).
  3. Group articles about the same event into clusters (sentence embeddings).
  4. Have Gemini write a strictly factual summary for new/updated clusters.
  5. Write data.json for the website.
It also saves a snapshot of OANDA's public EUR/CHF order book (oanda_book.json),
which OANDA itself only refreshes every 20 minutes.

Live prices are NOT fetched here: the website loads them in the browser.
"""
import calendar
import hashlib
import html
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import quote_plus

import feedparser
import numpy as np
import requests

DATA_FILE = "data.json"
OANDA_FILE = "oanda_book.json"
SITE = "eurchf"             # data.json files written for another site (the gold terminal) are discarded

OANDA_API = "https://api-fxpractice.oanda.com/v3/instruments/EUR_CHF"
# EUR/CHF moves ~5-8 % in a year, so +-6 % would cover a whole year of client orders and
# flatten the shares near spot. Keep only the buckets within +-2 % of the current price.
OANDA_BOOK_RANGE = 0.02

RETENTION_HOURS = 48        # clusters older than this (since last article) are dropped
JOIN_WINDOW_HOURS = 12      # an article may only join a cluster updated within this window
SIM_THRESHOLD = 0.62        # cosine similarity to a cluster's centroid needed to join it
MAX_CLUSTER_SIZE = 40       # beyond this a story continues in a new cluster
BATCH_SIZE = 6              # clusters per Gemini call
MAX_BATCHES_PER_RUN = 6
RELEVANCE_RULES = 1         # bump when the on_topic rules change: recent off-topic stories get re-judged
SUMMARY_RULES = 1           # bump when the summary rules change: recent stories get rewritten once
TEXT_ARTICLES_PER_STORY = 2  # article texts fetched per story being summarised
TEXT_CHARS = 1500            # characters of article text given to Gemini per article
# sites that refuse automated access to article pages (texts can't be fetched)
TEXT_BLOCKED = ("news.google.com", "investing.com")
BROWSER_HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                                 "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"}
ARTICLES_PER_PROMPT = 10    # first report + newest 9

GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash"]
EMBED_MODEL = "sentence-transformers/all-MiniLM-L6-v2"
HTTP_HEADERS = {"User-Agent": "Mozilla/5.0"}
GOOGLE_NEWS_GAP_S = 1.5        # pause between Google News searches (it rate-limits bursts)
RATE_LIMIT_RETRY_S = 8         # wait before the single retry after an HTTP 429


def google_news(query):
    q = quote_plus(f"{query} when:1d")
    return f"https://news.google.com/rss/search?q={q}&hl=en-US&gl=US&ceid=US:en"


# Official central bank feeds, publisher feeds, plus Google News searches. Google News brings in
# Reuters, Bloomberg, FT, SWI swissinfo.ch (whose own RSS feeds were shut down) and others.
FEEDS = {
    "SNB": "https://www.snb.ch/public/rss/en/news",
    "ECB Press": "https://www.ecb.europa.eu/rss/press.html",
    "ECB Statistics": "https://www.ecb.europa.eu/rss/statpress.html",
    "CNBC Economy": "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258",
    "CNBC Europe": "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=19794221",
    "Euronews": "https://www.euronews.com/rss",
    "Investing.com Forex": "https://www.investing.com/rss/news_1.rss",
    "Investing.com Economy": "https://www.investing.com/rss/news_14.rss",
    "Investing.com Economic Data": "https://www.investing.com/rss/news_95.rss",
    "GN Swiss Franc": google_news('EUR/CHF OR EURCHF OR "Swiss franc" OR "USD/CHF"'),
    "GN SNB & Swiss Macro": google_news('"Swiss National Bank" OR "Martin Schlegel" OR "SNB sight deposits" OR "Swiss inflation" OR "Swiss economy"'),
    "GN ECB & Eurozone": google_news('ECB OR "European Central Bank" OR Lagarde OR "eurozone inflation" OR HICP'),
    "GN EU Bonds & Data": google_news('"Bund yield" OR "OAT spread" OR "eurozone PMI" OR "German economy" OR IFO OR ZEW'),
    "GN Safe Haven": google_news('"safe haven" AND ("Swiss franc" OR CHF)'),
    "GN SWI swissinfo": google_news("site:swissinfo.ch (economy OR franc OR SNB OR inflation OR tariffs OR banks)"),
}

# Google News returns hundreds of publishers, many of them SEO sites, broker promos and
# price-forecast blogs. Only these publishers are accepted from Google News results
# (matched case-insensitively, ignoring a trailing ".com"). Direct feeds above are always accepted.
GOOGLE_NEWS_PUBLISHERS = {
    # wires & business press
    "reuters", "bloomberg", "associated press", "ap news", "financial times", "ft", "wsj",
    "the wall street journal", "cnbc", "marketwatch", "barron's", "the economist", "nikkei asia",
    "investing", "yahoo finance", "morningstar", "axios", "fortune", "business insider",
    "s&p global", "marketscreener", "fxstreet", "forexlive", "investinglive", "ing think",
    "yahoo finance uk", "the banker", "thebanker", "the globe and mail",
    # Switzerland
    "swi swissinfo.ch", "swissinfo.ch", "swissinfo", "finews.com", "finews.ch", "finews.asia",
    "nzz", "neue zürcher zeitung", "the local switzerland", "the local", "le temps",
    # Europe
    "politico europe", "politico.eu", "politico", "euronews", "euractiv", "dw", "deutsche welle",
    "france 24", "the brussels times", "irish times", "the irish times", "el país", "el pais",
    "ansa", "kathimerini", "handelsblatt", "handelsblatt global",
    # central banks & institutions
    "european central bank", "swiss national bank", "eurostat", "imf", "oecd", "bis",
    # general news
    "bbc", "the guardian", "the new york times", "the washington post", "npr", "cnn",
    "the independent", "the telegraph", "time", "newsweek", "south china morning post",
}

# SEO filler and speculation, not news: dropped from every feed.
FILLER_RE = re.compile(
    r"\b(?:price forecast|price prediction|predictions?:|technical analysis|price today|prices today"
    r"|(?:eur/chf|eurchf|usd/chf|eur/usd) (?:forecast|outlook|analysis)|weekly (?:outlook|forecast)"
    r"|elliott wave|should you buy|to buy now|stocks? to buy|better buy|buy the dip"
    r"|is it time to (?:buy|sell)|should you sell|top \d+ stocks|millionaire|could make you rich"
    r"|price target|how to trade|trade idea|trading signal"
    r"|seasonal returns chart|latest stock news and headlines|historical prices"
    r"|analysts? (?:believe|see|expect)\b.*\bcould\b|could (?:rally|soar|surge|double|triple|plunge))\b",
    re.IGNORECASE)

# Outlets editorially controlled by a government. Shown with a label; their claims get attributed.
STATE_AFFILIATED = {
    "irna", "tasnim", "tasnim news agency", "press tv", "presstv", "tehran times", "mehr news",
    "rt", "tass", "sputnik", "xinhua", "cgtn", "global times", "china daily",
    "anadolu ajansı", "anadolu agency", "daily sabah",
}

KEYWORDS = [
    # the pair and the franc
    r"eurchf", r"eur/chf", r"swiss francs?", r"francs?", r"chf", r"usd/chf", r"eur/usd",
    r"euro", r"safe[- ]havens?", r"interventions?", r"forex", r"currenc(?:y|ies)",
    # Switzerland
    r"snb", r"swiss national bank", r"schlegel", r"sight deposits?", r"saron", r"lik", r"seco", r"kof",
    r"switzerland", r"swiss (?:economy|exports?|government|parliament|banks?|inflation|gdp)",
    # euro area
    r"ecb", r"european central bank", r"lagarde", r"eurozone", r"euro ?area", r"hicp", r"eurostat",
    r"bundesbank", r"ifo", r"zew", r"pmi", r"bunds?", r"oat", r"btps?", r"(?:bond|yield|oat|btp) spreads?",
    # rates, data, policy
    r"cpi", r"inflation", r"gdp", r"rate (?:cut|hike)s?", r"interest rates?", r"central banks?",
    r"yields?", r"bonds?", r"tariffs?", r"recession", r"budget", r"deficit", r"debt",
]
KEYWORD_RE = re.compile(r"\b(?:" + "|".join(KEYWORDS) + r")\b", re.IGNORECASE)

# central bank feeds: no keyword filter (Gemini still judges relevance)
UNFILTERED_FEEDS = {"SNB", "ECB Press", "ECB Statistics"}

# broad market feeds (mostly USD, JPY, GBP, US data): only stories that name the franc,
# Switzerland or the euro area get through
CORE_KEYWORDS = [
    r"eurchf", r"eur/chf", r"usd/chf", r"chf", r"swiss", r"francs?", r"switzerland", r"snb", r"schlegel",
    r"saron", r"ecb", r"european central bank", r"lagarde", r"eurozone", r"euro ?area", r"euro",
    r"eur/usd", r"hicp", r"eurostat", r"bundesbank", r"bunds?", r"germany", r"german", r"france", r"french",
    r"italy", r"italian", r"btps?", r"oat", r"ifo", r"zew", r"european union", r"\beu\b", r"brussels",
    r"safe[- ]havens?",
]
CORE_KEYWORD_RE = re.compile(r"\b(?:" + "|".join(CORE_KEYWORDS) + r")\b", re.IGNORECASE)
STRICT_FEEDS = {"Investing.com Forex", "Investing.com Economy", "Investing.com Economic Data", "Euronews"}

TOPICS = [
    "SNB & Swiss Macro", "ECB & Eurozone Macro", "EU Fiscal & Politics",
    "FX & Positioning", "Global Risk & Safe Haven", "Other",
]

def passes_filter(text):
    return bool(KEYWORD_RE.search(text)) and not FILLER_RE.search(text)


def publisher_key(name):
    return re.sub(r"\.com$", "", name.strip().lower().removeprefix("www."))


def utc_str(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def entry_timestamp(entry):
    """Publish time of a feed entry (UTC), or None. Also handles Investing.com's
    non-standard "Nov 20, 2026 17:06 GMT", which feedparser does not recognise."""
    parsed = entry.get("published_parsed") or entry.get("updated_parsed")
    if parsed:
        return calendar.timegm(parsed)
    raw = (entry.get("published") or entry.get("updated") or "").strip()
    for fmt in ("%b %d, %Y %H:%M GMT", "%b %d, %Y %H:%M:%S GMT"):
        try:
            return datetime.strptime(raw, fmt).replace(tzinfo=timezone.utc).timestamp()
        except ValueError:
            pass
    return None


def clean_text(raw):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", raw or ""))).strip()


def is_state_affiliated(source):
    return source.strip().lower() in STATE_AFFILIATED


# ---------------------------------------------------------------- fetching

def fetch_feed(item):
    name, url = item
    is_gn = name.startswith("GN ")
    stats = {"feed": name, "status": "ok", "items": 0, "kept": 0}
    articles = []
    try:
        res = requests.get(url, headers=HTTP_HEADERS, timeout=12)
        if res.status_code in (429, 503):  # rate limited or briefly unavailable: wait once and retry
            time.sleep(RATE_LIMIT_RETRY_S)
            res = requests.get(url, headers=HTTP_HEADERS, timeout=12)
        if res.status_code != 200:
            stats["status"] = f"HTTP {res.status_code}"
            return articles, stats
        feed = feedparser.parse(res.content)
        stats["items"] = len(feed.entries)
        cutoff = time.time() - RETENTION_HOURS * 3600
        for e in feed.entries[:100]:
            title = clean_text(e.get("title", ""))
            link = e.get("link", "")
            if not title or not link:
                continue
            if is_gn:
                # Google News: real publisher is in <source>; title ends with " - Publisher"
                source = (e.get("source") or {}).get("title") or "Google News"
                if title.endswith(f" - {source}"):
                    title = title[: -len(source) - 3].strip()
                if publisher_key(source) not in GOOGLE_NEWS_PUBLISHERS:
                    continue
                desc = ""
            else:
                source = name
                desc = clean_text(e.get("summary", e.get("description", "")))[:400]
            # curated market sections (Investing.com) skip the keyword list; Gemini still judges relevance
            text = f"{title} {desc}"
            if FILLER_RE.search(text) or (name not in UNFILTERED_FEEDS and not passes_filter(text)) \
                    or (name in STRICT_FEEDS and not CORE_KEYWORD_RE.search(text)):
                continue
            ts = entry_timestamp(e) or time.time()
            ts = min(ts, time.time())
            if ts < cutoff:
                continue
            articles.append({
                "title": title,
                "link": link,
                "source": source,
                "state_affiliated": is_state_affiliated(source),
                "ts": ts,
                "time_utc": utc_str(ts),
                "description": desc,
            })
        stats["kept"] = len(articles)
    except Exception as ex:
        stats["status"] = f"error: {type(ex).__name__}"
    return articles, stats


def fetch_sequentially(items):
    results = []
    for i, item in enumerate(items):
        if i:
            time.sleep(GOOGLE_NEWS_GAP_S)
        results.append(fetch_feed(item))
    return results


def fetch_all_feeds():
    """Publisher feeds in parallel; Google News searches one after another (it rate-limits bursts)."""
    google = [i for i in FEEDS.items() if i[0].startswith("GN ")]
    direct = [i for i in FEEDS.items() if not i[0].startswith("GN ")]
    with ThreadPoolExecutor(max_workers=len(direct) + 1) as pool:
        google_future = pool.submit(fetch_sequentially, google)
        results = list(pool.map(fetch_feed, direct)) + google_future.result()
    articles, health = [], []
    for arts, stats in results:
        articles.extend(arts)
        health.append(stats)
    for s in health:
        print(f"  feed {s['feed']:<20} {s['status']:<14} items={s['items']:<4} kept={s['kept']}")
    return articles, health


# ---------------------------------------------------------------- clustering

def norm_title(t):
    return re.sub(r"[^a-z0-9 ]", "", t.lower()).strip()


def make_cluster(article):
    cid = hashlib.sha1(article["link"].encode()).hexdigest()[:12]
    return {"id": cid, "first_ts": article["ts"], "last_ts": article["ts"],
            "articles": [article], "summary": None, "needs_summary": True}


def cluster_articles(clusters, new_articles):
    """Assign each new article to the most similar recent cluster, or start a new one."""
    from fastembed import TextEmbedding
    model = TextEmbedding(EMBED_MODEL, cache_dir=os.environ.get("FASTEMBED_CACHE", ".model_cache"))

    def embed(titles):
        return np.array(list(model.embed(titles))) if titles else np.zeros((0, 384))

    centroid_sum = [embed([a["title"] for a in c["articles"]]).sum(0) for c in clusters]
    new_vecs = embed([a["title"] for a in new_articles])
    seen_titles = {norm_title(a["title"]) for c in clusters for a in c["articles"]}

    for art, vec in sorted(zip(new_articles, new_vecs), key=lambda p: p[0]["ts"]):
        nt = norm_title(art["title"])
        best, best_sim = -1, -1.0
        for i, c in enumerate(clusters):
            if art["ts"] - c["last_ts"] > JOIN_WINDOW_HOURS * 3600 or len(c["articles"]) >= MAX_CLUSTER_SIZE:
                continue
            cen = centroid_sum[i]
            sim = float(cen @ vec / (np.linalg.norm(cen) + 1e-9))
            if sim > best_sim:
                best, best_sim = i, sim
        if best >= 0 and best_sim >= SIM_THRESHOLD:
            c = clusters[best]
            if nt in seen_titles and any(norm_title(a["title"]) == nt for a in c["articles"]):
                continue  # same headline syndicated twice
            c["articles"].append(art)
            c["first_ts"] = min(c["first_ts"], art["ts"])
            c["last_ts"] = max(c["last_ts"], art["ts"])
            c["needs_summary"] = True
            centroid_sum[best] = centroid_sum[best] + vec
        else:
            clusters.append(make_cluster(art))
            centroid_sum.append(vec.copy())
        seen_titles.add(nt)
    return clusters


# ---------------------------------------------------------------- summaries

PROMPT = """You write summaries for a news panel on a EUR/CHF market data terminal. The reader wants facts only.

Rules:
- Report only what the articles state. No analysis, no market commentary, no predictions, no statements
  about what something means for EUR/CHF, the franc, the euro, rates or markets (never write things like
  "safe-haven demand", "bullish", "could weigh on", "supports the franc", "investors fear").
- Attribute claims that are not independently confirmed by several outlets ("according to Reuters",
  "the SNB said"). Articles marked STATE-AFFILIATED come from government-controlled media:
  ALWAYS attribute their claims to them by name.
- If sources contradict each other, give both versions, each attributed.
- headline: neutral, max 14 words, describes the most recent development.
- summary: 2-4 sentences of pure information: the core news first, then the most important supporting
  facts from the article texts: numbers, names, dates, amounts, reasons given and consequences stated.
  Cut every filler word. Never describe the article or the publisher ("X published a factbox", "the article
  discusses", "reports highlight", "market developments concerning"); state the facts themselves.
  Do not repeat the headline's wording. Where only headlines are available, write only what the headlines
  say, even if that is a single sentence. Never add facts that are not in the input.
- key_points: up to 6 distinct facts, newest first, each starting with "[HH:MM UTC, Source] ".
- topic: the single best category:
  "SNB & Swiss Macro": SNB decisions, statements and data releases (sight deposits, FX reserves), Swiss
    inflation, GDP, labour market, trade, SECO/KOF data, Swiss fiscal policy, Swiss banks.
  "ECB & Eurozone Macro": ECB decisions and speeches, euro area inflation (HICP), GDP, PMI, IFO, ZEW,
    labour market and other euro area or member-state economic data.
  "EU Fiscal & Politics": budgets, debt and deficits of EU governments, bond spreads (OAT, BTP, Bund),
    elections, government crises, EU institutions and EU trade policy.
  "FX & Positioning": exchange rate moves of the franc and the euro, currency interventions, FX reserves,
    positioning data (COT, broker positioning), FX market structure.
  "Global Risk & Safe Haven": global shocks that move money into or out of the franc as a safe haven:
    major geopolitical escalations, global market sell-offs, US tariffs and trade conflicts, Fed decisions.
  "Other": anything else.
- on_topic: true only for news with a direct link to the Swiss franc, the euro, the SNB, the ECB,
  Swiss or euro area economic data, Swiss or euro area government bonds and their spreads, Swiss or
  EU fiscal and trade policy, or global risk-off shocks large enough to move safe-haven flows into the franc.
  false for: news about other countries without a stated link to Switzerland or the euro area, single
  company news, stock picks and investing advice, opinion pieces, sports, entertainment, culture, lifestyle,
  travel, local crime and accidents, human-interest stories and product reviews.

Clusters:
{clusters}
"""


def summary_schema():
    from google.genai import types
    S, T = types.Schema, types.Type
    return S(type=T.ARRAY, items=S(type=T.OBJECT, properties={
        "cluster_id": S(type=T.INTEGER),
        "on_topic": S(type=T.BOOLEAN),
        "topic": S(type=T.STRING, enum=TOPICS),
        "headline": S(type=T.STRING),
        "summary": S(type=T.STRING),
        "key_points": S(type=T.ARRAY, items=S(type=T.STRING)),
    }, required=["cluster_id", "on_topic", "topic", "headline", "summary", "key_points"]))


def fetch_article_text(url):
    """Main text of an article page (first TEXT_CHARS characters), or "" if it can't be fetched."""
    if any(d in url for d in TEXT_BLOCKED):
        return ""
    try:
        import trafilatura
        res = requests.get(url, headers=BROWSER_HEADERS, timeout=12)
        if res.status_code != 200:
            return ""
        text = trafilatura.extract(res.text, include_comments=False, include_tables=False) or ""
        return re.sub(r"\s+", " ", text).strip()[:TEXT_CHARS]
    except Exception:
        return ""


def attach_article_texts(batch):
    """Fetch the text of up to TEXT_ARTICLES_PER_STORY articles per story (newest first), in parallel.
    Texts are only used for this prompt, not stored."""
    jobs = []
    for c in batch:
        candidates = [a for a in sorted(c["articles"], key=lambda a: -a["ts"])
                      if not any(d in a["link"] for d in TEXT_BLOCKED)]
        jobs += candidates[:TEXT_ARTICLES_PER_STORY]
    if not jobs:
        return {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        texts = list(pool.map(lambda a: fetch_article_text(a["link"]), jobs))
    return {a["link"]: t for a, t in zip(jobs, texts) if t}


def format_cluster_for_prompt(idx, cluster, texts=None):
    texts = texts or {}
    arts = sorted(cluster["articles"], key=lambda a: a["ts"])
    if len(arts) > ARTICLES_PER_PROMPT:
        arts = arts[:1] + arts[-(ARTICLES_PER_PROMPT - 1):]
    lines = []
    for a in arts:
        tag = " | STATE-AFFILIATED" if a.get("state_affiliated") else ""
        desc = f" - {a['description'][:300]}" if a.get("description") else ""
        lines.append(f"  [{a['time_utc']} UTC | {a['source']}{tag}] {a['title']}{desc}")
        if texts.get(a["link"]):
            lines.append(f"    ARTICLE TEXT (excerpt): {texts[a['link']]}")
    return f"=== cluster_id {idx} ({len(cluster['articles'])} articles) ===\n" + "\n".join(lines)


def summarize_batch(client, batch):
    from google.genai import types
    texts = attach_article_texts(batch)
    prompt = PROMPT.format(clusters="\n\n".join(format_cluster_for_prompt(i, c, texts) for i, c in enumerate(batch)))
    print(f"  batch of {len(batch)}: article text for {len(texts)} articles")
    config = types.GenerateContentConfig(response_mime_type="application/json", response_schema=summary_schema())
    for model in GEMINI_MODELS:
        try:
            res = client.models.generate_content(model=model, contents=prompt, config=config)
            items = json.loads(res.text)
            out = {}
            for it in items:
                cid = it.get("cluster_id")
                if isinstance(cid, int) and 0 <= cid < len(batch) and cid not in out:
                    out[cid] = {k: it.get(k) for k in ("on_topic", "topic", "headline", "summary", "key_points")}
            return out
        except Exception as ex:
            print(f"  Gemini {model} failed: {ex}")
    return {}


def summarize_pending(clusters):
    api_key = os.environ.get("GEMINI_API_KEY")
    pending = sorted((c for c in clusters if c["needs_summary"]), key=lambda c: -c["last_ts"])
    if not api_key:
        print("GEMINI_API_KEY missing: summaries skipped")
        return
    from google import genai
    client = genai.Client(api_key=api_key)
    for b in range(min(MAX_BATCHES_PER_RUN, -(-len(pending) // BATCH_SIZE))):
        batch = pending[b * BATCH_SIZE:(b + 1) * BATCH_SIZE]
        results = summarize_batch(client, batch)
        for i, c in enumerate(batch):
            if i in results:
                c["summary"] = results[i]
                c["summary"]["n_articles"] = len(c["articles"])
                c["needs_summary"] = False
    left = sum(c["needs_summary"] for c in clusters)
    print(f"Summaries: {len(pending) - left} written, {left} queued for next run")


# ---------------------------------------------------------------- OANDA order book

def fetch_oanda_book():
    key = os.environ.get("OANDA_API_KEY")
    if not key:
        return None
    try:
        res = requests.get(f"{OANDA_API}/orderBook", headers={"Authorization": f"Bearer {key}"}, timeout=10)
        res.raise_for_status()
        ob = res.json()["orderBook"]
        price = float(ob["price"])
        buckets = [
            {"price": float(b["price"]),
             "long_pct": float(b["longCountPercent"]),
             "short_pct": float(b["shortCountPercent"])}
            for b in ob["buckets"] if abs(float(b["price"]) - price) / price <= OANDA_BOOK_RANGE
        ]
        return {"instrument": "EUR_CHF", "time": ob["time"], "price": price,
                "bucket_width": float(ob["bucketWidth"]), "range_pct": OANDA_BOOK_RANGE * 100,
                "buckets": buckets}
    except Exception as ex:
        print(f"OANDA order book failed: {ex}")
        return None


# ---------------------------------------------------------------- main

def load_clusters():
    try:
        with open(DATA_FILE, encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and data.get("version") == 2 and data.get("site") == SITE:
            clusters = data["clusters"]
            if data.get("summary_rules", 1) < SUMMARY_RULES:
                # summary rules changed: rewrite the summaries of recent on-topic stories once
                cutoff = time.time() - 12 * 3600
                for c in clusters:
                    if (c.get("summary") or {}).get("on_topic") and c["last_ts"] >= cutoff:
                        c["needs_summary"] = True
            if data.get("relevance_rules", 1) < RELEVANCE_RULES:
                # relevance rules changed: let Gemini re-judge recent stories it had filtered out
                cutoff = time.time() - 24 * 3600
                for c in clusters:
                    if (c.get("summary") or {}).get("on_topic") is False and c["last_ts"] >= cutoff:
                        c["needs_summary"] = True
            return clusters
    except (OSError, ValueError):
        pass
    return []  # missing file or old format: start fresh


def main():
    now = time.time()
    clusters = [c for c in load_clusters() if now - c["last_ts"] <= RETENTION_HOURS * 3600
                and not all(FILLER_RE.search(a["title"]) for a in c["articles"])]  # drop filler kept by older rules
    known_links = {a["link"] for c in clusters for a in c["articles"]}

    print("Fetching feeds...")
    fetched, health = fetch_all_feeds()
    new_articles, seen = [], set()
    for a in fetched:
        if a["link"] not in known_links and a["link"] not in seen:
            seen.add(a["link"])
            new_articles.append(a)
    print(f"{len(new_articles)} new articles")

    if new_articles:
        clusters = cluster_articles(clusters, new_articles)
    summarize_pending(clusters)

    clusters.sort(key=lambda c: -c["last_ts"])
    with open(DATA_FILE, "w", encoding="utf-8") as f:
        json.dump({"version": 2, "site": SITE, "relevance_rules": RELEVANCE_RULES, "summary_rules": SUMMARY_RULES,
                   "generated_utc": utc_str(now),
                   "feeds": health, "clusters": clusters},
                  f, ensure_ascii=False, separators=(",", ":"))

    book = fetch_oanda_book()
    if book:
        with open(OANDA_FILE, "w", encoding="utf-8") as f:
            json.dump(book, f, separators=(",", ":"))

    import extras  # OANDA candles & positioning, ECB/SNB macro, SNB sight deposits, analysis
    extras.run_all()
    print(f"Done: {len(clusters)} clusters")


if __name__ == "__main__":
    main()
