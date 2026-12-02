'use strict';

/*
 * Small charts below the EUR/CHF chart, chosen in the Layers menu. They reuse data the page
 * already loads for the detailed panels (no extra requests):
 *  - positioning: OANDA retail clients' long share (flow.js)
 *  - cot:         leveraged funds' net position in Euro FX and Swiss franc futures (cot.js)
 *  - spread:      euro area AAA 2Y minus Swiss Confederation 2Y yield (macro.json, macro.js)
 *  - snb:         week-on-week change of SNB sight deposits (snb.js)
 * Each has its own time range (they come at different frequencies); the header gives the latest
 * value in words.
 */

const PANE_DEFS = {
    positioning: {
        title: 'OANDA retail positioning',
        source: 'OANDA position book, hourly',
        ready: () => typeof flowState !== 'undefined' && flowState.data && flowState.data.rows.length,
        summary: () => {
            const { rows, share } = flowState.data;
            const cur = rows[rows.length - 1];
            const day = positionAt(rows, cur.ts - 86400000);
            const d = day && day !== cur ? share(cur) - share(day) : null;
            return `<b>${fmt(share(cur), 1)}% long</b> / ${fmt(100 - share(cur), 1)}% short${d === null ? '' : ` (${fmtSigned(d, 1)} pp in 24 h)`}`;
        },
        draw: (chart) => {
            const s = chart.addBaselineSeries({
                baseValue: { type: 'price', price: 50 }, lineWidth: 2, priceLineVisible: false,
                topLineColor: THEME.up, topFillColor1: rgba('up', 0.18), topFillColor2: rgba('up', 0.02),
                bottomLineColor: THEME.down, bottomFillColor1: rgba('down', 0.02), bottomFillColor2: rgba('down', 0.18),
            });
            s.setData(flowState.data.line);
        },
        legend: 'share of OANDA clients\' EUR/CHF positions that are long, % (baseline 50 %)',
    },
    cot: {
        title: 'CFTC COT: EUR vs. CHF',
        source: 'CFTC TFF, CME futures, weekly',
        ready: () => typeof cotState !== 'undefined' && cotState.eur.length > 1 && cotState.chf.length > 1,
        summary: () => {
            const e = cotState.eur, c = cotState.chf;
            const line = (rows, label) => {
                const cur = rows[rows.length - 1].lev.net, prev = rows[rows.length - 2].lev.net;
                return `${label} <b class="${cur >= 0 ? 'up' : 'down'}">${fmtSigned(cur, 0)}</b> (${fmtSigned(cur - prev, 0)} w/w)`;
            };
            return `${line(e, 'Euro FX')} · ${line(c, 'Swiss franc')} contracts · as of ${e[e.length - 1].date}`;
        },
        draw: (chart) => {
            chart.applyOptions({ leftPriceScale: { visible: true, borderColor: THEME.border } });
            chart.addLineSeries({ priceScaleId: 'right', color: THEME.accent, lineWidth: 2, priceLineVisible: false, lastValueVisible: false })
                .setData(cotLevPoints('eur'));
            chart.addLineSeries({ priceScaleId: 'left', color: THEME.swiss, lineWidth: 2, priceLineVisible: false, lastValueVisible: false })
                .setData(cotLevPoints('chf'));
        },
        legend: 'leveraged funds, long minus short contracts, 52 weeks · <span class="lg-inline eur">Euro FX</span> right scale · <span class="lg-inline chf">Swiss franc</span> left scale',
    },
    spread: {
        title: 'EU–CH 2Y yield spread',
        source: 'ECB (euro area AAA) and SNB, daily',
        ready: () => typeof macroState !== 'undefined' && macroState.rows.some((r) => r.spread_2y !== null),
        summary: () => {
            const pts = macroState.rows.filter((r) => r.spread_2y !== null);
            const last = pts[pts.length - 1];
            const weekAgo = pts.find((r) => r.date >= new Date(Date.parse(last.date) - 7 * 86400000).toISOString().slice(0, 10));
            return `<b>${fmt(last.spread_2y, 2)} pp</b> on ${last.date} (EU ${fmt(last.eu_2y, 2)}%, CH ${fmt(last.ch_2y, 2)}%)${weekAgo && weekAgo !== last ? ` · ${fmtSigned((last.spread_2y - weekAgo.spread_2y) * 100, 0)} bp in a week` : ''}`;
        },
        draw: (chart) => {
            const s = chart.addLineSeries({ color: THEME.info, lineWidth: 2, priceLineVisible: false });
            s.setData(macroState.rows.filter((r) => r.spread_2y !== null).map((r) => ({ time: r.date, value: r.spread_2y })));
        },
        legend: 'euro area AAA 2-year yield minus Swiss Confederation 2-year yield, percentage points',
    },
    snb: {
        title: 'SNB sight deposits (weekly Δ)',
        source: 'SNB data portal, weekly',
        ready: () => typeof snbState !== 'undefined' && snbState.data && snbState.data.weeks.length > 1,
        summary: () => {
            const w = snbState.data.weeks[snbState.data.weeks.length - 1];
            return `Week to ${w.date}: <b class="${signClass(w.wow_delta)}">${fmtBnSigned(w.wow_delta)} CHF bn</b> w/w · total ${fmtBn(w.total)} CHF bn · 4 weeks ${fmtBnSigned(w.delta_4w)}`;
        },
        draw: (chart) => {
            chart.addHistogramSeries({ priceLineVisible: false, lastValueVisible: false }).setData(snbWowBars());
        },
        legend: 'week-on-week change of total sight deposits at the SNB, CHF bn',
    },
};
const PANE_ORDER = ['positioning', 'cot', 'spread', 'snb'];
const paneCharts = {};

