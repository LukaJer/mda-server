import * as L from 'leaflet';
import { AimIcon } from './aim-icon';

export class FocusControl extends L.Control {
  private setFocusCallback: (focus: boolean) => void;
  private aimIcon: AimIcon;
  private button?: HTMLAnchorElement;
  private container?: HTMLElement;
  private isActive = false;

  constructor(options: L.ControlOptions, setFocusCallback: (focus: boolean) => void, initialActive = false) {
    super(options);
    this.setFocusCallback = setFocusCallback;
    this.isActive = initialActive;
    this.aimIcon = new AimIcon();
  }
  onAdd(map: L.Map): HTMLElement {
    const container = L.DomUtil.create('div', 'leaflet-bar leaflet-control');
    this.container = container;
    this.button = L.DomUtil.create('a', 'leaflet-control-button', container);
    L.DomEvent.disableClickPropagation(this.button);
    this.button.href = "#"; // Need so the button shows the click symbol when hovered


    // Add CSS to center the SVG
    this.button.style.display = 'flex';
    this.button.style.alignItems = 'center';
    this.button.style.justifyContent = 'center';

    this.button.appendChild(this.aimIcon.getElement());
    this.updateUI();


    L.DomEvent.on(this.button, 'click', (e: Event) => {
      L.DomEvent.preventDefault(e);
      this.isActive = !this.isActive;
      this.setFocusCallback(this.isActive);
      this.updateUI();
    });

    return container;
  }

  onRemove(map: L.Map): void {
    this.button = undefined;
    this.container = undefined;
  }

  public setActive(active: boolean): void {
    this.isActive = active;
    this.updateUI();
  }

  private updateUI(): void {
    const color = this.isActive ? "red" : "grey";
    this.aimIcon.updateColor(color);
    const title = this.isActive ? "Focus On (click to disable)" : "Focus Off (click to enable)";
    if (this.button) {
      this.button.title = title;
      this.button.setAttribute('aria-pressed', String(this.isActive));
    }
    if (this.container) {
      this.container.title = title;
    }
  }

}
