'use strict';

/*
 * Volume profile on the EUR/CHF chart: how much OANDA tick volume (number of price updates)
 * there was at each price over a past window. Source: OANDA hourly mid-price candles saved by
 * the workflow (oanda_volume.json). Spot FX has no central exchange, so there is no traded-volume
 * figure for the whole market; tick activity at one large broker is the closest raw proxy.
 *
 * Shown as bars on the left edge of the chart, with:
 *  - POC (point of control): the price bucket with the most volume
 *  - value area: the range around the POC that holds 70% of the volume
 */

const VP_WINDOWS = {
    '1W': { step: 0.0005, days: 7, label: '1 week' },
    '1M': { step: 0.0010, days: 30, label: '1 month' },
    '3M': { step: 0.0020, days: 91, label: '3 months' },
};
// volume zones within this distance of spot are drawn as lines and kept in view on the chart
const VP_ZOOM_RANGE = 0.02;
const VP_VALUE_AREA = 0.7;
const VP_REFRESH_MS = 15 * 60 * 1000;

const vpState = { profile: null, step: 0.001, poc: null, val: null, vah: null, peaks: [], lines: [], max: 0, loadId: 0 };

// value area: grow outwards from the POC, always taking the bigger neighbour, until 70% is covered
function valueArea(keys, prof, pocIdx, total) {
    let i = pocIdx, j = pocIdx, acc = prof.get(keys[pocIdx]);
    while (acc < VP_VALUE_AREA * total && (i > 0 || j < keys.length - 1)) {
        const left = i > 0 ? prof.get(keys[i - 1]) : -1;
        const right = j < keys.length - 1 ? prof.get(keys[j + 1]) : -1;
        if (right >= left) { j++; acc += right; } else { i--; acc += left; }
    }
    return [keys[i], keys[j]];
}

// high-volume zones: local peaks, biggest first, at least 5 buckets apart (keys are bucket indices)
function findPeaks(keys, prof, n = 4) {
    const peaks = keys.filter((k, idx) => {
        const v = prof.get(k);
        for (let d = -2; d <= 2; d++) {
            const nb = keys[idx + d];
            if (d && nb !== undefined && prof.get(nb) > v) return false;
        }
        return true;
    }).sort((a, b) => prof.get(b) - prof.get(a));
    const chosen = [];
    for (const p of peaks) {
        if (chosen.every((c) => Math.abs(c - p) >= 5)) chosen.push(p);
        if (chosen.length >= n) break;
    }
    return chosen;
}

async function loadVolumeProfile() {
    const id = ++vpState.loadId;
    const win = VP_WINDOWS[settings.vp];
    $('vp-summary').textContent = (settings.layers.vp || settings.layers.vpLines) ? `Loading volume profile (${win.label})…` : '';
    try {
        const data = await getJSON(`oanda_volume.json?t=${Date.now()}`, {}, 15000);
        const rows = data.h1 || [];
        if (!rows.length) throw new Error('no OANDA volume data yet');
        if (id !== vpState.loadId) return; // a newer request replaced this one
        const since = Date.now() - win.days * 86400000;
        const step = win.step;
        // profile keyed by integer bucket index (price = index * step)
        const prof = new Map();
        for (const [ts, , high, low, , vol] of rows) {
            if (ts < since || !vol) continue;
            // spread the candle's volume evenly over the buckets it traded through
            const b0 = bucketOf(low, step), b1 = bucketOf(high, step);
            const share = vol / (b1 - b0 + 1);
            for (let b = b0; b <= b1; b++) prof.set(b, (prof.get(b) || 0) + share);
        }
        if (!prof.size) throw new Error('no volume in this window');
        const keys = [...prof.keys()].sort((a, b) => a - b);
        const total = keys.reduce((a, k) => a + prof.get(k), 0);
        const pocIdx = keys.reduce((best, k, i) => (prof.get(k) > prof.get(keys[best]) ? i : best), 0);
        const [val, vah] = valueArea(keys, prof, pocIdx, total);
        Object.assign(vpState, {
            profile: prof, step, poc: keys[pocIdx], val, vah: vah + 1, max: prof.get(keys[pocIdx]),
            peaks: findPeaks(keys, prof), total, latest: rows[rows.length - 1][0],
        });
        updatePocLine();
        renderVpSummary();
    } catch (e) {
        if (id !== vpState.loadId) return;
        Object.assign(vpState, { profile: null, peaks: [] });
        updatePocLine();
        $('vp-summary').textContent = (settings.layers.vp || settings.layers.vpLines) ? `Volume profile unavailable (${e.message})` : '';
    }
}

