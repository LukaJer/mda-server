let DEVICES_CONFIG = window.ENVBIKE_BOOT.devicesConfig;
const SENSOR_THRESHOLDS = {};
const IDLE_POLL_MS = 5000;
let INSTRUMENTS = [];
let GPS_ENABLED = false;
let WIND_ENABLED = false;

function rebuildDevicesDerivedState(newCfg) {
    if (newCfg && typeof newCfg === 'object') {
        DEVICES_CONFIG = newCfg;
    }
    for (const k of Object.keys(SENSOR_THRESHOLDS)) delete SENSOR_THRESHOLDS[k];
    for (const [key, cfg] of Object.entries(DEVICES_CONFIG)) {
        SENSOR_THRESHOLDS[key] = {
            intervalMs: Math.round((cfg.interval || 1.0) * 1000),
            staleAfter: cfg.stale_after ?? 15,
            offlineAfter: cfg.offline_after ?? 120,
        };
    }
    INSTRUMENTS = Object.entries(DEVICES_CONFIG)
        .filter(([key, cfg]) => cfg.enabled && Array.isArray(cfg.species) && cfg.species.length > 0)
        .map(([key, cfg]) => ({
            name: cfg.name || key,
            sensor: key,
            subtitle: cfg.subtitle || key,
            species: cfg.species,
        }));
    GPS_ENABLED = Boolean(DEVICES_CONFIG.GPS && DEVICES_CONFIG.GPS.enabled);
    WIND_ENABLED = Boolean(DEVICES_CONFIG.Wind && DEVICES_CONFIG.Wind.enabled);
}
rebuildDevicesDerivedState(DEVICES_CONFIG);

