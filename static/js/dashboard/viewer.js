// --- Unified Campaign Viewer (Stats + Dual-Axis Plot + Synced Map) ---
const MAP_RUNTIME = window.ENVBIKE_BOOT.mapRuntime;
const VIEWER_PALETTES = {
    default: ['#19994E', '#68BB68', '#A7D866', '#D9EF8A', '#FFFEBA', '#FFDF88', '#FDAE61', '#F46D43', '#D82F2A'],
    plasma: ['#0D0887', '#46039F', '#7201A8', '#9C179E', '#BD3786', '#D8576B', '#ED7953', '#FB9F3A', '#F0F921'],
    turbo: ['#30123B', '#4662D7', '#36AAF9', '#1AE4B6', '#72FE5E', '#C8EF34', '#FABA39', '#F66B19', '#7A0403'],
};
const VIEWER_SPECIES_RANGES = {
    NO: [0, 100], NO2: [0, 80], NOx: [0, 150], O3: [0, 120],
    CO: [0, 5], CO2: [380, 600], CH4: [1.8, 3.0],
    PM10: [0, 50], PM4: [0, 40], 'PM2.5': [0, 25], PM1: [0, 20],
};

let tsSpecies = '';
let tsSpecies2 = '';
let tsMinutes = 10;
let tsPoints = [];
let tsPoints2 = [];
let tsUnit = '';
let tsUnit2 = '';
let tsCampaignId = null;
let tsCampaignMeta = null;
let tsIntervalS = null;
let tsHoverIdx = -1;
let tsPlotBounds = null;
let tsZoomStartMs = null;
let tsZoomEndMs = null;
let tsCustomYMax = null;
let tsClipP99 = false;
let tsAutoScaleY = false;
let tsDragStartX = null;
let tsDragCurX = null;
let tsYDragStartY = null;
let tsYDragStartMax = null;
let viewerTrack = [];
let viewerNotes = [];
let viewerStatsList = [];
let viewerMap = null;
let viewerTrackGroup = null;
let viewerNotesGroup = null;
let viewerSyncMarker = null;
let viewerMapNeedsFit = false;
let tsLoadSeq = 0;
let tsSummarySeq = 0;
let tsSuppressTabLoad = false;

const tsCanvas = document.getElementById('ts-canvas');
const tsSpeciesPillsEl = document.getElementById('ts-species-pills');
const tsSpecies2Sel = document.getElementById('ts-species-2');
const tsStatsEl = document.getElementById('ts-stats');
const tsTitleEl = document.getElementById('ts-title');
const tsBackLiveBtn = document.getElementById('ts-back-live-btn');
const tsWinBtnsWrap = document.getElementById('ts-window-btns');
const tsIntervalBadge = document.getElementById('ts-interval-badge');
const tsTooltipEl = document.getElementById('ts-tooltip');
const tsZoomResetBtn = document.getElementById('ts-zoom-reset-btn');
const tsAutoScaleYBtn = document.getElementById('ts-autoscale-y-btn');
const tsClipP99Btn = document.getElementById('ts-clip-p99-btn');
const viewerCampaignSel = document.getElementById('viewer-campaign-select');
const viewerOverviewPills = document.getElementById('viewer-overview-pills');
const viewerStatsWrap = document.getElementById('viewer-stats-wrap');
const viewerStatsTbody = document.getElementById('viewer-stats-tbody');
const viewerMapCard = document.getElementById('viewer-map-card');
const viewerMapLegend = document.getElementById('viewer-map-legend');

let tsAvailableSpecies = [];

function renderCompareSelect() {
    if (!tsSpecies2Sel) return;
    const other = tsAvailableSpecies.filter(sp => sp !== tsSpecies);
    const opts = ['<option value="">Compare: None</option>']
        .concat(other.map(sp => `<option value="${escapeHtml(sp)}">Compare: ${escapeHtml(sp)}</option>`));
    tsSpecies2Sel.innerHTML = opts.join('');
    if (tsSpecies2 && !other.includes(tsSpecies2)) tsSpecies2 = '';
    tsSpecies2Sel.value = tsSpecies2;
}

function renderSpeciesPills() {
    if (!tsSpeciesPillsEl) return;
    tsSpeciesPillsEl.innerHTML = tsAvailableSpecies.map(sp => {
        const active = sp === tsSpecies ? ' active' : '';
        return `<button type="button" class="viewer-species-btn${active}" data-sp="${escapeHtml(sp)}">${escapeHtml(sp)}</button>`;
    }).join('');
    tsSpeciesPillsEl.querySelectorAll('.viewer-species-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const sp = btn.dataset.sp;
            if (sp && sp !== tsSpecies) {
                tsSpecies = sp;
                tsCustomYMax = null;
                renderSpeciesPills();
                renderCompareSelect();
                renderViewerStatsTable();
                loadTimeseries();
            }
        });
    });
}

function initTimeseriesControls(speciesOverride = null) {
    const list = [];
    if (Array.isArray(speciesOverride)) {
        for (const sp of speciesOverride) {
            if (sp && !list.includes(sp)) list.push(sp);
        }
    } else {
        for (const inst of INSTRUMENTS) {
            for (const sp of inst.species) {
                if (!list.includes(sp)) list.push(sp);
            }
        }
    }
    tsAvailableSpecies = list;
    if (!list.length) {
        tsSpecies = '';
    } else if (!tsSpecies || !list.includes(tsSpecies)) {
        tsSpecies = list[0];
    }
    renderSpeciesPills();
    renderCompareSelect();
}

