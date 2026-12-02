'use strict';

/*
 * CFTC Commitments of Traders, Traders in Financial Futures (TFF) report, futures only:
 * CME Euro FX (099741) and CME Swiss franc (092741) futures, shown side by side.
 * Both contracts are quoted against the US dollar; they are never netted into a synthetic
 * EUR/CHF position. Positions are as of Tuesday and published by the CFTC on Friday afternoon (US time).
 * Source: CFTC Public Reporting Environment, fetched directly by the browser.
 */

const COT_URL = 'https://publicreporting.cftc.gov/resource/gpe5-46if.json';
const COT_CONTRACTS = {
    eur: { code: '099741', label: 'Euro FX', size: 125000, ccy: 'EUR' },
    chf: { code: '092741', label: 'Swiss franc', size: 125000, ccy: 'CHF' },
};
const COT_WEEKS = 55;            // one year of history plus a few weeks before it

// TFF field names (checked against the API): some groups carry the "_all" suffix, some don't
const COT_GROUPS = [
    { key: 'lev', label: 'Leveraged funds', hint: 'Hedge funds, CTAs, other money managers', long: 'lev_money_positions_long', short: 'lev_money_positions_short' },
    { key: 'am', label: 'Asset managers', hint: 'Pension funds, endowments, insurers, mutual funds', long: 'asset_mgr_positions_long', short: 'asset_mgr_positions_short' },
    { key: 'dealer', label: 'Dealers / intermediaries', hint: 'Banks and dealers on the sell side of the market', long: 'dealer_positions_long_all', short: 'dealer_positions_short_all' },
    { key: 'other', label: 'Other reportables', hint: 'Other large traders, e.g. corporate treasuries and central banks', long: 'other_rept_positions_long', short: 'other_rept_positions_short' },
    { key: 'nr', label: 'Non-reportables', hint: 'Positions below the reporting threshold (small traders)', long: 'nonrept_positions_long_all', short: 'nonrept_positions_short_all' },
];

const cotState = { eur: [], chf: [], view: 'eur', chart: null, series: {} };

async function fetchCot(contract) {
    const fields = ['report_date_as_yyyy_mm_dd', 'open_interest_all', ...COT_GROUPS.flatMap((g) => [g.long, g.short])];
    const params = new URLSearchParams({
        cftc_contract_market_code: contract.code,
        $select: fields.join(','),
        $order: 'report_date_as_yyyy_mm_dd DESC',
        $limit: String(COT_WEEKS),
    });
    const rows = await getJSON(`${COT_URL}?${params}`, {}, 15000);
    if (!rows.length) throw new Error(`no ${contract.label} data`);
    return rows.map((r) => {
        const row = { date: r.report_date_as_yyyy_mm_dd.slice(0, 10), oi: Number(r.open_interest_all) };
        COT_GROUPS.forEach((g) => {
            row[g.key] = { long: Number(r[g.long]), short: Number(r[g.short]) };
            row[g.key].net = row[g.key].long - row[g.key].short;
        });
        return row;
    }).reverse(); // oldest first
}

async function loadCot() {
    try {
        const [eur, chf] = await Promise.all([fetchCot(COT_CONTRACTS.eur), fetchCot(COT_CONTRACTS.chf)]);
        Object.assign(cotState, { eur, chf });
        renderCotTable();
        renderCotChart();
        if (typeof refreshPanes === 'function') refreshPanes();
    } catch (e) {
        $('cot-table').innerHTML = `<div class="empty">CFTC data unavailable (${escapeHtml(e.message)})</div>`;
    }
}

