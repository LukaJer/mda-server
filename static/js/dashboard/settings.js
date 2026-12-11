// Settings tab logic
const INITIAL_SETTINGS = window.ENVBIKE_BOOT.settings;

const PALETTE_GRADIENTS = {
    default: 'linear-gradient(90deg, #19994E, #68BB68, #A7D866, #D9EF8A, #FFFEBA, #FFDF88, #FDAE61, #F46D43, #D82F2A)',
    plasma: 'linear-gradient(90deg, #0D0887, #46039F, #7201A8, #9C179E, #BD3786, #D8576B, #ED7953, #FB9F3A, #F0F921)',
    turbo: 'linear-gradient(90deg, #30123B, #4662D7, #36AAF9, #1AE4B6, #72FE5E, #C8EF34, #FABA39, #F66B19, #7A0403)',
};

function updatePalettePreview() {
    const sel = document.getElementById('set-color-palette');
    const bar = document.getElementById('palette-preview');
    if (sel && bar) bar.style.background = PALETTE_GRADIENTS[sel.value] || PALETTE_GRADIENTS.default;
}

const SPECIES_UNITS = {
    NO: 'ppb', NO2: 'ppb', NOx: 'ppb', O3: 'ppb', CO: 'ppm',
    PM10: 'ug/m3', PM4: 'ug/m3', 'PM2.5': 'ug/m3', PM1: 'ug/m3',
    CH4: 'ppm', 'CH4-LI': 'ppm', CO2: 'ppm', 'CO2-LI': 'ppm', H2O: 'ppm',
};

function syncTriggerModeUI() {
    const mode = document.getElementById('set-alerts-trigger-mode')?.value || 'count';
    const countWrap = document.getElementById('wrap-alerts-count');
    const durWrap = document.getElementById('wrap-alerts-duration');
    if (countWrap) countWrap.style.display = mode === 'count' ? 'grid' : 'none';
    if (durWrap) durWrap.style.display = mode === 'duration' ? 'grid' : 'none';
}
document.getElementById('set-alerts-trigger-mode')?.addEventListener('change', syncTriggerModeUI);

function populateMapSettingsForm(cfg) {
    const m = (cfg && cfg.map) ? cfg.map : {};
    const layerEl = document.getElementById('set-default-layer');
    if (layerEl) layerEl.value = m.default_layer || 'OSM';
    const palEl = document.getElementById('set-color-palette');
    if (palEl) palEl.value = m.color_palette || 'default';
    updatePalettePreview();
}

