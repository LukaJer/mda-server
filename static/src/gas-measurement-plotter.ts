import * as L from 'leaflet';
import 'leaflet-rotatedmarker';
import { MeasurementPlotter } from './measurement-plotter';
import { Slider } from './gas-slider';
import { NumericDisplay } from './numeric-display';

export const COLOR_PALETTES: { [key: string]: string[] } = {
    default: ['#19994E', '#68BB68', '#A7D866', '#D9EF8A', '#FFFEBA', '#FFDF88', '#FDAE61', '#F46D43', '#D82F2A'],
    plasma:  ['#0D0887', '#46039F', '#7201A8', '#9C179E', '#BD3786', '#D8576B', '#ED7953', '#FB9F3A', '#F0F921'],
    turbo:   ['#30123B', '#4662D7', '#36AAF9', '#1AE4B6', '#72FE5E', '#C8EF34', '#FABA39', '#F66B19', '#7A0403'],
};

export interface AlertConfig {
    enabled: boolean;
    triggerMode: 'count' | 'duration';
    consecutiveCount: number;
    durationSeconds: number;
    recoveryCount: number;
    recoverySeconds: number;
    mergeRadiusM: number;
    threshold: number | null;
}

export class GasMeasurementPlotter extends MeasurementPlotter {
    map: L.Map
    casing_layer: L.FeatureGroup
    gas_measurement_layer: L.FeatureGroup
    hotspot_layer: L.FeatureGroup
    marker: L.Marker
    gas_name: string;
    focus: boolean = false;
    slider: Slider
    numeric_dispaly: NumericDisplay
    colors: string[] = ['#19994E', '#68BB68', '#A7D866', '#D9EF8A', '#FFFEBA', '#FFDF88', '#FDAE61', '#FDAE61', '#D82F2A'];
    private minimum_concentration: number;
    private maximum_concentration: number;
    private unit: string;           
    private legend: L.Control;
    private is_visible: boolean = false;
    private renderer: L.Canvas;
    private casingRenderer: L.Canvas;
    private alertConfig: AlertConfig;
    private peakMeasurement: any | null = null;
    private peakMarker: L.Marker | null = null;
    private peakDirty: boolean = false;
    private consecutiveExceedances: number = 0;
    private exceedanceStartMs: number | null = null;
    private belowCount: number = 0;
    private belowStartMs: number | null = null;
    private sectionTriggered: boolean = false;
    private lastReadingMs: number = 0;
    private prevReadingMs: number | null = null;
    private exceedanceCount: number = 0;
    private activeSectionMarker: L.Marker | null = null;
    private activeSectionEntry: { marker: L.Marker; peak: any; basePoints: number; alertCount: number; startTime: string; endTime: string } | null = null;
    private activeSectionPeak: any | null = null;
    private activeSectionPoints: number = 0;
    private sectionMarkers: Array<{ marker: L.Marker; peak: any; basePoints: number; alertCount: number; startTime: string; endTime: string }> = [];
    public onBatchUpdate?: () => void;


    constructor(
            map: L.Map, 
            marker: L.Marker,
            type: string,
            minimum_concentration: number,
            maximum_concentration: number,
            unit: string,           
            slider: Slider,
            numeric_display: NumericDisplay,
            start_datetime: Date, 
            end_datetime: Date | null = null,
            palette: string = 'default',
            renderer?: L.Canvas,
            casingRenderer?: L.Canvas,
            alertConfig?: AlertConfig
        ) {
        super(start_datetime, end_datetime, 'gas');
        this.colors = COLOR_PALETTES[palette] || COLOR_PALETTES.default;
        this.map = map;
        this.marker = marker;
        this.casingRenderer = casingRenderer || L.canvas({ padding: 0.5 });
        this.renderer = renderer || L.canvas({ padding: 0.5 });
        this.casing_layer = L.featureGroup();
        this.gas_measurement_layer = L.featureGroup();
        this.hotspot_layer = L.featureGroup();
        this.gas_name = type;
        this.alertConfig = alertConfig || { enabled: false, triggerMode: 'count', consecutiveCount: 3, durationSeconds: 10, recoveryCount: 3, recoverySeconds: 5, mergeRadiusM: 25, threshold: null };

        this.minimum_concentration = minimum_concentration;
        this.maximum_concentration = maximum_concentration;
        this.unit = unit;           

        this.slider = slider;
        this.numeric_dispaly = numeric_display;

        this.legend = this.createLegend();
    }