function resolveStatus(sensor, logEntry, dataAgeSeconds) {
    const { staleAfter, offlineAfter } = SENSOR_THRESHOLDS[sensor] || { staleAfter: 15, offlineAfter: 120 };
    const logAge = logEntry ? logEntry.age_seconds : null;
    const hasLiveData = dataAgeSeconds !== null && dataAgeSeconds !== undefined && dataAgeSeconds <= staleAfter;
    const hasStaleData = dataAgeSeconds !== null && dataAgeSeconds !== undefined && dataAgeSeconds > staleAfter && dataAgeSeconds <= offlineAfter;
    const hasRecentData = hasLiveData || hasStaleData;
    const hasRecentLog = logAge !== null && logAge !== undefined && logAge <= offlineAfter;

    if (!hasRecentData && !hasRecentLog) {
        return { text: 'Disconnected', dotClass: 'offline', lineClass: 'err', active: false, showData: false };
    }
    if (!logEntry || !logEntry.description) {
        if (hasLiveData) return { text: 'OK', dotClass: 'live', lineClass: 'ok', active: true, showData: true };
        if (hasStaleData) return { text: 'Waiting for new data...', dotClass: 'stale', lineClass: 'warn', active: true, showData: true };
        return { text: 'Disconnected', dotClass: 'offline', lineClass: 'err', active: false, showData: false };
    }

    const desc = logEntry.description;
    if (desc === 'Unconnected' || desc === 'Disconnected') {
        return { text: 'Disconnected', dotClass: 'offline', lineClass: 'err', active: false, showData: false };
    }
    if (desc.startsWith('ERROR') || desc.startsWith('Alarm:')) {
        return { text: desc, dotClass: 'offline', lineClass: 'err', active: true, showData: false };
    }
    if (desc === 'OK') {
        if (hasLiveData) return { text: 'OK', dotClass: 'live', lineClass: 'ok', active: true, showData: true };
        if (hasStaleData) return { text: 'Waiting for new data...', dotClass: 'stale', lineClass: 'warn', active: true, showData: true };
        if (hasRecentLog && (dataAgeSeconds === null || dataAgeSeconds === undefined)) {
            return { text: 'Waiting for new data...', dotClass: 'stale', lineClass: 'warn', active: true, showData: false };
        }
        return { text: 'Disconnected', dotClass: 'offline', lineClass: 'err', active: false, showData: false };
    }
    return { text: desc, dotClass: 'stale', lineClass: 'warn', active: true, showData: false };
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatAge(ageSeconds) {
    if (ageSeconds === null || ageSeconds === undefined) return 'No data';
    if (ageSeconds < 2) return 'Just now';
    if (ageSeconds < 60) return `${Math.round(ageSeconds)}s ago`;
    if (ageSeconds < 3600) return `${Math.round(ageSeconds / 60)}m ago`;
    return `${Math.round(ageSeconds / 3600)}h ago`;
}

function formatVal(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '--';
    return Math.abs(val) >= 100 ? val.toFixed(1) : val.toFixed(2);
}

function setText(id, value) {
    const el = document.getElementById(id);
    if (el && el.textContent !== value) el.textContent = value;
}

function setClass(id, value) {
    const el = document.getElementById(id);
    if (el && el.className !== value) el.className = value;
}

function buildTelemetryCards() {
    const grid = document.getElementById('telemetry-grid');
    const cards = [];

    for (const inst of INSTRUMENTS) {
        const channelsHtml = inst.species.map(sp => {
            const safeSp = escapeHtml(sp);
            return `
            <div class="channel-item" id="chan-${safeSp}">
                <div class="channel-label">${safeSp}</div>
                <div class="sensor-val"><span id="val-${safeSp}">--</span><span class="sensor-unit" id="unit-${safeSp}"></span></div>
            </div>
        `;
        }).join('');

        const safeSensor = escapeHtml(inst.sensor);
        cards.push(`
            <div class="instrument-card" id="card-${safeSensor}">
                <div class="instrument-header">
                    <div>
                        <div class="instrument-title">${escapeHtml(inst.name)}</div>
                        <div class="instrument-sub">${escapeHtml(inst.subtitle)}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                        <span class="sensor-meta" id="age-${safeSensor}">No data</span>
                        <span class="dot" id="dot-${safeSensor}"></span>
                    </div>
                </div>
                <div class="channels-grid">${channelsHtml}</div>
                <div class="status-line" id="status-${safeSensor}"><span id="status-text-${safeSensor}">Status: Unconnected</span><span class="sensor-rate" id="rate-${safeSensor}"></span></div>
            </div>
        `);
    }

    if (GPS_ENABLED) {
        cards.push(`
            <div class="instrument-card">
                <div class="instrument-header">
                    <div>
                        <div class="instrument-title">${escapeHtml(DEVICES_CONFIG.GPS.name || 'GPS Receiver')}</div>
                        <div class="instrument-sub">${escapeHtml(DEVICES_CONFIG.GPS.subtitle || 'Position & Speed (NMEA)')}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                        <span class="sensor-meta" id="age-GPS">No data</span>
                        <span class="dot" id="dot-GPS"></span>
                    </div>
                </div>
                <div class="channels-grid">
                    <div class="channel-item" id="chan-gps-coords">
                        <div class="channel-label">Coordinates</div>
                        <div class="sensor-val" style="font-size:0.95rem;" id="gps-coords">No fix</div>
                    </div>
                    <div class="channel-item" id="chan-gps-speed">
                        <div class="channel-label">Speed / Hdg</div>
                        <div class="sensor-val" style="font-size:0.95rem;" id="gps-speed">--</div>
                    </div>
                </div>
                <div class="status-line" id="status-GPS"><span id="status-text-GPS">Status: Unconnected</span><span class="sensor-rate" id="rate-GPS"></span></div>
            </div>
        `);
    }

    if (WIND_ENABLED) {
        cards.push(`
            <div class="instrument-card">
                <div class="instrument-header">
                    <div>
                        <div class="instrument-title">${escapeHtml(DEVICES_CONFIG.Wind.name || 'Lufft Wind Sensor')}</div>
                        <div class="instrument-sub">${escapeHtml(DEVICES_CONFIG.Wind.subtitle || 'Wind Speed & Direction (UMB)')}</div>
                    </div>
                    <div style="display:flex;align-items:center;gap:6px;">
                        <span class="sensor-meta" id="age-Wind">No data</span>
                        <span class="dot" id="dot-Wind"></span>
                    </div>
                </div>
                <div class="channels-grid">
                    <div class="channel-item" id="chan-wind-speed">
                        <div class="channel-label">Speed</div>
                        <div class="sensor-val"><span id="wind-speed">--</span><span class="sensor-unit">m/s</span></div>
                    </div>
                    <div class="channel-item" id="chan-wind-dir">
                        <div class="channel-label">Direction</div>
                        <div class="sensor-val"><span id="wind-dir">--</span><span class="sensor-unit">&deg;</span></div>
                    </div>
                </div>
                <div class="status-line" id="status-Wind"><span id="status-text-Wind">Status: Unconnected</span><span class="sensor-rate" id="rate-Wind"></span></div>
            </div>
        `);
    }

    grid.innerHTML = cards.join('');
}

const sensorSampleHistory = {};
const latestSensorMode = {};

function updateDeviceModeBadge(sensor) {
    const el = document.getElementById(`dev-live-mode-${sensor}`);
    if (!el) return;
    const info = latestSensorMode[sensor];
    if (!info) {
        el.style.display = 'none';
        return;
    }
    const isEnvea = (sensor === 'AC32e' || sensor === 'O342e' || sensor === 'CO12e');
    const label = (isEnvea && info.text === 'OK') ? 'Mode: Measure' : info.text;
    el.textContent = label;
    el.style.display = 'inline-flex';
    if (info.lineClass === 'ok') {
        el.style.background = '#f0fdf4';
        el.style.color = '#15803d';
        el.style.border = '1px solid #bbf7d0';
    } else if (info.lineClass === 'warn') {
        el.style.background = '#fffbeb';
        el.style.color = '#b45309';
        el.style.border = '1px solid #fde68a';
    } else {
        el.style.background = '#fef2f2';
        el.style.color = '#b91c1c';
        el.style.border = '1px solid #fecaca';
    }
}

function updateSensorSampleRate(sensor, dtIso, active) {
    const rateEl = document.getElementById(`rate-${sensor}`);
    if (!active) {
        delete sensorSampleHistory[sensor];
        if (rateEl) { rateEl.textContent = ''; rateEl.title = ''; }
        return;
    }
    const ms = dtIso ? Date.parse(dtIso) : NaN;
    if (Number.isFinite(ms)) {
        let hist = sensorSampleHistory[sensor];
        if (!hist) {
            hist = { times: [] };
            sensorSampleHistory[sensor] = hist;
        }
        const last = hist.times.length ? hist.times[hist.times.length - 1] : null;
        if (last === null || ms > last) {
            const maxGapMs = Math.max((SENSOR_THRESHOLDS[sensor]?.intervalMs || 1000) * 6, 30000);
            if (last !== null && (ms - last) > maxGapMs) {
                hist.times = [ms];
            } else {
                hist.times.push(ms);
                if (hist.times.length > 8) hist.times.shift();
            }
        } else if (ms < last) {
            hist.times = [ms];
        }
    }
    if (!rateEl) return;
    const times = sensorSampleHistory[sensor]?.times || [];
    if (times.length < 2) {
        rateEl.textContent = '';
        rateEl.title = '';
        return;
    }
    const deltas = [];
    for (let i = 1; i < times.length; i++) {
        const d = (times[i] - times[i - 1]) / 1000;
        if (d > 0) deltas.push(d);
    }
    if (!deltas.length) return;
    deltas.sort((a, b) => a - b);
    const medSec = deltas[Math.floor(deltas.length / 2)];
    const hz = 1 / medSec;
    const cfgSec = (SENSOR_THRESHOLDS[sensor]?.intervalMs || 0) / 1000;
    rateEl.textContent = medSec <= 1.25 ? `${hz.toFixed(1)} Hz` : `${medSec.toFixed(1)}s`;
    rateEl.title = `Measured sample rate: ${hz.toFixed(2)} Hz (${medSec.toFixed(1)}s interval)` + (cfgSec > 0 ? ` \u00b7 Configured: ${cfgSec}s` : '');
}

function applySensorStatus(sensor, logEntry, ageSeconds) {
    const st = resolveStatus(sensor, logEntry, ageSeconds);
    setText(`age-${sensor}`, st.active ? formatAge(ageSeconds) : 'No data');
    setClass(`dot-${sensor}`, `dot ${st.dotClass}`.trim());
    setText(`status-text-${sensor}`, `Status: ${st.text}`);
    setClass(`status-${sensor}`, `status-line ${st.lineClass}`.trim());
    latestSensorMode[sensor] = { text: st.text, lineClass: st.lineClass };
    updateDeviceModeBadge(sensor);
    return {
        active: st.active,
        showData: st.showData,
        dotClass: st.dotClass,
        lineClass: st.lineClass,
        text: st.text,
        intervalMs: st.active ? (SENSOR_THRESHOLDS[sensor]?.intervalMs || 1500) : null,
    };
}

const alertStreaks = {};
const alertStartTimes = {};
const lastAlertDt = {};
const alertLastReadingMs = {};
let ACTIVE_ALERTS = window.ENVBIKE_BOOT.activeAlerts;
let SHOW_STALE_VALUES = window.ENVBIKE_BOOT.showStaleValues;

let knownCampaignsVersion = window.ENVBIKE_BOOT.campaignsVersion;
let knownSettingsVersion = window.ENVBIKE_BOOT.settingsVersion;
let campaignSyncInFlight = false;
let campaignSyncPending = false;
const snoozedAlertSpecies = new Set();
let currentVisibleAlertSpecies = [];
let mapSettingsDirty = false;
let alertSettingsDirty = false;
let mbtilesLoaded = false;

function stableStringify(val) {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return '[' + val.map(stableStringify).join(',') + ']';
    return '{' + Object.keys(val).sort().map(k => JSON.stringify(k) + ':' + stableStringify(val[k])).join(',') + '}';
}

let wasDashAlertActive = false;
let dashAudioCtx = null;
let dashAudioUnlocked = false;
let lastDashBeepMs = 0;

function getDashAudioCtx() {
    if (!dashAudioCtx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) dashAudioCtx = new AudioCtx();
    }
    return dashAudioCtx;
}
function unlockDashAudio() {
    if (dashAudioUnlocked) return;
    try {
        const ctx = getDashAudioCtx();
        if (!ctx) return;
        const done = () => {
            if (ctx.state === 'running') {
                dashAudioUnlocked = true;
                window.removeEventListener('pointerdown', unlockDashAudio);
                window.removeEventListener('keydown', unlockDashAudio);
            }
        };
        if (ctx.state === 'suspended') {
            ctx.resume().then(done).catch(() => {});
        } else {
            done();
        }
    } catch (e) {}
}
window.addEventListener('pointerdown', unlockDashAudio, { passive: true });
window.addEventListener('keydown', unlockDashAudio, { passive: true });

