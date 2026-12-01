'use strict';

/*
 * SNB monitor: Swiss franc sight deposits at the SNB, weekly, from the SNB data portal
 * (snb.json, saved by the workflow). Raw figures: total sight deposits, sight deposits of
 * domestic banks, other sight deposits, week-on-week and 4-week changes, change vs a year ago,
 * plus the SNB's foreign currency investments (monthly balance sheet).
 * Changes in sight deposits have several causes (FX interventions, SNB operations, flows of the
 * Confederation); no interpretation is added here.
 */

const SNB_REFRESH_MS = 60 * 60 * 1000;
const snbState = { data: null, chart: null, bars: null, line: null };

const chfBn = (mn) => (mn === null || mn === undefined ? null : mn / 1000);
const fmtBn = (mn, digits = 1) => (mn === null || mn === undefined ? '–' : `${fmt(chfBn(mn), digits)}`);
const fmtBnSigned = (mn, digits = 1) => (mn === null || mn === undefined ? '–' : fmtSigned(chfBn(mn), digits));
const signClass = (v) => (v === null || v === undefined ? 'muted' : v >= 0 ? 'up' : 'down');

async function loadSnb() {
    try {
        const data = await getJSON(`snb.json?t=${Date.now()}`, {}, 15000);
        if (!data.weeks || !data.weeks.length) throw new Error('no data yet');
        snbState.data = data;
        renderSnbTable();
        renderSnbChart();
        if (typeof refreshPanes === 'function') refreshPanes();
    } catch (e) {
        $('snb-table').innerHTML = `<div class="empty">SNB data unavailable (${escapeHtml(e.message)})</div>`;
    }
}

function renderSnbTable() {
    const { weeks, fx_investments: fx } = snbState.data;
    const w = weeks[weeks.length - 1];
    const row = (label, level, wow, d4, yoy, hint) => `<tr title="${escapeHtml(hint)}">
        <td>${label}</td>
        <td class="num"><b>${fmtBn(level)}</b></td>
        <td class="num ${signClass(wow)}">${fmtBnSigned(wow)}</td>
        <td class="num ${signClass(d4)}">${fmtBnSigned(d4)}</td>
        <td class="num ${signClass(yoy)}">${fmtBnSigned(yoy)}</td>
    </tr>`;
    // year-on-year for the sub-series: same week 52 weeks earlier, if stored
    const yearAgo = weeks.length > 52 ? weeks[weeks.length - 53] : null;
    const yoy = (k) => (yearAgo && w[k] !== null && yearAgo[k] !== null ? w[k] - yearAgo[k] : null);
    const otherWow = weeks.length > 1 && w.other !== null && weeks[weeks.length - 2].other !== null ? w.other - weeks[weeks.length - 2].other : null;
    const other4w = weeks.length > 4 && w.other !== null && weeks[weeks.length - 5].other !== null ? w.other - weeks[weeks.length - 5].other : null;

    const fxPts = (fx && fx.points) || [];
    const fxLast = fxPts[fxPts.length - 1];
    const fxPrev = fxPts[fxPts.length - 2];
    const fxYear = fxPts.length > 12 ? fxPts[fxPts.length - 13] : null;

    $('snb-table').innerHTML = `<table class="data-table">
        <thead><tr><th>CHF bn</th><th class="num">Level</th><th class="num">w/w</th><th class="num">4 weeks</th><th class="num">vs year ago</th></tr></thead>
        <tbody>
            ${row('Total sight deposits', w.total, w.wow_delta, w.delta_4w, w.yoy_delta, 'All Swiss franc sight deposits held at the SNB')}
            ${row('Domestic banks', w.domestic, w.domestic_wow_delta, w.domestic_delta_4w, yoy('domestic'), 'Sight deposits of banks in Switzerland')}
            ${row('Other sight deposits', w.other, otherWow, other4w, yoy('other'), 'Other Swiss franc sight deposits (e.g. foreign banks and institutions)')}
        </tbody>
    </table>
    ${fxLast ? `<table class="data-table" style="margin-top:10px">
        <thead><tr><th>SNB foreign currency investments, CHF bn</th><th class="num">Level</th><th class="num">m/m</th><th class="num">vs year ago</th></tr></thead>
        <tbody><tr>
            <td>Month end ${fmtMonth(fxLast[0])}</td>
            <td class="num"><b>${fmtBn(fxLast[1])}</b></td>
            <td class="num ${signClass(fxPrev ? fxLast[1] - fxPrev[1] : null)}">${fxPrev ? fmtBnSigned(fxLast[1] - fxPrev[1]) : '–'}</td>
            <td class="num ${signClass(fxYear ? fxLast[1] - fxYear[1] : null)}">${fxYear ? fmtBnSigned(fxLast[1] - fxYear[1]) : '–'}</td>
        </tr></tbody>
    </table>
    <p class="note">Foreign currency investments move with exchange rates and asset prices too, not only with purchases or sales.</p>` : ''}`;
    $('snb-asof').textContent = `Week to ${fmtDate(w.date)}`;
}

function renderSnbChart() {
    const weeks = snbState.data.weeks;
    if (!snbState.chart) {
        snbState.chart = LightweightCharts.createChart($('snb-chart'), {
            autoSize: true,
            layout: chartLayout(),
            grid: chartGrid(),
            timeScale: { borderColor: THEME.border },
            rightPriceScale: { borderColor: THEME.border },
            leftPriceScale: { visible: true, borderColor: THEME.border },
            localization: { priceFormatter: (p) => fmt(p, 1) },
            handleScroll: false, handleScale: false,
        });
        registerFitOnShow(snbState.chart);
        snbState.bars = snbState.chart.addHistogramSeries({ priceScaleId: 'right', priceLineVisible: false });
        snbState.line = snbState.chart.addLineSeries({ priceScaleId: 'left', color: THEME.accent, lineWidth: 2, priceLineVisible: false });
    }
    snbState.bars.setData(snbWowBars());
    snbState.line.setData(weeks.map((w) => ({ time: w.date, value: chfBn(w.total) })));
    snbState.chart.timeScale().fitContent();
}

// week-on-week change of total sight deposits, CHF bn, as coloured bars (also used by panes.js)
function snbWowBars() {
    return snbState.data.weeks.filter((w) => w.wow_delta !== null).map((w) => ({
        time: w.date, value: chfBn(w.wow_delta), color: w.wow_delta >= 0 ? rgba('up', 0.55) : rgba('down', 0.55),
    }));
}

function startSnb() {
    loadSnb();
    setInterval(() => { if (document.visibilityState === 'visible') loadSnb(); }, SNB_REFRESH_MS);
}
