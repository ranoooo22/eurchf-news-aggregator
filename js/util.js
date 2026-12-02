'use strict';

const $ = (id) => document.getElementById(id);

// Colours shared by all charts and canvas overlays (keep in line with style.css)
const THEME = {
    text: '#5d6a80', grid: '#eef1f6', border: '#dde3ec',
    font: '-apple-system, BlinkMacSystemFont, Inter, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    up: '#179068', down: '#d0453b', accent: '#1d4ea3', info: '#7489b0', violet: '#5b4ba0',
    gold: '#c99a06', swiss: '#d52b1e', crosshair: '#9aa6b8',
};
// the same colours as "r, g, b" for rgba()
const RGB = { up: '23, 144, 104', down: '208, 69, 59', accent: '29, 78, 163', info: '116, 137, 176', gold: '201, 154, 6' };
const rgba = (name, alpha) => `rgba(${RGB[name]}, ${alpha})`;
const chartLayout = (extra = {}) => ({ background: { type: 'solid', color: 'transparent' }, textColor: THEME.text, fontFamily: THEME.font, ...extra });
const chartGrid = (vert = true) => ({ vertLines: vert ? { color: THEME.grid } : { visible: false }, horzLines: { color: THEME.grid } });

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeUrl(url) {
    try {
        const u = new URL(url);
        return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href : '#';
    } catch (e) {
        return '#';
    }
}

function fmt(n, digits = 2) {
    if (n === null || n === undefined || !isFinite(n)) return '–';
    return Number(n).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtSigned(n, digits = 2) {
    if (n === null || n === undefined || !isFinite(n)) return '–';
    return (n >= 0 ? '+' : '') + fmt(n, digits);
}

// EUR/CHF prices: 4 decimals (broker quotes 5); differences in pips (1 pip = 0.0001)
const PIP = 0.0001;
const PRICE_FORMAT = { type: 'price', precision: 4, minMove: 0.0001 };
const fmtPx = (p, digits = 4) => fmt(p, digits);
const toPips = (diff) => diff / PIP;
function fmtPips(diff, digits = 1) {
    if (diff === null || diff === undefined || !isFinite(diff)) return '–';
    return `${fmtSigned(toPips(diff), digits)} pips`;
}
// integer bucket index of a price, robust to floating point (0.9200 / 0.0005 = 1839.9999…)
const bucketOf = (price, step) => Math.floor(price / step + 1e-6);

function utcTime(tsSec, withDate = false) {
    const d = new Date(tsSec * 1000);
    const hm = d.toISOString().slice(11, 16);
    if (!withDate) return hm;
    return `${d.getUTCDate()} ${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${hm}`;
}

function timeAgo(tsSec) {
    const s = Math.max(0, Date.now() / 1000 - tsSec);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
    return `${Math.floor(s / 86400)}d ago`;
}

async function getJSON(url, options = {}, timeoutMs = 7000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...options, signal: ctl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } catch (e) {
        if (e.name === 'AbortError') throw new Error('timeout');
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

// Charts created inside a hidden tab get width 0, so their fitted time range is wrong once the
// tab is shown. Each chart registers here and is re-fitted whenever its tab becomes visible.
const fitOnShow = [];
function registerFitOnShow(chart) { fitOnShow.push(chart); }
function refitCharts() {
    // wait for the browser to lay out the newly shown tab and the charts to resize
    setTimeout(() => {
        const charts = [...fitOnShow, ...(typeof paneCharts !== 'undefined' ? Object.values(paneCharts) : [])];
        charts.forEach((c) => { try { c.timeScale().fitContent(); } catch (e) { /* ignore */ } });
    }, 60);
}

// localStorage can be unavailable (private mode, blocked storage): never let that break the page.
const store = {
    get(key, fallback) {
        try {
            const raw = localStorage.getItem(key);
            return raw === null ? fallback : JSON.parse(raw);
        } catch (e) {
            return fallback;
        }
    },
    set(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
    },
};