function playDashAlertBeep() {
    const now = Date.now();
    if (now - lastDashBeepMs < 10000) return;
    lastDashBeepMs = now;
    try {
        const ctx = getDashAudioCtx();
        if (!ctx) return;
        const fire = () => {
            for (let rep = 0; rep < 3; rep++) {
                const base = rep * 0.55;
                [[880, base, 0.14], [1174, base + 0.16, 0.2]].forEach(([freq, off, dur]) => {
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sine';
                    osc.frequency.value = freq;
                    gain.gain.setValueAtTime(0.12, ctx.currentTime + off);
                    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + off + dur);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start(ctx.currentTime + off);
                    osc.stop(ctx.currentTime + off + dur);
                });
            }
        };
        if (ctx.state === 'suspended') {
            ctx.resume().then(() => { if (ctx.state === 'running') fire(); }).catch(() => {});
        } else if (ctx.state === 'running') {
            fire();
        }
    } catch (e) {}
}

function resetAlertState() {
    for (const k of Object.keys(alertStreaks)) delete alertStreaks[k];
    for (const k of Object.keys(alertStartTimes)) delete alertStartTimes[k];
    for (const k of Object.keys(lastAlertDt)) delete lastAlertDt[k];
    for (const k of Object.keys(alertLastReadingMs)) delete alertLastReadingMs[k];
    snoozedAlertSpecies.clear();
    currentVisibleAlertSpecies = [];
    wasDashAlertActive = false;
    const dFrame = document.getElementById('dashboard-alert-frame');
    if (dFrame) dFrame.style.display = 'none';
    document.querySelectorAll('.channel-item.alert-exceeded').forEach(el => el.classList.remove('alert-exceeded'));
    document.querySelectorAll('.instrument-card.alert-active').forEach(el => el.classList.remove('alert-active'));
    const banner = document.getElementById('live-alert-banner');
    if (banner) banner.style.display = 'none';
}

