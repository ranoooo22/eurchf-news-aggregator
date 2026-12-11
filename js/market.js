'use strict';

/*
 * Market tab: EUR/CHF chart.
 *  - Live spot: OANDA:EURCHF via TradingView's public scanner, every few seconds, in the browser.
 *  - Candles: OANDA mid-price candles saved by the workflow (oanda_volume.json): 15m directly,
 *    1H directly, 4H and 1D built here from the hourly candles. The current bar is extended
 *    with the live spot price.
 *  - Drawn on the chart (Layers menu): OANDA + VOL order zones (zones.js), volume profile (volprofile.js).
 *  - Broker quotes: other brokers' EUR/CHF via the same scanner.
 *  - The TradingView widget shows the Capital.com EURCHF feed (1m/5m intraday and drawing tools).
 */

const SCANNER_URL = 'https://scanner.tradingview.com/global/scan';
const SPOT_SYMBOL = 'OANDA:EURCHF';

const TIMEFRAMES = ['15m', '1H', '4H', '1D'];
const TF_SECONDS = { '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400 };
// The FX day starts at the New York close (~21:00 UTC). 4H and 1D bars are aligned to it, so
// Sunday evening's trading belongs to Monday instead of forming a stub day of its own.
const FX_DAY_SHIFT_S = 3 * 3600;

const SPOT_POLL_MS = 3000;
const REF_POLL_MS = 5000;
const CANDLE_REFRESH_MS = 5 * 60 * 1000;

const REFERENCE_TICKERS = [
    ['OANDA:EURCHF', 'OANDA'],
    ['FOREXCOM:EURCHF', 'Forex.com'],
    ['PEPPERSTONE:EURCHF', 'Pepperstone'],
    ['FX_IDC:EURCHF', 'ICE (FX_IDC)'],
    ['CAPITALCOM:EURCHF', 'Capital.com'],
];

const SETTINGS_KEY = 'eurchf_market_settings';
const DEFAULT_LAYERS = { zones: true, vp: false, vpLines: false };
const DEFAULT_PANES = { positioning: false, cot: false, spread: false, snb: false };
const settings = Object.assign({
    chartMode: 'spot',   // 'spot' | 'tradingview'
    tf: '1H',
    // what is drawn on the EUR/CHF chart, and which charts are shown below it (Layers menu)
    layers: { ...DEFAULT_LAYERS },
    panes: { ...DEFAULT_PANES },
    zoneWidth: 0.002,    // price width of one order zone (20 pips)
    zoneRange: 0.02,     // zones within ± this of spot (200 pips)
    zoneDays: 5,         // days of OANDA tick volume counted
    vp: '1M',            // volume profile window: '1W' | '1M' | '3M'
    lvPeriod: '24h',     // price levels, busiest levels: '4h' | '24h' | '1W'
}, store.get(SETTINGS_KEY, {}));
settings.layers = Object.assign({ ...DEFAULT_LAYERS }, settings.layers);
settings.panes = Object.assign({ ...DEFAULT_PANES }, settings.panes);
if (!TIMEFRAMES.includes(settings.tf)) settings.tf = '1H';
if (!['1W', '1M', '3M'].includes(settings.vp)) settings.vp = '1M';
if (!['4h', '24h', '1W'].includes(settings.lvPeriod)) settings.lvPeriod = '24h';

function saveSettings() { store.set(SETTINGS_KEY, settings); }
saveSettings();

const state = {
    spot: null, changeAbs: null, changePct: null, spotTs: 0,
    candles: [], volume: null, chart: null, series: null, overlay: null, tvLoaded: false,
};

// ---------------------------------------------------------------- candles (oanda_volume.json)

async function loadVolumeFile() {
    const data = await getJSON(`oanda_volume.json?t=${Date.now()}`, {}, 15000);
    if (!data.h1 || !data.h1.length) throw new Error('no OANDA candles yet');
    state.volume = data;
    return data;
}

const toBar = (r) => ({ time: Math.floor(r[0] / 1000), open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] });

// start time of the bar a timestamp falls into; 4H and 1D are aligned to the FX day
function barTimeFor(tsSec, tf) {
    const secs = TF_SECONDS[tf];
    if (tf === '15m' || tf === '1H') return Math.floor(tsSec / secs) * secs;
    const key = Math.floor((tsSec + FX_DAY_SHIFT_S) / secs) * secs - FX_DAY_SHIFT_S;
    return tf === '1D' ? key + FX_DAY_SHIFT_S : key; // daily bars are labelled with their trading day
}

// group hourly candles into 4H or 1D bars
function aggregate(rows, tf) {
    const out = new Map();
    for (const r of rows) {
        const time = barTimeFor(Math.floor(r[0] / 1000), tf);
        const b = out.get(time);
        if (!b) out.set(time, { time, open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] });
        else { b.high = Math.max(b.high, r[2]); b.low = Math.min(b.low, r[3]); b.close = r[4]; b.volume += r[5]; }
    }
    return [...out.values()].sort((a, b) => a.time - b.time);
}