function populateAlertSettingsForm(cfg) {
    const a = (cfg && cfg.alerts) ? cfg.alerts : {};
    const enEl = document.getElementById('set-alerts-enabled');
    if (enEl) enEl.checked = a.enabled !== false;
    const modeEl = document.getElementById('set-alerts-trigger-mode');
    if (modeEl) modeEl.value = a.trigger_mode === 'duration' ? 'duration' : 'count';
    const cntEl = document.getElementById('set-alerts-consecutive');
    if (cntEl) cntEl.value = String(a.consecutive_count || 3);
    const durEl = document.getElementById('set-alerts-duration');
    if (durEl) durEl.value = String(a.duration_seconds || 10);
    const rCntEl = document.getElementById('set-alerts-recovery-count');
    if (rCntEl) rCntEl.value = String(a.recovery_count || 3);
    const rSecEl = document.getElementById('set-alerts-recovery-seconds');
    if (rSecEl) rSecEl.value = String(a.recovery_seconds || 5);
    const mergeEl = document.getElementById('set-alerts-merge-radius');
    if (mergeEl) mergeEl.value = String(a.merge_radius_m !== undefined ? a.merge_radius_m : 25);
    syncTriggerModeUI();

    const actions = a.map_actions || {};
    const borderEl = document.getElementById('set-action-border');
    if (borderEl) borderEl.checked = actions.flash_border !== false;
    const jumpEl = document.getElementById('set-action-jump');
    if (jumpEl) jumpEl.checked = Boolean(actions.jump_to_peak);
    const soundEl = document.getElementById('set-action-sound');
    if (soundEl) soundEl.checked = Boolean(actions.play_sound);

    const dActions = a.dashboard_actions || {};
    const dBannerEl = document.getElementById('set-dash-action-banner');
    if (dBannerEl) dBannerEl.checked = dActions.show_banner !== false;
    const dCardsEl = document.getElementById('set-dash-action-cards');
    if (dCardsEl) dCardsEl.checked = dActions.highlight_cards !== false;
    const dBorderEl = document.getElementById('set-dash-action-border');
    if (dBorderEl) dBorderEl.checked = Boolean(dActions.flash_border);
    const dSoundEl = document.getElementById('set-dash-action-sound');
    if (dSoundEl) dSoundEl.checked = Boolean(dActions.play_sound);

    const grid = document.getElementById('alert-thresholds-grid');
    if (grid) {
        const thresholds = a.thresholds || {};
        const spEnabled = a.species_enabled || {};
        grid.innerHTML = Object.keys(SPECIES_UNITS).map(sp => {
            const safeSp = escapeHtml(sp);
            const unit = escapeHtml(SPECIES_UNITS[sp]);
            const val = (thresholds[sp] !== null && thresholds[sp] !== undefined) ? thresholds[sp] : '';
            const isOn = spEnabled[sp] !== false;
            return `
                <div class="alert-thresh-card ${isOn ? '' : 'disabled'}" id="thresh-card-${safeSp}">
                    <div class="alert-thresh-head">
                        <div style="display:flex;align-items:center;gap:6px;">
                            <span class="alert-species-name">${safeSp}</span>
                            <span class="alert-unit-pill">${unit}</span>
                        </div>
                        <label class="toggle-switch" title="Enable/disable ${safeSp} alert">
                            <input type="checkbox" class="set-alert-sp-enabled" data-species="${safeSp}" ${isOn ? 'checked' : ''}>
                            <span class="toggle-slider"></span>
                        </label>
                    </div>
                    <div class="alert-input-wrap">
                        <input type="number" step="any" min="0" class="set-alert-threshold" data-species="${safeSp}" id="thresh-${safeSp}" value="${val}" placeholder="Limit" ${isOn ? '' : 'disabled'}>
                    </div>
                </div>
            `;
        }).join('');
        grid.querySelectorAll('.set-alert-sp-enabled').forEach(cb => {
            cb.addEventListener('change', () => {
                const sp = cb.dataset.species;
                const card = document.getElementById(`thresh-card-${sp}`);
                const inp = document.getElementById(`thresh-${sp}`);
                if (card) card.classList.toggle('disabled', !cb.checked);
                if (inp) inp.disabled = !cb.checked;
            });
        });
    }
}

let ACTIVE_COLOR_PALETTE = (INITIAL_SETTINGS?.map?.color_palette) || 'default';

function populateSettingsForm(cfg, opts = {}) {
    const force = opts.force === true;
    const a = (cfg && cfg.alerts) ? cfg.alerts : {};
    setActiveAlerts(a);
    if (cfg && cfg.map && typeof cfg.map.color_palette === 'string') {
        const paletteChanged = ACTIVE_COLOR_PALETTE !== cfg.map.color_palette;
        ACTIVE_COLOR_PALETTE = cfg.map.color_palette;
        if (paletteChanged && typeof renderViewerMap === 'function' && typeof tsCampaignId !== 'undefined' && tsCampaignId) {
            renderViewerMap();
        }
    }
    if (cfg && cfg.dashboard && typeof cfg.dashboard.show_stale_values === 'boolean') {
        SHOW_STALE_VALUES = cfg.dashboard.show_stale_values;
        const staleCb = document.getElementById('setting-show-stale-values');
        if (staleCb) staleCb.checked = SHOW_STALE_VALUES;
    }
    if (force || !mapSettingsDirty) {
        populateMapSettingsForm(cfg);
    }
    if (force || !alertSettingsDirty) {
        populateAlertSettingsForm(cfg);
    }
}

