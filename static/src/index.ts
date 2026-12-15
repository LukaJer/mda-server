import './livemap.css';
import 'leaflet/dist/leaflet.css';
import 'maplibre-gl/dist/maplibre-gl.css';

import * as L from 'leaflet';
import 'leaflet-rotatedmarker';
import maplibreGL from '@maplibre/maplibre-gl-leaflet';
import { buildVectorStyle, MBTilesInfo } from './mbtiles-style';
import { GasMeasurementPlotter, AlertConfig } from './gas-measurement-plotter';
import { WindMeasurementPlotter } from './wind-measurement-plotter';
import { FocusControl } from './focus-control';
import { WindControl } from './wind-control';
import { Slider } from './gas-slider';
import { NumericDisplay } from './numeric-display';
import { LiveLocationMarker } from './live-location-marker';
import { addWindroseToMap } from './windrose';
import { getUrlParameter, is_screenshot_mode, extractCampaignIdFromCurrentUrl, extractStartEndFromUrlIfPresent, Campaign } from './url-helper';
import { getBaseConcentration } from './campaign-statistics';

declare var campaign: Campaign;
declare var availableSpecies: string[] | undefined;
declare var mapSettings: {
    default_layer?: string;
    color_palette?: string;
    active_mbtiles_info?: MBTilesInfo | null;
    has_local_png?: boolean;
    has_local_gray_png?: boolean;
} | undefined;
declare var alertSettings: {
    enabled?: boolean;
    trigger_mode?: 'count' | 'duration';
    consecutive_count?: number;
    duration_seconds?: number;
    recovery_count?: number;
    recovery_seconds?: number;
    merge_radius_m?: number;
    species_enabled?: { [key: string]: boolean };
    thresholds?: { [key: string]: number | null };
    map_actions?: {
        flash_border?: boolean;
        jump_to_peak?: boolean;
        play_sound?: boolean;
    };
} | undefined;
declare var devicesConfig: Record<string, {
    enabled?: boolean;
    label?: string;
    species?: string[];
    offline_after?: number;
}> | undefined;
declare var campaignErrors: Array<{
    sensor: string;
    count: number;
    latest_message: string;
    last_at: string;
}> | undefined;


type RangeMode =
    | { kind: "fixed"; min: number; max: number }
    | { kind: "baseline"; baselineGas: 'CH4' | 'CO2' | 'CH4-LI' | 'CO2-LI';
        fallback: number; spanParam: string; spanScale: number };

interface SpeciesConfig {
    unit: string;
    range: RangeMode;
}


const SPECIES: { [key: string]: SpeciesConfig } = {
    
    "NO":    { unit: "ppb",   range: { kind: "fixed", min: 0, max: 200 } },  // mean ~16 ppb, peaks up to ~640 ppb (saturates)
    "NO2":   { unit: "ppb",   range: { kind: "fixed", min: 0, max: 60  } },  // mean ~11-17 ppb, peaks ~52-67 ppb
    "NOx":   { unit: "ppb",   range: { kind: "fixed", min: 0, max: 250 } },  // sum NO+NO2; roadside regularly >100 ppb (no measured data)
    "O3":    { unit: "ppb",   range: { kind: "fixed", min: 0, max: 120 } },  // mean ~10-20 ppb, peaks ~110-118 ppb; WHO-8h ~50 ppb mid-scale
    "CO":    { unit: "ppm",   range: { kind: "fixed", min: 0, max: 3   } },  // mean ~0.3 ppm, peaks ~0.9-1.7 ppm
    "PM10":  { unit: "ug/m3", range: { kind: "fixed", min: 0, max: 80  } },  // mean ~20, realistic peaks ~115-145 (outliers ignored); WHO-24h 45
    "PM4":   { unit: "ug/m3", range: { kind: "fixed", min: 0, max: 50  } },  // between PM2.5 and PM10 (no measured data)
    "PM2.5": { unit: "ug/m3", range: { kind: "fixed", min: 0, max: 40  } },  // mean ~12, realistic peaks ~58-66; WHO-24h 15
    "PM1":   { unit: "ug/m3", range: { kind: "fixed", min: 0, max: 30  } },  // finest fraction, below PM2.5 (no measured data)

    
    "CH4":    { unit: "ppm", range: { kind: "baseline", baselineGas: "CH4",    fallback: 2.0,   spanParam: "span", spanScale: 0.001 } },
    "CH4-LI": { unit: "ppm", range: { kind: "baseline", baselineGas: "CH4-LI", fallback: 2.0,   spanParam: "span", spanScale: 0.001 } },
    "CO2":    { unit: "ppm", range: { kind: "baseline", baselineGas: "CO2",    fallback: 400.0, spanParam: "span", spanScale: 1.0   } },
    "CO2-LI": { unit: "ppm", range: { kind: "baseline", baselineGas: "CO2-LI", fallback: 400.0, spanParam: "span", spanScale: 1.0   } },
    "H2O":    { unit: "ppm", range: { kind: "fixed", min: 0, max: 100 } },
};


const INITIAL_GAS = "NO";


function unitFor(species: string): string {
    return SPECIES[species] ? SPECIES[species].unit : "";
}

