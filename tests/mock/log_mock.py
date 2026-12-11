import time
from datetime import datetime
from typing import Optional

import requests

from server import load_devices_config
from models.log_model import Log
from tests.mock.measurement_mock import MeasurementMock


class LogMock(MeasurementMock):
    _ENVEA_SENSORS = ("AC32e", "O342e", "CO12e")

    def __init__(self):
        MeasurementMock.__init__(self)
        self.start_time = time.time()
        self._last_sent: dict[str, str] = {}
        # sensor -> (status_text, expires_at_mono or None for persistent)
        self._cmd_override: dict[str, tuple[str, Optional[float]]] = {}
        self._http = requests.Session()
        cfg = load_devices_config()
        self._sensors = tuple(k for k, v in cfg.items() if v.get("enabled", False))

    def _send_if_changed(self, sensor: str, description: str, now: datetime) -> None:
        if sensor not in self._sensors:
            return
        if self._last_sent.get(sensor) == description:
            return
        self._last_sent[sensor] = description
        self._post_measurement(
            Log(datetime=now, sensor=sensor, description=description),
            '/measurement/log',
        )

    def _poll_envea_commands(self, now: datetime) -> None:
        base = self.SERVER_URL.rstrip("/")
        now_mono = time.monotonic()
        for sensor in self._ENVEA_SENSORS:
            if sensor not in self._sensors:
                continue
            try:
                resp = self._http.get(
                    f"{base}/api/devices/envea/{sensor}/commands/poll",
                    timeout=1.0,
                )
                if resp.status_code != 200:
                    continue
                cmds = resp.json().get("commands") or []
            except Exception:
                continue

            for cmd in cmds:
                c = str(cmd).strip().lower()
                if c == "measure":
                    self._cmd_override.pop(sensor, None)
                    self._send_if_changed(sensor, "OK", now)
                elif c == "standby":
                    self._cmd_override[sensor] = ("Stand-by", None)
                elif c == "ref_zero":
                    self._cmd_override[sensor] = ("Reference zero", now_mono + 8.0)
                elif c == "zero":
                    self._cmd_override[sensor] = ("Zero", now_mono + 8.0)
                elif c == "reset":
                    self._cmd_override[sensor] = ("Warming up", now_mono + 8.0)

    def _apply_override(self, sensor: str, now: datetime, now_mono: float) -> bool:
        override = self._cmd_override.get(sensor)
        if override is None:
            return False
        ov_status, expires_at = override
        if expires_at is None or now_mono < expires_at:
            self._send_if_changed(sensor, ov_status, now)
            return True
        self._cmd_override.pop(sensor, None)
        return False

    def _measurement_routine(self) -> None:
        while not self._stop.is_set():
            elapsed = time.time() - self.start_time
            now = datetime.now()
            now_mono = time.monotonic()

            self._poll_envea_commands(now)

            if elapsed < 3.0:
                for s in self._sensors:
                    if not self._apply_override(s, now, now_mono):
                        self._send_if_changed(s, "Unconnected", now)
            elif elapsed < 6.0:
                self._send_if_changed("GPS", "Waiting for GPS fix", now)
                for s in self._sensors:
                    if s != "GPS" and not self._apply_override(s, now, now_mono):
                        self._send_if_changed(s, "Waiting for GPS time", now)
            elif elapsed < 12.0:
                self._send_if_changed("GPS", "OK", now)
                self._send_if_changed("Wind", "OK", now)
                for s in ("AC32e", "O342e", "CO12e", "Picarro"):
                    if not self._apply_override(s, now, now_mono):
                        self._send_if_changed(s, "Warming up", now)
                self._send_if_changed("Grimm11D", "Warming up / Zeroing", now)
            else:
                cycle = (elapsed - 12.0) % 45.0
                for s in self._sensors:
                    if self._apply_override(s, now, now_mono):
                        continue

                    if s == "AC32e" and 8.0 <= cycle < 13.0:
                        # Simulates 0xB5 bit 0 (Reference zero)
                        self._send_if_changed(s, "Reference zero", now)
                    elif s == "CO12e" and 14.0 <= cycle < 19.0:
                        # Simulates 0xB7 bit 0 + 0xB9 bits 2 & 11 (Defaults)
                        self._send_if_changed(s, "Alarm: Pressure, Optical temp", now)
                    elif s == "O342e" and 20.0 <= cycle < 26.0:
                        self._send_if_changed(s, "ERROR: Modbus read timeout", now)
                    elif s == "Wind" and 32.0 <= cycle < 37.0:
                        self._send_if_changed(s, "ERROR: UMB status 40 (calibrating)", now)
                    else:
                        self._send_if_changed(s, "OK", now)

            time.sleep(1.0)