document.getElementById('setting-show-stale-values')?.addEventListener('change', async (e) => {
    const cb = e.target;
    const checked = Boolean(cb.checked);
    const statusEl = document.getElementById('dash-display-save-status');
    SHOW_STALE_VALUES = checked;
    if (statusEl) statusEl.textContent = 'Saving...';
    try {
        const resp = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ dashboard: { show_stale_values: checked } }),
        });
        if (resp.status === 401) {
            cb.checked = !checked;
            SHOW_STALE_VALUES = !checked;
            if (statusEl) statusEl.textContent = '';
            adminUnlocked = false;
            syncAdminLockUI();
            return;
        }
        const data = await resp.json().catch(() => ({}));
        if (resp.ok) {
            if (statusEl) statusEl.textContent = 'Saved';
            setTimeout(() => { if (statusEl && statusEl.textContent === 'Saved') statusEl.textContent = ''; }, 2000);
        } else {
            cb.checked = !checked;
            SHOW_STALE_VALUES = !checked;
            if (statusEl) statusEl.textContent = data.error || `Error (${resp.status})`;
        }
    } catch (err) {
        cb.checked = !checked;
        SHOW_STALE_VALUES = !checked;
        if (statusEl) statusEl.textContent = 'Save failed';
    }
});

function renderMbtilesList(data) {
    const listEl = document.getElementById('mbtiles-list');
    if (!listEl) return;
    mbtilesLoaded = true;
    const maps = data.maps || [];
    const active = data.active_mbtiles || '';
    if (!maps.length) {
        listEl.innerHTML = '<div class="subtitle">No <code>.mbtiles</code> files found in <code>static/maps/</code>.</div>';
        return;
    }
    listEl.innerHTML = maps.map((item, idx) => {
        const isChecked = (active ? item.filename === active : idx === 0);
        const fname = escapeHtml(item.filename);
        const fmt = escapeHtml((item.format || 'pbf').toUpperCase());
        const desc = escapeHtml(item.description || '');
        const metaLine = `${fmt} · ${item.size_mb} MB · ${item.tile_count.toLocaleString()} tiles · z${item.minzoom}&ndash;z${item.maxzoom}`;
        return `
            <div class="layer-card" style="flex-direction:column;gap:6px;cursor:default;">
                <label style="display:flex;align-items:center;gap:8px;margin:0;cursor:pointer;width:100%;">
                    <input type="radio" name="active-mbtiles" class="set-active-mbtiles" value="${fname}" ${isChecked ? 'checked' : ''}>
                    <div style="flex:1;min-width:0;">
                        <div class="layer-card-title" style="word-break:break-all;">${fname}</div>
                        <div class="layer-card-meta">${metaLine}</div>
                    </div>
                </label>
                <input type="text" class="set-mbtiles-desc" data-filename="${fname}" value="${desc}" placeholder="Optional description (e.g. Munich area, Tilemaker basic)..." style="background:var(--bg);font-size:0.82rem;padding:6px 9px;">
            </div>
        `;
    }).join('');
}

async function loadSettingsUI() {
    try {
        const needMaps = !mapSettingsDirty || !mbtilesLoaded;
        const [sResp, mResp] = await Promise.all([
            fetch('/api/settings'),
            needMaps ? fetch('/api/offline-maps') : Promise.resolve(null),
        ]);
        if (sResp.ok) populateSettingsForm(await sResp.json());
        if (mResp && mResp.ok && (!mapSettingsDirty || !mbtilesLoaded)) {
            renderMbtilesList(await mResp.json());
        }
    } catch (e) {}
}

populateSettingsForm(INITIAL_SETTINGS, { force: true });
document.getElementById('set-color-palette')?.addEventListener('change', updatePalettePreview);

const mapSettingsFormEl = document.getElementById('map-settings-form');
mapSettingsFormEl?.addEventListener('input', () => { mapSettingsDirty = true; });
mapSettingsFormEl?.addEventListener('change', () => { mapSettingsDirty = true; });

const alertSettingsFormEl = document.getElementById('alert-settings-form');
alertSettingsFormEl?.addEventListener('input', () => { alertSettingsDirty = true; });
alertSettingsFormEl?.addEventListener('change', () => { alertSettingsDirty = true; });

