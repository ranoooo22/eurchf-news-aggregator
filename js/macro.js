'use strict';

/*
 * Macro tab: cross-asset dashboard.
 *  - Live quotes and 1D/1W/1M/3M/1Y changes: TradingView's public scanner (browser).
 *    Spreads (DE-CH, OAT-Bund, BTP-Bund) are computed here from the two yields.
 *  - Policy rates and inflation: ECB and SNB data portals, saved by the workflow (macro.json).
 */

const MACRO_POLL_MS = 30000;
const PERF_COLUMNS = ['change', 'Perf.W', 'Perf.1M', 'Perf.3M', 'Perf.Y'];
const PERIODS = ['1D', '1W', '1M', '3M', '1Y'];

// kind: 'price' -> % changes; 'yield' -> changes in basis points; 'level' -> no history shown
// needs: extra tickers a derived row uses
const MACRO_ROWS = [
    { group: 'FX', sym: 'OANDA:EURCHF', label: 'EUR/CHF', kind: 'price', digits: 4 },
    { group: 'FX', sym: 'OANDA:EURUSD', label: 'EUR/USD', kind: 'price', digits: 4 },
    { group: 'FX', sym: 'OANDA:USDCHF', label: 'USD/CHF', kind: 'price', digits: 4 },
    { group: 'FX', sym: 'OANDA:EURGBP', label: 'EUR/GBP', kind: 'price', digits: 4 },
    { group: 'FX', sym: 'TVC:DXY', label: 'US dollar index (DXY)', kind: 'price', digits: 2 },
    { group: 'Core rates & spreads', sym: 'TVC:DE02Y', label: 'Germany 2Y yield', kind: 'yield', digits: 3, unit: '%' },
    { group: 'Core rates & spreads', sym: 'TVC:CH02Y', label: 'Switzerland 2Y yield', kind: 'yield', digits: 3, unit: '%' },
    { group: 'Core rates & spreads', id: 'dech2', label: 'DE 2Y − CH 2Y spread', kind: 'yield', digits: 3, unit: '%',
        derive: (v) => v['TVC:DE02Y'] - v['TVC:CH02Y'] },
    { group: 'Core rates & spreads', sym: 'TVC:DE10Y', label: 'Germany 10Y yield', kind: 'yield', digits: 3, unit: '%' },
    { group: 'Core rates & spreads', sym: 'TVC:CH10Y', label: 'Switzerland 10Y yield', kind: 'yield', digits: 3, unit: '%' },
    { group: 'Core rates & spreads', id: 'dech10', label: 'DE 10Y − CH 10Y spread', kind: 'yield', digits: 3, unit: '%',
        derive: (v) => v['TVC:DE10Y'] - v['TVC:CH10Y'] },
    { group: 'Eurozone stress spreads', id: 'oat', label: 'France 10Y − Germany 10Y (OAT spread)', kind: 'yield', digits: 3, unit: '%',
        needs: ['TVC:FR10Y'], derive: (v) => v['TVC:FR10Y'] - v['TVC:DE10Y'] },
    { group: 'Eurozone stress spreads', id: 'btp', label: 'Italy 10Y − Germany 10Y (BTP spread)', kind: 'yield', digits: 3, unit: '%',
        needs: ['TVC:IT10Y'], derive: (v) => v['TVC:IT10Y'] - v['TVC:DE10Y'] },
    { group: 'Equities & risk', sym: 'SIX:SMI', label: 'SMI', kind: 'price', digits: 2 },
    { group: 'Equities & risk', sym: 'XETR:DAX', label: 'DAX', kind: 'price', digits: 2 },
    { group: 'Equities & risk', sym: 'TVC:SX5E', label: 'Euro Stoxx 50', kind: 'price', digits: 2 },
    { group: 'Equities & risk', sym: 'TVC:VIX', label: 'VIX', kind: 'price', digits: 2 },
    { group: 'Equities & risk', sym: 'FX:UKOIL', label: 'Brent crude', kind: 'price', digits: 2 },
    { group: 'Policy rates & inflation', daily: 'snb_rate', label: 'SNB policy rate', kind: 'yield', digits: 2, unit: '%' },
    { group: 'Policy rates & inflation', daily: 'saron', label: 'SARON', kind: 'yield', digits: 2, unit: '%' },
    { group: 'Policy rates & inflation', daily: 'ecb_dfr', label: 'ECB deposit facility rate', kind: 'yield', digits: 2, unit: '%' },
    { group: 'Policy rates & inflation', daily: 'ch_cpi', label: 'Swiss CPI inflation (YoY)', kind: 'level', digits: 1, unit: '%' },
    { group: 'Policy rates & inflation', daily: 'eu_hicp', label: 'Euro area HICP inflation (YoY)', kind: 'level', digits: 1, unit: '%' },
];

const macroState = { daily: null, rows: [], latest: {} };

