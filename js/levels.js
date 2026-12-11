'use strict';

/*
 * Price levels: how often OANDA's EUR/CHF price updated (ticks) and how long the price stayed in each
 * 10-pip band, and how each 10-pip level was tested (held, or broken through).
 *
 * Spot FX trades over the counter: there is no public trade tape, so no traded volume and no buy/sell
 * side. Ticks are price updates at one broker (OANDA), not volume.
 *  - levels.json (workflow, every 15 min): from OANDA's 5-second mid candles, minute rows for 36 h
 *    (high, low, close, and per 10-pip band: ticks and seconds) and hourly rows for 8 days
 *  - live: the spot price that market.js polls every few seconds adds minutes after the page was
 *    opened (high, low, close and time per band; no tick counts). The OANDA key never reaches the browser.
 *    Minutes between the file's end and the page load are missing: shown as a gap, never as "nothing happened".
 *
 * Prices are handled in integer units of 0.1 pip (0.00001) so level comparisons are exact.
 */

const LV_UNIT = 1e5;              // price -> integer units of 0.00001
const LV_BAND = 100;              // 10 pips: one level band
const LV_CONFIRM = 30;            // broken: a minute closes 3 pips beyond the level
const LV_TOUCH = 10;              // touch: the minute's high (low) comes within 1 pip of the level
const LV_TOUCH_RESET = 30;        // a new touch counts once the close was 3 pips away again
const LV_GIVE_UP = 200;           // held: a close 20 pips back on its own side
const LV_GAP_MS = 30 * 60000;     // longer gaps between minutes (weekend, no data) don't count as test time
const LV_TEST_HOURS = 24;
const LV_TESTS_SHOWN = 12;
const LV_FILE_REFRESH_MS = 5 * 60 * 1000;
const LV_FILE_RETRY_MS = 60000;
const LV_RECOMPUTE_MS = 5000;
const LV_PERIODS = { '4h': { label: '4 h', hours: 4 }, '24h': { label: '24 h', hours: 24 }, '1W': { label: '1 week', hours: 168 } };

const lvState = {
    file: null,          // levels.json with prices converted to units: { until, minutes, hours }
    fileTriedAt: 0,
    live: new Map(),     // live minutes from spot polls: minute_ms -> [ts, high, low, close, Map(level -> [0, seconds])]
    lastSample: null,    // [ts_ms, price_units] of the previous spot poll
    liveStart: null,     // first live minute (page load)
    fp: null,
    tests: { events: [], active: [] },
};

const lvUnits = (p) => Math.round(p * LV_UNIT);
const lvLevelOf = (u) => Math.floor(u / LV_BAND);          // band index of a price in units
const lvPx = (level) => fmtPx((level * LV_BAND) / LV_UNIT); // price of a level boundary, 4 decimals