function setActiveAlerts(nextAlerts) {
    const normalized = nextAlerts || {};
    const changed = stableStringify(ACTIVE_ALERTS) !== stableStringify(normalized);
    ACTIVE_ALERTS = normalized;
    if (changed) {
        resetAlertState();
    }
}

document.getElementById('live-alert-banner')?.addEventListener('click', () => {
    for (const sp of currentVisibleAlertSpecies) {
        snoozedAlertSpecies.add(sp);
    }
    const el = document.getElementById('live-alert-banner');
    if (el) el.style.display = 'none';
});

async function refreshCampaignSections() {
    if (campaignSyncInFlight) {
        campaignSyncPending = true;
        return;
    }
    campaignSyncInFlight = true;
    try {
        const resp = await fetch('/campaign');
        if (!resp.ok) return;
        const html = await resp.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const newActive = doc.getElementById('active-campaigns-container');
        const curActive = document.getElementById('active-campaigns-container');
        if (newActive && curActive) {
            curActive.innerHTML = newActive.innerHTML;
        }
        const newList = doc.getElementById('campaigns-list-section');
        const curList = document.getElementById('campaigns-list-section');
        if (newList && curList) {
            curList.innerHTML = newList.innerHTML;
        }
        const newViewerSel = doc.getElementById('viewer-campaign-select');
        const curViewerSel = document.getElementById('viewer-campaign-select');
        if (newViewerSel && curViewerSel) {
            curViewerSel.innerHTML = newViewerSel.innerHTML;
            const targetIdStr = tsCampaignId ? String(tsCampaignId) : '';
            const stillExists = targetIdStr
                ? Array.from(curViewerSel.options).some(opt => opt.value === targetIdStr)
                : true;
            if (tsCampaignId && !stillExists) {
                curViewerSel.value = '';
                if (typeof resetViewerToLive === 'function') {
                    resetViewerToLive();
                }
            } else {
                curViewerSel.value = targetIdStr;
                if (tsCampaignId && typeof loadCampaignSummary === 'function') {
                    loadCampaignSummary(tsCampaignId, { preserveView: true });
                }
            }
        }
    } catch (e) {} finally {
        campaignSyncInFlight = false;
        if (campaignSyncPending) {
            campaignSyncPending = false;
            refreshCampaignSections();
        }
    }
}