function formatDurationHms(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}h ${m}m ${r}s`;
    if (m > 0) return `${m}m ${r}s`;
    return `${r}s`;
}

function resetTimeseriesZoom() {
    tsZoomStartMs = null;
    tsZoomEndMs = null;
    tsCustomYMax = null;
    if (tsZoomResetBtn) tsZoomResetBtn.style.display = 'none';
}

function syncTimeseriesHeader() {
    if (viewerCampaignSel) {
        viewerCampaignSel.value = tsCampaignId ? String(tsCampaignId) : '';
    }
    if (tsCampaignId && tsCampaignMeta) {
        const loc = tsCampaignMeta.location_label ? ` (${tsCampaignMeta.location_label})` : '';
        if (tsTitleEl) tsTitleEl.textContent = `${tsCampaignMeta.name}${loc}`;
        if (tsBackLiveBtn) tsBackLiveBtn.style.display = '';
        if (tsWinBtnsWrap) tsWinBtnsWrap.style.display = 'none';
    } else {
        if (tsTitleEl) tsTitleEl.textContent = 'Live Rolling Time-Series';
        if (tsBackLiveBtn) tsBackLiveBtn.style.display = 'none';
        if (tsWinBtnsWrap) tsWinBtnsWrap.style.display = 'inline-flex';
        if (viewerOverviewPills) viewerOverviewPills.style.display = 'none';
        if (viewerStatsWrap) viewerStatsWrap.style.display = 'none';
        if (viewerMapCard) viewerMapCard.style.display = 'none';
    }
    if (tsIntervalBadge) {
        if (typeof tsIntervalS === 'number' && Number.isFinite(tsIntervalS)) {
            tsIntervalBadge.textContent = `Interval: ${tsIntervalS}s`;
            tsIntervalBadge.style.display = '';
        } else {
            tsIntervalBadge.style.display = 'none';
        }
    }
    if (tsZoomResetBtn) {
        const isZoomed = (tsZoomStartMs !== null && tsZoomEndMs !== null) || tsCustomYMax !== null;
        tsZoomResetBtn.style.display = isZoomed ? '' : 'none';
    }
    if (tsAutoScaleYBtn) {
        tsAutoScaleYBtn.classList.toggle('btn-primary', tsAutoScaleY);
        tsAutoScaleYBtn.classList.toggle('btn-ghost', !tsAutoScaleY);
    }
    if (tsClipP99Btn) {
        tsClipP99Btn.classList.toggle('btn-primary', tsClipP99);
        tsClipP99Btn.classList.toggle('btn-ghost', !tsClipP99);
    }
}

function renderViewerStatsTable() {
    if (!viewerStatsTbody || !viewerStatsWrap) return;
    if (!tsCampaignId || !viewerStatsList.length) {
        viewerStatsWrap.style.display = 'none';
        return;
    }
    viewerStatsWrap.style.display = '';
    viewerStatsTbody.innerHTML = viewerStatsList.map(st => {
        const isActive = st.type === tsSpecies;
        const u = st.unit ? ` <span class="subtitle" style="font-size:11px;">${escapeHtml(st.unit)}</span>` : '';
        const excBadge = st.exceedances > 0
            ? `<span class="badge" style="background:rgba(220,38,38,0.14);color:#dc2626;">${st.exceedances}</span>`
            : `<span class="subtitle">0</span>`;
        return `
            <tr class="viewer-stat-row" data-species="${escapeHtml(st.type)}" style="cursor:pointer;${isActive ? 'background:rgba(2,132,199,0.10);font-weight:600;' : ''}">
                <td><strong>${escapeHtml(st.type)}</strong>${u}</td>
                <td>${formatVal(st.min)}</td>
                <td>${formatVal(st.mean)}</td>
                <td>${formatVal(st.p95)}</td>
                <td>${formatVal(st.max)}</td>
                <td>${excBadge}</td>
                <td class="subtitle">${st.count}</td>
            </tr>`;
    }).join('');
    viewerStatsTbody.querySelectorAll('.viewer-stat-row').forEach(row => {
        row.addEventListener('click', () => {
            const sp = row.dataset.species;
            if (sp && sp !== tsSpecies) {
                tsSpecies = sp;
                tsCustomYMax = null;
                renderSpeciesPills();
                renderCompareSelect();
                renderViewerStatsTable();
                loadTimeseries();
            }
        });
    });
}

function buildViewerVectorStyle(tileUrl, minz, maxz, grayscale) {
    return {
        version: 8,
        sources: {
            openmaptiles: {
                type: 'vector',
                tiles: [tileUrl],
                minzoom: minz,
                maxzoom: maxz,
            },
        },
        layers: [
            { id: 'bg', type: 'background', paint: { 'background-color': grayscale ? '#eef0f2' : '#f4f2ec' } },
            { id: 'landuse', type: 'fill', source: 'openmaptiles', 'source-layer': 'landuse', paint: { 'fill-color': grayscale ? '#e4e7ea' : '#e6ecd8', 'fill-opacity': 0.7 } },
            { id: 'park', type: 'fill', source: 'openmaptiles', 'source-layer': 'park', paint: { 'fill-color': grayscale ? '#dfe3e6' : '#cfe6bf', 'fill-opacity': 0.7 } },
            { id: 'water', type: 'fill', source: 'openmaptiles', 'source-layer': 'water', paint: { 'fill-color': grayscale ? '#cfd5db' : '#aad3df' } },
            { id: 'building', type: 'fill', source: 'openmaptiles', 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': grayscale ? '#d6dade' : '#ded8cf', 'fill-opacity': 0.7 } },
            { id: 'roads-minor', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', filter: ['!in', 'class', 'motorway', 'trunk', 'primary', 'secondary', 'rail'], paint: { 'line-color': '#ffffff', 'line-width': 1.4 } },
            { id: 'roads-major', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', filter: ['in', 'class', 'motorway', 'trunk', 'primary', 'secondary'], paint: { 'line-color': grayscale ? '#c2c8ce' : '#f7cf86', 'line-width': 2.5 } },
            { id: 'rail', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', filter: ['==', 'class', 'rail'], paint: { 'line-color': '#9ca3af', 'line-width': 1, 'line-dasharray': [3, 3] } },
        ],
    };
}

function ensureViewerMap() {
    if (viewerMap || typeof L === 'undefined') return;
    const mapEl = document.getElementById('viewer-map');
    if (!mapEl) return;
    const canvasRenderer = L.canvas({ padding: 0.5 });
    viewerMap = L.map(mapEl, { preferCanvas: true, renderer: canvasRenderer, zoomControl: true }).setView([48.150694, 11.569111], 13);

    const tileLayers = {
        OSM: L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }),
    };
    if (MAP_RUNTIME?.has_local_png) {
        tileLayers.Local = L.tileLayer('/static/tiles/osm/{z}/{x}/{y}.png', { maxZoom: 19 });
    }
    if (MAP_RUNTIME?.has_local_gray_png) {
        tileLayers.LocalG = L.tileLayer('/static/tiles/osm_grayscale/{z}/{x}/{y}.png', { maxZoom: 19 });
    }
    const mb = MAP_RUNTIME?.active_mbtiles_info;
    if (mb && mb.filename) {
        const fmt = String(mb.format || 'pbf').toLowerCase();
        if ((fmt === 'pbf' || fmt === 'mvt') && typeof L.maplibreGL === 'function') {
            try {
                const tileUrl = `${window.location.origin}/tiles/mbtiles/${encodeURIComponent(mb.filename)}/{z}/{x}/{y}.pbf`;
                tileLayers.MBTiles = L.maplibreGL({ style: buildViewerVectorStyle(tileUrl, mb.minzoom ?? 0, mb.maxzoom ?? 14, false), interactive: false });
                tileLayers.MBTilesG = L.maplibreGL({ style: buildViewerVectorStyle(tileUrl, mb.minzoom ?? 0, mb.maxzoom ?? 14, true), interactive: false });
            } catch (err) {
                console.error('Failed to initialize viewer MBTiles vector layers:', err);
            }
        } else if (fmt !== 'pbf' && fmt !== 'mvt') {
            const tileUrl = `/tiles/mbtiles/${encodeURIComponent(mb.filename)}/{z}/{x}/{y}.${fmt}`;
            const rasterOpts = { minZoom: mb.minzoom ?? 0, maxZoom: 19, maxNativeZoom: mb.maxzoom ?? 18 };
            tileLayers.MBTiles = L.tileLayer(tileUrl, rasterOpts);
            tileLayers.MBTilesG = L.tileLayer(tileUrl, { ...rasterOpts, className: 'mbtiles-grayscale' });
        }
    }
    const defKey = (MAP_RUNTIME?.default_layer && tileLayers[MAP_RUNTIME.default_layer])
        ? MAP_RUNTIME.default_layer
        : (tileLayers.MBTiles ? 'MBTiles' : (tileLayers.Local ? 'Local' : 'OSM'));
    try {
        tileLayers[defKey].addTo(viewerMap);
    } catch (err) {
        console.error(`Failed to add viewer default layer "${defKey}", falling back:`, err);
        const fallbackKey = tileLayers.Local ? 'Local' : 'OSM';
        if (defKey !== fallbackKey) {
            try { viewerMap.removeLayer(tileLayers[defKey]); } catch (_) {}
            delete tileLayers[defKey];
            tileLayers[fallbackKey].addTo(viewerMap);
        }
    }
    L.control.layers(tileLayers).addTo(viewerMap);

    viewerTrackGroup = L.layerGroup().addTo(viewerMap);
    viewerNotesGroup = L.layerGroup().addTo(viewerMap);
    viewerSyncMarker = L.circleMarker([0, 0], {
        radius: 8,
        color: '#ffffff',
        weight: 2.5,
        fillColor: '#0284c7',
        fillOpacity: 0.95,
        interactive: false,
    });

    // Map -> Plot hover sync
    viewerMap.on('mousemove', (ev) => {
        if (!viewerTrack.length || !tsPoints.length) return;
        const mousePt = viewerMap.latLngToContainerPoint(ev.latlng);
        let bestTrack = null, bestDist2 = 28 * 28;
        for (let i = 0; i < viewerTrack.length; i++) {
            const tp = viewerTrack[i];
            const pt = viewerMap.latLngToContainerPoint([tp.lat, tp.lon]);
            const dx = pt.x - mousePt.x, dy = pt.y - mousePt.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < bestDist2) { bestDist2 = d2; bestTrack = tp; }
        }
        if (!bestTrack) {
            if (tsHoverIdx !== -1) {
                tsHoverIdx = -1;
                if (tsTooltipEl) tsTooltipEl.style.display = 'none';
                if (viewerSyncMarker && viewerMap.hasLayer(viewerSyncMarker)) viewerMap.removeLayer(viewerSyncMarker);
                drawTimeseries();
            }
            return;
        }
        viewerSyncMarker.setLatLng([bestTrack.lat, bestTrack.lon]);
        if (!viewerMap.hasLayer(viewerSyncMarker)) viewerSyncMarker.addTo(viewerMap);
        const nearestIdx = findNearestPointIdx(tsPoints, bestTrack.t);
        if (nearestIdx >= 0) {
            tsHoverIdx = nearestIdx;
            drawTimeseries();
            showTimeseriesTooltipForIdx(nearestIdx, null);
        }
    });

    viewerMap.on('mouseout', () => {
        tsHoverIdx = -1;
        if (tsTooltipEl) tsTooltipEl.style.display = 'none';
        if (viewerSyncMarker && viewerMap.hasLayer(viewerSyncMarker)) viewerMap.removeLayer(viewerSyncMarker);
        drawTimeseries();
    });
}

function findNearestPointIdx(pts, targetMs) {
    if (!pts || !pts.length) return -1;
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].t < targetMs) lo = mid + 1;
        else hi = mid;
    }
    if (lo > 0 && Math.abs(pts[lo - 1].t - targetMs) < Math.abs(pts[lo].t - targetMs)) {
        return lo - 1;
    }
    return lo;
}

function colorForConcentration(val, minV, maxV) {
    const palKey = (ACTIVE_COLOR_PALETTE && VIEWER_PALETTES[ACTIVE_COLOR_PALETTE])
        ? ACTIVE_COLOR_PALETTE : 'default';
    const colors = VIEWER_PALETTES[palKey];
    const frac = Math.min(1, Math.max(0, (val - minV) / Math.max(1e-9, maxV - minV)));
    const idx = Math.min(colors.length - 1, Math.floor(frac * colors.length));
    return colors[idx];
}

function syncMapCursorToTime(targetMs) {
    if (!viewerMap || !viewerTrack.length) return;
    const idx = findNearestPointIdx(viewerTrack, targetMs);
    if (idx < 0 || Math.abs(viewerTrack[idx].t - targetMs) > 60000) {
        if (viewerSyncMarker && viewerMap.hasLayer(viewerSyncMarker)) viewerMap.removeLayer(viewerSyncMarker);
        return;
    }
    const tp = viewerTrack[idx];
    viewerSyncMarker.setLatLng([tp.lat, tp.lon]);
    if (!viewerMap.hasLayer(viewerSyncMarker)) viewerSyncMarker.addTo(viewerMap);
}

function renderViewerNotes(isStatic, hasFixedCoords) {
    if (!viewerNotesGroup || !viewerNotes.length) return;
    viewerNotes.forEach(n => {
        const lat = Number.isFinite(n.lat) ? n.lat : (isStatic && hasFixedCoords ? tsCampaignMeta.fixed_lat : null);
        const lon = Number.isFinite(n.lon) ? n.lon : (isStatic && hasFixedCoords ? tsCampaignMeta.fixed_lon : null);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const pinIcon = L.divIcon({
            className: 'viewer-note-pin',
            html: `<svg width="24" height="32" viewBox="0 0 24 32" xmlns="http://www.w3.org/2000/svg"><path d="M12 1C6.5 1 2 5.5 2 11c0 7.5 10 19 10 19s10-11.5 10-19C22 5.5 17.5 1 12 1z" fill="#f59e0b" stroke="#ffffff" stroke-width="2"/><circle cx="12" cy="11" r="4" fill="#ffffff"/></svg>`,
            iconSize: [24, 32],
            iconAnchor: [12, 32],
            popupAnchor: [0, -30],
        });
        const tStr = new Date(n.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
        L.marker([lat, lon], { icon: pinIcon })
            .bindPopup(`<strong>${escapeHtml(n.label || 'Tag')}</strong><br><small>${tStr}</small>${n.note ? '<br>' + escapeHtml(n.note) : ''}`)
            .addTo(viewerNotesGroup);
    });
}

function renderViewerMap() {
    if (!viewerMapCard) return;
    if (!tsCampaignId || !tsCampaignMeta) {
        viewerMapCard.style.display = 'none';
        return;
    }
    const isStatic = tsCampaignMeta.mode === 'static';
    const hasFixedCoords = typeof tsCampaignMeta.fixed_lat === 'number' && typeof tsCampaignMeta.fixed_lon === 'number';
    if ((isStatic && !hasFixedCoords) || (!isStatic && !viewerTrack.length)) {
        viewerMapCard.style.display = 'none';
        return;
    }

    viewerMapCard.style.display = '';
    ensureViewerMap();
    if (!viewerMap) return;
    viewerMap.invalidateSize(false);

    viewerTrackGroup.clearLayers();
    viewerNotesGroup.clearLayers();
    if (viewerSyncMarker && viewerMap.hasLayer(viewerSyncMarker)) viewerMap.removeLayer(viewerSyncMarker);

    if (isStatic && hasFixedCoords) {
        const ll = [tsCampaignMeta.fixed_lat, tsCampaignMeta.fixed_lon];
        L.circleMarker(ll, { radius: 9, color: '#ffffff', weight: 2, fillColor: '#7c3aed', fillOpacity: 0.9 })
            .bindPopup(`<strong>${escapeHtml(tsCampaignMeta.name)}</strong><br>${escapeHtml(tsCampaignMeta.location_label || 'Fixed Location')}`)
            .addTo(viewerTrackGroup);
        renderViewerNotes(true, true);
        if (viewerMapNeedsFit) {
            viewerMap.setView(ll, 15);
            viewerMapNeedsFit = false;
        }
        if (viewerMapLegend) viewerMapLegend.innerHTML = `<span class="badge" style="background:rgba(139,92,246,0.15);color:#7c3aed;">Static Station</span>`;
        return;
    }

    // Compute color range for selected species
    let range = VIEWER_SPECIES_RANGES[tsSpecies];
    let cMin, cMax;
    if (range) {
        [cMin, cMax] = range;
    } else if (tsPoints.length) {
        cMin = Math.min(...tsPoints.map(p => p.v));
        cMax = Math.max(...tsPoints.map(p => p.v));
        if (cMin === cMax) cMax = cMin + 1;
    } else {
        cMin = 0; cMax = 100;
    }

    // Draw dark casing polyline for readability
    const latlngs = viewerTrack.map(p => [p.lat, p.lon]);
    L.polyline(latlngs, { color: '#0f172a', weight: 7, opacity: 0.45, interactive: false }).addTo(viewerTrackGroup);

    // Draw concentration-colored segments
    for (let i = 1; i < viewerTrack.length; i++) {
        const p0 = viewerTrack[i - 1], p1 = viewerTrack[i];
        let segColor = '#64748b';
        if (tsPoints.length) {
            const gIdx = findNearestPointIdx(tsPoints, p1.t);
            if (gIdx >= 0 && Math.abs(tsPoints[gIdx].t - p1.t) <= 30000) {
                segColor = colorForConcentration(tsPoints[gIdx].v, cMin, cMax);
            }
        }
        L.polyline([[p0.lat, p0.lon], [p1.lat, p1.lon]], {
            color: segColor,
            weight: 4.5,
            opacity: 0.95,
            interactive: false,
        }).addTo(viewerTrackGroup);
    }

    // Field Note teardrop pins
    renderViewerNotes(false, false);

    if (viewerMapNeedsFit && latlngs.length) {
        viewerMap.fitBounds(L.latLngBounds(latlngs), { padding: [24, 24] });
        viewerMapNeedsFit = false;
    }

    if (viewerMapLegend) {
        const palKey = (ACTIVE_COLOR_PALETTE && PALETTE_GRADIENTS[ACTIVE_COLOR_PALETTE])
            ? ACTIVE_COLOR_PALETTE : 'default';
        const u = tsUnit ? ` ${tsUnit}` : '';
        viewerMapLegend.innerHTML = `
            <span><strong>${escapeHtml(tsSpecies)}</strong></span>
            <span>${cMin}</span>
            <span style="display:inline-block;width:96px;height:10px;border-radius:4px;background:${PALETTE_GRADIENTS[palKey]};border:1px solid rgba(0,0,0,0.15);"></span>
            <span>${cMax}${escapeHtml(u)}</span>`;
    }
}

function resetViewerToLive() {
    tsCampaignId = null;
    tsCampaignMeta = null;
    viewerTrack = [];
    viewerNotes = [];
    viewerStatsList = [];
    tsHoverIdx = -1;
    resetTimeseriesZoom();
    initTimeseriesControls(null);
    syncTimeseriesHeader();
    loadTimeseries();
}

async function loadCampaignSummary(campaignId, options = {}) {
    const { preserveView = false } = options;
    const seq = ++tsSummarySeq;
    if (!campaignId) {
        viewerTrack = [];
        viewerNotes = [];
        viewerStatsList = [];
        if (viewerOverviewPills) viewerOverviewPills.style.display = 'none';
        if (viewerStatsWrap) viewerStatsWrap.style.display = 'none';
        if (viewerMapCard) viewerMapCard.style.display = 'none';
        return;
    }
    try {
        const resp = await fetch(`/api/campaign/${encodeURIComponent(campaignId)}/summary`);
        if (seq !== tsSummarySeq) return;
        if (resp.status === 404) {
            resetViewerToLive();
            return;
        }
        if (!resp.ok) return;
        const data = await resp.json();
        if (seq !== tsSummarySeq) return;
        tsCampaignMeta = data.campaign || tsCampaignMeta;
        viewerStatsList = data.species_stats || [];
        viewerTrack = (data.track || []).map(p => ({
            t: Date.parse(p.t) || 0,
            lat: p.lat,
            lon: p.lon,
        })).filter(p => p.t > 0);
        viewerNotes = (data.notes || []).map(n => ({
            t: Date.parse(n.datetime) || 0,
            label: n.label || '',
            note: n.note || '',
            lat: n.latitude,
            lon: n.longitude,
        })).filter(n => n.t > 0);

        // Show only species present in this campaign (fall back to live instruments if a live campaign has no data yet)
        const recSpecies = viewerStatsList.map(s => s.type);
        if (recSpecies.length) {
            initTimeseriesControls(recSpecies);
        } else if (tsCampaignMeta?.is_live) {
            initTimeseriesControls(null);
        } else {
            initTimeseriesControls([]);
        }

        // Render overview metric chips
        if (viewerOverviewPills && tsCampaignMeta) {
            const chips = [];
            const makeChip = (label, val, accentStyle = '') =>
                `<div class="viewer-metric-chip" style="${accentStyle}"><span class="vm-label">${label}</span><span class="vm-val">${val}</span></div>`;
            chips.push(makeChip('Duration', formatDurationHms(tsCampaignMeta.duration_s)));
            if (tsCampaignMeta.mode === 'static') {
                chips.push(makeChip('Mode', 'Static', 'border-color:rgba(139,92,246,0.35);background:rgba(139,92,246,0.06);'));
                if (tsCampaignMeta.location_label) {
                    chips.push(makeChip('Location', escapeHtml(tsCampaignMeta.location_label)));
                }
            } else {
                chips.push(makeChip('Distance', `${data.distance_km ?? 0} km`));
                chips.push(makeChip('Avg Speed', `${data.avg_speed_kmh ?? 0} km/h`));
            }
            if (viewerNotes.length) {
                chips.push(makeChip('Field Tags', String(viewerNotes.length), 'border-color:rgba(245,158,11,0.4);background:rgba(245,158,11,0.08);'));
            }
            viewerOverviewPills.innerHTML = chips.join('');
            viewerOverviewPills.style.display = 'flex';
        }

        renderViewerStatsTable();
        syncTimeseriesHeader();
        if (!preserveView) {
            viewerMapNeedsFit = true;
        }
        await loadTimeseries();
    } catch (e) {}
}

window.openCampaignChart = function(campaignId, campaignName) {
    tsCampaignId = campaignId;
    tsCampaignMeta = { id: campaignId, name: campaignName || `Campaign #${campaignId}` };
    tsHoverIdx = -1;
    resetTimeseriesZoom();
    syncTimeseriesHeader();
    tsSuppressTabLoad = true;
    document.querySelector('.tab-btn[data-tab="plot"]')?.click();
    tsSuppressTabLoad = false;
    loadCampaignSummary(campaignId);
};