// Value `n` periods ago from a current value and a % performance figure.
const pastFromPerf = (last, perf) => (perf === null || perf === undefined ? null : last / (1 + perf / 100));

// daily history: latest value on or before a date
function dailyValueAt(points, isoDate) {
    for (let i = points.length - 1; i >= 0; i--) if (points[i][0] <= isoDate) return points[i][1];
    return null;
}

function fmtMonth(ym) {
    const d = new Date(`${ym}-01T00:00:00Z`);
    return d.toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

async function loadDailyMacro() {
    try {
        const data = await getJSON(`macro.json?t=${Date.now()}`, {}, 15000);
        macroState.daily = data.series || null;
        macroState.rows = data.rows || [];
        macroState.latest = data.latest || {};
        if (typeof refreshPanes === 'function') refreshPanes();
    } catch (e) {
        macroState.daily = null;
    }
}

async function pollMacro() {
    const tickers = [...new Set(MACRO_ROWS.flatMap((r) => [r.sym, ...(r.needs || [])]).filter(Boolean))];
    let quotes = new Map();
    try {
        const j = await getJSON('https://scanner.tradingview.com/global/scan', {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ symbols: { tickers }, columns: ['close', ...PERF_COLUMNS] }),
        });
        quotes = new Map((j.data || []).map((r) => [r.s, r.d.map((x) => (x === null ? null : Number(x)))]));
    } catch (e) {
        $('macro-status').textContent = `Live quotes unavailable (${e.message})`;
    }
    renderMacro(quotes);
}

function renderMacro(quotes) {
    // current and past values for every symbol: [now, 1D ago, 1W ago, 1M ago, 3M ago, 1Y ago]
    const series = {};
    quotes.forEach((d, sym) => {
        const last = d[0];
        series[sym] = [last, ...d.slice(1).map((p) => pastFromPerf(last, p))];
    });
    const periodDays = [0, 1, 7, 30, 91, 365];

    let group = '';
    const rows = [];
    for (const r of MACRO_ROWS) {
        let vals = null;
        let note = '';
        if (r.sym) {
            vals = series[r.sym] || null;
        } else if (r.derive) {
            vals = periodDays.map((_, i) => {
                const v = {};
                for (const sym of Object.keys(series)) v[sym] = series[sym][i];
                const out = r.derive(v);
                return isFinite(out) ? out : null;
            });
        } else if (r.daily) {
            const s = macroState.daily && macroState.daily[r.daily];
            if (s && s.points.length) {
                const lastDate = s.points[s.points.length - 1][0];
                if (lastDate.length === 7) { // monthly series: latest published month only
                    vals = [s.points[s.points.length - 1][1]];
                    note = fmtMonth(lastDate);
                } else {
                    // changes measured back from the latest published day
                    const base = Date.parse(lastDate);
                    vals = periodDays.map((d) => dailyValueAt(s.points, new Date(base - d * 86400000).toISOString().slice(0, 10)));
                    note = `daily · ${lastDate}`;
                }
            } else {
                note = 'loading';
            }
        }
        if (r.group !== group) {
            rows.push(`<tr class="group-row"><td colspan="7">${r.group}</td></tr>`);
            group = r.group;
        }
        const last = vals ? vals[0] : null;
        const cells = PERIODS.map((_, i) => {
            const past = vals ? vals[i + 1] : null;
            if (r.kind === 'level' || last === null || past === null || past === undefined) return '<td class="num muted">–</td>';
            if (r.kind === 'yield') {
                const bp = (last - past) * 100;
                return `<td class="num ${bp >= 0 ? 'up' : 'down'}">${fmtSigned(bp, 0)} bp</td>`;
            }
            const pct = (last / past - 1) * 100;
            return `<td class="num ${pct >= 0 ? 'up' : 'down'}">${fmtSigned(pct, 1)}%</td>`;
        }).join('');
        rows.push(`<tr>
            <td>${r.label}${note ? ` <span class="muted small">${note}</span>` : ''}</td>
            <td class="num"><b>${last === null || last === undefined ? '–' : fmt(last, r.digits) + (r.unit || '')}</b></td>
            ${cells}
        </tr>`);
    }
    $('macro-table').innerHTML = `<table class="data-table macro-table">
        <thead><tr><th></th><th class="num">Last</th>${PERIODS.map((p) => `<th class="num">${p}</th>`).join('')}</tr></thead>
        <tbody>${rows.join('')}</tbody></table>`;
    if (quotes.size) $('macro-status').textContent = `Live via TradingView · updated ${new Date().toISOString().slice(11, 19)} UTC`;
}

function startMacro() {
    loadDailyMacro().then(pollMacro);
    setInterval(() => { if (document.visibilityState === 'visible') pollMacro(); }, MACRO_POLL_MS);
    setInterval(() => {
        if (document.visibilityState === 'visible') loadDailyMacro();
    }, 60 * 60 * 1000);
}