async function refreshSharedSettings() {
    try {
        const needMaps = adminUnlocked && !mapSettingsDirty;
        const [sResp, mResp, dResp] = await Promise.all([
            fetch('/api/settings'),
            needMaps ? fetch('/api/offline-maps') : Promise.resolve(null),
            fetch('/api/devices'),
        ]);
        if (sResp.ok) {
            populateSettingsForm(await sResp.json());
        }
        if (mResp && mResp.ok && !mapSettingsDirty) {
            renderMbtilesList(await mResp.json());
        }
        if (dResp && dResp.ok) {
            const devData = await dResp.json();
            rebuildDevicesDerivedState(devData);
            buildTelemetryCards();
            if (typeof initTimeseriesControls === 'function' && !tsCampaignId) initTimeseriesControls();
            if (adminUnlocked && !devicesDirty && typeof renderDevicesEditor === 'function') {
                renderDevicesEditor(devData);
            }
        }
    } catch (e) {}
}

function updateTelemetry(data) {
    if (typeof data.campaigns_version === 'number') {
        if (knownCampaignsVersion !== null && data.campaigns_version !== knownCampaignsVersion) {
            refreshCampaignSections();
        }
        knownCampaignsVersion = data.campaigns_version;
    }
    if (typeof data.settings_version === 'number') {
        if (knownSettingsVersion !== null && data.settings_version !== knownSettingsVersion) {
            refreshSharedSettings();
        }
        knownSettingsVersion = data.settings_version;
    }
    if (data.storage && typeof data.storage === 'object') {
        const st = data.storage;
        const critEl = document.getElementById('critical-disk-warning');
        const lowEl = document.getElementById('low-disk-warning');
        const startBtn = document.getElementById('start-campaign-submit');
        const desc = (typeof st.free_gb === 'number' && typeof st.free_pct === 'number')
            ? `${st.free_gb} GB free, ${st.free_pct}% remaining`
            : null;
        if (critEl) {
            critEl.style.display = st.critical_disk ? 'block' : 'none';
            if (desc) setText('critical-disk-text', desc);
        }
        if (lowEl) {
            lowEl.style.display = (st.low_disk && !st.critical_disk) ? 'block' : 'none';
            if (desc) setText('low-disk-text', desc);
        }
        if (startBtn) {
            startBtn.disabled = Boolean(st.critical_disk);
            startBtn.title = st.critical_disk ? 'Disk space critical (<10% free)' : '';
        }
    }
    const gas = data.gas || {};
    if (typeof appendTimeseriesFromLive === 'function') {
        appendTimeseriesFromLive(gas);
    }
    const logs = data.logs || {};
    let fastestActiveMs = null;
    const notReady = [];
    const activeAlerts = [];
    const alertsEnabled = Boolean(ACTIVE_ALERTS && ACTIVE_ALERTS.enabled);
    const triggerMode = (ACTIVE_ALERTS && ACTIVE_ALERTS.trigger_mode === 'duration') ? 'duration' : 'count';
    const neededCount = Math.max(1, Number(ACTIVE_ALERTS?.consecutive_count || 3));
    const neededDurationMs = Math.max(1, Number(ACTIVE_ALERTS?.duration_seconds || 10)) * 1000;
    const speciesEnabled = (ACTIVE_ALERTS && ACTIVE_ALERTS.species_enabled) ? ACTIVE_ALERTS.species_enabled : {};
    const thresholds = (ACTIVE_ALERTS && ACTIVE_ALERTS.thresholds) ? ACTIVE_ALERTS.thresholds : {};

    for (const inst of INSTRUMENTS) {
        const ages = [];
        let latestDt = null;
        for (const sp of inst.species) {
            const entry = gas[sp];
            if (entry) {
                ages.push(entry.age_seconds);
                if (entry.datetime && (!latestDt || entry.datetime > latestDt)) {
                    latestDt = entry.datetime;
                }
            }
        }
        const minAge = ages.length ? Math.min(...ages) : null;
        const { active, showData, lineClass, text, intervalMs: ms } = applySensorStatus(inst.sensor, logs[inst.sensor], minAge);
        updateSensorSampleRate(inst.sensor, latestDt, active);
        if (lineClass !== 'ok') {
            notReady.push({ sensor: inst.sensor, status: text });
        }
        let cardAlert = false;
        const gapLimitMs = Math.max((SENSOR_THRESHOLDS[inst.sensor]?.intervalMs || 1000) * 3, 5000);
        for (const sp of inst.species) {
            const rawEntry = gas[sp] || null;
            const entry = showData ? rawEntry : null;
            const chanEl = document.getElementById(`chan-${sp}`);
            const limit = thresholds[sp];
            const spOn = speciesEnabled[sp] !== false;
            if (entry) {
                if (chanEl) chanEl.classList.remove('stale-value');
                setText(`val-${sp}`, formatVal(entry.concentration));
                setText(`unit-${sp}`, entry.unit || '');
                if (alertsEnabled && spOn && typeof limit === 'number' && limit > 0 && Number.isFinite(entry.concentration)) {
                    const dtKey = entry.datetime || '';
                    const parsedMs = dtKey ? Date.parse(dtKey) : NaN;
                    if (lastAlertDt[sp] !== dtKey) {
                        lastAlertDt[sp] = dtKey;
                        const prevMs = alertLastReadingMs[sp];
                        if (Number.isFinite(parsedMs) && Number.isFinite(prevMs) && ((parsedMs - prevMs) > gapLimitMs || parsedMs < prevMs)) {
                            alertStreaks[sp] = 0;
                            alertStartTimes[sp] = null;
                        }
                        if (Number.isFinite(parsedMs)) {
                            alertLastReadingMs[sp] = parsedMs;
                        }
                        if (entry.concentration >= limit) {
                            alertStreaks[sp] = (alertStreaks[sp] || 0) + 1;
                            if (Number.isFinite(parsedMs) && (alertStartTimes[sp] === null || alertStartTimes[sp] === undefined)) {
                                alertStartTimes[sp] = parsedMs;
                            }
                        } else {
                            alertStreaks[sp] = 0;
                            alertStartTimes[sp] = null;
                        }
                    }
                    const dashHighlightCards = ((ACTIVE_ALERTS && ACTIVE_ALERTS.dashboard_actions) ? ACTIVE_ALERTS.dashboard_actions.highlight_cards !== false : true);
                    const isAlert = triggerMode === 'duration'
                        ? (Number.isFinite(parsedMs) && alertStartTimes[sp] !== null && alertStartTimes[sp] !== undefined && (parsedMs - alertStartTimes[sp]) >= neededDurationMs)
                        : ((alertStreaks[sp] || 0) >= neededCount);
                    if (chanEl) chanEl.classList.toggle('alert-exceeded', isAlert && dashHighlightCards);
    if (isAlert) {
        cardAlert = true;
        activeAlerts.push({
            species: sp,
            text: `${sp}: ${formatVal(entry.concentration)} ${entry.unit || ''} (limit ${limit})`,
        });
    }
                } else {
                    alertStreaks[sp] = 0;
                    alertStartTimes[sp] = null;
                    delete lastAlertDt[sp];
                    delete alertLastReadingMs[sp];
                    if (chanEl) chanEl.classList.remove('alert-exceeded');
                }
            } else {
                if (SHOW_STALE_VALUES && rawEntry && Number.isFinite(rawEntry.concentration)) {
                    setText(`val-${sp}`, formatVal(rawEntry.concentration));
                    setText(`unit-${sp}`, rawEntry.unit || '');
                    if (chanEl) chanEl.classList.add('stale-value');
                } else {
                    setText(`val-${sp}`, '--');
                    setText(`unit-${sp}`, '');
                    if (chanEl) chanEl.classList.remove('stale-value');
                }
                alertStreaks[sp] = 0;
                alertStartTimes[sp] = null;
                delete lastAlertDt[sp];
                delete alertLastReadingMs[sp];
                if (chanEl) chanEl.classList.remove('alert-exceeded');
            }
        }
        const cardEl = document.getElementById(`card-${inst.sensor}`);
        const dashHighlight = ((ACTIVE_ALERTS && ACTIVE_ALERTS.dashboard_actions) ? ACTIVE_ALERTS.dashboard_actions.highlight_cards !== false : true);
        if (cardEl) cardEl.classList.toggle('alert-active', cardAlert && dashHighlight);
        if (ms !== null && (fastestActiveMs === null || ms < fastestActiveMs)) {
            fastestActiveMs = ms;
        }
    }

    const activeSpeciesSet = new Set(activeAlerts.map(a => a.species));
    for (const sp of [...snoozedAlertSpecies]) {
        if (!activeSpeciesSet.has(sp)) {
            snoozedAlertSpecies.delete(sp);
        }
    }
    const visibleAlerts = activeAlerts.filter(a => !snoozedAlertSpecies.has(a.species));
    currentVisibleAlertSpecies = visibleAlerts.map(a => a.species);

    const dashActionsNow = (ACTIVE_ALERTS && ACTIVE_ALERTS.dashboard_actions) ? ACTIVE_ALERTS.dashboard_actions : {};
    const dashBannerOn = dashActionsNow.show_banner !== false;
    const dashBorderOn = Boolean(dashActionsNow.flash_border);
    const dashSoundOn = Boolean(dashActionsNow.play_sound);

    const liveAlertBanner = document.getElementById('live-alert-banner');
    if (liveAlertBanner) {
        if (dashBannerOn && visibleAlerts.length > 0) {
            liveAlertBanner.textContent = `\u26A0 HIGH CONCENTRATION ALERT: ${visibleAlerts.map(a => a.text).join(' \u00b7 ')} \u00d7`;
            liveAlertBanner.style.display = 'block';
        } else {
            liveAlertBanner.style.display = 'none';
        }
    }
    const dashAlertFrame = document.getElementById('dashboard-alert-frame');
    if (dashAlertFrame) {
        dashAlertFrame.style.display = (dashBorderOn && activeAlerts.length > 0) ? 'block' : 'none';
    }
    if (activeAlerts.length > 0) {
        if (!wasDashAlertActive && dashSoundOn) {
            playDashAlertBeep();
        }
        wasDashAlertActive = true;
    } else {
        wasDashAlertActive = false;
    }

    if (GPS_ENABLED) {
        const loc = data.location;
        const locAge = loc ? loc.age_seconds : null;
        const { active: gpsActive, showData, dotClass, intervalMs: gpsMs } = applySensorStatus('GPS', logs['GPS'], locAge);
        updateSensorSampleRate('GPS', loc ? loc.datetime : null, gpsActive);
        const showLoc = (showData || SHOW_STALE_VALUES) && loc;
        const staleLoc = !showData && SHOW_STALE_VALUES && Boolean(loc);
        const hasCoords = showLoc && Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude);
        const hasSpeedHdg = showLoc && Number.isFinite(loc.speed) && Number.isFinite(loc.heading);
        setText('gps-coords', hasCoords ? `${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}` : 'No fix');
        setText('gps-speed', hasSpeedHdg ? `${(loc.speed * 3.6).toFixed(1)} km/h \u00b7 ${loc.heading.toFixed(0)}\u00b0` : '--');
        document.getElementById('chan-gps-coords')?.classList.toggle('stale-value', staleLoc && hasCoords);
        document.getElementById('chan-gps-speed')?.classList.toggle('stale-value', staleLoc && hasSpeedHdg);
        gpsHasLiveFix = dotClass === 'live';
        if (gpsMs !== null && (fastestActiveMs === null || gpsMs < fastestActiveMs)) {
            fastestActiveMs = gpsMs;
        }
    } else {
        gpsHasLiveFix = false;
    }
    const noGpsWarn = document.getElementById('no-gps-warning');
    if (noGpsWarn) {
        const isStaticMode = Boolean(document.getElementById('camp-mode-static')?.checked);
        noGpsWarn.style.display = (!isStaticMode && GPS_ENABLED && !gpsHasLiveFix) ? 'inline-block' : 'none';
    }

    if (WIND_ENABLED) {
        const wind = data.wind;
        const windAge = wind ? wind.age_seconds : null;
        const { active: windActive, showData, lineClass, text, intervalMs: windMs } = applySensorStatus('Wind', logs['Wind'], windAge);
        updateSensorSampleRate('Wind', wind ? wind.datetime : null, windActive);
        if (lineClass !== 'ok') {
            notReady.push({ sensor: 'Wind', status: text });
        }
        const showWind = (showData || SHOW_STALE_VALUES) && wind;
        const staleWind = !showData && SHOW_STALE_VALUES && Boolean(wind);
        const hasWindSpd = showWind && Number.isFinite(wind.speed);
        const hasWindDir = showWind && Number.isFinite(wind.heading);
        setText('wind-speed', hasWindSpd ? wind.speed.toFixed(1) : '--');
        setText('wind-dir', hasWindDir ? wind.heading.toFixed(0) : '--');
        document.getElementById('chan-wind-speed')?.classList.toggle('stale-value', staleWind && hasWindSpd);
        document.getElementById('chan-wind-dir')?.classList.toggle('stale-value', staleWind && hasWindDir);
        if (windMs !== null && (fastestActiveMs === null || windMs < fastestActiveMs)) {
            fastestActiveMs = windMs;
        }
    }

    instrumentIssues = notReady;
    const instWarn = document.getElementById('instruments-warning');
    if (instWarn) {
        if (instrumentIssues.length > 0) {
            const summary = instrumentIssues.map(i => `${i.sensor} (${i.status})`).join(', ');
            instWarn.textContent = `\u26A0 Instruments not ready: ${summary} \u2014 measurements from these instruments will be missing or invalid until ready.`;
            instWarn.style.display = 'inline-block';
        } else {
            instWarn.style.display = 'none';
        }
    }

    // Cap slow-only mode at 3s so status transitions remain snappy
    return fastestActiveMs !== null ? Math.min(fastestActiveMs, 3000) : IDLE_POLL_MS;
}