    drawMeasurement(measurement: any) {
        this.addMeasurementToLayer(measurement);
    }

    protected onBatchPlotted(): void {
        const last = this.previous_measurement;
        if (!last) return;
        if (this.peakDirty && this.peakMeasurement) {
            this.peakDirty = false;
            this.updatePeakMarker(this.peakMeasurement);
            this.syncSectionMarkers();
        }
        if (this.is_visible) {
            this.updateMarkerPosition(last);
            if (this.slider.gas_name == this.gas_name) {
                this.slider.updateSliderMax();
            }
            if (this.numeric_dispaly.gas_name == this.gas_name && Number.isFinite(last.concentration)) {
                this.numeric_dispaly.updateValue(last.concentration);
            }
            if (this.focus && Number.isFinite(last.latitude) && Number.isFinite(last.longitude)) {
                this.map.panTo(new L.LatLng(last.latitude, last.longitude), { animate: false });
            }
        }
        this.onBatchUpdate?.();
    }

    private escapeHtml(value: unknown): string {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    private formatTimeHHMM(datetimeStr: string): string {
        if (!datetimeStr) return '';
        const match = String(datetimeStr).match(/T(\d{2}:\d{2})/);
        if (match) return match[1];
        const ms = MeasurementPlotter.parseDateTime(datetimeStr);
        if (!Number.isNaN(ms)) {
            const d = new Date(ms);
            return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
        return String(datetimeStr);
    }

    private updatePeakMarker(peak: any): void {
        const latlng: L.LatLngExpression = [peak.latitude, peak.longitude];
        const valStr = Number(peak.concentration).toFixed(2);
        const timeStr = this.escapeHtml(this.formatTimeHHMM(peak.datetime));
        const popupHtml = `<b>&#9733; Peak ${this.escapeHtml(this.gas_name)}</b><br><b>${valStr}</b> ${this.escapeHtml(this.unit)}<br>${timeStr}`;
        if (!this.peakMarker) {
            const icon = L.divIcon({
                className: '',
                html: '<div class="peak-pin" title="Peak concentration">&#9733;</div>',
                iconSize: [26, 26],
                iconAnchor: [13, 13],
            });
            this.peakMarker = L.marker(latlng, { icon, zIndexOffset: 500 });
            this.peakMarker.bindPopup(popupHtml);
            this.peakMarker.addTo(this.hotspot_layer);
        } else {
            this.peakMarker.setLatLng(latlng);
            this.peakMarker.setPopupContent(popupHtml);
        }
    }

    private resetAlertStreak(): void {
        if (this.activeSectionEntry) {
            this.activeSectionEntry.basePoints += this.activeSectionPoints;
        }
        this.consecutiveExceedances = 0;
        this.exceedanceStartMs = null;
        this.belowCount = 0;
        this.belowStartMs = null;
        this.sectionTriggered = false;
        this.activeSectionMarker = null;
        this.activeSectionEntry = null;
        this.activeSectionPeak = null;
        this.activeSectionPoints = 0;
    }

    private syncSectionMarkers(): void {
        for (const entry of this.sectionMarkers) {
            if (entry.peak === this.peakMeasurement) {
                if (this.hotspot_layer.hasLayer(entry.marker)) {
                    this.hotspot_layer.removeLayer(entry.marker);
                }
            } else if (!this.hotspot_layer.hasLayer(entry.marker)) {
                entry.marker.addTo(this.hotspot_layer);
            }
        }
    }

    private formatSectionPopup(entry: { peak: any; basePoints: number; alertCount: number; startTime: string; endTime: string }): string {
        const totalPts = entry.basePoints + this.activeSectionPoints;
        const timeRange = (entry.startTime && entry.endTime && entry.startTime !== entry.endTime)
            ? `${entry.startTime}\u2013${entry.endTime}`
            : (entry.endTime || entry.startTime);
        const header = entry.alertCount > 1
            ? `<b>&#9888; Alert Hotspot (${this.escapeHtml(this.gas_name)}) &middot; ${entry.alertCount} alerts</b>`
            : `<b>&#9888; Alert Section (${this.escapeHtml(this.gas_name)})</b>`;
        return `${header}<br>Peak: <b>${Number(entry.peak.concentration).toFixed(2)}</b> ${this.escapeHtml(this.unit)}<br>${this.escapeHtml(timeRange)} (${totalPts} pts)`;
    }

    private upsertActiveSectionMarker(): void {
        if (!this.activeSectionPeak) return;
        const secPeak = this.activeSectionPeak;
        const secLatLng = L.latLng(secPeak.latitude, secPeak.longitude);
        const secTime = this.formatTimeHHMM(secPeak.datetime);
        if (!this.activeSectionMarker) {
            const radius = this.alertConfig.mergeRadiusM;
            let nearby: { marker: L.Marker; peak: any; basePoints: number; alertCount: number; startTime: string; endTime: string } | null = null;
            if (radius > 0) {
                let bestDist = Infinity;
                for (const existing of this.sectionMarkers) {
                    const d = existing.marker.getLatLng().distanceTo(secLatLng);
                    if (d <= radius && d < bestDist) {
                        bestDist = d;
                        nearby = existing;
                    }
                }
            }
            if (nearby) {
                nearby.alertCount += 1;
                if (secTime) nearby.endTime = secTime;
                if (secPeak.concentration > nearby.peak.concentration) {
                    nearby.peak = secPeak;
                    nearby.marker.setLatLng(secLatLng);
                }
                nearby.marker.setPopupContent(this.formatSectionPopup(nearby));
                this.activeSectionMarker = nearby.marker;
                this.activeSectionEntry = nearby;
            } else {
                const secIcon = L.divIcon({
                    className: '',
                    html: '<div class="section-alert-pin" title="Threshold triggered">!</div>',
                    iconSize: [22, 22],
                    iconAnchor: [11, 11],
                });
                const marker = L.marker(secLatLng, { icon: secIcon, zIndexOffset: 400 });
                const entry = {
                    marker,
                    peak: secPeak,
                    basePoints: 0,
                    alertCount: 1,
                    startTime: secTime,
                    endTime: secTime,
                };
                marker.bindPopup(this.formatSectionPopup(entry));
                this.activeSectionMarker = marker;
                this.activeSectionEntry = entry;
                this.sectionMarkers.push(entry);
            }
        } else if (this.activeSectionEntry) {
            const entry = this.activeSectionEntry;
            if (secTime) entry.endTime = secTime;
            if (secPeak.concentration >= entry.peak.concentration) {
                entry.peak = secPeak;
                entry.marker.setLatLng(secLatLng);
            }
            entry.marker.setPopupContent(this.formatSectionPopup(entry));
        }
        this.syncSectionMarkers();
    }

    getPeakMeasurement(): any | null {
        return this.peakMeasurement;
    }

    getExceedanceCount(): number {
        return this.exceedanceCount;
    }

    getAlertThreshold(): number | null {
        return this.alertConfig.threshold;
    }

    isInAlertCooldown(): boolean {
        return Boolean(
            this.alertConfig.enabled &&
            this.alertConfig.threshold !== null &&
            this.alertConfig.threshold > 0 &&
            this.sectionTriggered
        );
    }

    isAlertActive(): boolean {
        if (!this.alertConfig.enabled || this.alertConfig.threshold === null || this.alertConfig.threshold <= 0) {
            return false;
        }
        if (this.belowCount > 0) {
            return false;
        }
        if (this.sectionTriggered) {
            return true;
        }
        if (this.alertConfig.triggerMode === 'duration') {
            return (
                this.exceedanceStartMs !== null &&
                (this.lastReadingMs - this.exceedanceStartMs) >= this.alertConfig.durationSeconds * 1000
            );
        }
        return this.consecutiveExceedances >= this.alertConfig.consecutiveCount;
    }

    jumpToPeak(): void {
        if (!this.peakMeasurement || !Number.isFinite(this.peakMeasurement.latitude) || !Number.isFinite(this.peakMeasurement.longitude)) return;
        const latlng = new L.LatLng(this.peakMeasurement.latitude, this.peakMeasurement.longitude);
        this.map.setView(latlng, Math.max(this.map.getZoom(), 16));
        if (this.peakMarker && this.is_visible) {
            this.peakMarker.openPopup();
        }
    }

    updateMarkerPosition(measurement: any) {
        if (Number.isFinite(measurement.latitude) && Number.isFinite(measurement.longitude)) {
            if (Number.isFinite(measurement.heading)) {
                this.marker.setRotationAngle(measurement.heading);
            }
            this.marker.setLatLng([measurement.latitude, measurement.longitude]);
        }
    }

    addMeasurementToLayer(measurement: any) {
        if (!Number.isFinite(measurement.latitude) || !Number.isFinite(measurement.longitude)) {
            return;
        }

        let isAboveThreshold = false;
        if (Number.isFinite(measurement.concentration)) {
            if (!this.peakMeasurement || measurement.concentration > this.peakMeasurement.concentration) {
                this.peakMeasurement = measurement;
                this.peakDirty = true;
            }
            const thresh = this.alertConfig.threshold;
            if (this.alertConfig.enabled && thresh !== null && thresh > 0) {
                const readingMs = MeasurementPlotter.parseDateTime(measurement.datetime);
                const hasValidTime = Number.isFinite(readingMs);
                if (hasValidTime) {
                    const maxGapMs = Math.max(15000, this.alertConfig.durationSeconds * 1000);
                    if (this.prevReadingMs !== null && (readingMs - this.prevReadingMs) > maxGapMs) {
                        this.resetAlertStreak();
                    }
                    this.prevReadingMs = readingMs;
                    this.lastReadingMs = readingMs;
                }
                if (measurement.concentration >= thresh) {
                    isAboveThreshold = true;
                    this.exceedanceCount += 1;
                    this.belowCount = 0;
                    this.belowStartMs = null;
                    if (this.alertConfig.triggerMode !== 'duration' || hasValidTime) {
                        this.consecutiveExceedances += 1;
                        this.activeSectionPoints += 1;
                        if (hasValidTime && this.exceedanceStartMs === null) {
                            this.exceedanceStartMs = readingMs;
                        }
                        if (!this.activeSectionPeak || measurement.concentration > this.activeSectionPeak.concentration) {
                            this.activeSectionPeak = measurement;
                        }
                        if (this.isAlertActive() && this.activeSectionPeak) {
                            this.sectionTriggered = true;
                            this.upsertActiveSectionMarker();
                        }
                    }
                } else if (this.sectionTriggered) {
                    this.belowCount += 1;
                    if (hasValidTime && this.belowStartMs === null) {
                        this.belowStartMs = readingMs;
                    }
                    const cooledDown = this.alertConfig.triggerMode === 'duration'
                        ? (hasValidTime && this.belowStartMs !== null && (readingMs - this.belowStartMs) >= this.alertConfig.recoverySeconds * 1000)
                        : (this.belowCount >= this.alertConfig.recoveryCount);
                    if (cooledDown) {
                        this.resetAlertStreak();
                    }
                } else {
                    this.resetAlertStreak();
                }
            }
        }

        const color = this.getColor(measurement.concentration);

        if (
            this.previous_measurement !== null &&
            Number.isFinite(this.previous_measurement.latitude) &&
            Number.isFinite(this.previous_measurement.longitude)
        ) {
            const latlngs: L.LatLngExpression[] = [
                [this.previous_measurement.latitude, this.previous_measurement.longitude],
                [measurement.latitude, measurement.longitude]
            ];

            L.polyline(latlngs, {
                color: isAboveThreshold ? '#dc2626' : '#0f172a',
                opacity: isAboveThreshold ? 0.95 : 0.85,
                weight: isAboveThreshold ? 12 : 8,
                interactive: false,
                renderer: this.casingRenderer,
            }).addTo(this.casing_layer);

            const line = L.polyline(latlngs, {
                color: color,
                opacity: 1,
                weight: 6,
                renderer: this.renderer,
            });
            this.attachLazyPopup(line, measurement);
            line.addTo(this.gas_measurement_layer);
        } else {
            const pointMarker = L.circleMarker([measurement.latitude, measurement.longitude], {
                radius: 4,
                color: color,
                fillColor: color,
                fillOpacity: 1,
                weight: 1,
                renderer: this.renderer,
            });
            this.attachLazyPopup(pointMarker, measurement);
            pointMarker.addTo(this.gas_measurement_layer);
        }
    }

    private attachLazyPopup(layer: L.Layer, measurement: any): void {
        layer.on('click', async (e: L.LeafletMouseEvent) => {
            const timeStr = this.escapeHtml(this.formatTimeHHMM(measurement.datetime));
            const concStr = Number.isFinite(measurement.concentration)
                ? Number(measurement.concentration).toFixed(2)
                : '--';
            const baseLine = `<b>${this.escapeHtml(measurement.type)}</b>: <b>${this.escapeHtml(concStr)}</b> ${this.escapeHtml(measurement.unit || '')}`;
            const popup = L.popup()
                .setLatLng(e.latlng)
                .setContent(`<b>${timeStr}</b><br>${baseLine}<div style="color:#64748b;font-size:0.8em;margin-top:2px;">Loading other species...</div>`)
                .openOn(this.map);

            if (!measurement.datetime) return;
            try {
                const resp = await fetch(`/api/measurement/at?datetime=${encodeURIComponent(measurement.datetime)}`);
                if (!resp.ok || !popup.isOpen()) return;
                const payload = await resp.json();
                if (!popup.isOpen()) return;
                const list: Array<{ type: string; concentration: number; unit: string }> = Array.isArray(payload?.species) ? payload.species : [];
                if (!list.length) {
                    popup.setContent(`<b>${timeStr}</b><br>${baseLine}`);
                    return;
                }
                const lines = list.map((sp) => {
                    const val = Number.isFinite(sp.concentration) ? Number(sp.concentration).toFixed(2) : '--';
                    const spName = this.escapeHtml(sp.type);
                    const spUnit = this.escapeHtml(sp.unit || '');
                    const label = sp.type === this.gas_name ? `<b>${spName}</b>` : spName;
                    return `${label}: <b>${this.escapeHtml(val)}</b> ${spUnit}`;
                });
                popup.setContent(`<b>${timeStr}</b><br>${lines.join('<br>')}`);
            } catch (_) {
                if (popup.isOpen()) {
                    popup.setContent(`<b>${timeStr}</b><br>${baseLine}`);
                }
            }
        });
    }

    setFocus(focus: boolean): void {
        this.focus = focus;
        if (this.focus) {
            this.map.dragging.disable();
            if (this.previous_measurement && Number.isFinite(this.previous_measurement.latitude) && Number.isFinite(this.previous_measurement.longitude)) {
                this.map.panTo(new L.LatLng(this.previous_measurement.latitude, this.previous_measurement.longitude));
            }
        } else {
            this.map.dragging.enable();
        }
      }

    private getColor(value: number): string {
        const range = this.maximum_concentration - this.minimum_concentration;
        if (!Number.isFinite(value) || !Number.isFinite(range) || range <= 0 || value <= this.minimum_concentration) {
            return this.colors[0];
        } else if (value >= this.maximum_concentration) {
            return this.colors[this.colors.length - 1];
        }

        const step = range / (this.colors.length - 1);
        const index = Math.max(0, Math.min(Math.floor((value - this.minimum_concentration) / step), this.colors.length - 2));
        const nextIndex = Math.min(index + 1, this.colors.length - 1);

        const color1 = this.colors[index];
        const color2 = this.colors[nextIndex];

        const ratio = (value - (this.minimum_concentration + index * step)) / step;

        return GasMeasurementPlotter.interpolateColor(color1, color2, ratio);
    }
    
    static interpolateColor(color1: string, color2: string, ratio: number): string {
        const hexToRgb = (hex: string) => {
            const bigint = parseInt(hex.slice(1), 16);
            return [(bigint >> 16) & 255, (bigint >> 8) & 255, bigint & 255];
        };
    
        const rgbToHex = (r: number, g: number, b: number) => {
            const componentToHex = (c: number) => c.toString(16).padStart(2, '0');
            return `#${componentToHex(r)}${componentToHex(g)}${componentToHex(b)}`;
        };
    
        const [r1, g1, b1] = hexToRgb(color1);
        const [r2, g2, b2] = hexToRgb(color2);
    
        const r = Math.round(r1 + ratio * (r2 - r1));
        const g = Math.round(g1 + ratio * (g2 - g1));
        const b = Math.round(b1 + ratio * (b2 - b1));
    
        return rgbToHex(r, g, b);
    }

    getRequestUrl(): string {
        const start = MeasurementPlotter.formatToISODateTime(this.start_datetime);

        if (this.end_datetime !== null) {
            const end = MeasurementPlotter.formatToISODateTime(this.end_datetime);
            return `/measurement/gas?with-location=1&start=${start}&end=${end}&type=${this.gas_name}`;  
        } else {
            return `/measurement/gas?with-location=1&start=${start}&type=${this.gas_name}`;
        }
    }

    show(show: boolean) {
        if (this.is_visible === show) {
            return;
        }
        this.is_visible = show;
        if (show) {
            this.map.addLayer(this.casing_layer);
            this.map.addLayer(this.gas_measurement_layer);
            this.map.addLayer(this.hotspot_layer);
            this.map.addControl(this.legend);
            if (this.previous_measurement) {
                this.updateMarkerPosition(this.previous_measurement);
            }
        } else {
            this.map.removeLayer(this.hotspot_layer);
            this.map.removeLayer(this.gas_measurement_layer);
            this.map.removeLayer(this.casing_layer);
            this.map.removeControl(this.legend);
        }
    }

    getBounds(): L.LatLngBounds {
        return this.gas_measurement_layer.getBounds();
    }

    private createLegend(): L.Control {
        var legend = new L.Control({position: 'bottomright'});
        var grades = this.generateEquallySpacedValues(this.minimum_concentration, this.maximum_concentration, 8);

        
        const span = this.maximum_concentration - this.minimum_concentration;
        const decimals = span >= 10 ? 0 : (span >= 2 ? 1 : 2);

        var div = L.DomUtil.create('div', 'info legend')
        
        div.innerHTML += '<h4>' + this.escapeHtml(this.gas_name) + ' ' + this.escapeHtml(this.unit) + '</h4>';
        for (var i = 0; i < grades.length; i++) {
            div.innerHTML +=
                '<i style="background:' + this.getColor(grades[i]) + '"></i> ' +
                grades[i].toFixed(decimals) + (i + 1 < grades.length ? '&ndash;' + grades[i + 1].toFixed(decimals) + '<br>' : '+');
        }


        legend.onAdd = function (map: L.Map) { return div; };

        return legend;
        
    }

    private generateEquallySpacedValues(min: number, max: number, n: number): number[] {
        if (n === 1) return [min];
    
        const step = (max - min) / (n - 1);
        const values: number[] = [];
    
        for (let i = 0; i < n; i++) {
            values.push(min + i * step);
        }
    
        return values;
    }
}