function collectMapSettingsPayload() {
    const mapPayload = {
        default_layer: document.getElementById('set-default-layer').value,
        color_palette: document.getElementById('set-color-palette')?.value || 'default',
    };
    if (mbtilesLoaded) {
        const activeMbEl = document.querySelector('.set-active-mbtiles:checked');
        if (activeMbEl) {
            mapPayload.active_mbtiles = activeMbEl.value;
        }
        const mbtilesDescriptions = {};
        document.querySelectorAll('.set-mbtiles-desc').forEach(inp => {
            const fn = inp.dataset.filename;
            if (fn) mbtilesDescriptions[fn] = inp.value.trim();
        });
        mapPayload.mbtiles_descriptions = mbtilesDescriptions;
    }
    return { map: mapPayload };
}

mapSettingsFormEl?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById('settings-save-status');
    statusEl.textContent = 'Saving...';
    const payload = collectMapSettingsPayload();
    try {
        const resp = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (resp.status === 401) {
            adminUnlocked = false;
            clearTimeout(diagTimer);
            syncAdminLockUI();
            return;
        }
        let res = {};
        try { res = await resp.json(); } catch (_) {}
        if (!resp.ok) {
            statusEl.textContent = res.error || `Failed to save (HTTP ${resp.status})`;
            return;
        }
        mapSettingsDirty = false;
        if (res.settings && res.settings.map) {
            populateMapSettingsForm(res.settings);
        }
        statusEl.textContent = 'Saved!';
        setTimeout(() => { if (statusEl.textContent === 'Saved!') statusEl.textContent = ''; }, 3000);
    } catch (err) {
        statusEl.textContent = 'Failed to save';
    }
});