let pollTimer = null;
let liveSource = null;
let liveFetchController = null;
let livePollInFlight = false;
let lastSseAttemptMs = 0;
let sseFailCount = 0;
let gpsHasLiveFix = false;
let instrumentIssues = [];

function stopLiveStream() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (liveFetchController) {
        liveFetchController.abort();
        liveFetchController = null;
    }
    livePollInFlight = false;
    if (liveSource) {
        liveSource.onopen = null;
        liveSource.onmessage = null;
        liveSource.onerror = null;
        liveSource.close();
        liveSource = null;
    }
}

function startLiveStream() {
    if (document.hidden) {
        stopLiveStream();
        return;
    }
    if (typeof EventSource === 'undefined') {
        pollLive();
        return;
    }
    stopLiveStream();
    sseFailCount = 0;
    lastSseAttemptMs = Date.now();
    const dot = document.getElementById('poll-dot');
    const status = document.getElementById('poll-status');
    const updated = document.getElementById('last-updated');

    const src = new EventSource('/api/live/stream');
    liveSource = src;
    src.onopen = () => {
        if (src !== liveSource) return;
        sseFailCount = 0;
        dot.className = 'dot live';
        status.textContent = 'Live';
    };
    src.onmessage = (ev) => {
        if (src !== liveSource) return;
        try {
            const data = JSON.parse(ev.data);
            sseFailCount = 0;
            updateTelemetry(data);
            dot.className = 'dot live';
            status.textContent = 'Live';
            updated.textContent = `Updated ${new Date().toLocaleTimeString([], { hour12: false })}`;
        } catch (e) {}
    };
    src.onerror = () => {
        if (src !== liveSource) return;
        sseFailCount += 1;
        dot.className = 'dot offline';
        status.textContent = 'Reconnecting...';
        if (sseFailCount >= 3) {
            stopLiveStream();
            pollLive();
        }
    };
}