viewerCampaignSel?.addEventListener('change', () => {
    const val = viewerCampaignSel.value;
    tsHoverIdx = -1;
    resetTimeseriesZoom();
    if (!val) {
        resetViewerToLive();
    } else {
        tsCampaignId = parseInt(val, 10);
        loadCampaignSummary(tsCampaignId);
    }
});

tsBackLiveBtn?.addEventListener('click', resetViewerToLive);

function zoomTimeseriesBy(factor, anchorFrac = 0.5) {
    if (!tsPlotBounds) return;
    const curStart = tsZoomStartMs !== null ? tsZoomStartMs : tsPlotBounds.fullStartMs;
    const curEnd = tsZoomEndMs !== null ? tsZoomEndMs : tsPlotBounds.fullEndMs;
    const curSpan = Math.max(2000, curEnd - curStart);
    const fullSpan = Math.max(2000, tsPlotBounds.fullEndMs - tsPlotBounds.fullStartMs);
    const newSpan = Math.min(fullSpan, Math.max(5000, curSpan * factor));
    if (newSpan >= fullSpan * 0.99) {
        resetTimeseriesZoom();
    } else {
        const anchorT = curStart + anchorFrac * curSpan;
        let ns = anchorT - anchorFrac * newSpan;
        let ne = ns + newSpan;
        if (ns < tsPlotBounds.fullStartMs) { ns = tsPlotBounds.fullStartMs; ne = ns + newSpan; }
        if (ne > tsPlotBounds.fullEndMs) { ne = tsPlotBounds.fullEndMs; ns = ne - newSpan; }
        tsZoomStartMs = ns;
        tsZoomEndMs = ne;
    }
    syncTimeseriesHeader();
    drawTimeseries();
}