function candlesFor(tf, data) {
    if (tf === '15m') return (data.m15 || []).map(toBar);
    if (tf === '1H') return data.h1.map(toBar);
    return aggregate(data.h1, tf);
}

async function loadCandles() {
    try {
        const data = await loadVolumeFile();
        state.candles = candlesFor(settings.tf, data);
        if (!state.candles.length) throw new Error(`no ${settings.tf} candles yet`);
        if (state.series) state.series.setData(state.candles.map(({ volume, ...c }) => c));
        applySpotToCandles();
        $('chart-status').textContent = '';
    } catch (e) {
        state.candles = [];
        if (state.series) state.series.setData([]);
        $('chart-status').textContent = `Candles unavailable (${e.message}). The TradingView tab has a live chart.`;
    }
}

// ---------------------------------------------------------------- live spot (TradingView scanner)

async function pollSpot() {
    try {
        const j = await getJSON(SCANNER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ symbols: { tickers: [SPOT_SYMBOL] }, columns: ['close', 'change_abs', 'change'] }),
        });
        const d = j.data && j.data[0] && j.data[0].d;
        if (!d || !(Number(d[0]) > 0)) return;
        state.spot = Number(d[0]);
        state.changeAbs = d[1] === null ? null : Number(d[1]);
        state.changePct = d[2] === null ? null : Number(d[2]);
        state.spotTs = Date.now() / 1000;
        if (typeof lvOnSpot === 'function') lvOnSpot(state.spot, Date.now()); // live minutes for the price levels panel
        renderSpotHeader();
        applySpotToCandles();
    } catch (e) {
        $('hdr-spot-time').textContent = `spot feed: ${e.message}`;
    }
}

function applySpotToCandles() {
    if (!state.series || !state.candles.length || !state.spot) return;
    const barTime = barTimeFor(state.spotTs, settings.tf);
    const last = state.candles[state.candles.length - 1];
    if (barTime > last.time) {
        const bar = { time: barTime, open: state.spot, high: state.spot, low: state.spot, close: state.spot };
        state.candles.push(bar);
        state.series.update(bar);
    } else if (barTime === last.time) {
        last.close = state.spot;
        last.high = Math.max(last.high, state.spot);
        last.low = Math.min(last.low, state.spot);
        const { volume, ...bar } = last;
        state.series.update(bar);
    }
}

function renderSpotHeader() {
    $('hdr-spot').textContent = fmtPx(state.spot);
    const el = $('hdr-change');
    if (state.changeAbs === null) {
        el.textContent = '';
    } else {
        el.textContent = `${fmtPips(state.changeAbs)} (${fmtSigned(state.changePct, 2)}%) 1D`;
        el.className = 'hdr-change ' + (state.changeAbs >= 0 ? 'up' : 'down');
    }
    $('hdr-spot-time').textContent = `${new Date(state.spotTs * 1000).toISOString().slice(11, 19)} UTC`;
}

// ---------------------------------------------------------------- chart

function initChart() {
    const container = $('spot-chart');
    state.chart = LightweightCharts.createChart(container, {
        autoSize: true,
        layout: chartLayout(),
        grid: chartGrid(),
        timeScale: { timeVisible: true, secondsVisible: false, borderColor: THEME.border, rightOffset: 6 },
        rightPriceScale: { borderColor: THEME.border },
        crosshair: { mode: LightweightCharts.CrosshairMode.Normal, vertLine: { color: THEME.crosshair }, horzLine: { color: THEME.crosshair } },
        localization: { priceFormatter: (p) => fmtPx(p) },
    });
    state.series = state.chart.addCandlestickSeries({
        upColor: THEME.up, downColor: THEME.down, borderVisible: false,
        wickUpColor: THEME.up, wickDownColor: THEME.down,
        priceFormat: PRICE_FORMAT,
        // zoom out far enough that the order zones and volume zones are in view
        autoscaleInfoProvider: (original) => {
            const res = original();
            const prices = [];
            if (typeof zonesAutoscalePrices === 'function') prices.push(...zonesAutoscalePrices());
            if (typeof vpAutoscalePrices === 'function') prices.push(...vpAutoscalePrices());
            if (!res || settings.chartMode !== 'spot' || !prices.length) return res;
            return {
                priceRange: {
                    minValue: Math.min(res.priceRange.minValue, ...prices) - 5 * PIP,
                    maxValue: Math.max(res.priceRange.maxValue, ...prices) + 5 * PIP,
                },
                margins: res.margins,
            };
        },
    });
    state.overlay = $('depth-overlay');
    requestAnimationFrame(drawOverlayLoop);
}