function fmtDate(iso) {
    const d = new Date(`${iso}T00:00:00Z`);
    return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function renderCotTable() {
    document.querySelectorAll('[data-cot]').forEach((b) => b.classList.toggle('active', b.dataset.cot === cotState.view));
    const contract = COT_CONTRACTS[cotState.view];
    const rows = cotState[cotState.view];
    if (!rows.length) return;
    const cur = rows[rows.length - 1];
    const prev = rows[rows.length - 2];
    const year = rows.slice(-52);
    $('cot-asof').textContent = `Positions as of ${fmtDate(cur.date)} · new report each Friday`;

    const body = COT_GROUPS.map((g) => {
        const c = cur[g.key];
        const chg = prev ? c.net - prev[g.key].net : null;
        const nets = year.map((r) => r[g.key].net);
        const lo = Math.min(...nets), hi = Math.max(...nets);
        const pos = hi > lo ? ((c.net - lo) / (hi - lo)) * 100 : 50;
        return `<tr title="${escapeHtml(g.hint)}">
            <td>${g.label}</td>
            <td class="num">${fmt(c.long, 0)}</td>
            <td class="num">${fmt(c.short, 0)}</td>
            <td class="num"><b class="${c.net >= 0 ? 'up' : 'down'}">${fmtSigned(c.net, 0)}</b></td>
            <td class="num ${chg >= 0 ? 'up' : 'down'}">${chg === null ? '–' : fmtSigned(chg, 0)}</td>
            <td class="num">${fmtSigned((c.net * contract.size) / 1e9, 2)} bn</td>
            <td class="num">${fmt((c.net / cur.oi) * 100, 1)}%</td>
            <td class="range-cell" title="52-week range of the net position: ${fmtSigned(lo, 0)} to ${fmtSigned(hi, 0)}">
                <div class="range-bar"><span style="left:${pos.toFixed(1)}%"></span></div>
            </td>
        </tr>`;
    }).join('');

    $('cot-table').innerHTML = `<table class="data-table">
        <thead><tr><th>${contract.label} futures</th><th class="num">Long</th><th class="num">Short</th><th class="num">Net</th>
            <th class="num">Net vs prior week</th><th class="num">Net (${contract.ccy})</th><th class="num">Net % of OI</th>
            <th title="Where the current net position sits within its 52-week low–high">52-week range</th></tr></thead>
        <tbody>${body}</tbody>
    </table>
    <p class="note">Contracts (1 contract = ${contract.ccy} ${fmt(contract.size, 0)}, quoted in US dollars). Open interest ${fmt(cur.oi, 0)} contracts${prev ? ` (${fmtSigned(cur.oi - prev.oi, 0)} vs prior week)` : ''}.
        Hover a row for who is in the group.</p>`;
}

// leveraged funds' net position of one contract, last 52 weeks, as chart points
const cotLevPoints = (key) => cotState[key].slice(-52).map((r) => ({ time: r.date, value: r.lev.net }));

function renderCotChart() {
    const container = $('cot-chart');
    if (!cotState.chart) {
        cotState.chart = LightweightCharts.createChart(container, {
            autoSize: true,
            layout: chartLayout(),
            grid: chartGrid(),
            timeScale: { borderColor: THEME.border },
            rightPriceScale: { borderColor: THEME.border },
            leftPriceScale: { visible: true, borderColor: THEME.border },
            localization: { priceFormatter: (p) => fmt(p, 0) },
            handleScroll: false, handleScale: false,
        });
        registerFitOnShow(cotState.chart);
        cotState.series.eur = cotState.chart.addLineSeries({ priceScaleId: 'right', color: THEME.accent, lineWidth: 2, priceLineVisible: false });
        cotState.series.chf = cotState.chart.addLineSeries({ priceScaleId: 'left', color: THEME.swiss, lineWidth: 2, priceLineVisible: false });
    }
    cotState.series.eur.setData(cotLevPoints('eur'));
    cotState.series.chf.setData(cotLevPoints('chf'));
    cotState.chart.timeScale().fitContent();
}

function startCot() {
    document.querySelectorAll('[data-cot]').forEach((b) => b.addEventListener('click', () => {
        cotState.view = b.dataset.cot;
        renderCotTable();
    }));
    loadCot();
    // new reports appear weekly; re-check every 6 hours for pages left open
    setInterval(() => { if (document.visibilityState === 'visible') loadCot(); }, 6 * 3600 * 1000);
}
