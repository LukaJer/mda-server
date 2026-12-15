import * as L from 'leaflet';

export class Slider {
    private slider_element: HTMLInputElement;
    public gas_name: string | null = null;
    private data_map: Map<string, any> | null = null;
    private map: L.Map;
    private popup: L.Popup | null = null;
    private fetchTimer: any = null;
    private fetchController: AbortController | null = null;
    private activeDateKey: string | null = null;
    private dateKeys: string[] = [];

    constructor(
        slider_id: string,
        map: L.Map
    ) {
        this.slider_element = document.getElementById(slider_id) as HTMLInputElement;
        this.map = map;
        this.slider_element.addEventListener('input', this.showPopupOnDrag.bind(this));
        this.slider_element.addEventListener('mousedown', this.showPopupOnDrag.bind(this));
        this.slider_element.addEventListener('touchstart', this.showPopupOnDrag.bind(this));
        this.slider_element.addEventListener('mouseup', this.hidePopup.bind(this));
        this.slider_element.addEventListener('touchend', this.hidePopup.bind(this));
        this.updateSliderMax();
    }

    public updateSliderMax() {
        if (this.data_map) {
            this.dateKeys = Array.from(this.data_map.keys());
            this.slider_element.max = Math.max(0, this.dateKeys.length - 1).toString();
        } else {
            this.dateKeys = [];
        }
    }

    public updateGasType(gas: string, data_map: Map<string, any>) {
        this.gas_name = gas;
        this.data_map = data_map;
        this.updateSliderMax();
    }

    private showPopupOnDrag() {
        const index = parseInt(this.slider_element.value, 10);
        this.updatePopup(index);
    }

    private hidePopup() {
        if (this.fetchTimer) {
            clearTimeout(this.fetchTimer);
            this.fetchTimer = null;
        }
        if (this.fetchController) {
            this.fetchController.abort();
            this.fetchController = null;
        }
        this.activeDateKey = null;
        if (this.popup) {
            this.map.closePopup(this.popup);
            this.popup = null;
        }
    }

    private escapeHtml(val: unknown): string {
        return String(val ?? '')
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
        const d = new Date(datetimeStr);
        if (!Number.isNaN(d.getTime())) {
            return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
        }
        return String(datetimeStr);
    }

    private updatePopup(index: number) {
        if (!this.data_map) return;
        const selectedDate = this.dateKeys[index];
        if (!selectedDate) return;
        const data = this.data_map.get(selectedDate);
        if (!data || !Number.isFinite(data.latitude) || !Number.isFinite(data.longitude)) return;

        this.activeDateKey = selectedDate;
        const timeStr = this.escapeHtml(this.formatTimeHHMM(selectedDate));
        const concStr = Number.isFinite(data.concentration) ? Number(data.concentration).toFixed(2) : '--';
        const baseLine = `<b>${this.escapeHtml(this.gas_name)}</b>: <b>${this.escapeHtml(concStr)}</b> ${this.escapeHtml(data.unit || '')}`;
        const initialContent = `<b>${timeStr}</b><br>${baseLine}`;

        if (this.popup) {
            this.popup.setLatLng([data.latitude, data.longitude])
                      .setContent(initialContent)
                      .openOn(this.map);
        } else {
            this.popup = L.popup()
                         .setLatLng([data.latitude, data.longitude])
                         .setContent(initialContent)
                         .openOn(this.map);
        }
        this.map.panTo(new L.LatLng(data.latitude, data.longitude));

        if (this.fetchTimer) clearTimeout(this.fetchTimer);
        if (this.fetchController) {
            this.fetchController.abort();
            this.fetchController = null;
        }
        this.fetchTimer = setTimeout(async () => {
            const ctrl = new AbortController();
            this.fetchController = ctrl;
            try {
                const resp = await fetch(`/api/measurement/at?datetime=${encodeURIComponent(selectedDate)}`, { signal: ctrl.signal });
                if (!resp.ok || this.activeDateKey !== selectedDate || !this.popup || !this.popup.isOpen()) return;
                const payload = await resp.json();
                if (this.activeDateKey !== selectedDate || !this.popup || !this.popup.isOpen()) return;
                const list: Array<{ type: string; concentration: number; unit: string }> = Array.isArray(payload?.species) ? payload.species : [];
                if (!list.length) return;
                const lines = list.map((sp) => {
                    const val = Number.isFinite(sp.concentration) ? Number(sp.concentration).toFixed(2) : '--';
                    const spName = this.escapeHtml(sp.type);
                    const spUnit = this.escapeHtml(sp.unit || '');
                    const label = sp.type === this.gas_name ? `<b>${spName}</b>` : spName;
                    return `${label}: <b>${this.escapeHtml(val)}</b> ${spUnit}`;
                });
                this.popup.setContent(`<b>${timeStr}</b><br>${lines.join('<br>')}`);
            } catch (_) {}
        }, 120);
    }
}