document.getElementById('start-campaign-form')?.addEventListener('submit', (e) => {
    const warnings = [];
    const isStaticMode = Boolean(document.getElementById('camp-mode-static')?.checked);
    if (isStaticMode) {
        const latRaw = (document.getElementById('quick-fixed-lat')?.value || '').trim();
        const lonRaw = (document.getElementById('quick-fixed-lon')?.value || '').trim();
        if (latRaw !== '' || lonRaw !== '') {
            const latVal = Number(latRaw);
            const lonVal = Number(lonRaw);
            if (
                latRaw === '' || lonRaw === '' ||
                !Number.isFinite(latVal) || !Number.isFinite(lonVal) ||
                latVal < -90 || latVal > 90 || lonVal < -180 || lonVal > 180
            ) {
                alert('Please enter both a valid Latitude (-90 to 90) and Longitude (-180 to 180), or leave both blank.');
                e.preventDefault();
                return;
            }
        }
    }
    if (!isStaticMode && GPS_ENABLED && !gpsHasLiveFix) {
        warnings.push('No live GPS fix — measurements will use local system time and will not have GPS coordinates until a fix is acquired.');
    }
    if (instrumentIssues.length > 0) {
        const summary = instrumentIssues.map(i => `${i.sensor} (${i.status})`).join(', ');
        warnings.push(`Instruments not ready: ${summary}. Measurements from these instruments will be missing or invalid until ready.`);
    }
    if (warnings.length > 0) {
        const ok = confirm(
            'Warning:\n\u2022 ' + warnings.join('\n\u2022 ') + '\n\nStart campaign anyway?'
        );
        if (!ok) {
            e.preventDefault();
        }
    }
});

