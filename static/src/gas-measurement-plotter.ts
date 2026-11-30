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
    private lastReadingMs: number = 0;
    private exceedanceCount: number = 0;
    private activeSectionMarker: L.Marker | null = null;
    private activeSectionPeak: any | null = null;
    private activeSectionPoints: number = 0;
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
        this.alertConfig = alertConfig || { enabled: false, triggerMode: 'count', consecutiveCount: 3, durationSeconds: 10, threshold: null };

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
        }
        if (this.is_visible) {
            this.updateMarkerPosition(last);
            if (this.slider.gas_name == this.gas_name) {
                this.slider.updateSliderMax();
            }
            if (this.numeric_dispaly.gas_name == this.gas_name) {
                this.numeric_dispaly.updateValue(last.concentration);
            }
            if (this.focus && Number.isFinite(last.latitude) && Number.isFinite(last.longitude)) {
                this.map.panTo(new L.LatLng(last.latitude, last.longitude));
            }
        }
        this.onBatchUpdate?.();
    }

    private formatTimeHHMM(datetimeStr: string): string {
        if (!datetimeStr) return '';
        const match = String(datetimeStr).match(/T(\d{2}:\d{2})/);
        if (match) return match[1];
        const d = new Date(datetimeStr);
        if (!Number.isNaN(d.getTime())) {
            return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
        return String(datetimeStr);
    }

    private updatePeakMarker(peak: any): void {
        const latlng: L.LatLngExpression = [peak.latitude, peak.longitude];
        const valStr = Number(peak.concentration).toFixed(2);
        const timeStr = this.formatTimeHHMM(peak.datetime);
        const popupHtml = `<b>&#9733; Peak ${this.gas_name}</b><br><b>${valStr}</b> ${this.unit}<br>${timeStr}`;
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

    getPeakMeasurement(): any | null {
        return this.peakMeasurement;
    }

    getExceedanceCount(): number {
        return this.exceedanceCount;
    }

    getAlertThreshold(): number | null {
        return this.alertConfig.threshold;
    }

    isAlertActive(): boolean {
        if (!this.alertConfig.enabled || this.alertConfig.threshold === null || this.alertConfig.threshold <= 0) {
            return false;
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
        if (!this.peakMeasurement) return;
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
                const parsedMs = measurement.datetime ? Date.parse(measurement.datetime) : NaN;
                const readingMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
                this.lastReadingMs = readingMs;
                if (measurement.concentration >= thresh) {
                    isAboveThreshold = true;
                    this.consecutiveExceedances += 1;
                    this.exceedanceCount += 1;
                    this.activeSectionPoints += 1;
                    if (this.exceedanceStartMs === null) {
                        this.exceedanceStartMs = readingMs;
                    }
                    if (!this.activeSectionPeak || measurement.concentration > this.activeSectionPeak.concentration) {
                        this.activeSectionPeak = measurement;
                    }
                    if (this.isAlertActive() && this.activeSectionPeak) {
                        const secPeak = this.activeSectionPeak;
                        const secLatLng: L.LatLngExpression = [secPeak.latitude, secPeak.longitude];
                        const secPopup = `<b>&#9888; Alert Section (${this.gas_name})</b><br>Peak: <b>${Number(secPeak.concentration).toFixed(2)}</b> ${this.unit}<br>${this.formatTimeHHMM(secPeak.datetime)} (${this.activeSectionPoints} pts)`;
                        if (!this.activeSectionMarker) {
                            const secIcon = L.divIcon({
                                className: '',
                                html: '<div class="section-alert-pin" title="Threshold triggered">!</div>',
                                iconSize: [22, 22],
                                iconAnchor: [11, 11],
                            });
                            this.activeSectionMarker = L.marker(secLatLng, { icon: secIcon, zIndexOffset: 400 });
                            this.activeSectionMarker.bindPopup(secPopup);
                            this.activeSectionMarker.addTo(this.hotspot_layer);
                        } else {
                            this.activeSectionMarker.setLatLng(secLatLng);
                            this.activeSectionMarker.setPopupContent(secPopup);
                        }
                    }
                } else {
                    this.consecutiveExceedances = 0;
                    this.exceedanceStartMs = null;
                    this.activeSectionMarker = null;
                    this.activeSectionPeak = null;
                    this.activeSectionPoints = 0;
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
        layer.on('click', (e: L.LeafletMouseEvent) => {
            L.popup()
                .setLatLng(e.latlng)
                .setContent(`${measurement.datetime}<br>${measurement.type}: <b>${measurement.concentration}</b>${measurement.unit}`)
                .openOn(this.map);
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
        if (value <= this.minimum_concentration) {
            return this.colors[0];
        } else if (value >= this.maximum_concentration) {
            return this.colors[this.colors.length - 1];
        }
    
        const range = this.maximum_concentration - this.minimum_concentration;
        const step = range / (this.colors.length - 1);
        const index = Math.floor((value - this.minimum_concentration) / step);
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
        
        div.innerHTML += '<h4>' + this.gas_name + ' ' + this.unit + '</h4>';
        for (var i = 0; i < grades.length; i++) {
            div.innerHTML +=
                '<i style="background:' + this.getColor(grades[i]) + '"></i> ' +
                grades[i].toFixed(decimals) + (grades[i + 1] ? '&ndash;' + grades[i + 1].toFixed(decimals) + '<br>' : '+');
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