tsZoomResetBtn?.addEventListener('click', () => {
    resetTimeseriesZoom();
    drawTimeseries();
});

tsAutoScaleYBtn?.addEventListener('click', () => {
    tsAutoScaleY = !tsAutoScaleY;
    tsCustomYMax = null;
    syncTimeseriesHeader();
    drawTimeseries();
});

tsClipP99Btn?.addEventListener('click', () => {
    tsClipP99 = !tsClipP99;
    if (tsClipP99) tsCustomYMax = null;
    syncTimeseriesHeader();
    drawTimeseries();
});

function showTimeseriesTooltipForIdx(idx, mouseX) {
    if (!tsTooltipEl || idx < 0 || idx >= tsPoints.length) return;
    const hp = tsPoints[idx];
    const tStr = new Date(hp.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    const u = tsUnit ? ` ${tsUnit}` : '';
    let lines = [`<strong>${tStr}</strong>`, `${escapeHtml(tsSpecies)}: ${formatVal(hp.v)}${escapeHtml(u)}`];
    if (tsSpecies2 && tsPoints2.length) {
        const idx2 = findNearestPointIdx(tsPoints2, hp.t);
        if (idx2 >= 0 && Math.abs(tsPoints2[idx2].t - hp.t) <= 30000) {
            const u2 = tsUnit2 ? ` ${tsUnit2}` : '';
            lines.push(`<span style="color:#c4b5fd;">${escapeHtml(tsSpecies2)}: ${formatVal(tsPoints2[idx2].v)}${escapeHtml(u2)}</span>`);
        }
    }
    tsTooltipEl.innerHTML = lines.join('<br>');
    tsTooltipEl.style.display = 'block';
    const rect = tsCanvas.getBoundingClientRect();
    const px = (typeof mouseX === 'number')
        ? mouseX
        : (tsPlotBounds ? tsPlotBounds.padL + ((hp.t - tsPlotBounds.startMs) / Math.max(1, tsPlotBounds.endMs - tsPlotBounds.startMs)) * tsPlotBounds.plotW : 20);
    const leftPx = Math.min(Math.max(8, px + 12), Math.max(8, rect.width - tsTooltipEl.offsetWidth - 8));
    tsTooltipEl.style.left = `${leftPx}px`;
    tsTooltipEl.style.top = '8px';
}

function drawTimeseries() {
    if (!tsCanvas || activeTab !== 'plot') return;
    const rect = tsCanvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(300, Math.round(rect.width || 800));
    const h = 420;
    if (tsCanvas.width !== w * dpr || tsCanvas.height !== h * dpr) {
        tsCanvas.width = w * dpr;
        tsCanvas.height = h * dpr;
    }
    const ctx = tsCanvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    let fullStartMs, fullEndMs;
    if (tsCampaignId) {
        if (tsPoints.length) {
            fullStartMs = tsPoints[0].t;
            fullEndMs = tsPoints[tsPoints.length - 1].t;
            if (fullEndMs <= fullStartMs) fullEndMs = fullStartMs + 60000;
        } else {
            fullStartMs = Date.now() - 60000;
            fullEndMs = Date.now();
        }
    } else {
        fullEndMs = Date.now();
        fullStartMs = fullEndMs - tsMinutes * 60 * 1000;
        tsPoints = tsPoints.filter(p => p.t >= fullStartMs);
        tsPoints2 = tsPoints2.filter(p => p.t >= fullStartMs);
    }

    const startMs = (tsZoomStartMs !== null && tsZoomEndMs !== null) ? tsZoomStartMs : fullStartMs;
    const endMs = (tsZoomStartMs !== null && tsZoomEndMs !== null) ? tsZoomEndMs : fullEndMs;

    const visiblePts = tsPoints.filter(p => p.t >= startMs && p.t <= endMs);
    const vis2 = (tsSpecies2 && tsPoints2.length) ? tsPoints2.filter(p => p.t >= startMs && p.t <= endMs) : [];
    const dualActive = vis2.length > 0;

    if (!visiblePts.length) {
        const padL = 58, padR = 16, padT = 22, padB = 30;
        tsPlotBounds = { padL, padR, padT, padB, plotW: w - padL - padR, plotH: h - padT - padB, startMs, endMs, fullStartMs, fullEndMs, w, h };
        ctx.fillStyle = '#64748b';
        ctx.font = '13px system-ui, sans-serif';
        ctx.textAlign = 'center';
        const emptyMsg = tsCampaignId
            ? `No ${tsSpecies || ''} data in this range`
            : `No ${tsSpecies || ''} data in last ${tsMinutes} min`;
        ctx.fillText(emptyMsg, w / 2, h / 2);
        if (tsStatsEl) tsStatsEl.textContent = 'No data';
        return;
    }

    let minV = Infinity, maxV = -Infinity, sumV = 0;
    for (const p of visiblePts) {
        if (p.v < minV) minV = p.v;
        if (p.v > maxV) maxV = p.v;
        sumV += p.v;
    }
    const rawMin = minV, rawMax = maxV, rawMean = sumV / visiblePts.length;

    let min2Raw = Infinity, max2Raw = -Infinity;
    let useSharedScale = false;
    if (dualActive) {
        for (const p of vis2) {
            if (p.v < min2Raw) min2Raw = p.v;
            if (p.v > max2Raw) max2Raw = p.v;
        }
        const sameUnit = Boolean(tsUnit && tsUnit2 && tsUnit.trim().toLowerCase() === tsUnit2.trim().toLowerCase());
        if (sameUnit) {
            const combMin = Math.min(rawMin, min2Raw);
            const combMax = Math.max(rawMax, max2Raw);
            const combSpan = Math.max(combMax - combMin, 1e-6);
            const span1 = Math.max(rawMax - rawMin, 1e-6);
            const span2 = Math.max(max2Raw - min2Raw, 1e-6);
            if (Math.min(span1, span2) / combSpan >= 0.12) {
                useSharedScale = true;
            }
        }
    }

    const padL = 58, padR = (dualActive && !useSharedScale) ? 58 : 16, padT = 22, padB = 30;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    tsPlotBounds = { padL, padR, padT, padB, plotW, plotH, startMs, endMs, fullStartMs, fullEndMs, w, h };

    const autoFitY = tsAutoScaleY || dualActive;
    if (useSharedScale) {
        minV = Math.min(minV, min2Raw);
        maxV = Math.max(maxV, max2Raw);
    }

    // Include 0 only in single-species mode when Auto Y is off
    if (!autoFitY) {
        minV = Math.min(minV, 0);
        maxV = Math.max(maxV, 0);
    }

    const alertOn = Boolean(ACTIVE_ALERTS?.enabled) && ACTIVE_ALERTS?.species_enabled?.[tsSpecies] !== false;
    const limit = alertOn ? ACTIVE_ALERTS?.thresholds?.[tsSpecies] : null;

    if (tsCustomYMax !== null && Number.isFinite(tsCustomYMax)) {
        if (!autoFitY) minV = Math.min(minV, 0);
        maxV = tsCustomYMax;
        if (maxV <= minV) maxV = minV + 0.1;
    } else {
        if (tsClipP99 && visiblePts.length >= 5) {
            const srcVals = useSharedScale
                ? visiblePts.map(p => p.v).concat(vis2.map(p => p.v))
                : visiblePts.map(p => p.v);
            srcVals.sort((a, b) => a - b);
            const p99 = srcVals[Math.min(srcVals.length - 1, Math.floor(srcVals.length * 0.99))];
            maxV = autoFitY ? Math.max(p99, minV) : Math.max(p99, 0);
        }
        if (!autoFitY && typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
            minV = Math.min(minV, limit);
            if (!tsClipP99) maxV = Math.max(maxV, limit);
        }
        if (minV === maxV) {
            const pad = Math.max(Math.abs(minV) * 0.05, 0.1);
            minV -= pad;
            maxV += pad;
        } else {
            const pad = (maxV - minV) * 0.08;
            minV -= pad;
            maxV += pad;
        }
    }
    tsPlotBounds.yMaxUsed = maxV;

    const spanMs = Math.max(1, endMs - startMs);
    const xOf = (t) => padL + ((t - startMs) / spanMs) * plotW;
    const yOf = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;
    const ySpan = Math.abs(maxV - minV);
    const fmtY = (val) => ySpan < 0.5 ? val.toFixed(3) : (ySpan < 5 ? val.toFixed(2) : (Math.abs(val) >= 100 ? val.toFixed(0) : val.toFixed(1)));

    // Grid lines & Left Y labels
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
    ctx.lineWidth = 1;
    ctx.fillStyle = useSharedScale ? '#334155' : '#0284c7';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'right';
    for (let i = 0; i <= 4; i++) {
        const frac = i / 4;
        const y = padT + frac * plotH;
        const val = maxV - frac * (maxV - minV);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(w - padR, y);
        ctx.stroke();
        ctx.fillText(fmtY(val), padL - 8, y + 4);
    }

    // Clearly visible Zero Line (single-species mode only)
    const zeroY = yOf(0);
    if (!dualActive && zeroY >= padT - 1 && zeroY <= padT + plotH + 1) {
        ctx.save();
        ctx.strokeStyle = 'rgba(71, 85, 105, 0.85)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(padL, zeroY);
        ctx.lineTo(w - padR, zeroY);
        ctx.stroke();
        ctx.fillStyle = '#334155';
        ctx.font = 'bold 11px system-ui, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText('0', padL - 8, zeroY + 4);
        ctx.restore();
    }

    // Time labels (start, mid, end)
    const showSecs = spanMs <= 120000;
    const fmtT = (ms) => new Date(ms).toLocaleTimeString([], showSecs
        ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
        : { hour: '2-digit', minute: '2-digit', hour12: false });
    ctx.fillStyle = '#64748b';
    ctx.font = '11px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(fmtT(startMs), padL, h - 8);
    ctx.textAlign = 'center';
    ctx.fillText(fmtT(startMs + spanMs / 2), padL + plotW / 2, h - 8);
    ctx.textAlign = 'right';
    ctx.fillText(fmtT(endMs), w - padR, h - 8);

    // Field Note vertical event lines
    if (tsCampaignId && viewerNotes.length) {
        viewerNotes.forEach(n => {
            if (n.t < startMs || n.t > endMs) return;
            const nx = xOf(n.t);
            ctx.save();
            ctx.setLineDash([4, 3]);
            ctx.strokeStyle = 'rgba(217, 119, 6, 0.8)';
            ctx.lineWidth = 1.3;
            ctx.beginPath();
            ctx.moveTo(nx, padT);
            ctx.lineTo(nx, padT + plotH);
            ctx.stroke();
            ctx.setLineDash([]);
            const tagTxt = n.label || 'Tag';
            ctx.font = 'bold 10px system-ui, sans-serif';
            const tw = ctx.measureText(tagTxt).width + 8;
            const bx = Math.min(Math.max(padL, nx - tw / 2), w - padR - tw);
            ctx.fillStyle = '#f59e0b';
            ctx.fillRect(bx, 3, tw, 15);
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.fillText(tagTxt, bx + tw / 2, 14);
            ctx.restore();
        });
    }

    // Threshold dashed line
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
        const ly = yOf(limit);
        if (ly >= padT && ly <= padT + plotH) {
            ctx.save();
            ctx.setLineDash([5, 4]);
            ctx.strokeStyle = '#dc2626';
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(padL, ly);
            ctx.lineTo(w - padR, ly);
            ctx.stroke();
            ctx.restore();
        }
    }

    // Subtle area fill to zero line (clipped to plot area when Y is capped)
    const baseFillY = Math.min(padT + plotH, Math.max(padT, zeroY));
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();

    ctx.beginPath();
    visiblePts.forEach((p, idx) => {
        const x = xOf(p.t);
        const y = yOf(p.v);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.lineTo(xOf(visiblePts[visiblePts.length - 1].t), baseFillY);
    ctx.lineTo(xOf(visiblePts[0].t), baseFillY);
    ctx.closePath();
    ctx.fillStyle = 'rgba(2, 132, 199, 0.09)';
    ctx.fill();

    // Primary data polyline
    ctx.strokeStyle = '#0284c7';
    ctx.lineWidth = 2;
    ctx.beginPath();
    visiblePts.forEach((p, idx) => {
        const x = xOf(p.t);
        const y = yOf(p.v);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();

    // Optional 2nd species overlay (shared left scale when comparable, else independent right Y-axis in purple)
    if (dualActive) {
        let min2 = min2Raw, max2 = max2Raw;
        if (useSharedScale) {
            min2 = minV;
            max2 = maxV;
        } else {
            if (tsClipP99 && vis2.length >= 5) {
                const s2 = vis2.map(p => p.v).sort((a, b) => a - b);
                max2 = Math.max(s2[Math.min(s2.length - 1, Math.floor(s2.length * 0.99))], min2);
            }
            if (min2 === max2) { const pad2 = Math.max(Math.abs(min2) * 0.05, 0.1); min2 -= pad2; max2 += pad2; }
            else { const p2 = (max2 - min2) * 0.08; min2 -= p2; max2 += p2; }
        }
        const yOf2 = useSharedScale ? yOf : ((v) => padT + (1 - (v - min2) / (max2 - min2)) * plotH);
        const ySpan2 = Math.abs(max2 - min2);
        const fmtY2 = (val) => ySpan2 < 0.5 ? val.toFixed(3) : (ySpan2 < 5 ? val.toFixed(2) : (Math.abs(val) >= 100 ? val.toFixed(0) : val.toFixed(1)));

        if (!useSharedScale) {
            ctx.save();
            ctx.fillStyle = '#7c3aed';
            ctx.font = '11px system-ui, sans-serif';
            ctx.textAlign = 'left';
            for (let i = 0; i <= 4; i++) {
                const frac = i / 4;
                const y = padT + frac * plotH;
                const val = max2 - frac * (max2 - min2);
                ctx.fillText(fmtY2(val), w - padR + 8, y + 4);
            }
            ctx.restore();
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, plotW, plotH);
        ctx.clip();
        ctx.strokeStyle = '#7c3aed';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        vis2.forEach((p, idx) => {
            const x = xOf(p.t);
            const y = yOf2(p.v);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();

        // Compact top-right legend showing both species & scale mode
        ctx.save();
        ctx.font = '600 11px system-ui, sans-serif';
        const lbl1 = tsSpecies;
        const lbl2 = tsSpecies2 + (useSharedScale ? ' (shared Y)' : ' (right Y)');
        const w1 = ctx.measureText(lbl1).width;
        const w2 = ctx.measureText(lbl2).width;
        const lx = w - padR - w2 - w1 - 38;
        const ly = padT + 12;
        ctx.fillStyle = '#0284c7';
        ctx.beginPath(); ctx.arc(lx, ly - 3, 3.5, 0, Math.PI * 2); ctx.fill();
        ctx.textAlign = 'left';
        ctx.fillText(lbl1, lx + 8, ly);
        const lx2 = lx + 18 + w1;
        ctx.fillStyle = '#7c3aed';
        ctx.beginPath(); ctx.arc(lx2, ly - 3, 3.5, 0, Math.PI * 2); ctx.fill();
        ctx.fillText(lbl2, lx2 + 8, ly);
        ctx.restore();
    }

    const lastPt = visiblePts[visiblePts.length - 1];
    ctx.fillStyle = '#0284c7';
    ctx.beginPath();
    ctx.arc(xOf(lastPt.t), yOf(lastPt.v), 3.5, 0, Math.PI * 2);
    ctx.fill();

    // Drag-to-zoom selection band
    if (tsDragStartX !== null && tsDragCurX !== null && Math.abs(tsDragCurX - tsDragStartX) >= 10) {
        const rx = Math.min(tsDragStartX, tsDragCurX);
        const rw = Math.abs(tsDragCurX - tsDragStartX);
        ctx.save();
        ctx.fillStyle = 'rgba(2, 132, 199, 0.16)';
        ctx.strokeStyle = 'rgba(2, 132, 199, 0.65)';
        ctx.lineWidth = 1;
        ctx.fillRect(rx, padT, rw, plotH);
        ctx.strokeRect(rx, padT, rw, plotH);
        ctx.restore();
    }

    // Hover crosshair & point highlight
    if (tsHoverIdx >= 0 && tsHoverIdx < tsPoints.length && (tsDragStartX === null || Math.abs((tsDragCurX ?? tsDragStartX) - tsDragStartX) < 10)) {
        const hp = tsPoints[tsHoverIdx];
        if (hp.t >= startMs && hp.t <= endMs) {
            const hx = xOf(hp.t);
            const hy = yOf(hp.v);
            ctx.save();
            ctx.setLineDash([3, 3]);
            ctx.strokeStyle = 'rgba(100, 116, 139, 0.7)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(hx, padT);
            ctx.lineTo(hx, padT + plotH);
            ctx.stroke();
            ctx.restore();
            ctx.fillStyle = '#0f172a';
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
        }
    }

    const u = tsUnit ? ` ${tsUnit}` : '';
    if (tsStatsEl) {
        const parts = [];
        if (!tsCampaignId) parts.push(`Now: ${formatVal(lastPt.v)}${u}`);
        parts.push(`Min: ${formatVal(rawMin)}${u}`);
        parts.push(`Mean: ${formatVal(rawMean)}${u}`);
        parts.push(`Max: ${formatVal(rawMax)}${u}`);
        tsStatsEl.textContent = parts.join(' \u00b7 ');
    }
}

async function loadTimeseries() {
    if (activeTab !== 'plot') return;
    if (!tsSpecies) {
        tsPoints = [];
        tsPoints2 = [];
        tsIntervalS = null;
        syncTimeseriesHeader();
        drawTimeseries();
        renderViewerMap();
        return;
    }
    const seq = ++tsLoadSeq;
    try {
        const buildUrl = (sp) => tsCampaignId
            ? `/api/timeseries?type=${encodeURIComponent(sp)}&campaign_id=${encodeURIComponent(tsCampaignId)}`
            : `/api/timeseries?type=${encodeURIComponent(sp)}&minutes=${tsMinutes}`;
        const reqs = [fetch(buildUrl(tsSpecies))];
        if (tsSpecies2 && tsSpecies2 !== tsSpecies) reqs.push(fetch(buildUrl(tsSpecies2)));
        const resps = await Promise.all(reqs);
        if (!resps[0].ok || seq !== tsLoadSeq) return;
        const data = await resps[0].json();
        if (seq !== tsLoadSeq) return;
        tsIntervalS = (typeof data.interval_s === 'number') ? data.interval_s : null;
        tsUnit = data.unit || '';
        if (data.campaign) tsCampaignMeta = data.campaign;
        tsPoints = (data.points || []).map(p => ({
            t: Date.parse(p.datetime) || Date.now(),
            v: Number(p.concentration),
        })).filter(p => Number.isFinite(p.v));

        if (resps[1] && resps[1].ok) {
            const data2 = await resps[1].json();
            tsUnit2 = data2.unit || '';
            tsPoints2 = (data2.points || []).map(p => ({
                t: Date.parse(p.datetime) || Date.now(),
                v: Number(p.concentration),
            })).filter(p => Number.isFinite(p.v));
        } else {
            tsUnit2 = '';
            tsPoints2 = [];
        }

        syncTimeseriesHeader();
        drawTimeseries();
        renderViewerMap();
    } catch (e) {}
}

function appendTimeseriesFromLive(gasMap) {
    if (!tsSpecies || !gasMap) return;
    if (tsCampaignId && tsCampaignMeta && (!tsCampaignMeta.is_live || tsCampaignMeta.is_paused)) return;
    let dirty = false;
    if (gasMap[tsSpecies]) {
        const entry = gasMap[tsSpecies];
        if (typeof entry.concentration === 'number' && Number.isFinite(entry.concentration)) {
            const t = entry.datetime ? (Date.parse(entry.datetime) || Date.now()) : Date.now();
            const last = tsPoints[tsPoints.length - 1];
            if (!last || t > last.t) {
                tsPoints.push({ t, v: entry.concentration });
                dirty = true;
            }
        }
    }
    if (tsSpecies2 && gasMap[tsSpecies2]) {
        const e2 = gasMap[tsSpecies2];
        if (typeof e2.concentration === 'number' && Number.isFinite(e2.concentration)) {
            const t2 = e2.datetime ? (Date.parse(e2.datetime) || Date.now()) : Date.now();
            const last2 = tsPoints2[tsPoints2.length - 1];
            if (!last2 || t2 > last2.t) {
                tsPoints2.push({ t: t2, v: e2.concentration });
                dirty = true;
            }
        }
    }
    if (!tsCampaignId) {
        const cutoffMs = Date.now() - tsMinutes * 60 * 1000;
        if (tsPoints.length && tsPoints[0].t < cutoffMs) {
            tsPoints = tsPoints.filter(p => p.t >= cutoffMs);
        }
        if (tsPoints2.length && tsPoints2[0].t < cutoffMs) {
            tsPoints2 = tsPoints2.filter(p => p.t >= cutoffMs);
        }
    }
    if (dirty) drawTimeseries();
}

if (tsCanvas) {
    tsCanvas.style.touchAction = 'none';
}

let tsActivePointerId = null;
let tsActivePointerType = 'mouse';

function scrubTimeseriesAtX(mx) {
    if (!tsPoints.length || !tsPlotBounds) return;
    const { padL, plotW, startMs, endMs } = tsPlotBounds;
    const frac = Math.min(1, Math.max(0, (mx - padL) / Math.max(1, plotW)));
    const targetT = startMs + frac * (endMs - startMs);
    const bestIdx = findNearestPointIdx(tsPoints, targetT);
    tsHoverIdx = bestIdx;
    drawTimeseries();
    if (bestIdx >= 0) {
        showTimeseriesTooltipForIdx(bestIdx, mx);
        syncMapCursorToTime(tsPoints[bestIdx].t);
    }
}

tsCanvas?.addEventListener('pointerdown', (e) => {
    if (!tsPlotBounds) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (tsActivePointerId !== null && tsActivePointerId !== e.pointerId) return;
    tsActivePointerId = e.pointerId;
    tsActivePointerType = e.pointerType || 'mouse';
    try { tsCanvas.setPointerCapture(e.pointerId); } catch (_) {}

    const rect = tsCanvas.getBoundingClientRect();
    const rawMx = e.clientX - rect.left;
    if (rawMx <= tsPlotBounds.padL) {
        tsYDragStartY = e.clientY;
        tsYDragStartMax = (tsCustomYMax !== null && Number.isFinite(tsCustomYMax))
            ? tsCustomYMax
            : (tsPlotBounds.yMaxUsed || 10);
        if (tsTooltipEl) tsTooltipEl.style.display = 'none';
        e.preventDefault();
        return;
    }
    const mx = Math.min(tsPlotBounds.padL + tsPlotBounds.plotW, Math.max(tsPlotBounds.padL, rawMx));
    tsDragStartX = mx;
    tsDragCurX = mx;
    if (tsActivePointerType !== 'mouse') {
        scrubTimeseriesAtX(mx);
    } else if (tsTooltipEl) {
        tsTooltipEl.style.display = 'none';
    }
});

tsCanvas?.addEventListener('dblclick', (e) => {
    if (!tsPlotBounds) return;
    const rect = tsCanvas.getBoundingClientRect();
    if (e.clientX - rect.left <= tsPlotBounds.padL && tsCustomYMax !== null) {
        tsCustomYMax = null;
        syncTimeseriesHeader();
        drawTimeseries();
    }
});

tsCanvas?.addEventListener('pointermove', (e) => {
    if (tsYDragStartY !== null && tsYDragStartMax !== null) {
        if (tsActivePointerId !== null && e.pointerId !== tsActivePointerId) return;
        const dy = e.clientY - tsYDragStartY;
        tsCustomYMax = Math.max(0.05, tsYDragStartMax * Math.exp(dy * 0.008));
        syncTimeseriesHeader();
        drawTimeseries();
        return;
    }
    if (!tsPoints.length || !tsPlotBounds) return;
    const rect = tsCanvas.getBoundingClientRect();
    const rawMx = e.clientX - rect.left;
    tsCanvas.style.cursor = (rawMx <= tsPlotBounds.padL && tsDragStartX === null) ? 'ns-resize' : 'crosshair';
    if (tsDragStartX !== null) {
        if (tsActivePointerId !== null && e.pointerId !== tsActivePointerId) return;
        const clampedMx = Math.min(tsPlotBounds.padL + tsPlotBounds.plotW, Math.max(tsPlotBounds.padL, rawMx));
        tsDragCurX = clampedMx;
        if (tsActivePointerType !== 'mouse' && Math.abs(tsDragCurX - tsDragStartX) < 10) {
            scrubTimeseriesAtX(clampedMx);
        } else {
            if (tsTooltipEl) tsTooltipEl.style.display = 'none';
            drawTimeseries();
        }
        return;
    }
    if (e.pointerType === 'mouse') {
        scrubTimeseriesAtX(rawMx);
    }
});

function finishCanvasPointer(e) {
    if (tsActivePointerId !== null && e.pointerId !== tsActivePointerId) return;
    try {
        if (tsCanvas && tsCanvas.hasPointerCapture && tsCanvas.hasPointerCapture(e.pointerId)) {
            tsCanvas.releasePointerCapture(e.pointerId);
        }
    } catch (_) {}
    tsActivePointerId = null;

    if (tsYDragStartY !== null) {
        tsYDragStartY = null;
        tsYDragStartMax = null;
        return;
    }
    if (tsDragStartX === null || tsDragCurX === null || !tsPlotBounds) {
        tsDragStartX = null;
        tsDragCurX = null;
        return;
    }
    const dx = Math.abs(tsDragCurX - tsDragStartX);
    const canceled = e.type === 'pointercancel';
    if (!canceled && dx >= 10) {
        const { padL, plotW, startMs, endMs } = tsPlotBounds;
        const x1 = Math.min(tsDragStartX, tsDragCurX);
        const x2 = Math.max(tsDragStartX, tsDragCurX);
        const f1 = Math.min(1, Math.max(0, (x1 - padL) / Math.max(1, plotW)));
        const f2 = Math.min(1, Math.max(0, (x2 - padL) / Math.max(1, plotW)));
        const span = endMs - startMs;
        const ns = startMs + f1 * span;
        const ne = startMs + f2 * span;
        if (ne - ns >= 2000) {
            tsZoomStartMs = ns;
            tsZoomEndMs = ne;
            syncTimeseriesHeader();
        }
    }
    tsDragStartX = null;
    tsDragCurX = null;
    drawTimeseries();
}

tsCanvas?.addEventListener('pointerup', finishCanvasPointer);
tsCanvas?.addEventListener('pointercancel', finishCanvasPointer);

tsCanvas?.addEventListener('wheel', (e) => {
    if (!tsPlotBounds || !tsPoints.length) return;
    e.preventDefault();
    const rect = tsCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    if (mx <= tsPlotBounds.padL) {
        const baseMax = (tsCustomYMax !== null && Number.isFinite(tsCustomYMax))
            ? tsCustomYMax
            : (tsPlotBounds.yMaxUsed || 10);
        const factor = e.deltaY < 0 ? 0.8 : 1.25;
        tsCustomYMax = Math.max(0.2, baseMax * factor);
        syncTimeseriesHeader();
        drawTimeseries();
        return;
    }
    const anchorFrac = Math.min(1, Math.max(0, (mx - tsPlotBounds.padL) / Math.max(1, tsPlotBounds.plotW)));
    zoomTimeseriesBy(e.deltaY < 0 ? 0.65 : 1.5, anchorFrac);
}, { passive: false });

tsCanvas?.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse' || tsDragStartX !== null || tsYDragStartY !== null) return;
    tsHoverIdx = -1;
    if (tsTooltipEl) tsTooltipEl.style.display = 'none';
    if (viewerSyncMarker && viewerMap && viewerMap.hasLayer(viewerSyncMarker)) {
        viewerMap.removeLayer(viewerSyncMarker);
    }
    drawTimeseries();
});

// Static Campaign Mode UI toggle & Use Current GPS button
function syncCampaignModeUI() {
    const isStatic = Boolean(document.getElementById('camp-mode-static')?.checked);
    const staticFields = document.getElementById('static-location-fields');
    if (staticFields) staticFields.style.display = isStatic ? '' : 'none';
    const noGpsWarn = document.getElementById('no-gps-warning');
    if (noGpsWarn) {
        noGpsWarn.style.display = (!isStatic && GPS_ENABLED && !gpsHasLiveFix) ? 'inline-block' : 'none';
    }
}
document.getElementById('camp-mode-mobile')?.addEventListener('change', syncCampaignModeUI);
document.getElementById('camp-mode-static')?.addEventListener('change', syncCampaignModeUI);
document.getElementById('use-current-gps-btn')?.addEventListener('click', async () => {
    const btn = document.getElementById('use-current-gps-btn');
    if (btn) btn.textContent = 'Reading GPS...';
    try {
        const resp = await fetch('/api/live');
        const data = await resp.json();
        const loc = data?.location;
        if (loc && typeof loc.latitude === 'number' && typeof loc.longitude === 'number') {
            const latInp = document.getElementById('quick-fixed-lat');
            const lonInp = document.getElementById('quick-fixed-lon');
            if (latInp) latInp.value = loc.latitude.toFixed(6);
            if (lonInp) lonInp.value = loc.longitude.toFixed(6);
            if (btn) btn.textContent = 'GPS Filled!';
        } else {
            if (btn) btn.textContent = 'No GPS Fix';
        }
    } catch (_) {
        if (btn) btn.textContent = 'GPS Error';
    } finally {
        setTimeout(() => { if (btn) btn.textContent = 'Use Current GPS'; }, 2000);
    }
});

tsSpecies2Sel?.addEventListener('change', () => {
    tsSpecies2 = tsSpecies2Sel.value;
    tsCustomYMax = null;
    loadTimeseries();
});

document.querySelectorAll('.ts-win-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        tsMinutes = parseInt(btn.dataset.minutes || '10', 10);
        resetTimeseriesZoom();
        document.querySelectorAll('.ts-win-btn').forEach(b => {
            b.classList.toggle('btn-primary', b === btn);
            b.classList.toggle('btn-ghost', b !== btn);
        });
        loadTimeseries();
    });
});

window.addEventListener('resize', () => {
    if (activeTab === 'plot') {
        drawTimeseries();
        if (viewerMap) viewerMap.invalidateSize();
    }
});

initTimeseriesControls();
loadTimeseries();

let viewerLiveRefreshTimer = null;
function scheduleViewerLiveRefresh() {
    clearTimeout(viewerLiveRefreshTimer);
    viewerLiveRefreshTimer = setTimeout(async () => {
        if (!document.hidden && activeTab === 'plot' && tsCampaignId && tsCampaignMeta && tsCampaignMeta.is_live) {
            await loadCampaignSummary(tsCampaignId, { preserveView: true });
        }
        scheduleViewerLiveRefresh();
    }, 15000);
}
scheduleViewerLiveRefresh();

buildTelemetryCards();
startLiveStream();

// --- Campaigns Row Overflow Menu (...) ---
let campRowMenuBtn = null;

function getCampRowMenu() {
    return document.getElementById('camp-row-menu');
}

function closeCampRowMenu() {
    const menu = getCampRowMenu();
    if (menu) menu.classList.remove('open');
    campRowMenuBtn = null;
}

document.addEventListener('click', (e) => {
    const menu = getCampRowMenu();
    const btn = e.target?.closest ? e.target.closest('.row-menu-btn') : null;
    if (btn && menu) {
        e.stopPropagation();
        if (campRowMenuBtn === btn && menu.classList.contains('open')) {
            closeCampRowMenu();
            return;
        }
        const cid = parseInt(btn.dataset.campId || '0', 10);
        const cname = btn.dataset.campName || `Campaign #${cid}`;
        menu.innerHTML = `
            <a class="row-menu-item" role="menuitem" href="/campaign/${cid}/download?format=json">Export JSON</a>
            <button type="button" class="row-menu-item" role="menuitem" data-action="logs">View Logs</button>
            <a class="row-menu-item" role="menuitem" href="/campaign/edit/${cid}">Edit</a>
            <div class="row-menu-divider"></div>
            <form action="/campaign/delete/${cid}" method="post" style="margin:0;" onsubmit="return confirm('Delete this campaign?');">
                <button type="submit" class="row-menu-item danger" role="menuitem">Delete</button>
            </form>
        `;
        menu.querySelector('[data-action="logs"]')?.addEventListener('click', () => {
            closeCampRowMenu();
            openCampaignLogs(cid, cname);
        });
        menu.classList.add('open');
        const rect = btn.getBoundingClientRect();
        const menuW = menu.offsetWidth || 156;
        const menuH = menu.offsetHeight || 160;
        const left = Math.min(window.innerWidth - menuW - 8, Math.max(8, rect.right - menuW));
        const top = (rect.bottom + 6 + menuH <= window.innerHeight - 8)
            ? (rect.bottom + 6)
            : Math.max(8, rect.top - menuH - 6);
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        campRowMenuBtn = btn;
        return;
    }
    if (menu && menu.classList.contains('open') && !menu.contains(e.target)) {
        closeCampRowMenu();
    }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCampRowMenu(); });
window.addEventListener('scroll', closeCampRowMenu, true);
window.addEventListener('resize', closeCampRowMenu);