let lastOverlayDraw = 0;
function drawOverlayLoop(t) {
    if (t - lastOverlayDraw > 150 && settings.chartMode === 'spot' && document.visibilityState === 'visible') {
        drawOverlay();
        lastOverlayDraw = t;
    }
    requestAnimationFrame(drawOverlayLoop);
}

// Canvas on top of the chart for the zone bands and the volume profile bars.
function drawOverlay() {
    const canvas = state.overlay;
    if (!canvas || !state.series) return;
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
        canvas.width = Math.round(rect.width * dpr);
        canvas.height = Math.round(rect.height * dpr);
        canvas.style.width = `${rect.width}px`;
        canvas.style.height = `${rect.height}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    const paneWidth = state.chart.timeScale().width();
    const paneHeight = rect.height - state.chart.timeScale().height();
    if (typeof drawZones === 'function') drawZones(ctx, paneWidth, paneHeight);
    if (typeof drawVolumeProfile === 'function') drawVolumeProfile(ctx, paneWidth, paneHeight);
}

// ---------------------------------------------------------------- TradingView widget (Capital.com feed)

function loadTradingView() {
    if (state.tvLoaded) return;
    state.tvLoaded = true;
    const s = document.createElement('script');
    s.src = 'https://s3.tradingview.com/tv.js';
    s.onload = () => {
        new window.TradingView.widget({
            container_id: 'tv-widget', symbol: 'CAPITALCOM:EURCHF', interval: '5',
            timezone: 'Etc/UTC', theme: 'light', style: '1', locale: 'en', autosize: true,
            allow_symbol_change: true, hide_side_toolbar: false, backgroundColor: '#ffffff', gridColor: 'rgba(221, 227, 236, 0.6)',
        });
    };
    s.onerror = () => { $('tv-widget').innerHTML = '<div class="empty">TradingView could not be loaded.</div>'; };
    document.head.appendChild(s);
}

// ---------------------------------------------------------------- broker quotes

async function pollReference() {
    const el = $('ref-quotes');
    try {
        const j = await getJSON(SCANNER_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify({ symbols: { tickers: REFERENCE_TICKERS.map((t) => t[0]) }, columns: ['close'] }),
        });
        const prices = new Map((j.data || []).map((r) => [r.s, Number(r.d[0])]));
        const base = prices.get(SPOT_SYMBOL) || state.spot;
        el.innerHTML = REFERENCE_TICKERS.map(([sym, label]) => {
            const p = prices.get(sym);
            const diff = (p && base && sym !== SPOT_SYMBOL) ? p - base : null;
            return `<tr><td>${label}</td><td class="num">${p ? fmtPx(p, 5) : '–'}</td>
                <td class="num muted">${diff !== null ? fmtPips(diff) : '–'}</td></tr>`;
        }).join('');
    } catch (e) {
        el.innerHTML = `<tr><td colspan="3" class="muted">Unavailable (${escapeHtml(e.message)})</td></tr>`;
    }
}

// ---------------------------------------------------------------- controls

function syncControls() {
    document.querySelectorAll('[data-chart-mode]').forEach((b) => b.classList.toggle('active', b.dataset.chartMode === settings.chartMode));
    document.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('active', b.dataset.tf === settings.tf));
    const spotMode = settings.chartMode === 'spot';
    $('spot-chart-wrap').hidden = !spotMode;
    $('tv-widget').hidden = spotMode;
    $('tf-group').hidden = !spotMode;
    if (!spotMode) {
        $('chart-caption').textContent = 'TradingView chart, Capital.com EURCHF feed (any timeframe from 1 minute). Layers cannot be drawn on this widget; the order zones are listed on the right.';
    } else if (typeof updateLegend === 'function') {
        updateLegend();
    }
}

function bindControls() {
    document.querySelectorAll('[data-chart-mode]').forEach((b) => b.addEventListener('click', () => {
        settings.chartMode = b.dataset.chartMode; saveSettings(); syncControls();
        if (settings.chartMode === 'tradingview') loadTradingView();
        if (typeof updateZoneLines === 'function') updateZoneLines();
        if (typeof updatePocLine === 'function') updatePocLine();
    }));
    document.querySelectorAll('[data-tf]').forEach((b) => b.addEventListener('click', () => {
        settings.tf = b.dataset.tf; saveSettings(); syncControls(); loadCandles();
    }));
}

// ---------------------------------------------------------------- start

function every(ms, fn) {
    fn();
    setInterval(() => { if (document.visibilityState === 'visible') fn(); }, ms);
}

async function startMarket() {
    syncControls();
    bindControls();
    initChart();
    if (settings.chartMode === 'tradingview') loadTradingView();
    await pollSpot();
    await loadCandles();
    every(SPOT_POLL_MS, pollSpot);
    every(REF_POLL_MS, pollReference);
    setInterval(() => { if (document.visibilityState === 'visible') loadCandles(); }, CANDLE_REFRESH_MS);
}