function paneChartOptions() {
    return {
        autoSize: true,
        layout: chartLayout({ fontSize: 10 }),
        grid: chartGrid(false),
        timeScale: { borderColor: THEME.border },
        rightPriceScale: { borderColor: THEME.border },
        localization: { priceFormatter: (p) => (Math.abs(p) >= 100 ? fmt(p, 0) : fmt(p, 2)) },
        handleScroll: false, handleScale: false,
    };
}

function refreshPanes() {
    const host = $('panes');
    if (!host) return;
    for (const key of PANE_ORDER) {
        const def = PANE_DEFS[key];
        const on = settings.panes[key];
        let el = host.querySelector(`[data-pane-box="${key}"]`);
        if (!on) {
            if (el) { paneCharts[key].remove(); delete paneCharts[key]; el.remove(); }
            continue;
        }
        if (!el) {
            el = document.createElement('div');
            el.className = 'pane';
            el.dataset.paneBox = key;
            el.innerHTML = `<div class="pane-head">
                    <span class="pane-title">${def.title}</span><span class="pane-src">${def.source}</span>
                    <button class="pane-close" title="Hide" aria-label="Hide ${def.title}">×</button>
                </div>
                <div class="pane-summary">Loading…</div>
                <div class="pane-chart"></div>
                <div class="pane-legend">${def.legend}</div>`;
            // keep the fixed order
            const next = PANE_ORDER.slice(PANE_ORDER.indexOf(key) + 1).map((k) => host.querySelector(`[data-pane-box="${k}"]`)).find(Boolean);
            host.insertBefore(el, next || null);
            el.querySelector('.pane-close').addEventListener('click', () => {
                settings.panes[key] = false;
                applyLayers();
            });
        }
        if (!def.ready()) continue;
        try {
            el.querySelector('.pane-summary').innerHTML = def.summary();
            if (paneCharts[key]) paneCharts[key].remove();
            const chart = LightweightCharts.createChart(el.querySelector('.pane-chart'), paneChartOptions());
            def.draw(chart);
            chart.timeScale().fitContent();
            paneCharts[key] = chart;
        } catch (e) {
            el.querySelector('.pane-summary').textContent = `Unavailable (${e.message})`;
        }
    }
}