async function pollLive() {
    if (document.hidden || livePollInFlight || liveSource) return;
    if (typeof EventSource !== 'undefined' && (Date.now() - lastSseAttemptMs) >= 30000) {
        startLiveStream();
        return;
    }

    livePollInFlight = true;
    const ctrl = new AbortController();
    liveFetchController = ctrl;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
        timedOut = true;
        ctrl.abort();
    }, 4000);

    const dot = document.getElementById('poll-dot');
    const status = document.getElementById('poll-status');
    const updated = document.getElementById('last-updated');
    let nextMs = IDLE_POLL_MS;
    let canceledExternally = false;

    try {
        const resp = await fetch('/api/live', { signal: ctrl.signal });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        if (ctrl !== liveFetchController || liveSource) return;
        nextMs = updateTelemetry(data);
        dot.className = 'dot live';
        status.textContent = 'Online';
        updated.textContent = `Updated ${new Date().toLocaleTimeString([], { hour12: false })}`;
    } catch (err) {
        if (err && err.name === 'AbortError' && !timedOut) {
            canceledExternally = true;
            return;
        }
        if (ctrl !== liveFetchController || liveSource) return;
        dot.className = 'dot offline';
        status.textContent = 'Server Unreachable';
    } finally {
        clearTimeout(timeoutId);
        const isCurrent = (ctrl === liveFetchController);
        if (isCurrent) {
            liveFetchController = null;
            livePollInFlight = false;
        }
        if (isCurrent && !canceledExternally && !document.hidden && !liveSource) {
            clearTimeout(pollTimer);
            pollTimer = setTimeout(pollLive, nextMs);
        }
    }
}

window.addEventListener('online', () => {
    if (!document.hidden && (!liveSource || liveSource.readyState === EventSource.CLOSED)) {
        startLiveStream();
    }
});

document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        stopLiveStream();
    } else {
        startLiveStream();
        if (isDiagnosticsVisible()) {
            clearTimeout(diagTimer);
            pollDiagnostics();
        }
    }
});

window.addEventListener('beforeunload', stopLiveStream);