async function main() {

    function get_map_options(){
        if (is_screenshot_mode()) {
            return { zoomControl: false };
        }
        return {};
    }

    var map_options = get_map_options();
    var map_view_lat = Number(getUrlParameter("lat", "48.112167"));
    var map_view_long = Number(getUrlParameter("long", "11.583705"));
    var map = L.map('map', map_options).setView([map_view_lat, map_view_long], 16);
    map.attributionControl.setPrefix('<a href="https://leafletjs.com/">Leaflet</a> | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors');

    const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {maxZoom: 19});

    const tile_layers: { [key: string]: L.Layer } = {
        "OSM": osm,
    };
    if (typeof mapSettings !== 'undefined' && mapSettings?.has_local_png) {
        tile_layers["Local"] = L.tileLayer('/static/tiles/osm/{z}/{x}/{y}.png', {maxZoom: 19});
    }
    if (typeof mapSettings !== 'undefined' && mapSettings?.has_local_gray_png) {
        tile_layers["LocalG"] = L.tileLayer('/static/tiles/osm_grayscale/{z}/{x}/{y}.png', {maxZoom: 19});
    }
    const mbtilesInfo = typeof mapSettings !== 'undefined' ? mapSettings?.active_mbtiles_info : null;
    if (mbtilesInfo && mbtilesInfo.filename) {
        const fmt = (mbtilesInfo.format || 'pbf').toLowerCase();
        const origin = window.location.origin;
        if (fmt === 'pbf' || fmt === 'mvt') {
            try {
                const tileUrl = `${origin}/tiles/mbtiles/${encodeURIComponent(mbtilesInfo.filename)}/{z}/{x}/{y}.pbf`;
                const minz = mbtilesInfo.minzoom ?? 0;
                const maxz = mbtilesInfo.maxzoom ?? 14;
                const colorGl = maplibreGL({
                    style: buildVectorStyle(tileUrl, minz, maxz, false),
                    interactive: false,
                });
                const grayGl = maplibreGL({
                    style: buildVectorStyle(tileUrl, minz, maxz, true),
                    interactive: false,
                });
                colorGl.on('add', () => {
                    colorGl.getMaplibreMap()?.on('error', (e: any) => console.error('MBTiles error:', e?.error || e));
                });
                grayGl.on('add', () => {
                    grayGl.getMaplibreMap()?.on('error', (e: any) => console.error('MBTilesG error:', e?.error || e));
                });
                tile_layers["MBTiles"] = colorGl;
                tile_layers["MBTilesG"] = grayGl;
            } catch (err) {
                console.error('Failed to initialize MBTiles vector layers:', err);
            }
        } else {
            const tileUrl = `/tiles/mbtiles/${encodeURIComponent(mbtilesInfo.filename)}/{z}/{x}/{y}.${fmt}`;
            const rasterOpts: L.TileLayerOptions = {
                minZoom: mbtilesInfo.minzoom ?? 0,
                maxZoom: 19,
                maxNativeZoom: mbtilesInfo.maxzoom ?? 18,
            };
            tile_layers["MBTiles"] = L.tileLayer(tileUrl, rasterOpts);
            tile_layers["MBTilesG"] = L.tileLayer(tileUrl, { ...rasterOpts, className: 'mbtiles-grayscale' });
        }
    }
    const defaultLayerKey = (typeof mapSettings !== 'undefined' && mapSettings?.default_layer && tile_layers[mapSettings.default_layer])
        ? mapSettings.default_layer
        : (tile_layers["MBTiles"] ? "MBTiles" : (tile_layers["Local"] ? "Local" : "OSM"));
    try {
        tile_layers[defaultLayerKey].addTo(map);
    } catch (err) {
        console.error(`Failed to add default layer "${defaultLayerKey}", falling back:`, err);
        const fallbackKey = tile_layers["Local"] ? "Local" : "OSM";
        if (defaultLayerKey !== fallbackKey) {
            try { map.removeLayer(tile_layers[defaultLayerKey]); } catch (_) {}
            delete tile_layers[defaultLayerKey];
            tile_layers[fallbackKey].addTo(map);
        }
    }


    var NavigationIcon = L.icon({
        iconUrl: '/static/navigation-icon.svg',
        iconSize:     [16, 16],
        iconAnchor:   [8, 8],
        popupAnchor:  [8, 16]
    });

    var LiveNavigationIcon = L.icon({
        iconUrl: '/static/live-location-icon.svg',
        iconSize:     [16, 16],
        iconAnchor:   [8, 8],
        popupAnchor:  [8, 16]
    });

    campaign = extractStartEndFromUrlIfPresent(campaign);

    var marker = L.marker([48.112167000, 11.583705000], {icon: NavigationIcon, rotationAngle: 0});
    var live_marker = L.marker([48.112167000, 11.583705000], {icon: LiveNavigationIcon, rotationAngle: 0});

    const selector = document.getElementById('gas-selector') as HTMLSelectElement | null;
    const initial_gas = (selector && selector.value) ? selector.value : INITIAL_GAS;
    const gas_slider = new Slider('gas-slider', map);
    
    const gas_display = new NumericDisplay('gas-concentration-display', initial_gas, unitFor(initial_gas));

    const campaign_id = extractCampaignIdFromCurrentUrl();

    const speciesKeys = (typeof availableSpecies !== 'undefined' && Array.isArray(availableSpecies) && availableSpecies.length > 0)
        ? availableSpecies.filter(s => s in SPECIES)
        : Object.keys(SPECIES);
    const activeSpeciesKeys = speciesKeys.length > 0 ? speciesKeys : Object.keys(SPECIES);

    const isLive = campaign.end === null;
    const palette = (typeof mapSettings !== 'undefined' && mapSettings?.color_palette) ? mapSettings.color_palette : 'default';
    const casingPane = map.createPane('trackCasingPane');
    casingPane.style.zIndex = '399';
    casingPane.style.pointerEvents = 'none';
    const casingRenderer = L.canvas({ padding: 0.1, pane: 'trackCasingPane' });
    const canvasRenderer = L.canvas({ padding: 0.1 });

    const loadingEl = document.getElementById('track-loading');
    const loadingTextEl = document.getElementById('track-loading-text');
    function setTrackLoading(visible: boolean, text: string = 'Loading track...') {
        if (!loadingEl) return;
        loadingEl.style.display = visible ? 'inline-flex' : 'none';
        if (loadingTextEl && text) {
            loadingTextEl.textContent = text;
        }
    }

    const gas_layers: { [key: string]: { plotter: GasMeasurementPlotter; finished: boolean } } = {};
    let active_plotter: GasMeasurementPlotter | null = null;
    let hasFittedInitialBounds = false;
    let isFocused = isLive;

    const focus_control = new FocusControl(
        { position: 'topleft' },
        (focus: boolean) => {
            isFocused = focus;
            active_plotter?.setFocus(focus);
        },
        isLive
    );

    interface PillAlertState {
        lastDatetime: string | null;
        consecutiveExceedances: number;
        belowCount: number;
        exceedanceStartMs: number | null;
        wasAlertActive: boolean;
    }
    const pillAlertStates: { [gas: string]: PillAlertState } = {};

    const mapAlertFrame = document.getElementById('map-alert-frame');
    const gasConcentrationDisplay = document.getElementById('gas-concentration-display');
    const plotterAlertState = new Map<GasMeasurementPlotter, { wasAlertActive: boolean; suppressInitialAlert: boolean }>();
    let lastBeepMs = 0;

    function getPlotterAlertState(plotter: GasMeasurementPlotter): { wasAlertActive: boolean; suppressInitialAlert: boolean } {
        let state = plotterAlertState.get(plotter);
        if (!state) {
            state = { wasAlertActive: false, suppressInitialAlert: true };
            plotterAlertState.set(plotter, state);
        }
        return state;
    }

    function setGasPillAlertState(gasName: string, active: boolean, triggerPulse: boolean) {
        document.querySelectorAll<HTMLElement>('.gas-pill').forEach((pill) => {
            if (pill.dataset.gas !== gasName) return;
            pill.classList.toggle('alert', active);
            if (!active) {
                pill.classList.remove('alert-pulse');
            } else if (triggerPulse) {
                pill.classList.remove('alert-pulse');
                void pill.offsetWidth;
                pill.classList.add('alert-pulse');
            }
        });
    }

    let sharedAudioCtx: AudioContext | null = null;
    let audioUnlocked = false;

    function getAudioContext(): AudioContext | null {
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
        if (!AudioCtx) return null;
        if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
            sharedAudioCtx = new AudioCtx();
        }
        return sharedAudioCtx;
    }

    function unlockAudio() {
        if (audioUnlocked) return;
        try {
            const ctx = getAudioContext();
            if (!ctx) return;
            const finalize = () => {
                if (ctx.state === 'running') {
                    audioUnlocked = true;
                    window.removeEventListener('pointerdown', unlockAudio);
                    window.removeEventListener('keydown', unlockAudio);
                }
            };
            const buf = ctx.createBuffer(1, 1, 22050);
            const src = ctx.createBufferSource();
            src.buffer = buf;
            src.connect(ctx.destination);
            src.start(0);
            if (ctx.state === 'suspended') {
                ctx.resume().then(finalize).catch(() => {});
            } else {
                finalize();
            }
        } catch (e) {}
    }
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });

    function scheduleBeepTones(ctx: AudioContext) {
        const playTone = (freq: number, startOffset: number, dur: number) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0.12, ctx.currentTime + startOffset);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(ctx.currentTime + startOffset);
            osc.stop(ctx.currentTime + startOffset + dur);
        };
        for (let rep = 0; rep < 3; rep++) {
            const base = rep * 0.55;
            playTone(880, base, 0.14);
            playTone(1174, base + 0.16, 0.2);
        }
    }

    function playAlertBeep() {
        const now = Date.now();
        if (now - lastBeepMs < 10000) return;
        lastBeepMs = now;
        try {
            const ctx = getAudioContext();
            if (!ctx) return;
            if (ctx.state === 'suspended') {
                ctx.resume().then(() => {
                    if (ctx.state === 'running' && Date.now() - now < 500) {
                        scheduleBeepTones(ctx);
                    }
                }).catch(() => {});
                return;
            }
            if (ctx.state === 'running') {
                scheduleBeepTones(ctx);
            }
        } catch (e) {}
    }

    function updatePeakAndAlertUI(plotter: GasMeasurementPlotter | null) {
        if (!plotter || active_plotter !== plotter) return;
        const state = getPlotterAlertState(plotter);

        const actions = (typeof alertSettings !== 'undefined' && alertSettings?.map_actions) ? alertSettings.map_actions : {};
        const flashBorder = actions.flash_border !== false;
        const autoJump = Boolean(actions.jump_to_peak);
        const playSound = Boolean(actions.play_sound);
        const alertNow = plotter.isAlertActive();

        if (isLive) {
            if (!state.suppressInitialAlert && !alertNow && !plotter.isInAlertCooldown()) {
                state.wasAlertActive = false;
            }
            const prevWasAlertActive = state.wasAlertActive;
            const silent = plotter.isCatchingUp || state.suppressInitialAlert;
            const shouldShowFrame = alertNow && flashBorder;
            if (mapAlertFrame) {
                mapAlertFrame.style.display = shouldShowFrame ? 'block' : 'none';
                if (!shouldShowFrame) {
                    mapAlertFrame.classList.remove('pulse');
                }
            }
            if (alertNow) {
                if (!silent && !prevWasAlertActive) {
                    if (mapAlertFrame && shouldShowFrame) {
                        mapAlertFrame.classList.remove('pulse');
                        void mapAlertFrame.offsetWidth;
                        mapAlertFrame.classList.add('pulse');
                    }
                    if (playSound) {
                        playAlertBeep();
                    }
                    if (autoJump && plotter.previous_measurement && Number.isFinite(plotter.previous_measurement.latitude) && Number.isFinite(plotter.previous_measurement.longitude)) {
                        if (isFocused || plotter.focus) {
                            isFocused = false;
                            plotter.setFocus(false);
                            focus_control.setActive(false);
                        }
                        map.setView([plotter.previous_measurement.latitude, plotter.previous_measurement.longitude], Math.max(map.getZoom(), 16));
                    }
                }
                state.wasAlertActive = true;
            }
            setGasPillAlertState(
                plotter.gas_name,
                alertNow,
                alertNow && !silent && !prevWasAlertActive
            );
            gasConcentrationDisplay?.classList.toggle('alert', alertNow);
        } else {
            if (mapAlertFrame) {
                mapAlertFrame.style.display = 'none';
                mapAlertFrame.classList.remove('pulse');
            }
            state.wasAlertActive = alertNow;
            setGasPillAlertState(plotter.gas_name, false, false);
            gasConcentrationDisplay?.classList.remove('alert');
        }
    }

    async function getOrCreatePlotter(name: string): Promise<GasMeasurementPlotter | null> {
        if (name in gas_layers) {
            return gas_layers[name].plotter;
        }
        const cfg = SPECIES[name];
        if (!cfg) {
            return null;
        }

        let min_value: number;
        let max_value: number;
        if (cfg.range.kind === "fixed") {
            min_value = cfg.range.min;
            max_value = cfg.range.max;
        } else {
            min_value = await getBaseConcentration(campaign_id, cfg.range.baselineGas, cfg.range.fallback);
            max_value = min_value + Number(getUrlParameter(cfg.range.spanParam, "100")) * cfg.range.spanScale;
        }

        if (name in gas_layers) {
            return gas_layers[name].plotter;
        }

        const rawThresh = (typeof alertSettings !== 'undefined' && alertSettings?.thresholds) ? alertSettings.thresholds[name] : null;
        const spEnabled = (typeof alertSettings !== 'undefined' && alertSettings?.species_enabled)
            ? alertSettings.species_enabled[name] !== false
            : true;
        const alertConfig: AlertConfig = {
            enabled: Boolean(typeof alertSettings !== 'undefined' && alertSettings?.enabled) && spEnabled,
            triggerMode: (typeof alertSettings !== 'undefined' && alertSettings?.trigger_mode === 'duration') ? 'duration' : 'count',
            consecutiveCount: Math.max(1, Number((typeof alertSettings !== 'undefined' && alertSettings?.consecutive_count) || 3)),
            durationSeconds: Math.max(1, Number((typeof alertSettings !== 'undefined' && alertSettings?.duration_seconds) || 10)),
            recoveryCount: Math.max(1, Number((typeof alertSettings !== 'undefined' && alertSettings?.recovery_count) || 3)),
            recoverySeconds: Math.max(1, Number((typeof alertSettings !== 'undefined' && alertSettings?.recovery_seconds) || 5)),
            mergeRadiusM: Math.max(0, Number((typeof alertSettings !== 'undefined' && alertSettings?.merge_radius_m !== undefined) ? alertSettings.merge_radius_m : 25)),
            threshold: (typeof rawThresh === 'number' && Number.isFinite(rawThresh) && rawThresh > 0) ? rawThresh : null,
        };
        const plotter = new GasMeasurementPlotter(
            map, marker, name, min_value, max_value, cfg.unit,
            gas_slider, gas_display, campaign.start, campaign.end, palette, canvasRenderer, casingRenderer, alertConfig
        );
        plotter.onBatchUpdate = () => updatePeakAndAlertUI(plotter);
        const entry = { plotter, finished: false };
        plotter.onBatch = (totalCount: number, isCatchingUp: boolean) => {
            if (active_plotter === plotter && !entry.finished) {
                setTrackLoading(true, isCatchingUp
                    ? `Catching up ${name} (${totalCount.toLocaleString()} pts)...`
                    : `Loading ${name} (${totalCount.toLocaleString()} pts)...`);
            }
        };
        plotter.onPollSettled = () => {
            if (active_plotter === plotter && isLive) {
                setTrackLoading(false);
                updatePeakAndAlertUI(plotter);
                getPlotterAlertState(plotter).suppressInitialAlert = false;
            }
        };
        plotter.onFinished = () => {
            entry.finished = true;
            if (active_plotter === plotter) {
                setTrackLoading(false);
            }
            if (!isLive && !hasFittedInitialBounds && active_plotter === plotter) {
                const bounds = plotter.getBounds();
                if (bounds && bounds.isValid()) {
                    hasFittedInitialBounds = true;
                    map.fitBounds(bounds, { padding: [24, 24] });
                }
            }
        };
        gas_layers[name] = entry;
        return plotter;
    }

    const wind_plotter = new WindMeasurementPlotter(map, campaign.start, campaign.end);
    wind_plotter.startPlotting(1000);

    const start_key = activeSpeciesKeys.includes(initial_gas) ? initial_gas : activeSpeciesKeys[0];

    const wind_control = new WindControl({ position: 'topleft' }, (show: boolean) => wind_plotter.show(show))

    const live_location_plotter = new LiveLocationMarker(map, live_marker, campaign.start, campaign.end);
    live_location_plotter.startPlotting(1000);

    if (is_screenshot_mode()) {
        addWindroseToMap(map, campaign).catch((error) => {
            console.error('Failed to add windrose to map:', error);
        });
        const show_wind = getUrlParameter("wind", "false");
        if (show_wind == "true") {
            wind_plotter.show(true);
        } else {
            wind_plotter.show(false);
        }
    } else {
        wind_control.addTo(map);
        focus_control.addTo(map);
        L.control.layers(tile_layers).addTo(map);

        marker.addTo(map);
        live_marker.addTo(map);
    }

    let switchSeq = 0;
    document.getElementById('gas-selector')?.addEventListener('change', async (event) => {
        const target = event.target as HTMLSelectElement;
        const selectedLayerKey = target.value;
        const seq = ++switchSeq;

        if (active_plotter) {
            const prevGas = active_plotter.gas_name;
            const prevWasActive = getPlotterAlertState(active_plotter).wasAlertActive;
            if (pillAlertStates[prevGas]) {
                pillAlertStates[prevGas].wasAlertActive = prevWasActive;
            }
            active_plotter.stopPlotting();
            if (active_plotter.focus) {
                active_plotter.setFocus(false);
            }
            active_plotter.show(false);
            active_plotter = null;
        }
        map.closePopup();
        if (mapAlertFrame) {
            mapAlertFrame.style.display = 'none';
            mapAlertFrame.classList.remove('pulse');
        }
        gasConcentrationDisplay?.classList.remove('alert');

        setTrackLoading(true, `Loading ${selectedLayerKey}...`);
        const nextPlotter = await getOrCreatePlotter(selectedLayerKey);
        if (seq !== switchSeq || !nextPlotter) {
            if (seq === switchSeq) setTrackLoading(false);
            return;
        }

        active_plotter = nextPlotter;
        if (pillAlertStates[selectedLayerKey]?.wasAlertActive) {
            const nextState = getPlotterAlertState(active_plotter);
            nextState.wasAlertActive = true;
            nextState.suppressInitialAlert = true;
        }
        active_plotter.show(true);
        if (isFocused) {
            active_plotter.setFocus(true);
        }
        gas_slider.updateGasType(selectedLayerKey, active_plotter.measurements);
        gas_display.changeGasType(selectedLayerKey, unitFor(selectedLayerKey));
        if (active_plotter.previous_measurement && Number.isFinite(active_plotter.previous_measurement.concentration)) {
            gas_display.updateValue(active_plotter.previous_measurement.concentration);
        }
        updatePeakAndAlertUI(active_plotter);

        const entry = gas_layers[selectedLayerKey];
        if (isLive || !entry.finished) {
            const count = active_plotter.measurements.size;
            if (count > 0 && !isLive) {
                setTrackLoading(true, `Loading ${selectedLayerKey} (${count.toLocaleString()} pts)...`);
            }
            active_plotter.startPlotting(1000);
        } else {
            setTrackLoading(false);
        }
    });

    const initSeq = switchSeq;
    setTrackLoading(true, `Loading ${start_key}...`);
    const initialPlotter = await getOrCreatePlotter(start_key);
    if (initSeq === switchSeq) {
        if (initialPlotter) {
            active_plotter = initialPlotter;
            active_plotter.show(true);
            if (isFocused) {
                active_plotter.setFocus(true);
            }
            active_plotter.startPlotting(1000);
            gas_slider.updateGasType(start_key, active_plotter.measurements);
            if (start_key !== initial_gas) {
                gas_display.changeGasType(start_key, unitFor(start_key));
                if (selector && Array.from(selector.options).some(opt => opt.value === start_key)) {
                    selector.value = start_key;
                }
                document.querySelectorAll<HTMLElement>('.gas-pill').forEach((pill) => {
                    pill.classList.toggle('active', pill.dataset.gas === start_key);
                });
            }
            updatePeakAndAlertUI(active_plotter);
        } else {
            setTrackLoading(false);
        }
    }

    const escapeHtmlNote = (s: string): string =>
        s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));

    const notesLayer = L.layerGroup().addTo(map);
    const addNotePinToMap = (n: { id: number; datetime: string; label: string; note?: string; latitude: number; longitude: number }) => {
        if (!Number.isFinite(n.latitude) || !Number.isFinite(n.longitude)) return;
        const low = (n.label || '').toLowerCase();
        let pinColor = '#0284c7';
        if (low === 'truck') pinColor = '#d97706';
        else if (low === 'construction') pinColor = '#ca8a04';
        else if (low === 'tunnel') pinColor = '#4f46e5';
        const svg = `<svg class="campaign-note-svg-pin" width="24" height="32" viewBox="0 0 24 32" xmlns="http://www.w3.org/2000/svg"><path d="M12 1C5.925 1 1 5.925 1 12c0 7.5 11 19 11 19s11-11.5 11-19C23 5.925 18.075 1 12 1z" fill="${pinColor}" stroke="#ffffff" stroke-width="2"/><circle cx="12" cy="12" r="4" fill="#ffffff"/></svg>`;
        const icon = L.divIcon({
            className: 'campaign-note-icon',
            html: svg,
            iconSize: [24, 32],
            iconAnchor: [12, 32],
            popupAnchor: [0, -30],
        });
        const m = L.marker([n.latitude, n.longitude], { icon });
        const tStr = n.datetime ? new Date(n.datetime).toLocaleTimeString([], { hour12: false }) : '';
        const noteLine = n.note ? `<div style="margin-top:4px;">${escapeHtmlNote(n.note)}</div>` : '';
        const delBtn = isLive
            ? `<div style="margin-top:6px;"><button type="button" class="note-del-btn" data-note-id="${n.id}" style="border:1px solid #cbd5e1;background:#fff;border-radius:4px;padding:2px 8px;font-size:11px;cursor:pointer;">Delete</button></div>`
            : '';
        m.bindPopup(`<div><strong>\ud83d\udccc ${escapeHtmlNote(n.label)}</strong> <span style="color:#64748b;">(${escapeHtmlNote(tStr)})</span>${noteLine}${delBtn}</div>`);
        m.on('popupopen', () => {
            const btn = m.getPopup()?.getElement()?.querySelector('.note-del-btn') as HTMLButtonElement | null;
            btn?.addEventListener('click', async () => {
                if (!campaign_id) return;
                const res = await fetch(`/api/campaign/${campaign_id}/notes/${n.id}`, { method: 'DELETE' });
                if (res.ok) notesLayer.removeLayer(m);
            });
        });
        notesLayer.addLayer(m);
    };

    const loadCampaignNotes = async () => {
        if (!campaign_id) return;
        try {
            const resp = await fetch(`/api/campaign/${campaign_id}/notes`);
            if (!resp.ok) return;
            const data = await resp.json();
            notesLayer.clearLayers();
            for (const n of (data.notes || [])) {
                addNotePinToMap(n);
            }
        } catch (e) {}
    };
    loadCampaignNotes();

    if (isLive) {
        let liveSource: EventSource | null = null;
        let sseFailCount = 0;
        let pollTimer: number | null = null;

        const processLiveGasSnapshot = (gasMap: any) => {
            if (!gasMap || typeof gasMap !== 'object') return;
            const cfg = typeof alertSettings !== 'undefined' ? alertSettings : null;
            if (!cfg || !cfg.enabled) {
                document.querySelectorAll<HTMLElement>('.gas-pill').forEach((pill) => {
                    const g = pill.dataset.gas;
                    if (g && (!active_plotter || active_plotter.gas_name !== g)) {
                        setGasPillAlertState(g, false, false);
                    }
                });
                return;
            }
            const triggerMode = cfg.trigger_mode === 'duration' ? 'duration' : 'consecutive';
            const requiredCount = Math.max(1, Number(cfg.consecutive_count) || 3);
            const requiredSec = Math.max(1, Number(cfg.duration_seconds) || 10);

            for (const [species, rawReading] of Object.entries(gasMap)) {
                if (active_plotter && active_plotter.gas_name === species) continue;
                const reading = rawReading as any;
                if (!reading || typeof reading.concentration !== 'number' || !Number.isFinite(reading.concentration)) continue;

                const speciesEnabled = !cfg.species_enabled || cfg.species_enabled[species] !== false;
                const threshold = Number(cfg.thresholds?.[species]);
                if (!speciesEnabled || !Number.isFinite(threshold) || threshold <= 0) {
                    delete pillAlertStates[species];
                    setGasPillAlertState(species, false, false);
                    continue;
                }

                let st = pillAlertStates[species];
                if (!st) {
                    st = {
                        lastDatetime: null,
                        consecutiveExceedances: 0,
                        belowCount: 0,
                        exceedanceStartMs: null,
                        wasAlertActive: false,
                    };
                    pillAlertStates[species] = st;
                }

                const dt = typeof reading.datetime === 'string' ? reading.datetime : null;
                if (dt && dt === st.lastDatetime) continue;
                st.lastDatetime = dt;

                const readingMs = dt ? (Date.parse(dt) || Date.now()) : Date.now();
                if (reading.concentration > threshold) {
                    st.belowCount = 0;
                    st.consecutiveExceedances += 1;
                    if (st.exceedanceStartMs === null) st.exceedanceStartMs = readingMs;
                } else {
                    st.belowCount += 1;
                    st.consecutiveExceedances = 0;
                    st.exceedanceStartMs = null;
                }

                const isAbove = st.belowCount === 0 && (
                    triggerMode === 'duration'
                        ? (st.exceedanceStartMs !== null && (readingMs - st.exceedanceStartMs) >= requiredSec * 1000)
                        : st.consecutiveExceedances >= requiredCount
                );
                const triggerPulse = isAbove && !st.wasAlertActive;
                st.wasAlertActive = isAbove;
                setGasPillAlertState(species, isAbove, triggerPulse);
            }
        };

        const instrumentPopupEl = document.getElementById('instrument-alert-popup');
        const instrumentTitleEl = document.getElementById('instrument-alert-title');
        const instrumentListEl = document.getElementById('instrument-alert-list');
        const instrumentDismissBtn = document.getElementById('instrument-alert-dismiss');
        let currentIssueSig = '';
        let dismissedIssueSig: string | null = null;

        const escapeText = (str: string): string =>
            str.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));

        const renderInstrumentPopup = (title: string, items: string[], sig: string) => {
            if (!instrumentPopupEl || !instrumentListEl) return;
            currentIssueSig = sig;
            if (!items.length) {
                dismissedIssueSig = null;
                instrumentPopupEl.classList.remove('show');
                instrumentListEl.innerHTML = '';
                return;
            }
            if (sig === dismissedIssueSig) return;
            if (instrumentTitleEl) instrumentTitleEl.textContent = title;
            instrumentListEl.innerHTML = items.map(msg => `<li>${escapeText(msg)}</li>`).join('');
            instrumentPopupEl.classList.add('show');
        };

        instrumentDismissBtn?.addEventListener('click', () => {
            dismissedIssueSig = currentIssueSig;
            instrumentPopupEl?.classList.remove('show');
        });

        const processLiveInstrumentIssues = (payload: any) => {
            if (!payload || typeof devicesConfig !== 'object' || !devicesConfig) return;
            const logs = (payload.logs && typeof payload.logs === 'object') ? payload.logs : {};
            const gasMap = (payload.gas && typeof payload.gas === 'object') ? payload.gas : {};
            const loc = (payload.location && typeof payload.location === 'object') ? payload.location : null;
            const wind = (payload.wind && typeof payload.wind === 'object') ? payload.wind : null;

            const items: string[] = [];
            const sigParts: string[] = [];

            for (const [key, cfg] of Object.entries(devicesConfig)) {
                if (!cfg || !cfg.enabled) continue;
                const label = cfg.label || key;
                const offlineAfter = typeof cfg.offline_after === 'number' ? cfg.offline_after : 120;
                const logEntry = logs[key];
                const logDesc = typeof logEntry?.description === 'string' ? logEntry.description.trim() : '';

                if (logDesc && /^(error|unconnected|disconnected)/i.test(logDesc) || /\b(fail|timeout|unreachable)\b/i.test(logDesc)) {
                    items.push(`${label}: ${logDesc}`);
                    sigParts.push(`${key}:log:${logDesc}`);
                    continue;
                }

                let minAge: number | null = null;
                if (Array.isArray(cfg.species) && cfg.species.length > 0) {
                    for (const sp of cfg.species) {
                        const age = gasMap[sp]?.age_seconds;
                        if (typeof age === 'number' && Number.isFinite(age)) {
                            minAge = minAge === null ? age : Math.min(minAge, age);
                        }
                    }
                } else if (key === 'GPS' && typeof loc?.age_seconds === 'number' && Number.isFinite(loc.age_seconds)) {
                    minAge = loc.age_seconds;
                } else if (key === 'Wind' && typeof wind?.age_seconds === 'number' && Number.isFinite(wind.age_seconds)) {
                    minAge = wind.age_seconds;
                }

                if (minAge !== null && minAge > offlineAfter) {
                    const mins = Math.floor(minAge / 60);
                    const secs = Math.round(minAge % 60);
                    const ageLabel = mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
                    items.push(`${label}: No new data for ${ageLabel}`);
                    sigParts.push(`${key}:offline`);
                }
            }

            renderInstrumentPopup('\u26a0 Instrument Warning', items, sigParts.sort().join('|'));
        };

        let latestGpsFix: { lat: number; lon: number; updatedAtMs: number } | null = null;
        const dropTagBtn = document.getElementById('drop-tag-btn') as HTMLButtonElement | null;
        const dropTagMenu = document.getElementById('drop-tag-menu');
        const dropTagStatus = document.getElementById('drop-tag-status');
        const dropTagCustomForm = document.getElementById('drop-tag-custom-form') as HTMLFormElement | null;
        const dropTagCustomInput = document.getElementById('drop-tag-custom-input') as HTMLInputElement | null;
        const dropTagCustomSave = document.getElementById('drop-tag-custom-save') as HTMLButtonElement | null;
        const dropTagPresetBtns = Array.from(document.querySelectorAll<HTMLButtonElement>('.drop-tag-preset'));
        let noteSubmitInFlight = false;

        const setDropTagControlsDisabled = (disabled: boolean) => {
            for (const b of dropTagPresetBtns) b.disabled = disabled;
            if (dropTagCustomSave) dropTagCustomSave.disabled = disabled;
        };

        const hasFreshGpsForNotes = (): boolean => {
            if (!latestGpsFix) return false;
            return (Date.now() - latestGpsFix.updatedAtMs) <= 60000;
        };

        const syncDropTagButtonState = () => {
            if (!dropTagBtn) return;
            const ok = hasFreshGpsForNotes();
            dropTagBtn.disabled = !ok;
            if (ok) {
                dropTagBtn.textContent = '\ud83d\udccc Drop Tag';
                dropTagBtn.title = 'Save a field note at current GPS position';
            } else {
                dropTagBtn.textContent = '\ud83d\udccc Drop Tag (No GPS)';
                dropTagBtn.title = 'GPS fix required to drop a tag';
                dropTagMenu?.classList.remove('open');
            }
        };

        function updateLiveGpsForNotes(loc: any) {
            if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') {
                syncDropTagButtonState();
                return;
            }
            const ageSec = typeof loc.age_seconds === 'number' ? loc.age_seconds : 0;
            const validCoords = Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude)
                && !(Math.abs(loc.latitude) < 1e-6 && Math.abs(loc.longitude) < 1e-6);
            if (validCoords && ageSec <= 60) {
                latestGpsFix = {
                    lat: loc.latitude,
                    lon: loc.longitude,
                    updatedAtMs: Date.now() - ageSec * 1000,
                };
            }
            syncDropTagButtonState();
        }

        fetch('/api/live')
            .then(r => (r.ok ? r.json() : null))
            .then(data => {
                if (!data) return;
                processLiveGasSnapshot(data?.gas);
                processLiveInstrumentIssues(data);
                updateLiveGpsForNotes(data?.location);
            })
            .catch(() => {});

        const submitCampaignNote = async (label: string, note: string) => {
            if (noteSubmitInFlight) return;
            if (!campaign_id || !hasFreshGpsForNotes() || !latestGpsFix) {
                if (dropTagStatus) dropTagStatus.textContent = 'Valid GPS fix required.';
                syncDropTagButtonState();
                return;
            }
            noteSubmitInFlight = true;
            setDropTagControlsDisabled(true);
            if (dropTagStatus) dropTagStatus.textContent = 'Saving...';
            try {
                const resp = await fetch(`/api/campaign/${campaign_id}/notes`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        label,
                        note,
                        latitude: latestGpsFix.lat,
                        longitude: latestGpsFix.lon,
                    }),
                });
                const data = await resp.json();
                if (!resp.ok) {
                    if (dropTagStatus) dropTagStatus.textContent = data.error || 'Failed to save tag';
                    return;
                }
                if (data.note) addNotePinToMap(data.note);
                if (dropTagCustomInput) dropTagCustomInput.value = '';
                if (dropTagStatus) dropTagStatus.textContent = `Saved "${label}"`;
                setTimeout(() => {
                    dropTagMenu?.classList.remove('open');
                    if (dropTagStatus) dropTagStatus.textContent = '';
                }, 900);
            } catch (e) {
                if (dropTagStatus) dropTagStatus.textContent = 'Network error saving tag';
            } finally {
                noteSubmitInFlight = false;
                setDropTagControlsDisabled(false);
            }
        };

        window.setInterval(syncDropTagButtonState, 3000);
        dropTagBtn?.addEventListener('click', () => {
            if (dropTagBtn.disabled) return;
            dropTagMenu?.classList.toggle('open');
        });
        dropTagPresetBtns.forEach(btn => {
            btn.addEventListener('click', () => {
                const lbl = btn.dataset.label || '';
                if (lbl) submitCampaignNote(lbl, '');
            });
        });
        dropTagCustomForm?.addEventListener('submit', (e) => {
            e.preventDefault();
            const txt = (dropTagCustomInput?.value || '').trim();
            if (!txt) return;
            submitCampaignNote('Note', txt);
        });

        let livePollInFlight = false;
        let lastSseAttemptMs = 0;

        const stopLivePollingFallback = () => {
            if (pollTimer !== null) {
                window.clearInterval(pollTimer);
                pollTimer = null;
            }
        };

        const startLiveSse = () => {
            if (typeof EventSource === 'undefined') {
                startLivePollingFallback();
                return;
            }
            if (liveSource && liveSource.readyState !== EventSource.CLOSED) {
                return;
            }
            stopLivePollingFallback();
            lastSseAttemptMs = Date.now();
            sseFailCount = 0;
            const src = new EventSource('/api/live/stream');
            liveSource = src;
            src.onopen = () => {
                if (src !== liveSource) return;
                sseFailCount = 0;
            };
            src.onmessage = (ev) => {
                if (src !== liveSource) return;
                sseFailCount = 0;
                try {
                    const data = JSON.parse(ev.data);
                    processLiveGasSnapshot(data?.gas);
                    processLiveInstrumentIssues(data);
                    updateLiveGpsForNotes(data?.location);
                } catch (e) {}
            };
            src.onerror = () => {
                if (src !== liveSource) return;
                sseFailCount += 1;
                if (sseFailCount >= 3) {
                    src.close();
                    liveSource = null;
                    startLivePollingFallback();
                }
            };
        };

        const startLivePollingFallback = () => {
            if (pollTimer !== null) return;
            const pollOnce = async () => {
                if (document.hidden || livePollInFlight || liveSource) return;
                if (typeof EventSource !== 'undefined' && (Date.now() - lastSseAttemptMs) >= 30000) {
                    startLiveSse();
                    return;
                }
                livePollInFlight = true;
                const ctrl = new AbortController();
                const timeoutId = window.setTimeout(() => ctrl.abort(), 4000);
                try {
                    const res = await fetch('/api/live', { signal: ctrl.signal });
                    if (res.ok) {
                        const data = await res.json();
                        processLiveGasSnapshot(data?.gas);
                        processLiveInstrumentIssues(data);
                        updateLiveGpsForNotes(data?.location);
                    }
                } catch (e) {} finally {
                    window.clearTimeout(timeoutId);
                    livePollInFlight = false;
                }
            };
            pollOnce();
            pollTimer = window.setInterval(pollOnce, 2000);
        };

        window.addEventListener('online', () => {
            if (!document.hidden && (!liveSource || liveSource.readyState === EventSource.CLOSED)) {
                startLiveSse();
            }
        });

        startLiveSse();
    } else if (Array.isArray(campaignErrors) && campaignErrors.length > 0) {
        const popupEl = document.getElementById('instrument-alert-popup');
        const titleEl = document.getElementById('instrument-alert-title');
        const listEl = document.getElementById('instrument-alert-list');
        const dismissBtn = document.getElementById('instrument-alert-dismiss');
        if (popupEl && listEl) {
            if (titleEl) titleEl.textContent = '\u26a0 Campaign Instrument Errors';
            const esc = (s: string) => s.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] || ch));
            listEl.innerHTML = campaignErrors.map(e => {
                const countTxt = e.count === 1 ? '1 error' : `${e.count} errors`;
                return `<li><strong>${esc(e.sensor)}</strong> (${countTxt}, last at ${esc(e.last_at)}): ${esc(e.latest_message)}</li>`;
            }).join('');
            popupEl.classList.add('show');
            dismissBtn?.addEventListener('click', () => popupEl.classList.remove('show'));
        }
    }

}

main();