alertSettingsFormEl?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById('alerts-save-status');
    const triggerMode = document.getElementById('set-alerts-trigger-mode')?.value === 'duration' ? 'duration' : 'count';
    const cntEl = document.getElementById('set-alerts-consecutive');
    const durEl = document.getElementById('set-alerts-duration');
    const rawCountStr = (cntEl?.value || '').trim();
    const rawDurStr = (durEl?.value || '').trim();
    const parsedCount = rawCountStr === '' ? 3 : Number(rawCountStr);
    const parsedDur = rawDurStr === '' ? 10 : Number(rawDurStr);
    if (triggerMode === 'count' && (!Number.isInteger(parsedCount) || parsedCount < 1 || parsedCount > 100)) {
        statusEl.textContent = 'Consecutive readings must be 1\u2013100';
        cntEl?.focus();
        return;
    }
    if (triggerMode === 'duration' && (!Number.isInteger(parsedDur) || parsedDur < 1 || parsedDur > 3600)) {
        statusEl.textContent = 'Duration seconds must be 1\u20133600';
        durEl?.focus();
        return;
    }
    const rCntEl = document.getElementById('set-alerts-recovery-count');
    const rSecEl = document.getElementById('set-alerts-recovery-seconds');
    const rawRCntStr = (rCntEl?.value || '').trim();
    const rawRSecStr = (rSecEl?.value || '').trim();
    const parsedRCnt = rawRCntStr === '' ? 3 : Number(rawRCntStr);
    const parsedRSec = rawRSecStr === '' ? 5 : Number(rawRSecStr);
    if (triggerMode === 'count' && (!Number.isInteger(parsedRCnt) || parsedRCnt < 1 || parsedRCnt > 100)) {
        statusEl.textContent = 'Cooldown readings must be 1\u2013100';
        rCntEl?.focus();
        return;
    }
    if (triggerMode === 'duration' && (!Number.isInteger(parsedRSec) || parsedRSec < 1 || parsedRSec > 3600)) {
        statusEl.textContent = 'Cooldown seconds must be 1\u20133600';
        rSecEl?.focus();
        return;
    }
    const mergeEl = document.getElementById('set-alerts-merge-radius');
    const rawMergeStr = (mergeEl?.value || '').trim();
    const parsedMerge = rawMergeStr === '' ? 25 : Number(rawMergeStr);
    if (!Number.isInteger(parsedMerge) || parsedMerge < 0 || parsedMerge > 500) {
        statusEl.textContent = 'Merge radius must be 0\u2013500 m';
        mergeEl?.focus();
        return;
    }
    const merge_radius_m = parsedMerge;
    if (mergeEl && rawMergeStr === '') mergeEl.value = String(merge_radius_m);

    const consecutive_count = (Number.isInteger(parsedCount) && parsedCount >= 1 && parsedCount <= 100) ? parsedCount : 3;
    const duration_seconds = (Number.isInteger(parsedDur) && parsedDur >= 1 && parsedDur <= 3600) ? parsedDur : 10;
    const recovery_count = (Number.isInteger(parsedRCnt) && parsedRCnt >= 1 && parsedRCnt <= 100) ? parsedRCnt : 3;
    const recovery_seconds = (Number.isInteger(parsedRSec) && parsedRSec >= 1 && parsedRSec <= 3600) ? parsedRSec : 5;
    if (cntEl && rawCountStr === '') cntEl.value = String(consecutive_count);
    if (durEl && rawDurStr === '') durEl.value = String(duration_seconds);
    if (rCntEl && rawRCntStr === '') rCntEl.value = String(recovery_count);
    if (rSecEl && rawRSecStr === '') rSecEl.value = String(recovery_seconds);

    const thresholds = {};
    const species_enabled = {};
    document.querySelectorAll('.set-alert-sp-enabled').forEach(cb => {
        const sp = cb.dataset.species;
        if (sp) species_enabled[sp] = Boolean(cb.checked);
    });
    for (const inp of document.querySelectorAll('.set-alert-threshold')) {
        const sp = inp.dataset.species;
        if (!sp) continue;
        const raw = inp.value.trim();
        const isEnabled = Boolean(species_enabled[sp]);
        if (raw === '') {
            if (isEnabled) {
                statusEl.textContent = `Enter a positive limit for ${sp}`;
                inp.focus();
                return;
            }
            thresholds[sp] = null;
        } else {
            const num = Number(raw);
            if (!Number.isFinite(num) || num <= 0) {
                if (isEnabled) {
                    statusEl.textContent = `Limit for ${sp} must be > 0`;
                    inp.focus();
                    return;
                }
                thresholds[sp] = null;
            } else {
                thresholds[sp] = num;
            }
        }
    }
    statusEl.textContent = 'Saving...';
    const payload = {
        alerts: {
            enabled: Boolean(document.getElementById('set-alerts-enabled')?.checked),
            trigger_mode: triggerMode,
            consecutive_count,
            duration_seconds,
            recovery_count,
            recovery_seconds,
            merge_radius_m,
            species_enabled,
            thresholds,
            map_actions: {
                flash_border: Boolean(document.getElementById('set-action-border')?.checked),
                jump_to_peak: Boolean(document.getElementById('set-action-jump')?.checked),
                play_sound: Boolean(document.getElementById('set-action-sound')?.checked),
            },
            dashboard_actions: {
                show_banner: Boolean(document.getElementById('set-dash-action-banner')?.checked),
                highlight_cards: Boolean(document.getElementById('set-dash-action-cards')?.checked),
                flash_border: Boolean(document.getElementById('set-dash-action-border')?.checked),
                play_sound: Boolean(document.getElementById('set-dash-action-sound')?.checked),
            },
        },
    };
    try {
        const resp = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        if (resp.status === 401) {
            adminUnlocked = false;
            clearTimeout(diagTimer);
            syncAdminLockUI();
            return;
        }
        let data = {};
        try { data = await resp.json(); } catch (_) {}
        if (!resp.ok) {
            statusEl.textContent = data.error || `Failed to save (HTTP ${resp.status})`;
            return;
        }
        alertSettingsDirty = false;
        if (data.settings && data.settings.alerts) {
            ACTIVE_ALERTS = data.settings.alerts;
            resetAlertState();
        }
        statusEl.textContent = 'Saved!';
        setTimeout(() => { if (statusEl.textContent === 'Saved!') statusEl.textContent = ''; }, 3000);
    } catch (err) {
        statusEl.textContent = 'Failed to save';
    }
});

['diag-sensor', 'diag-errors-only'].forEach(id => {
    document.getElementById(id)?.addEventListener('change', () => {
        clearTimeout(diagTimer);
        pollDiagnostics();
    });
});

