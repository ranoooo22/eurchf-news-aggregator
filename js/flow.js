'use strict';

/*
 * Retail positioning: share of OANDA clients' open EUR/CHF positions that are long or short.
 * Data: OANDA position book, saved hourly by the workflow (oanda_positions.json); each point is
 * the sum of the long and short percentages over all price buckets (the two add up to ~100).
 * Counted by number of positions, not by size, and for one broker's retail clients only.
 * Raw figures only: no contrarian or sentiment reading.
 */

const FLOW_BAR_HOURS = 4;
const FLOW_REFRESH_MS = 15 * 60 * 1000;

const flowState = { chart: null, bars: null, line: null, data: null };

// value at or before a timestamp (rows are oldest first)
function positionAt(rows, ts) {
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].ts <= ts) return rows[i];
    return null;
}

async function loadFlow() {
    try {
        const data = await getJSON(`oanda_positions.json?t=${Date.now()}`, {}, 15000);
        const rows = (data.rows || []).map((r) => ({ ts: r[0], price: r[1], long: r[2], short: r[3] }))
            .filter((r) => r.long + r.short > 0);
        if (!rows.length) throw new Error('no data yet');

        // long share in % of all positions (normalised, the raw sum can differ slightly from 100)
        const share = (r) => (r.long / (r.long + r.short)) * 100;
        const line = rows.map((r) => ({ time: r.ts / 1000, value: +share(r).toFixed(2) }));

        // change of the long share per FLOW_BAR_HOURS block (last point of the block vs the one before)
        const size = FLOW_BAR_HOURS * 3600000;
        const lastPerBlock = new Map();
        rows.forEach((r) => lastPerBlock.set(Math.floor(r.ts / size) * size, r));
        const keys = [...lastPerBlock.keys()].sort((a, b) => a - b);
        const bars = [];
        for (let i = 1; i < keys.length; i++) {
            const d = share(lastPerBlock.get(keys[i])) - share(lastPerBlock.get(keys[i - 1]));
            bars.push({ time: keys[i] / 1000, value: +d.toFixed(2), color: d >= 0 ? rgba('up', 0.55) : rgba('down', 0.55) });
        }
        flowState.data = { rows, line, bars, share, snapshot: data.snapshot };
        renderFlowChart(bars, line);
        if (typeof refreshPanes === 'function') refreshPanes();

        const cur = rows[rows.length - 1];
        const cell = (hours, label) => {
            const past = positionAt(rows, cur.ts - hours * 3600000);
            if (!past || past === cur) return `<tr><td>${label}</td><td class="num muted" colspan="3">not enough history yet</td></tr>`;
            const d = share(cur) - share(past);
            return `<tr><td>${label}</td>
                <td class="num">${fmt(share(past), 1)}%</td>
                <td class="num ${d >= 0 ? 'up' : 'down'}">${fmtSigned(d, 1)} pp</td>
                <td class="num muted">${fmtPx(past.price)}</td></tr>`;
        };
        $('flow-table').innerHTML = `<table class="data-table">
            <thead><tr><th></th><th class="num">Long</th><th class="num">Short</th><th class="num">EUR/CHF</th></tr></thead>
            <tbody><tr><td><b>Now</b> <span class="muted small">${utcTime(cur.ts / 1000, true)}</span></td>
                <td class="num up"><b>${fmt(share(cur), 1)}%</b></td>
                <td class="num down"><b>${fmt(100 - share(cur), 1)}%</b></td>
                <td class="num muted">${fmtPx(cur.price)}</td></tr></tbody>
        </table>
        <table class="data-table" style="margin-top:10px">
            <thead><tr><th>Change of the long share</th><th class="num">Long then</th><th class="num">Change</th><th class="num">EUR/CHF then</th></tr></thead>
            <tbody>${cell(24, 'vs 24 h ago')}${cell(24 * 7, 'vs 7 days ago')}${cell(24 * 30, 'vs 30 days ago')}</tbody>
        </table>`;
        $('flow-asof').textContent = `OANDA snapshot ${utcTime(cur.ts / 1000, true)} UTC · ${rows.length} points`;
    } catch (e) {
        flowState.data = null;
        $('flow-table').innerHTML = `<div class="empty">Positioning data unavailable (${escapeHtml(e.message)}). It appears after the next workflow run with a valid OANDA key.</div>`;
    }
}

function renderFlowChart(bars, line) {
    if (!flowState.chart) {
        flowState.chart = LightweightCharts.createChart($('flow-chart'), {
            autoSize: true,
            layout: chartLayout(),
            grid: chartGrid(),
            timeScale: { borderColor: THEME.border, timeVisible: true },
            rightPriceScale: { borderColor: THEME.border },
            leftPriceScale: { visible: true, borderColor: THEME.border },
            localization: { priceFormatter: (p) => fmt(p, 1) },
        });
        registerFitOnShow(flowState.chart);
        flowState.bars = flowState.chart.addHistogramSeries({ priceScaleId: 'right', priceLineVisible: false });
        flowState.line = flowState.chart.addLineSeries({ priceScaleId: 'left', color: THEME.accent, lineWidth: 2, priceLineVisible: false });
    }
    flowState.bars.setData(bars);
    flowState.line.setData(line);
    flowState.chart.timeScale().fitContent();
}

function startFlow() {
    loadFlow();
    setInterval(() => { if (document.visibilityState === 'visible') loadFlow(); }, FLOW_REFRESH_MS);
}