const vpPrice = (idx) => idx * vpState.step;
const vpMid = (idx) => (idx + 0.5) * vpState.step;

// POC and high-volume zones as lines on the chart (the POC is always drawn, it is usually a peak too)
function vpLevels() {
    if (!vpState.profile) return [];
    const levels = [{ price: vpMid(vpState.poc), title: 'VOL POC', poc: true }];
    vpState.peaks.forEach((p) => { if (p !== vpState.poc) levels.push({ price: vpMid(p), title: 'VOL zone' }); });
    return levels;
}

// levels close enough to spot to keep in view (used by the chart's autoscale in market.js)
function vpAutoscalePrices() {
    if (!vpState.profile || !settings.layers.vpLines || settings.chartMode !== 'spot' || !state.spot) return [];
    return vpLevels().filter((l) => Math.abs(l.price - state.spot) <= VP_ZOOM_RANGE).map((l) => l.price);
}

function updatePocLine() {
    if (!state.series) return;
    (vpState.lines || []).forEach((l) => state.series.removePriceLine(l));
    vpState.lines = [];
    if (!vpState.profile || !settings.layers.vpLines || settings.chartMode !== 'spot') return;
    vpLevels().forEach((l) => {
        vpState.lines.push(state.series.createPriceLine({
            price: l.price, color: l.poc ? THEME.accent : THEME.info, lineWidth: l.poc ? 2 : 1,
            lineStyle: LightweightCharts.LineStyle.Dotted, axisLabelVisible: true, title: l.title,
        }));
    });
}

function renderVpSummary() {
    const el = $('vp-summary');
    if (!vpState.profile || !(settings.layers.vp || settings.layers.vpLines)) { el.textContent = ''; return; }
    if (!state.spot) setTimeout(renderVpSummary, 2000); // distances follow once the first spot price is in
    const win = VP_WINDOWS[settings.vp];
    const dist = (p) => (state.spot ? ` (${fmtPips(p - state.spot, 0)})` : '');
    const zones = vpState.peaks.map((p) => `${fmtPx(vpMid(p))}${dist(vpMid(p))}`).join(' · ');
    const through = vpState.latest ? `, through ${new Date(vpState.latest + 3600000).toISOString().slice(11, 16)} UTC` : '';
    el.innerHTML = `<b>Volume profile, ${win.label}</b> (OANDA tick volume, hourly${through}, ${fmt(vpState.total, 0)} ticks):
        POC ${fmtPx(vpMid(vpState.poc))}${dist(vpMid(vpState.poc))} ·
        value area ${fmtPx(vpPrice(vpState.val))}–${fmtPx(vpPrice(vpState.vah))} ·
        high-volume zones: ${zones}`;
}

// Called by the chart overlay loop in market.js.
function drawVolumeProfile(ctx, paneWidth, paneHeight) {
    if (!vpState.profile || !settings.layers.vp || !state.series) return;
    const maxLen = Math.min(240, paneWidth * 0.25);
    for (const [idx, ticks] of vpState.profile) {
        const yTop = state.series.priceToCoordinate(vpPrice(idx + 1));
        const yBot = state.series.priceToCoordinate(vpPrice(idx));
        if (yTop === null || yBot === null || yBot < 0 || yTop > paneHeight) continue;
        const h = Math.max(1, Math.abs(yBot - yTop) - 1);
        const len = (ticks / vpState.max) * maxLen;
        const inValueArea = idx >= vpState.val && idx < vpState.vah;
        ctx.fillStyle = idx === vpState.poc ? rgba('accent', 0.6)
            : inValueArea ? rgba('info', 0.38) : rgba('info', 0.18);
        ctx.fillRect(0, Math.min(yTop, yBot), len, h);
    }
}

function startVolumeProfile() {
    const sel = $('opt-vp');
    sel.value = settings.vp;
    sel.addEventListener('change', () => { settings.vp = sel.value; saveSettings(); loadVolumeProfile(); });
    loadVolumeProfile();
    setInterval(() => { if (document.visibilityState === 'visible') loadVolumeProfile(); }, VP_REFRESH_MS);
    // keep the "distance from spot" figures current
    setInterval(() => { if (vpState.profile) renderVpSummary(); }, 30000);
}
