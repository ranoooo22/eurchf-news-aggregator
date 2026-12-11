'use strict';

/*
 * Inflation panel (Macro tab):
 *  - Reported inflation for Switzerland, the euro area and Germany: latest published value, the month it
 *    refers to and the value before, via TradingView's public scanner (ECONOMICS: series).
 *    Year-on-year and month-on-month can refer to different months, so each value shows its own month.
 *  - Expected inflation: TradingView's Swiss inflation expectations series, and the ECB Survey of
 *    Professional Forecasters for the euro area (fetched by the workflow into macro.json).
 *  - Calendar of upcoming releases: TradingView's economic calendar widget.
 * Changes are described neutrally ("up from", "down from"): higher inflation is not good or bad per se.
 */

const INFL_POLL_MS = 10 * 60 * 1000;

const INFL_GROUPS = [
    { label: 'Switzerland', rows: [
        { label: 'CPI', hint: 'Consumer prices', yoy: 'CHIRYY', mom: 'CHIRMM' },
        { label: 'Core CPI', hint: 'SFSO core inflation 1 (no monthly change on TradingView)', yoy: 'CHCIR' },
        { label: 'Producer prices (PPI)', hint: 'Prices businesses receive', yoy: 'CHPPIYY', mom: 'CHPPIMM' },
        { label: 'Wage growth', hint: 'TradingView series CHWG', yoy: 'CHWG' },
    ] },
    { label: 'Euro area', rows: [
        { label: 'HICP', hint: 'Harmonised consumer prices', yoy: 'EUIRYY', mom: 'EUIRMM' },
        { label: 'Core HICP', hint: 'Excluding energy, food, alcohol and tobacco', yoy: 'EUCIR', mom: 'EUCIRMM' },
        { label: 'Producer prices (PPI)', hint: 'Prices businesses receive', yoy: 'EUPPIYY', mom: 'EUPPIMM' },
        { label: 'Wage growth', hint: 'TradingView series EUWG', yoy: 'EUWG' },
    ] },
    { label: 'Germany', rows: [
        { label: 'CPI', hint: 'Consumer prices', yoy: 'DEIRYY', mom: 'DEIRMM' },
    ] },
];
const INFL_CH_EXPECT = { sym: 'CHIE', label: 'Inflation expectations', hint: 'Switzerland Inflation Expectations, per TradingView (ECONOMICS:CHIE); TradingView does not name the survey' };

const inflState = { quotes: new Map(), loaded: false };

const monthOf = (tsSec) => (tsSec ? new Date(tsSec * 1000).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');
// most series have one decimal, a few two (e.g. CHIE 1.02)
const inflDigits = (v) => (Math.abs(v * 10 - Math.round(v * 10)) < 1e-6 ? 1 : 2);
const spfRound = (r) => (r ? `${r.slice(5)} ${r.slice(0, 4)} survey` : '');

async function pollInflation() {
    const syms = new Set([INFL_CH_EXPECT.sym]);
    INFL_GROUPS.forEach((g) => g.rows.forEach((r) => [r.yoy, r.mom].forEach((s) => s && syms.add(s))));
    try {
        const j = await getJSON('https://scanner.tradingview.com/global/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ symbols: { tickers: [...syms].map((s) => `ECONOMICS:${s}`) }, columns: ['close', 'change_abs', 'change', 'time'] }),
        });
        inflState.quotes = new Map((j.data || []).map((r) => [r.s.split(':')[1], r.d]));
        inflState.loaded = true;
        $('infl-status').textContent = `TradingView · checked ${new Date().toISOString().slice(11, 16)} UTC`;
    } catch (e) {
        $('infl-status').textContent = `Published data unavailable (${e.message})`;
    }
    renderInflation();
}

// "up from 1.5%" / "down from 1.5%" / "same as before", at the precision shown
function inflChange(close, prev) {
    if (prev === null || prev === undefined) return '';
    const d = Math.max(inflDigits(close), inflDigits(prev));
    if (fmt(close, d) === fmt(prev, d)) return 'same as before';
    return `${close > prev ? 'up' : 'down'} from ${fmt(prev, d)}%`;
}

// one value cell: the value, the month it refers to and the value before
function inflCell(sym) {
    const d = sym && inflState.quotes.get(sym);
    if (!d || d[0] === null) return `<td class="num muted">${sym && !inflState.loaded ? '…' : '–'}</td>`;
    const [close, changeAbs, , time] = d;
    const prev = changeAbs === null ? null : close - changeAbs;
    const was = inflChange(close, prev);
    return `<td class="num"><b>${fmt(close, inflDigits(close))}%</b><div class="muted small">${monthOf(time)}${was ? ` · ${was}` : ''}</div></td>`;
}