function lvDuration(ms) {
    const m = Math.max(1, Math.round(ms / 60000));
    return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` : `${m} min`;
}
// tick counts: in full below 100,000, compact above (keeps the tables within a phone's width)
const lvTicks = (n) => (n >= 1e7 ? `${fmt(n / 1e6, 1)}M` : n >= 1e5 ? `${fmt(n / 1e3, 0)}k` : fmt(n, 0));
const lvSecs = (s) => (s >= 3600 ? `${fmt(s / 3600, 1)} h` : `${Math.max(0, Math.round(s / 60))} min`);

// ---------------------------------------------------------------- data

async function lvLoadFile() {
    lvState.fileTriedAt = Date.now();
    try {
        const f = await getJSON(`levels.json?t=${Date.now()}`, {}, 15000);
        lvState.file = {
            until: f.until_ms,
            minutes: f.minutes.map(([ts, h, l, c, cells]) => [ts, lvUnits(h), lvUnits(l), lvUnits(c), cells]),
            hours: f.hours,
        };
    } catch (e) {
        // not there yet (first workflow run) or a failed reload: keep the copy held, if any
    }
}

// Called by market.js after each spot poll: builds live minutes (high, low, close, seconds per band).
function lvOnSpot(price, tsMs) {
    const u = lvUnits(price);
    const m = Math.floor(tsMs / 60000) * 60000;
    if (lvState.liveStart === null) lvState.liveStart = m;
    // the time since the previous poll counts at the previous price's band (at most 60 s, as in the file)
    const prev = lvState.lastSample;
    if (prev) {
        const row = lvState.live.get(Math.floor(prev[0] / 60000) * 60000);
        if (row) {
            const cell = row[4].get(lvLevelOf(prev[1])) || [0, 0];
            cell[1] += Math.min(60, (tsMs - prev[0]) / 1000);
            row[4].set(lvLevelOf(prev[1]), cell);
        }
    }
    let row = lvState.live.get(m);
    if (!row) {
        row = [m, u, u, u, new Map()];
        lvState.live.set(m, row);
    }
    row[1] = Math.max(row[1], u);
    row[2] = Math.min(row[2], u);
    row[3] = u;
    lvState.lastSample = [tsMs, u];
    // keep live minutes for the 36 h the file covers
    const cutoff = tsMs - 36 * 3600000;
    for (const k of lvState.live.keys()) { if (k < cutoff) lvState.live.delete(k); else break; }
}

// file rows up to the file's end, then live minutes from there on (the running minute included)
function lvAllRows() {
    const fileEnd = lvState.file ? lvState.file.until : 0;
    const rows = lvState.file ? lvState.file.minutes.filter((r) => r[0] < fileEnd) : [];
    for (const r of lvState.live.values()) {
        if (r[0] >= fileEnd) rows.push([r[0], r[1], r[2], r[3], [...r[4].entries()].map(([lvl, c]) => [lvl, c[0], c[1]])]);
    }
    return rows;
}

// minutes missing between the file's end and the first live minute (page opened after the file's end)
function lvGap() {
    if (!lvState.file || lvState.liveStart === null || lvState.liveStart <= lvState.file.until) return null;
    return [lvState.file.until, lvState.liveStart];
}

// ---------------------------------------------------------------- analysis

function lvFootprint(rows) {
    const p = LV_PERIODS[settings.lvPeriod] || LV_PERIODS['24h'];
    const since = Date.now() - p.hours * 3600000;
    const fp = new Map();
    const add = (lvl, ticks, secs) => {
        const c = fp.get(lvl) || [0, 0];
        c[0] += ticks; c[1] += secs;
        fp.set(lvl, c);
    };
    const fileEnd = lvState.file ? lvState.file.until : 0;
    if (p.hours > 36 && lvState.file) {
        // longer than the minute rows: hourly rows from the file, then the live minutes
        lvState.file.hours.forEach(([h, lvl, ticks, secs]) => { if (h >= since && h < fileEnd) add(lvl, ticks, secs); });
        rows.forEach((r) => { if (r[0] >= fileEnd) r[4].forEach((c) => add(...c)); });
    } else {
        rows.forEach((r) => { if (r[0] >= since) r[4].forEach((c) => add(...c)); });
    }
    return fp;
}

// Tests of 10-pip levels. Resistance at level L: the price closes below L and the minute high reaches
// the band below L ([L - 10 pips, L)); the test ends when a minute closes 3 pips above L (broken) or
// 20 pips below L (held). Support mirrored. Measured per test: duration, ticks in that band, touches of L.
function lvLevelTests(rows, nowMs = Date.now()) {
    const since = nowMs - LV_TEST_HOURS * 3600000;
    // all rows held (36 h) as lead-in: tests running at the window start are complete, and the result
    // does not shift from minute to minute with the window's start
    const use = rows;
    const events = [];
    const active = [];
    if (!use.length) return { events, active };
    const lo = lvLevelOf(Math.min(...use.map((r) => r[2])));
    const hi = lvLevelOf(Math.max(...use.map((r) => r[1]))) + 1;
    for (let k = lo; k <= hi; k++) {
        const L = k * LV_BAND;
        for (const up of [true, false]) {
            const band = up ? k - 1 : k;
            let armed = null;
            let t = null;
            for (const [ts, high, low, close, cells] of use) {
                if (armed === null) armed = up ? close < L : close > L;
                if (!armed) {
                    if (up ? close < L - LV_BAND : close > L + LV_BAND) armed = true; // back on its side after a break
                    continue;
                }
                if (!t) {
                    if (up ? high < L - LV_BAND : low > L + LV_BAND) continue; // not in the band next to L yet
                    t = { level: k, up, start: ts, last: ts, ms: 60000, ticks: 0, secs: 0, touches: 0, near: false };
                } else {
                    t.ms += Math.min(ts - t.last, LV_GAP_MS); // weekend or missing data: not test time
                    t.last = ts;
                }
                const cell = cells.find((c) => c[0] === band);
                if (cell) { t.ticks += cell[1]; t.secs += cell[2]; }
                if ((up ? L - high : low - L) <= LV_TOUCH && !t.near) { t.touches += 1; t.near = true; }
                if ((up ? L - close : close - L) >= LV_TOUCH_RESET) t.near = false;
                const broke = up ? close >= L + LV_CONFIRM : close <= L - LV_CONFIRM;
                const held = up ? close < L - LV_GIVE_UP : close > L + LV_GIVE_UP;
                if (broke || held) {
                    t.end = ts;
                    t.result = broke ? 'broke' : 'held';
                    if (ts >= since) events.push(t);
                    t = null;
                    armed = !broke;
                }
            }
            if (t) active.push(t);
        }
    }
    // the hardest-fought tests (most ticks in the band next to the level), listed by time
    const shown = events.filter((e) => (e.result === 'broke' ? e.ms >= 3 * 60000 || e.touches >= 2 : e.touches >= 1))
        .sort((a, b) => b.ticks - a.ticks).slice(0, LV_TESTS_SHOWN)
        .sort((a, b) => b.end - a.end);
    return { events: shown, active, all: events };
}

function lvRecompute() {
    const rows = lvAllRows();
    lvState.fp = lvFootprint(rows);
    lvState.tests = lvLevelTests(rows);
    renderLevelsPanel(rows);
}

// ---------------------------------------------------------------- panel

function renderLevelsPanel(rows) {
    const p = LV_PERIODS[settings.lvPeriod] || LV_PERIODS['24h'];
    $('levels-busy-title').textContent = `Busiest levels, ${p.label}`;
    const gap = lvGap();
    const fileEnd = lvState.file ? lvState.file.until : 0;
    const hasLive = rows.length && rows[rows.length - 1][0] >= fileEnd && lvState.live.size > 0;
    $('levels-asof').textContent = lvState.file
        ? `through ${utcTime(fileEnd / 1000)} UTC${hasLive ? ' + live' : ''}${gap ? ` · no data ${utcTime(gap[0] / 1000)}–${utcTime(gap[1] / 1000)}` : ''}`
        : '';

    if (!lvState.file) {
        const msg = '<div class="empty">No OANDA price level data yet. It is saved by the data workflow (needs the OANDA API key).</div>';
        $('levels-now').innerHTML = msg;
        $('levels-tests').innerHTML = '';
        $('levels-busy').innerHTML = '';
        return;
    }

    // right now: the current band, how long minutes have closed in it, ticks there, and tests of its two edges
    const spotU = state.spot ? lvUnits(state.spot) : rows.length ? rows[rows.length - 1][3] : null;
    const nowEl = $('levels-now');
    if (spotU === null || !rows.length) {
        nowEl.innerHTML = '<div class="empty">Waiting for prices…</div>';
    } else {
        const band = lvLevelOf(spotU);
        let since = null;
        let ticks = 0;
        let crossesGap = false;
        let atLeast = false;
        for (let i = rows.length - 1; i >= 0; i--) {
            const r = rows[i];
            if (lvLevelOf(r[3]) !== band) break;
            if (i < rows.length - 1 && rows[i + 1][0] - r[0] > LV_GAP_MS) { atLeast = true; break; } // weekend or missing data
            if (gap && r[0] < gap[0] && since !== null && since >= gap[1]) crossesGap = true;
            since = r[0];
            const c = r[4].find((x) => x[0] === band);
            if (c) ticks += c[1];
        }
        const mins = since === null ? 0 : rows[rows.length - 1][0] - since + 60000;
        const edge = (k, up) => {
            const t = lvState.tests.active.find((a) => a.level === k && a.up === up);
            if (!t || !t.touches) return '<span class="muted">not touched in the current test</span>';
            return `touched <b>${t.touches}×</b> in ${lvDuration(t.ms)}, not broken; ${lvTicks(t.ticks)} ticks in the band next to it`;
        };
        nowEl.innerHTML = `<div class="lv-now">
            <div class="lv-now-head"><b>${lvPx(band)} – ${lvPx(band + 1)}</b>
                <span class="muted">${since === null ? 'price just arrived' : `closing in this band for ${crossesGap || atLeast ? 'at least ' : ''}${lvDuration(mins)}`}</span></div>
            <div class="lv-now-line">OANDA ticks in this band meanwhile: <b>${lvTicks(ticks)}</b>${hasLive ? ' <span class="muted">(live minutes have no tick counts)</span>' : ''}</div>
            <div class="lv-now-line">Above, ${lvPx(band + 1)}: ${edge(band + 1, true)}</div>
            <div class="lv-now-line">Below, ${lvPx(band)}: ${edge(band, false)}</div>
            ${crossesGap ? `<div class="lv-now-line muted">Includes a data gap ${utcTime(gap[0] / 1000)}–${utcTime(gap[1] / 1000)} UTC.</div>` : ''}
        </div>`;
    }

    // tests of the last 24 h
    const ev = lvState.tests.events;
    $('levels-tests').innerHTML = ev.length ? `<table class="data-table lv-tests">
        <thead><tr><th>Time</th><th class="num">Level</th><th>Result</th><th class="num">Duration</th>
            <th class="num" title="OANDA price updates in the 10-pip band next to the level during the test">Ticks</th><th class="num">Touches</th></tr></thead>
        <tbody>${ev.map((e) => {
            const res = e.result === 'broke'
                ? `Broke ${e.up ? 'up' : 'down'}`
                : `<span class="muted">Held: ${e.up ? 'resistance' : 'support'}</span>`;
            return `<tr><td>${utcTime(e.end / 1000)}</td><td class="num"><b>${lvPx(e.level)}</b></td><td>${res}</td>
                <td class="num">${lvDuration(e.ms)}</td><td class="num">${lvTicks(e.ticks)}</td><td class="num">${e.touches}</td></tr>`;
        }).join('')}</tbody></table>`
        : '<div class="empty">No level tests in the last 24 h.</div>';

    // busiest bands of the chosen period, shown top to bottom by price
    const top = [...lvState.fp.entries()].filter(([, c]) => c[0] > 0 || c[1] > 0)
        .sort((a, b) => (b[1][0] - a[1][0]) || (b[1][1] - a[1][1])).slice(0, 10)
        .sort((a, b) => b[0] - a[0]);
    const max = Math.max(1, ...top.map(([, c]) => c[0]));
    $('levels-busy').innerHTML = top.length ? `<table class="data-table">
        <thead><tr><th>Level</th><th class="num">OANDA ticks</th><th class="num">Time there</th><th class="lv-bar-cell"></th></tr></thead>
        <tbody>${top.map(([lvl, [ticks, secs]]) => `<tr class="${lvLevelOf(spotU) === lvl ? 'lv-current' : ''}">
            <td><b>${lvPx(lvl)}</b><span class="lv-side"> – ${lvPx(lvl + 1)}</span></td><td class="num">${lvTicks(ticks)}</td>
            <td class="num">${lvSecs(secs)}</td>
            <td class="lv-bar-cell"><span class="zone-bar"><span class="zb-vol" style="width:${(ticks / max) * 100}%"></span></span></td>
        </tr>`).join('')}</tbody></table>`
        : '<div class="empty">No ticks in this period.</div>';
}

function startLevels() {
    const sel = $('opt-lv-period');
    sel.value = settings.lvPeriod;
    sel.addEventListener('change', () => { settings.lvPeriod = sel.value; saveSettings(); lvRecompute(); });
    lvLoadFile().then(lvRecompute);
    setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        const due = Date.now() - lvState.fileTriedAt > (lvState.file ? LV_FILE_REFRESH_MS : LV_FILE_RETRY_MS);
        (due ? lvLoadFile() : Promise.resolve()).then(lvRecompute);
    }, LV_RECOMPUTE_MS);
}