const inflLabel = (r) => `<td><b>${r.label}</b><div class="muted small">${escapeHtml(r.hint)}</div></td>`;

function renderInflation() {
    if (!$('infl-reported')) return;
    $('infl-reported').innerHTML = `<table class="data-table infl-table">
        <thead><tr><th>Reported</th><th class="num">vs a year ago</th><th class="num">vs month before</th></tr></thead>
        <tbody>${INFL_GROUPS.map((g) => `<tr class="group-row"><td colspan="3">${g.label}</td></tr>
            ${g.rows.map((r) => `<tr>${inflLabel(r)}${inflCell(r.yoy)}${inflCell(r.mom)}</tr>`).join('')}`).join('')}</tbody></table>`;

    const rows = ['<tr class="group-row"><td colspan="3">Switzerland</td></tr>'];
    const ch = inflState.quotes.get(INFL_CH_EXPECT.sym);
    if (ch && ch[0] !== null) {
        const prev = ch[1] === null ? null : ch[0] - ch[1];
        rows.push(`<tr>${inflLabel(INFL_CH_EXPECT)}
            <td class="num"><b>${fmt(ch[0], inflDigits(ch[0]))}%</b><div class="muted small">${monthOf(ch[3])}</div></td>
            <td class="num">${prev === null ? '–' : `${fmt(prev, inflDigits(prev))}%`}</td></tr>`);
    } else {
        rows.push(`<tr>${inflLabel(INFL_CH_EXPECT)}<td class="num muted" colspan="2">${inflState.loaded ? '–' : 'loading'}</td></tr>`);
    }

    rows.push('<tr class="group-row"><td colspan="3">Euro area</td></tr>');
    const spf = typeof macroState !== 'undefined' ? macroState.spf : null;
    if (spf && spf.rows && spf.rows.length) {
        for (const r of spf.rows) {
            const lt = r.horizon === 'LT';
            const hint = lt
                ? 'ECB Survey of Professional Forecasters, average point forecast for HICP inflation 5 calendar years ahead (4 in the Q1 and Q2 rounds)'
                : `ECB Survey of Professional Forecasters, average point forecast for HICP inflation in ${r.horizon}`;
            rows.push(`<tr>${inflLabel({ label: `Professional forecasters, ${lt ? 'longer term' : r.horizon}`, hint })}
                <td class="num"><b>${fmt(r.value, 2)}%</b><div class="muted small">${spfRound(spf.round)}</div></td>
                <td class="num">${r.prev === null ? '–' : `${fmt(r.prev, 2)}%<div class="muted small">${spfRound(r.prev_round)}</div>`}</td></tr>`);
        }
    } else {
        rows.push(`<tr><td><b>Professional forecasters</b><div class="muted small">ECB Survey of Professional Forecasters</div></td>
            <td class="num muted" colspan="2">${typeof macroState !== 'undefined' && macroState.daily ? 'not available' : 'loading'}</td></tr>`);
    }
    $('infl-expect').innerHTML = `<table class="data-table infl-table">
        <thead><tr><th>Expected inflation</th><th class="num">Latest</th><th class="num">Before</th></tr></thead>
        <tbody>${rows.join('')}</tbody></table>`;
}

// TradingView's economic calendar widget: Swiss, euro area and German releases of medium and high importance
function loadEconomicCalendar() {
    const host = $('econ-calendar');
    host.innerHTML = '<div class="tradingview-widget-container__widget"></div>';
    const s = document.createElement('script');
    s.src = 'https://s3.tradingview.com/external-embedding/embed-widget-events.js';
    s.async = true;
    s.textContent = JSON.stringify({
        colorTheme: 'light', isTransparent: true, width: '100%', height: '100%', locale: 'en',
        importanceFilter: '0,1', countryFilter: 'ch,eu,de',
    });
    s.onerror = () => { host.innerHTML = '<div class="empty">The calendar could not be loaded.</div>'; };
    host.appendChild(s);
}

function startInflation() {
    renderInflation();
    pollInflation();
    loadEconomicCalendar();
    setInterval(() => { if (document.visibilityState === 'visible') pollInflation(); }, INFL_POLL_MS);
}
