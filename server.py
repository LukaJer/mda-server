import bisect
import csv
import datetime
import glob
import hmac
import io
import json
import math
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from configparser import ConfigParser
from functools import wraps
from typing import List

from flask import Flask, Response, request, jsonify, render_template, redirect, send_file, session, stream_with_context
import numpy as np
from sqlalchemy import event
from werkzeug.security import check_password_hash, generate_password_hash

from models.average_wind_measurement_with_location import AverageWindMeasurementWithLocation
from models.base_model import db
from models.campaign_model import Campaign
from models.campaign_note_model import CampaignNote
from models.gas_measurement_model import GasMeasurement
from models.gas_measurement_with_location import GasMeasurementWithLocation
from models.location_measurement_model import LocationMeasurement
from models.log_model import Log
from models.wind_measurement_model import WindMeasurement
from models.wind_measurement_with_location import WindMeasurementWithLocation
from util.api_helper import ApiHelper, Request
from util.campaign_statistics import get_campaign_statistics_for_gas, plot_baselines
from util.interplator import Interpolator
from util.timeit import timeit
from util.windrose import create_windrose, get_average_wind_speed_and_direction

measurement_type_look_up = {
    "gas": GasMeasurement,
    "wind": WindMeasurement,
    "location": LocationMeasurement,
    "log": Log,
}


class HttpException(Exception):
    def __init__(self, message: str, error_code: int):
        super().__init__(message)
        self.error_code = error_code


def serialize(func):
    @wraps(func)
    def wrapper(*args, **kwargs):
        try:
            measurements = func(*args, **kwargs)
            if len(measurements) == 0:
                return {"error": "No measurements available"}, 412
            return jsonify([measurement.serialize() for measurement in measurements])
        except KeyError:
            return {"error": "Invalid measurement type"}, 415
        except HttpException as error:
            return {"error": str(error)}, error.error_code
        except Exception as error:
            return {"error": str(error)}, 500
    return wrapper


def _get_server_ips() -> list[str]:
    """Return non-loopback IPv4 addresses of the host for display on the dashboard."""
    ips: list[str] = []
    try:
        out = subprocess.check_output(["hostname", "-I"], text=True, timeout=1.0).strip()
        for tok in out.split():
            if ":" not in tok and not tok.startswith("127.") and tok not in ips:
                ips.append(tok)
    except Exception:
        pass
    if not ips:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("10.255.255.255", 1))
                ip = s.getsockname()[0]
                if ip and not ip.startswith("127."):
                    ips.append(ip)
        except Exception:
            pass
    return ips


DEVICES_CONFIG_PATH = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "devices.json")
)
SETTINGS_PATH = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "settings.json")
)
_settings_lock = threading.RLock()
_PIN_PBKDF2_METHOD = "pbkdf2:sha256:200000"
_fallback_pin_cache: dict[str, str] = {}


def _is_valid_pin_hash(val: object) -> bool:
    """Return True if val is a valid PBKDF2-SHA256 password hash string."""
    if not isinstance(val, str):
        return False
    parts = val.split("$")
    if len(parts) != 3:
        return False
    method_parts = parts[0].split(":")
    if len(method_parts) != 3 or method_parts[0] != "pbkdf2" or method_parts[1] != "sha256":
        return False
    try:
        iters = int(method_parts[2])
    except ValueError:
        return False
    return iters >= 1000 and bool(parts[1]) and bool(parts[2])


def _hash_pin(pin: str) -> str:
    """Hash a 4-digit PIN using salted PBKDF2-SHA256."""
    return generate_password_hash(pin, method=_PIN_PBKDF2_METHOD)


def _verify_pin(pin: str, pin_hash: str) -> bool:
    """Verify a candidate PIN against a stored PBKDF2-SHA256 hash."""
    if not isinstance(pin, str) or not _is_valid_pin_hash(pin_hash):
        return False
    return check_password_hash(pin_hash, pin)


def _get_default_pin() -> str:
    env_pin = os.environ.get("MDA_ADMIN_PIN", "")
    return env_pin if re.fullmatch(r"\d{4}", env_pin) else "1234"


def _get_fallback_pin_hash() -> str:
    pin = _get_default_pin()
    with _settings_lock:
        cached = _fallback_pin_cache.get(pin)
        if cached is None:
            cached = _hash_pin(pin)
            _fallback_pin_cache[pin] = cached
        return cached


def default_settings() -> dict:
    return {
        "map": {
            "default_layer": "OSM",
            "cached_layers": ["LocalG"],
            "cache_bbox": {
                "lat_min": 48.06,
                "lat_max": 48.22,
                "lon_min": 11.45,
                "lon_max": 11.72,
            },
            "cache_zooms": [14, 15, 16, 17],
            "tile_source_url": "http://127.0.0.1:8080/tile/{z}/{x}/{y}.png",
            "active_mbtiles": "planet_11.337_48.047_b531ac7e.mbtiles",
            "mbtiles_descriptions": {},
            "color_palette": "default",
        },
        "dashboard": {
            "show_stale_values": False,
        },
        "alerts": {
            "enabled": True,
            "trigger_mode": "count",
            "consecutive_count": 3,
            "duration_seconds": 10,
            "recovery_count": 3,
            "recovery_seconds": 5,
            "merge_radius_m": 25,
            "species_enabled": {
                "NO": True,
                "NO2": True,
                "NOx": True,
                "O3": True,
                "CO": True,
                "PM10": True,
                "PM4": True,
                "PM2.5": True,
                "PM1": True,
                "CH4": True,
                "CH4-LI": True,
                "CO2": True,
                "CO2-LI": True,
                "H2O": True,
            },
            "thresholds": {
                "NO": 200.0,
                "NO2": 40.0,
                "NOx": 250.0,
                "O3": 100.0,
                "CO": 2.0,
                "PM10": 50.0,
                "PM4": 40.0,
                "PM2.5": 25.0,
                "PM1": 20.0,
                "CH4": 5.0,
                "CH4-LI": 5.0,
                "CO2": 600.0,
                "CO2-LI": 600.0,
                "H2O": 80.0,
            },
            "map_actions": {
                "flash_border": True,
                "jump_to_peak": False,
                "play_sound": False,
            },
            "dashboard_actions": {
                "show_banner": True,
                "highlight_cards": True,
                "flash_border": False,
                "play_sound": False,
            },
        },
        "security": {
            "pin_hash": _get_fallback_pin_hash(),
            "pin_epoch": 1,
        },
    }


MAPS_DIR = os.path.join(os.path.dirname(__file__), "static", "maps")
_MBTILES_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.mbtiles$")
_mbtiles_local = threading.local()


def _get_mbtiles_conn(path: str) -> sqlite3.Connection:
    """Return a cached thread-local read-only sqlite3 connection for path, reopening if mtime_ns changed."""
    cache = getattr(_mbtiles_local, "conns", None)
    if cache is None:
        cache = {}
        _mbtiles_local.conns = cache

    mtime_ns = os.stat(path).st_mtime_ns
    entry = cache.get(path)
    if entry is not None:
        cached_mtime, conn = entry
        if cached_mtime == mtime_ns:
            return conn
        try:
            conn.close()
        except sqlite3.Error:
            pass
        cache.pop(path, None)

    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    cache[path] = (mtime_ns, conn)
    return conn


def _evict_mbtiles_conn(path: str) -> None:
    """Close and remove any cached thread-local sqlite3 connection for path."""
    cache = getattr(_mbtiles_local, "conns", None)
    if not cache:
        return
    entry = cache.pop(path, None)
    if entry is not None:
        try:
            entry[1].close()
        except sqlite3.Error:
            pass


def _read_mbtiles_info(filename: str, descriptions: dict | None = None) -> dict | None:
    if not _MBTILES_NAME_RE.match(filename):
        return None
    path = os.path.join(MAPS_DIR, filename)
    if not os.path.isfile(path):
        return None
    meta = {}
    tile_count = 0
    try:
        conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            meta = dict(conn.execute("SELECT name, value FROM metadata").fetchall())
            tile_count = int(conn.execute("SELECT COUNT(*) FROM tiles").fetchone()[0])
        finally:
            conn.close()
    except sqlite3.Error:
        pass
    try:
        size_mb = round(os.path.getsize(path) / (1024 * 1024), 2)
    except OSError:
        size_mb = 0.0

    custom_desc = (descriptions or {}).get(filename)
    meta_desc = (meta.get("description") or "").strip()
    desc = custom_desc if isinstance(custom_desc, str) and custom_desc.strip() else meta_desc
    try:
        minzoom = int(meta.get("minzoom", 0))
    except (TypeError, ValueError):
        minzoom = 0
    try:
        maxzoom = int(meta.get("maxzoom", 14))
    except (TypeError, ValueError):
        maxzoom = 14

    return {
        "filename": filename,
        "name": (meta.get("name") or filename).strip(),
        "description": desc,
        "format": (meta.get("format") or "pbf").strip().lower(),
        "minzoom": minzoom,
        "maxzoom": maxzoom,
        "bounds": meta.get("bounds") or "",
        "tile_count": tile_count,
        "size_mb": size_mb,
    }


def _list_mbtiles(settings_map: dict | None = None) -> list[dict]:
    if not os.path.isdir(MAPS_DIR):
        return []
    descriptions = (settings_map or {}).get("mbtiles_descriptions")
    items = []
    for fname in sorted(os.listdir(MAPS_DIR)):
        info = _read_mbtiles_info(fname, descriptions if isinstance(descriptions, dict) else None)
        if info is not None:
            items.append(info)
    return items


def _is_valid_tile_source_url(url: object) -> bool:
    return (
        isinstance(url, str)
        and url.strip().startswith(("http://", "https://"))
        and "{z}" in url
        and "{x}" in url
        and "{y}" in url
    )


def load_settings() -> dict:
    with _settings_lock:
        base = default_settings()
        needs_migration = False
        try:
            with open(SETTINGS_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("dashboard"), dict):
                d = data["dashboard"]
                if isinstance(d.get("show_stale_values"), bool):
                    base["dashboard"]["show_stale_values"] = d["show_stale_values"]
            if isinstance(data, dict) and isinstance(data.get("map"), dict):
                m = data["map"]
                if isinstance(m.get("default_layer"), str) and m["default_layer"] in {"OSM", "Local", "LocalG", "MBTiles", "MBTilesG"}:
                    base["map"]["default_layer"] = m["default_layer"]
                if isinstance(m.get("color_palette"), str) and m["color_palette"] in {"default", "plasma", "turbo"}:
                    base["map"]["color_palette"] = m["color_palette"]
                if isinstance(m.get("active_mbtiles"), str) and (m["active_mbtiles"] == "" or _MBTILES_NAME_RE.match(m["active_mbtiles"])):
                    base["map"]["active_mbtiles"] = m["active_mbtiles"]
                if isinstance(m.get("mbtiles_descriptions"), dict):
                    base["map"]["mbtiles_descriptions"] = {
                        k: v.strip()
                        for k, v in m["mbtiles_descriptions"].items()
                        if isinstance(k, str) and _MBTILES_NAME_RE.match(k) and isinstance(v, str)
                    }
                if isinstance(m.get("cached_layers"), list):
                    base["map"]["cached_layers"] = [
                        l for l in m["cached_layers"] if isinstance(l, str) and l in ("Local", "LocalG")
                    ]
                if isinstance(m.get("cache_bbox"), dict):
                    for k in ("lat_min", "lat_max", "lon_min", "lon_max"):
                        v = m["cache_bbox"].get(k)
                        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v):
                            base["map"]["cache_bbox"][k] = float(v)
                if isinstance(m.get("cache_zooms"), list):
                    valid_zooms = [
                        z for z in m["cache_zooms"]
                        if isinstance(z, int) and not isinstance(z, bool) and 1 <= z <= 19
                    ]
                    if valid_zooms or m["cache_zooms"] == []:
                        base["map"]["cache_zooms"] = sorted(set(valid_zooms))
                if _is_valid_tile_source_url(m.get("tile_source_url")):
                    base["map"]["tile_source_url"] = m["tile_source_url"].strip()
            if isinstance(data, dict) and isinstance(data.get("alerts"), dict):
                a = data["alerts"]
                if isinstance(a.get("enabled"), bool):
                    base["alerts"]["enabled"] = a["enabled"]
                if a.get("trigger_mode") in ("count", "duration"):
                    base["alerts"]["trigger_mode"] = a["trigger_mode"]
                if isinstance(a.get("consecutive_count"), int) and not isinstance(a.get("consecutive_count"), bool):
                    base["alerts"]["consecutive_count"] = max(1, min(100, a["consecutive_count"]))
                if isinstance(a.get("duration_seconds"), (int, float)) and not isinstance(a.get("duration_seconds"), bool) and math.isfinite(a["duration_seconds"]):
                    base["alerts"]["duration_seconds"] = max(1, min(3600, int(a["duration_seconds"])))
                if isinstance(a.get("recovery_count"), int) and not isinstance(a.get("recovery_count"), bool):
                    base["alerts"]["recovery_count"] = max(1, min(100, a["recovery_count"]))
                if isinstance(a.get("recovery_seconds"), (int, float)) and not isinstance(a.get("recovery_seconds"), bool) and math.isfinite(a["recovery_seconds"]):
                    base["alerts"]["recovery_seconds"] = max(1, min(3600, int(a["recovery_seconds"])))
                if isinstance(a.get("merge_radius_m"), (int, float)) and not isinstance(a.get("merge_radius_m"), bool) and math.isfinite(a["merge_radius_m"]):
                    base["alerts"]["merge_radius_m"] = max(0, min(500, int(a["merge_radius_m"])))
                if isinstance(a.get("species_enabled"), dict):
                    for sp, en in a["species_enabled"].items():
                        if sp in base["alerts"]["species_enabled"] and isinstance(en, bool):
                            base["alerts"]["species_enabled"][sp] = en
                if isinstance(a.get("thresholds"), dict):
                    for sp, val in a["thresholds"].items():
                        if sp in base["alerts"]["thresholds"]:
                            if val is None:
                                base["alerts"]["thresholds"][sp] = None
                            elif isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) and val > 0:
                                base["alerts"]["thresholds"][sp] = float(val)
                if isinstance(a.get("map_actions"), dict):
                    for act in ("flash_border", "jump_to_peak", "play_sound"):
                        if isinstance(a["map_actions"].get(act), bool):
                            base["alerts"]["map_actions"][act] = a["map_actions"][act]
                if isinstance(a.get("dashboard_actions"), dict):
                    for act in ("show_banner", "highlight_cards", "flash_border", "play_sound"):
                        if isinstance(a["dashboard_actions"].get(act), bool):
                            base["alerts"]["dashboard_actions"][act] = a["dashboard_actions"][act]
            if isinstance(data, dict) and isinstance(data.get("security"), dict):
                sec = data["security"]
                epoch_val = sec.get("pin_epoch")
                if isinstance(epoch_val, int) and not isinstance(epoch_val, bool) and epoch_val >= 1:
                    base["security"]["pin_epoch"] = epoch_val
                pin_hash_val = sec.get("pin_hash")
                pin_val = sec.get("pin")
                if _is_valid_pin_hash(pin_hash_val):
                    base["security"]["pin_hash"] = pin_hash_val
                    if "pin" in sec:
                        needs_migration = True
                elif isinstance(pin_val, str) and re.fullmatch(r"\d{4}", pin_val):
                    base["security"]["pin_hash"] = _hash_pin(pin_val)
                    needs_migration = True
        except (OSError, json.JSONDecodeError):
            pass
        if needs_migration:
            try:
                save_settings(base)
            except OSError:
                pass
        return base


def public_settings(settings: dict) -> dict:
    """Return settings safe to expose to unauthenticated UI clients (no security/PIN)."""
    return {
        "map": settings.get("map", {}),
        "alerts": settings.get("alerts", {}),
        "dashboard": settings.get("dashboard", {"show_stale_values": False}),
    }


def save_settings(settings: dict) -> None:
    """Atomically write settings.json with 0600 permissions under _settings_lock."""
    with _settings_lock:
        payload = dict(settings)
        if isinstance(payload.get("security"), dict):
            sec_copy = dict(payload["security"])
            sec_copy.pop("pin", None)
            payload["security"] = sec_copy
        settings_dir = os.path.dirname(os.path.abspath(SETTINGS_PATH))
        os.makedirs(settings_dir, exist_ok=True)
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w",
                encoding="utf-8",
                dir=settings_dir,
                prefix=".settings_",
                suffix=".tmp",
                delete=False,
            ) as f:
                tmp_path = f.name
                os.chmod(tmp_path, 0o600)
                json.dump(payload, f, indent=2)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp_path, SETTINGS_PATH)
            tmp_path = None
        finally:
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


def load_devices_config() -> dict:
    try:
        with open(DEVICES_CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return {
            "AC32e": {"enabled": True, "name": "Nitrous Oxides", "subtitle": "Envea AC32e", "species": ["NO", "NO2", "NOx"], "interval": 1.0, "stale_after": 15, "offline_after": 120},
            "O342e": {"enabled": True, "name": "Ozone", "subtitle": "Envea O342e", "species": ["O3"], "interval": 1.0, "stale_after": 15, "offline_after": 120},
            "CO12e": {"enabled": True, "name": "Carbon Monoxide", "subtitle": "Envea CO12e", "species": ["CO"], "interval": 1.0, "stale_after": 15, "offline_after": 120},
            "Grimm11D": {"enabled": True, "name": "Particulate Matter", "subtitle": "Grimm 11-D", "species": ["PM10", "PM4", "PM2.5", "PM1"], "interval": 6.0, "stale_after": 25, "offline_after": 120},
            "Picarro": {"enabled": True, "name": "Greenhouse Gases", "subtitle": "Picarro CRDS", "species": ["CH4", "CO2", "H2O"], "interval": 2.0, "stale_after": 15, "offline_after": 120},
            "GPS": {"enabled": True, "name": "GPS Receiver", "subtitle": "Position & Speed (NMEA)", "interval": 1.0, "stale_after": 15, "offline_after": 120},
            "Wind": {"enabled": True, "name": "Lufft Wind Sensor", "subtitle": "Wind Speed & Direction (UMB)", "interval": 1.0, "stale_after": 15, "offline_after": 120},
        }


def save_devices_config(cfg: dict) -> None:
    """Atomically write devices.json."""
    target_dir = os.path.dirname(DEVICES_CONFIG_PATH) or "."
    os.makedirs(target_dir, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".devices_", suffix=".tmp", dir=target_dir)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
            f.write("\n")
        os.replace(tmp_path, DEVICES_CONFIG_PATH)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def get_db_config():
    config = ConfigParser()
    config.read(os.path.join(os.path.dirname(__file__), 'config.ini'))
    db_type = config.get('Database', 'type', fallback=None)
    db_location = config.get('Database', 'location', fallback='measurements.db')
    if db_type == 'memory':
        db_uri = 'sqlite:///:memory:'
    else:
        db_uri = f'sqlite:///{db_location}'
    return db_uri


def _nearest_location(t: datetime.datetime, loc_times: List[datetime.datetime],
                      locs: List[LocationMeasurement], max_seconds: float = 15.0):
    """Return the nearest LocationMeasurement within max_seconds of t, or None."""
    if not loc_times:
        return None
    i = bisect.bisect_left(loc_times, t)
    best, best_dt = None, None
    for j in (i - 1, i):
        if 0 <= j < len(loc_times):
            delta = abs((loc_times[j] - t).total_seconds())
            if best_dt is None or delta < best_dt:
                best_dt, best = delta, locs[j]
    if best is not None and best_dt is not None and best_dt <= max_seconds:
        return best
    return None


def _finite_float(val):
    """Return val if it is a finite real number, otherwise None."""
    return val if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val) else None


def _load_or_create_secret_key() -> str:
    env_key = os.environ.get("MDA_SECRET_KEY")
    if env_key:
        if len(env_key) < 32 or len(env_key.strip()) < 32:
            raise ValueError("MDA_SECRET_KEY must be at least 32 characters")
        return env_key
    secret_path = os.path.join(os.path.dirname(__file__), "instance", ".flask_secret")
    try:
        with open(secret_path, "r", encoding="utf-8") as f:
            key = f.read().strip()
        if len(key) >= 32:
            try:
                if (os.stat(secret_path).st_mode & 0o777) != 0o600:
                    os.chmod(secret_path, 0o600)
            except OSError:
                pass
            return key
    except OSError:
        pass
    key = secrets.token_hex(32)
    os.makedirs(os.path.dirname(secret_path), exist_ok=True)
    try:
        fd = os.open(secret_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        for _ in range(5):
            try:
                with open(secret_path, "r", encoding="utf-8") as f:
                    existing = f.read().strip()
                if len(existing) >= 32:
                    try:
                        if (os.stat(secret_path).st_mode & 0o777) != 0o600:
                            os.chmod(secret_path, 0o600)
                    except OSError:
                        pass
                    return existing
            except OSError:
                pass
            time.sleep(0.01)
        return key
    except OSError:
        return key
    try:
        f = os.fdopen(fd, "w", encoding="utf-8")
    except Exception:
        os.close(fd)
        raise
    with f:
        try:
            os.fchmod(f.fileno(), 0o600)
        except OSError:
            pass
        f.write(key)
        f.flush()
        os.fsync(f.fileno())
    return key


def create_app() -> Flask:
    app = Flask(__name__)
    app.secret_key = _load_or_create_secret_key()
    app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
    app.config["SESSION_COOKIE_HTTPONLY"] = True
    app.config['ACCEPT_MEASUREMENT_DATA'] = True
    db_uri = get_db_config()
    app.config["SQLALCHEMY_DATABASE_URI"] = db_uri
    if db_uri != "sqlite:///:memory:":
        app.config["SQLALCHEMY_ENGINE_OPTIONS"] = {"pool_size": 16, "max_overflow": 8}
    db.init_app(app)

    live_cache = {
        "gas": {},
        "location": None,
        "wind": None,
        "logs": {},
    }
    live_cache_lock = threading.Lock()
    live_cache_cond = threading.Condition(live_cache_lock)
    live_cache_version = [0]
    state_versions = {"campaigns": 0, "settings": 0}
    startup_max_ids = {"gas": 0, "location": 0, "wind": 0, "log": 0}
    sse_semaphore = threading.BoundedSemaphore(8)
    SSE_MAX_LIFETIME_SECONDS = 90.0
    ADMIN_SESSION_TTL_SECONDS = 7200
    AUTH_MAX_FAILURES = 5
    AUTH_WINDOW_SECONDS = 300.0
    AUTH_LOCKOUT_SECONDS = 60.0
    auth_rate_lock = threading.Lock()
    auth_attempts: dict[str, dict] = {}

    def _clear_admin_session() -> None:
        session.pop("admin_unlocked", None)
        session.pop("pin_epoch", None)
        session.pop("unlocked_at", None)

    def _is_admin_session_valid() -> bool:
        if not session.get("admin_unlocked"):
            return False
        unlocked_at = session.get("unlocked_at")
        sess_epoch = session.get("pin_epoch")
        now_ts = time.time()
        if (
            not isinstance(unlocked_at, (int, float))
            or isinstance(unlocked_at, bool)
            or not math.isfinite(unlocked_at)
            or (now_ts - unlocked_at) > ADMIN_SESSION_TTL_SECONDS
            or unlocked_at > now_ts + 60.0
        ):
            _clear_admin_session()
            return False
        if not isinstance(sess_epoch, int) or isinstance(sess_epoch, bool):
            _clear_admin_session()
            return False
        current_epoch = load_settings()["security"]["pin_epoch"]
        if sess_epoch != current_epoch:
            _clear_admin_session()
            return False
        return True

    def _require_admin_pin():
        if not _is_admin_session_valid():
            return jsonify({"error": "PIN required", "locked": True}), 401
        return None

    def _admin_pin_required(func):
        @wraps(func)
        def wrapper(*args, **kwargs):
            denied = _require_admin_pin()
            if denied is not None:
                return denied
            return func(*args, **kwargs)
        return wrapper

    def _notify_live_update(bump_campaigns: bool = False, bump_settings: bool = False) -> None:
        with live_cache_cond:
            live_cache_version[0] += 1
            if bump_campaigns:
                state_versions["campaigns"] += 1
            if bump_settings:
                state_versions["settings"] += 1
            live_cache_cond.notify_all()

    def _update_live_cache(measurement_type: str, m) -> None:
        with live_cache_lock:
            if measurement_type == "gas":
                live_cache["gas"][m.type] = {
                    "concentration": m.concentration,
                    "unit": m.unit,
                    "datetime": m.datetime,
                }
            elif measurement_type == "location":
                live_cache["location"] = {
                    "latitude": m.latitude,
                    "longitude": m.longitude,
                    "speed": m.speed,
                    "heading": m.heading,
                    "datetime": m.datetime,
                }
            elif measurement_type == "wind":
                live_cache["wind"] = {
                    "speed": m.speed,
                    "heading": m.heading,
                    "datetime": m.datetime,
                }
            elif measurement_type == "log":
                live_cache["logs"][m.sensor] = {
                    "description": m.description,
                    "datetime": m.datetime,
                }

    def _record_server_log(sensor: str, description: str) -> None:
        """Best-effort insert of a server/campaign log entry into the Log table."""
        try:
            db.session.add(Log(
                datetime=datetime.datetime.now().replace(microsecond=0),
                sensor=sensor,
                description=description,
            ))
            db.session.commit()
        except Exception:
            db.session.rollback()

    @app.post("/measurement/<measurement_type>")
    @timeit
    def post_measurement(measurement_type: str):
        if not request.is_json:
            return {"error": "Request must be JSON"}, 415
        model_cls = measurement_type_look_up.get(measurement_type)
        if model_cls is None:
            return {"error": "Invalid measurement type"}, 415
        payload = request.get_json(silent=True)

        if isinstance(payload, list):
            if not payload:
                return {"error": "Measurement batch list must not be empty"}, 400
            measurements = []
            for idx, item in enumerate(payload):
                if not isinstance(item, dict):
                    return {"error": f"Invalid measurement item at index {idx}: expected JSON object"}, 400
                try:
                    measurements.append(model_cls.create_from_json(item))
                except (KeyError, ValueError, TypeError) as e:
                    if measurement_type != "log":
                        _record_server_log("Server", f"Error parsing {measurement_type} batch item {idx}: {e}")
                    return {"error": f"Invalid measurement payload at index {idx}: {e}"}, 400

            with live_cache_lock:
                accepting = app.config.get("ACCEPT_MEASUREMENT_DATA", True)
            if measurement_type != "log" and not accepting:
                for m in measurements:
                    _update_live_cache(measurement_type, m)
                _notify_live_update()
                return {"status": "paused", "count": len(measurements)}, 200

            try:
                db.session.add_all(measurements)
                db.session.commit()
            except Exception as e:
                db.session.rollback()
                if measurement_type != "log":
                    _record_server_log("Server", f"Database error saving {measurement_type} batch: {e}")
                return {"error": f"Database error: {e}"}, 500
            for m in measurements:
                _update_live_cache(measurement_type, m)
            _check_disk_space_guard()
            _notify_live_update()
            return {"status": "ok", "count": len(measurements)}, 200

        if not isinstance(payload, dict):
            return {"error": "Request must be a JSON object or non-empty list of objects"}, 400
        try:
            measurement = model_cls.create_from_json(payload)
        except (KeyError, ValueError, TypeError) as e:
            if measurement_type != "log":
                _record_server_log("Server", f"Error parsing {measurement_type} payload: {e}")
            return {"error": f"Invalid measurement payload: {e}"}, 400

        with live_cache_lock:
            accepting = app.config.get("ACCEPT_MEASUREMENT_DATA", True)
        if measurement_type != "log" and not accepting:
            _update_live_cache(measurement_type, measurement)
            _notify_live_update()
            return {"paused": True, "message": "Measurement recording is paused"}, 200

        try:
            db.session.add(measurement)
            db.session.commit()
        except Exception as e:
            db.session.rollback()
            if measurement_type != "log":
                _record_server_log("Server", f"Database error saving {measurement_type}: {e}")
            return {"error": f"Database error: {e}"}, 500
        _update_live_cache(measurement_type, measurement)
        _check_disk_space_guard()
        _notify_live_update()
        return {"success": "Successfully added measurement to database"}, 201

    @app.get("/measurement/log")
    @_admin_pin_required
    @timeit
    @serialize
    def get_logs():
        log_request = Request(request.args)
        logs = Log.get_data(log_request)
        return logs

    def _resolve_request_campaign():
        cid_raw = (request.args.get("campaign_id") or "").strip()
        if not cid_raw and request.referrer:
            m = re.search(r"/map/(\d+)(?:[/?#]|$)", request.referrer)
            if m:
                cid_raw = m.group(1)
        if not cid_raw:
            return None
        try:
            cid = int(cid_raw)
        except ValueError:
            return None
        return db.session.execute(db.select(Campaign).where(Campaign.id == cid)).scalar()

    def _filter_paused_measurements(items, camp):
        if camp is None or not items:
            return items
        intervals = camp.get_paused_intervals()
        if not intervals:
            return items
        fallback_end = camp.end or datetime.datetime.now()
        eff = [(s, e or fallback_end) for s, e in intervals if (e or fallback_end) > s]
        if not eff:
            return items
        return [
            m for m in items
            if not any(s <= m.datetime <= e for s, e in eff)
        ]

    def _paginated_measurement_response(raw_measurements, filtered_measurements, limit):
        if len(raw_measurements) == 0:
            return {"error": "No measurements available"}, 412
        has_more = (
            "1"
            if (limit is not None and limit > 0 and len(raw_measurements) >= limit)
            else "0"
        )
        next_start = raw_measurements[-1].datetime.isoformat()
        if len(filtered_measurements) == 0:
            if has_more == "1":
                resp = jsonify([])
                resp.headers["X-Has-More"] = has_more
                resp.headers["X-Next-Start"] = next_start
                return resp
            return {"error": "No measurements available"}, 412
        resp = jsonify([m.serialize() for m in filtered_measurements])
        resp.headers["X-Has-More"] = has_more
        resp.headers["X-Next-Start"] = next_start
        return resp

    @app.get("/measurement/location")
    @timeit
    def get_location_measurements():
        try:
            measurement_request = Request(request.args)
            raw_measurements = LocationMeasurement.get_data(measurement_request)
            measurements = _filter_paused_measurements(raw_measurements, _resolve_request_campaign())
            measurements = Interpolator.filter_plausible_locations(measurements)
            return _paginated_measurement_response(raw_measurements, measurements, measurement_request.limit)
        except KeyError:
            return {"error": "Invalid measurement type"}, 415
        except HttpException as error:
            return {"error": str(error)}, error.error_code
        except Exception as error:
            return {"error": str(error)}, 500

    @app.get("/measurement/wind")
    @timeit
    def get_wind_measurements():
        try:
            measurement_request = Request(request.args)
            raw_measurements = WindMeasurement.get_data(measurement_request)
            measurements = _filter_paused_measurements(raw_measurements, _resolve_request_campaign())

            if not measurements:
                out = []
            elif not measurement_request.with_location:
                out = measurements
            else:
                buf = datetime.timedelta(seconds=Interpolator.MAX_INTERPOLATION_DISTANCE)
                locations = LocationMeasurement.get_data(
                    measurement_request,
                    apply_limit=False,
                    start_datetime=measurements[0].datetime - buf,
                    end_datetime=measurements[-1].datetime + buf,
                )
                measurements_with_locations = Interpolator.interpolate_measurements(
                    measurements, locations, WindMeasurementWithLocation)
                if not measurement_request.t:
                    out = measurements_with_locations
                else:
                    out = AverageWindMeasurementWithLocation.calculate_average_measurements(
                        measurements_with_locations, measurement_request.t)

            return _paginated_measurement_response(raw_measurements, out, measurement_request.limit)
        except KeyError:
            return {"error": "Invalid measurement type"}, 415
        except HttpException as error:
            return {"error": str(error)}, error.error_code
        except Exception as error:
            return {"error": str(error)}, 500

    @app.get("/api/measurement/at")
    def get_all_species_at():
        raw_dt = (request.args.get("datetime") or "").strip()
        target_dt = ApiHelper.parse_iso_datetime(raw_dt) if raw_dt else None
        if target_dt is None:
            return jsonify({"error": "Invalid or missing datetime"}), 400
        window = datetime.timedelta(seconds=10)
        rows = db.session.execute(
            db.select(GasMeasurement)
            .where(GasMeasurement.datetime >= target_dt - window)
            .where(GasMeasurement.datetime <= target_dt + window)
        ).scalars().all()

        nearest = {}
        for g in rows:
            val = _finite_float(g.concentration)
            if val is None or not g.type:
                continue
            delta = abs((g.datetime - target_dt).total_seconds())
            prev = nearest.get(g.type)
            if prev is None or delta < prev[0]:
                nearest[g.type] = (delta, {
                    "type": g.type,
                    "concentration": val,
                    "unit": g.unit or "",
                })

        preferred_order = [
            "NO", "NO2", "NOx", "O3", "CO",
            "PM10", "PM4", "PM2.5", "PM1",
            "CH4", "CH4-LI", "CO2", "CO2-LI", "H2O",
        ]
        order_idx = {sp: i for i, sp in enumerate(preferred_order)}
        species_list = [
            item[1] for _, item in sorted(
                nearest.items(),
                key=lambda kv: (order_idx.get(kv[0], 999), kv[0]),
            )
        ]
        return jsonify({
            "datetime": target_dt.isoformat(),
            "species": species_list,
        })

    @app.get("/measurement/gas")
    @timeit
    def get_gas_measurements():
        try:
            measurement_request = Request(request.args)
            measurements = GasMeasurement.get_data(measurement_request)
            if len(measurements) == 0:
                return {"error": "No measurements available"}, 412

            has_more = (
                "1"
                if (
                    measurement_request.limit is not None
                    and measurement_request.limit > 0
                    and len(measurements) >= measurement_request.limit
                )
                else "0"
            )
            next_start = measurements[-1].datetime.isoformat()
            measurements = _filter_paused_measurements(measurements, _resolve_request_campaign())
            if len(measurements) == 0:
                if has_more == "1":
                    resp = jsonify([])
                    resp.headers["X-Has-More"] = has_more
                    resp.headers["X-Next-Start"] = next_start
                    return resp
                return {"error": "No measurements available"}, 412

            if not measurement_request.with_location:
                payload = [m.serialize() for m in measurements]
            else:
                buf = datetime.timedelta(seconds=Interpolator.MAX_INTERPOLATION_DISTANCE)
                locations = LocationMeasurement.get_data(
                    measurement_request,
                    apply_limit=False,
                    start_datetime=measurements[0].datetime - buf,
                    end_datetime=measurements[-1].datetime + buf,
                )
                measurements_with_locations = Interpolator.interpolate_measurements(
                    measurements, locations, GasMeasurementWithLocation
                )
                payload = [m.serialize() for m in measurements_with_locations]

            resp = jsonify(payload)
            resp.headers["X-Has-More"] = has_more
            resp.headers["X-Next-Start"] = next_start
            return resp
        except KeyError:
            return {"error": "Invalid measurement type"}, 415
        except HttpException as error:
            return {"error": str(error)}, error.error_code
        except Exception as error:
            return {"error": str(error)}, 500

    @app.get('/campaign/<int:campaign_id>/span')
    def campaign_span(campaign_id: int):
        c = db.session.execute(db.select(Campaign).where(Campaign.id == campaign_id)).scalar()
        if not c:
            return {"error": "Campaign not found"}, 404
        end_dt = c.end or datetime.datetime.now()
        span_q = (
            db.select(db.func.min(GasMeasurement.datetime), db.func.max(GasMeasurement.datetime))
            .where(GasMeasurement.datetime >= c.start)
            .where(GasMeasurement.datetime <= end_dt)
        )
        pause_clause = c.exclude_paused_clause(GasMeasurement.datetime, end_dt)
        if pause_clause is not None:
            span_q = span_q.where(pause_clause)
        min_dt, max_dt = db.session.execute(span_q).one()
        span = (max_dt - min_dt).total_seconds() if (min_dt and max_dt) else 0.0
        return jsonify({"span_seconds": span, "short_data": span < 120.0})

    @app.route('/map/<campaign_id>')
    def campaign_map(campaign_id: int):
        show_campaign = db.session.execute(db.select(Campaign).where(Campaign.id == campaign_id)).scalar()
        if not show_campaign:
            return redirect('/campaign')
        end_dt = show_campaign.end or datetime.datetime.now()
        min_dt, max_dt = db.session.execute(
            db.select(db.func.min(GasMeasurement.datetime), db.func.max(GasMeasurement.datetime))
            .where(GasMeasurement.datetime >= show_campaign.start)
            .where(GasMeasurement.datetime <= end_dt)
        ).one()
        data_span = (max_dt - min_dt).total_seconds() if (min_dt and max_dt) else 0.0
        recorded_species = db.session.execute(
            db.select(GasMeasurement.type)
            .where(GasMeasurement.datetime >= show_campaign.start)
            .where(GasMeasurement.datetime <= end_dt)
            .distinct()
        ).scalars().all()
        dev_cfg = load_devices_config()
        if show_campaign.end is None:
            configured = []
            for dev in dev_cfg.values():
                if isinstance(dev, dict) and dev.get("enabled") and isinstance(dev.get("species"), list):
                    for sp in dev["species"]:
                        if sp not in configured:
                            configured.append(sp)
            for sp in recorded_species:
                if sp not in configured:
                    configured.append(sp)
            available_species = configured or None
            campaign_errors = []
        else:
            available_species = recorded_species
            err_rows = db.session.execute(
                db.select(Log)
                .where(Log.datetime >= show_campaign.start)
                .where(Log.datetime <= show_campaign.end)
                .where(
                    db.or_(
                        Log.description.ilike('%error%'),
                        Log.description.ilike('%fail%'),
                        Log.description.ilike('%timeout%'),
                        Log.description.ilike('%exception%'),
                        Log.description == 'Unconnected',
                        Log.description == 'Disconnected',
                    )
                )
                .order_by(Log.datetime.asc(), Log.id.asc())
            ).scalars().all()
            grouped_errs: dict[str, dict] = {}
            for lg in err_rows:
                entry = grouped_errs.get(lg.sensor)
                if entry is None:
                    grouped_errs[lg.sensor] = {
                        "sensor": lg.sensor,
                        "count": 1,
                        "latest_message": lg.description,
                        "last_at": lg.datetime.strftime("%H:%M:%S"),
                    }
                else:
                    entry["count"] += 1
                    entry["latest_message"] = lg.description
                    entry["last_at"] = lg.datetime.strftime("%H:%M:%S")
            campaign_errors = list(grouped_errs.values())
        m_settings = dict(load_settings()["map"])
        mbtiles_list = _list_mbtiles(m_settings)
        active_name = m_settings.get("active_mbtiles") or ""
        active_info = next((x for x in mbtiles_list if x["filename"] == active_name), None)
        if active_info is None and mbtiles_list:
            active_info = mbtiles_list[0]
        m_settings["active_mbtiles_info"] = active_info
        tiles_root = os.path.join(os.path.dirname(__file__), "static", "tiles")
        m_settings["has_local_png"] = os.path.isdir(os.path.join(tiles_root, "osm"))
        m_settings["has_local_gray_png"] = os.path.isdir(os.path.join(tiles_root, "osm_grayscale"))

        bundle_path = os.path.join(os.path.dirname(__file__), "static", "dist", "bundle.js")
        bundle_version = int(os.path.getmtime(bundle_path)) if os.path.exists(bundle_path) else 1

        return render_template(
            'index.html',
            campaign=show_campaign,
            short_data=(data_span < 120.0),
            available_species=available_species,
            map_settings=m_settings,
            alert_settings=load_settings()["alerts"],
            devices_config=dev_cfg,
            campaign_errors=campaign_errors,
            bundle_version=bundle_version,
        )

    @app.post('/api/recovered-campaigns/dismiss')
    def api_dismiss_recovered_campaigns():
        app.config["RECOVERED_CAMPAIGNS"] = []
        return jsonify({"ok": True})

    @app.route('/campaign',  methods=['POST', 'GET'])
    def campaign():
        if request.method == 'GET':
            storage = _check_disk_space_guard(force=True)
            with live_cache_lock:
                camp_ver = state_versions["campaigns"]
                sett_ver = state_versions["settings"]
                recording_enabled = app.config.get("ACCEPT_MEASUREMENT_DATA", True)
            now = datetime.datetime.now()
            campaigns = db.session.execute(
                db.select(Campaign)
                .order_by(Campaign.start.desc())
            ).scalars().all()
            short_campaigns = set()
            for c in campaigns:
                end_dt = c.end or now
                min_dt, max_dt = db.session.execute(
                    db.select(db.func.min(GasMeasurement.datetime), db.func.max(GasMeasurement.datetime))
                    .where(GasMeasurement.datetime >= c.start)
                    .where(GasMeasurement.datetime <= end_dt)
                ).one()
                span = (max_dt - min_dt).total_seconds() if (min_dt and max_dt) else 0.0
                if span < 120.0:
                    short_campaigns.add(c.id)
            sett_pub = public_settings(load_settings())
            m_rt = dict(sett_pub.get("map", {}))
            mbtiles_list = _list_mbtiles(m_rt)
            active_name = m_rt.get("active_mbtiles") or ""
            active_info = next((x for x in mbtiles_list if x["filename"] == active_name), None)
            if active_info is None and mbtiles_list:
                active_info = mbtiles_list[0]
            m_rt["active_mbtiles_info"] = active_info
            tiles_root = os.path.join(os.path.dirname(__file__), "static", "tiles")
            m_rt["has_local_png"] = os.path.isdir(os.path.join(tiles_root, "osm"))
            m_rt["has_local_gray_png"] = os.path.isdir(os.path.join(tiles_root, "osm_grayscale"))

            return render_template(
                'campaigns.html',
                campaigns=campaigns,
                short_campaigns=short_campaigns,
                devices_config=load_devices_config(),
                settings=sett_pub,
                map_runtime=m_rt,
                admin_unlocked=_is_admin_session_valid(),
                campaigns_version=camp_ver,
                settings_version=sett_ver,
                storage=storage,
                recovered_campaigns=app.config.get("RECOVERED_CAMPAIGNS", []),
                server_ips=_get_server_ips(),
                now=now,
                enable_measurements=recording_enabled)
        else:
            campaign_id = int(request.form.get('id') or 0)
            start = ApiHelper.get_datetime_if_set(request.form['start'])
            if start is None:
                return {"error": "Invalid start date/time"}, 400
            end = ApiHelper.get_datetime_if_set(request.form.get('end', ''))
            name = ApiHelper.get_post_if_set(request.form["name"])
            author = ApiHelper.get_post_if_set(request.form["author"])
            description = ApiHelper.get_post_if_set(request.form["description"])

            if campaign_id:
                edit_campaign = db.session.execute(db.select(Campaign).where(Campaign.id == campaign_id)).scalar()
                if not edit_campaign:
                    return {"error": "Campaign not found"}, 404

                edit_campaign.start = start
                edit_campaign.end = end
                edit_campaign.name = name
                edit_campaign.author = author
                edit_campaign.description = description

                db.session.commit()
            else:
                new_campaign = Campaign(
                    start=start,
                    end=end,
                    name=name,
                    author=author,
                    description=description
                )
                db.session.add(new_campaign)
                db.session.commit()

            _notify_live_update(bump_campaigns=True)
            return redirect('/campaign')

    @app.post('/campaign/start')
    def campaign_start():
        storage = _check_disk_space_guard(force=True)
        if storage.get("critical_disk"):
            _record_server_log(
                "Server",
                f"Blocked starting new campaign: critical disk space ({storage.get('free_pct')}% free)",
            )
            if request.accept_mimetypes.best == 'application/json' or request.is_json:
                return jsonify({"error": "Critical disk space (<10% free). Cannot start a new campaign."}), 507
            return redirect('/campaign')
        now = datetime.datetime.now().replace(microsecond=0)
        mode = (request.form.get('mode') or 'mobile').strip().lower()
        if mode not in ('mobile', 'static'):
            mode = 'mobile'
        location_label = ApiHelper.get_post_if_set(request.form.get('location_label'))
        fixed_lat = None
        fixed_lon = None
        if mode == 'static':
            raw_lat = (request.form.get('fixed_lat') or '').strip()
            raw_lon = (request.form.get('fixed_lon') or '').strip()
            if raw_lat != '' and raw_lon != '':
                try:
                    cand_lat = float(raw_lat)
                    cand_lon = float(raw_lon)
                    if (
                        math.isfinite(cand_lat) and math.isfinite(cand_lon)
                        and -90.0 <= cand_lat <= 90.0 and -180.0 <= cand_lon <= 180.0
                    ):
                        fixed_lat = cand_lat
                        fixed_lon = cand_lon
                except ValueError:
                    fixed_lat = None
                    fixed_lon = None
        default_prefix = "Static Campaign" if mode == 'static' else "Campaign"
        name = ApiHelper.get_post_if_set(request.form.get('name')) or f"{default_prefix} {now.strftime('%Y.%m.%d %H:%M')}"
        author = ApiHelper.get_post_if_set(request.form.get('author'))
        description = ApiHelper.get_post_if_set(request.form.get('description'))

        new_campaign = Campaign(
            start=now,
            end=None,
            name=name,
            author=author,
            description=description,
            mode=mode,
            location_label=location_label if mode == 'static' else None,
            fixed_lat=fixed_lat,
            fixed_lon=fixed_lon,
        )
        db.session.add(new_campaign)
        db.session.flush()
        loc_suffix = f" @ {location_label}" if (mode == 'static' and location_label) else ""
        db.session.add(Log(
            datetime=now,
            sensor="Campaign",
            description=f"Campaign #{new_campaign.id} ({mode}) started: {name}{loc_suffix}",
        ))
        db.session.commit()
        _notify_live_update(bump_campaigns=True)
        return redirect('/campaign')

    @app.post('/campaign/<int:campaign_id>/pause')
    def campaign_pause(campaign_id: int):
        camp = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if camp and camp.end is None:
            now = datetime.datetime.now().replace(microsecond=0)
            if camp.pause(now):
                cname = camp.name or f"Campaign #{camp.id}"
                db.session.add(Log(
                    datetime=now,
                    sensor="Campaign",
                    description=f"Campaign #{camp.id} paused: {cname}",
                ))
                db.session.commit()
                _notify_live_update(bump_campaigns=True)
        return redirect('/campaign')

    @app.post('/campaign/<int:campaign_id>/resume')
    def campaign_resume(campaign_id: int):
        camp = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if camp and camp.end is None:
            now = datetime.datetime.now().replace(microsecond=0)
            if camp.resume(now):
                cname = camp.name or f"Campaign #{camp.id}"
                db.session.add(Log(
                    datetime=now,
                    sensor="Campaign",
                    description=f"Campaign #{camp.id} resumed: {cname}",
                ))
                db.session.commit()
                _notify_live_update(bump_campaigns=True)
        return redirect('/campaign')

    @app.post('/campaign/<int:campaign_id>/stop')
    def campaign_stop(campaign_id: int):
        active_campaign = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if active_campaign and active_campaign.end is None:
            stop_dt = datetime.datetime.now().replace(microsecond=0)
            active_campaign.close_open_pause(stop_dt)
            active_campaign.end = stop_dt
            cname = active_campaign.name or f"Campaign #{active_campaign.id}"
            db.session.add(Log(
                datetime=stop_dt,
                sensor="Campaign",
                description=f"Campaign #{active_campaign.id} stopped: {cname}",
            ))
            db.session.commit()
            _notify_live_update(bump_campaigns=True)
        return redirect('/campaign')

    @app.get('/api/campaign/<int:campaign_id>/logs')
    def api_campaign_logs(campaign_id: int):
        camp = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if camp is None:
            return jsonify({"error": "Campaign not found"}), 404

        sensor_filter = (request.args.get('sensor') or '').strip()
        errors_only = request.args.get('errors_only', '').lower() in ('1', 'true', 'yes')
        download = request.args.get('download', '').lower() in ('1', 'true', 'yes')

        base_q = db.select(Log).where(Log.datetime >= camp.start)
        if camp.end is not None:
            base_q = base_q.where(Log.datetime <= camp.end)

        sensors = sorted({
            s for s in db.session.execute(
                base_q.with_only_columns(Log.sensor).distinct()
            ).scalars().all()
            if s
        })

        q = base_q
        if sensor_filter:
            q = q.where(Log.sensor == sensor_filter)
        if errors_only:
            q = q.where(
                db.or_(
                    Log.description.ilike('%error%'),
                    Log.description.ilike('%fail%'),
                    Log.description.ilike('%timeout%'),
                    Log.description.ilike('%exception%'),
                )
            )
        rows = db.session.execute(
            q.order_by(Log.datetime.asc(), Log.id.asc()).limit(2000)
        ).scalars().all()

        if download:
            lines = [
                f"[{lg.datetime.strftime('%Y-%m-%d %H:%M:%S')}] [{lg.sensor}] {lg.description}"
                for lg in rows
            ]
            body = "\n".join(lines) + ("\n" if lines else "")
            return Response(
                body,
                mimetype="text/plain; charset=utf-8",
                headers={
                    "Content-Disposition": f"attachment; filename=campaign_{campaign_id}_logs.log"
                },
            )

        return jsonify({
            "campaign": {
                "id": camp.id,
                "name": camp.name or f"Campaign #{camp.id}",
                "start": camp.start.isoformat(),
                "end": camp.end.isoformat() if camp.end else None,
            },
            "sensors": sensors,
            "logs": [
                {
                    "id": lg.id,
                    "datetime": lg.datetime.isoformat(),
                    "sensor": lg.sensor,
                    "description": lg.description,
                }
                for lg in rows
            ],
        })

    @app.get('/api/timeseries')
    def api_timeseries():
        species = (request.args.get('type') or '').strip()
        if not species:
            return jsonify({"error": "Missing type parameter"}), 400
        campaign_id_raw = (request.args.get('campaign_id') or '').strip()
        now = datetime.datetime.now()
        camp_meta = None
        minutes = 10

        if campaign_id_raw:
            try:
                cid = int(campaign_id_raw)
            except ValueError:
                return jsonify({"error": "Invalid campaign_id"}), 400
            camp = db.session.execute(
                db.select(Campaign).where(Campaign.id == cid)
            ).scalar()
            if camp is None:
                return jsonify({"error": "Campaign not found"}), 404
            start_dt = camp.start
            end_dt = camp.end or now
            camp_meta = {
                "id": camp.id,
                "name": camp.name or f"Campaign #{camp.id}",
                "mode": camp.mode or "mobile",
                "location_label": camp.location_label,
                "fixed_lat": camp.fixed_lat,
                "fixed_lon": camp.fixed_lon,
                "start": camp.start.isoformat(),
                "end": camp.end.isoformat() if camp.end else None,
                "is_live": camp.end is None,
                "is_paused": camp.is_paused(),
            }
            ts_q = (
                db.select(GasMeasurement)
                .where(GasMeasurement.type == species)
                .where(GasMeasurement.datetime >= start_dt)
                .where(GasMeasurement.datetime <= end_dt)
            )
            pause_clause = camp.exclude_paused_clause(GasMeasurement.datetime, end_dt)
            if pause_clause is not None:
                ts_q = ts_q.where(pause_clause)
            rows = db.session.execute(
                ts_q.order_by(GasMeasurement.datetime.asc())
            ).scalars().all()
        else:
            try:
                minutes = min(max(int(request.args.get('minutes', 10)), 1), 60)
            except ValueError:
                minutes = 10
            cutoff = now - datetime.timedelta(minutes=minutes)
            rows = db.session.execute(
                db.select(GasMeasurement)
                .where(GasMeasurement.type == species)
                .where(GasMeasurement.datetime >= cutoff)
                .order_by(GasMeasurement.datetime.asc())
            ).scalars().all()

        # Estimate readout / sampling interval (median delta in seconds) before downsampling
        interval_s = None
        if len(rows) >= 2:
            deltas = []
            for i in range(1, min(len(rows), 200)):
                dt = (rows[i].datetime - rows[i - 1].datetime).total_seconds()
                if dt > 0:
                    deltas.append(dt)
            if deltas:
                deltas.sort()
                interval_s = round(deltas[len(deltas) // 2], 1)

        unit = rows[-1].unit if rows else ""
        if len(rows) > 800:
            step = max(1, len(rows) // 800)
            rows = rows[::step]
        points = []
        for r in rows:
            val = _finite_float(r.concentration)
            if val is not None:
                points.append({
                    "datetime": r.datetime.isoformat(),
                    "concentration": val,
                })
        return jsonify({
            "type": species,
            "unit": unit,
            "minutes": minutes,
            "interval_s": interval_s,
            "campaign": camp_meta,
            "points": points,
        })

    @app.get('/api/campaign/<int:campaign_id>/summary')
    def api_campaign_summary(campaign_id: int):
        camp = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if camp is None:
            return jsonify({"error": "Campaign not found"}), 404

        now = datetime.datetime.now()
        start_dt = camp.start
        end_dt = camp.end or now
        duration_s = camp.active_duration_seconds(end_dt)

        # Per-species stats
        alerts_cfg = load_settings().get("alerts", {})
        thresholds = alerts_cfg.get("thresholds", {}) if isinstance(alerts_cfg, dict) else {}

        gas_q = (
            db.select(GasMeasurement.type, GasMeasurement.unit, GasMeasurement.datetime, GasMeasurement.concentration)
            .where(GasMeasurement.datetime >= start_dt)
            .where(GasMeasurement.datetime <= end_dt)
        )
        gas_pause_clause = camp.exclude_paused_clause(GasMeasurement.datetime, end_dt)
        if gas_pause_clause is not None:
            gas_q = gas_q.where(gas_pause_clause)
        gas_rows = db.session.execute(
            gas_q.order_by(GasMeasurement.datetime.asc())
        ).all()

        by_species = {}
        for sp_type, sp_unit, dt_val, conc in gas_rows:
            val = _finite_float(conc)
            if val is None or not sp_type:
                continue
            bucket = by_species.get(sp_type)
            if bucket is None:
                bucket = {"unit": sp_unit or "", "vals": [], "dts": []}
                by_species[sp_type] = bucket
            elif sp_unit:
                bucket["unit"] = sp_unit
            bucket["vals"].append(val)
            bucket["dts"].append(dt_val)

        species_stats = []
        for sp_type, bucket in by_species.items():
            vals = bucket["vals"]
            dts = bucket["dts"]
            arr = np.array(vals, dtype=float)
            interval_s = None
            if len(dts) >= 2:
                deltas = []
                for i in range(1, min(len(dts), 200)):
                    d = (dts[i] - dts[i - 1]).total_seconds()
                    if d > 0:
                        deltas.append(d)
                if deltas:
                    deltas.sort()
                    interval_s = round(deltas[len(deltas) // 2], 1)
            thr = thresholds.get(sp_type)
            exceedances = 0
            if isinstance(thr, (int, float)) and math.isfinite(thr) and thr > 0:
                exceedances = int(np.sum(arr > thr))
            species_stats.append({
                "type": sp_type,
                "unit": bucket["unit"],
                "count": int(len(vals)),
                "min": float(np.min(arr)),
                "mean": float(np.mean(arr)),
                "p95": float(np.percentile(arr, 95)),
                "max": float(np.max(arr)),
                "exceedances": exceedances,
                "threshold": thr if isinstance(thr, (int, float)) else None,
                "interval_s": interval_s,
            })

        # GPS track & distance/speed (skipped for static campaigns)
        if (camp.mode or "mobile") == "static":
            distance_km = 0.0
            avg_speed_kmh = 0.0
            track = []
        else:
            loc_q = (
                db.select(LocationMeasurement)
                .where(LocationMeasurement.datetime >= start_dt)
                .where(LocationMeasurement.datetime <= end_dt)
            )
            loc_pause_clause = camp.exclude_paused_clause(LocationMeasurement.datetime, end_dt)
            if loc_pause_clause is not None:
                loc_q = loc_q.where(loc_pause_clause)
            loc_rows = db.session.execute(
                loc_q.order_by(LocationMeasurement.datetime.asc())
            ).scalars().all()
            clean_locs = Interpolator.filter_plausible_locations(loc_rows)

            distance_m = 0.0
            for i in range(1, len(clean_locs)):
                lat1, lon1 = math.radians(clean_locs[i - 1].latitude), math.radians(clean_locs[i - 1].longitude)
                lat2, lon2 = math.radians(clean_locs[i].latitude), math.radians(clean_locs[i].longitude)
                dlat = lat2 - lat1
                dlon = lon2 - lon1
                a = math.sin(dlat / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
                c = 2 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
                distance_m += 6371000.0 * c

            distance_km = round(distance_m / 1000.0, 2) if clean_locs else 0.0
            avg_speed_kmh = round(distance_km / (duration_s / 3600.0), 1) if (duration_s > 0 and distance_km > 0) else 0.0

            track_locs = clean_locs
            if len(track_locs) > 1200:
                step = max(1, len(track_locs) // 1200)
                track_locs = track_locs[::step]
            track = [
                {
                    "t": r.datetime.isoformat(),
                    "lat": float(r.latitude),
                    "lon": float(r.longitude),
                }
                for r in track_locs
            ]

        notes = db.session.execute(
            db.select(CampaignNote)
            .where(CampaignNote.campaign_id == campaign_id)
            .order_by(CampaignNote.datetime.asc(), CampaignNote.id.asc())
        ).scalars().all()

        return jsonify({
            "campaign": {
                "id": camp.id,
                "name": camp.name or f"Campaign #{camp.id}",
                "mode": camp.mode or "mobile",
                "location_label": camp.location_label,
                "fixed_lat": camp.fixed_lat,
                "fixed_lon": camp.fixed_lon,
                "start": camp.start.isoformat(),
                "end": camp.end.isoformat() if camp.end else None,
                "is_live": camp.end is None,
                "is_paused": camp.is_paused(),
                "duration_s": duration_s,
            },
            "distance_km": distance_km,
            "avg_speed_kmh": avg_speed_kmh,
            "species_stats": species_stats,
            "track": track,
            "notes": [n.serialize() for n in notes],
        })

    @app.get('/api/campaign/<int:campaign_id>/notes')
    def api_campaign_notes_list(campaign_id: int):
        camp = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if camp is None:
            return jsonify({"error": "Campaign not found"}), 404
        rows = db.session.execute(
            db.select(CampaignNote)
            .where(CampaignNote.campaign_id == campaign_id)
            .order_by(CampaignNote.datetime.asc(), CampaignNote.id.asc())
        ).scalars().all()
        return jsonify({"notes": [n.serialize() for n in rows]})

    @app.post('/api/campaign/<int:campaign_id>/notes')
    def api_campaign_notes_create(campaign_id: int):
        camp = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if camp is None:
            return jsonify({"error": "Campaign not found"}), 404
        if camp.end is not None:
            return jsonify({"error": "Campaign is already finished"}), 409

        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            return jsonify({"error": "Request must be a JSON object"}), 400
        label = str(payload.get("label") or "").strip()[:40]
        note_text = str(payload.get("note") or "").strip()[:240]
        if not label:
            return jsonify({"error": "Tag label is required"}), 400

        lat = _finite_float(payload.get("latitude"))
        lon = _finite_float(payload.get("longitude"))
        now = datetime.datetime.now().replace(microsecond=0)

        if lat is None or lon is None or not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0) or (abs(lat) < 1e-6 and abs(lon) < 1e-6):
            lat, lon = None, None
            # Check in-memory live_cache first, then latest LocationMeasurement within 60s
            with live_cache_lock:
                c_loc = live_cache.get("location")
                if c_loc is not None and (now - c_loc["datetime"]).total_seconds() <= 60:
                    c_lat = _finite_float(c_loc.get("latitude"))
                    c_lon = _finite_float(c_loc.get("longitude"))
                    if c_lat is not None and c_lon is not None and -90.0 <= c_lat <= 90.0 and -180.0 <= c_lon <= 180.0 and not (abs(c_lat) < 1e-6 and abs(c_lon) < 1e-6):
                        lat, lon = c_lat, c_lon
            if lat is None or lon is None:
                cutoff = now - datetime.timedelta(seconds=60)
                latest_loc = db.session.execute(
                    db.select(LocationMeasurement)
                    .where(LocationMeasurement.datetime >= cutoff)
                    .order_by(LocationMeasurement.datetime.desc())
                    .limit(1)
                ).scalar()
                if latest_loc is not None:
                    c_lat = _finite_float(latest_loc.latitude)
                    c_lon = _finite_float(latest_loc.longitude)
                    if c_lat is not None and c_lon is not None and -90.0 <= c_lat <= 90.0 and -180.0 <= c_lon <= 180.0 and not (abs(c_lat) < 1e-6 and abs(c_lon) < 1e-6):
                        lat, lon = c_lat, c_lon
                    else:
                        lat, lon = None, None
                else:
                    lat, lon = None, None

        if (lat is None or lon is None) and camp.mode == "static" and camp.fixed_lat is not None and camp.fixed_lon is not None:
            f_lat = _finite_float(camp.fixed_lat)
            f_lon = _finite_float(camp.fixed_lon)
            if f_lat is not None and f_lon is not None and -90.0 <= f_lat <= 90.0 and -180.0 <= f_lon <= 180.0:
                lat, lon = f_lat, f_lon

        if lat is None or lon is None:
            return jsonify({"error": "Valid GPS fix is required to drop a tag"}), 400

        rec = CampaignNote(
            campaign_id=campaign_id,
            datetime=now,
            label=label,
            note=note_text or None,
            latitude=lat,
            longitude=lon,
        )
        db.session.add(rec)
        db.session.commit()
        return jsonify({"note": rec.serialize()}), 201

    @app.delete('/api/campaign/<int:campaign_id>/notes/<int:note_id>')
    def api_campaign_notes_delete(campaign_id: int, note_id: int):
        rec = db.session.execute(
            db.select(CampaignNote)
            .where(CampaignNote.id == note_id)
            .where(CampaignNote.campaign_id == campaign_id)
        ).scalar()
        if rec is None:
            return jsonify({"error": "Note not found"}), 404
        db.session.delete(rec)
        db.session.commit()
        return jsonify({"ok": True})

    def _build_live_payload_with_version(include_db: bool = True) -> tuple[dict, int]:
        now = datetime.datetime.now()
        gas_data = {}
        loc_data = None
        wind_data = None
        logs_data = {}

        if include_db:
            # Scan only the most recent rows since server start
            recent_gases = db.session.execute(
                db.select(GasMeasurement)
                .where(GasMeasurement.id > startup_max_ids["gas"])
                .order_by(GasMeasurement.id.desc())
                .limit(300)
            ).scalars().all()
            for g in recent_gases:
                if g.type not in gas_data:
                    gas_data[g.type] = {
                        "concentration": _finite_float(g.concentration),
                        "unit": g.unit,
                        "datetime": g.datetime.isoformat(),
                        "age_seconds": max(0.0, (now - g.datetime).total_seconds()),
                    }

            latest_loc = db.session.execute(
                db.select(LocationMeasurement)
                .where(LocationMeasurement.id > startup_max_ids["location"])
                .order_by(LocationMeasurement.id.desc())
                .limit(1)
            ).scalar()
            if latest_loc:
                loc_data = {
                    "latitude": _finite_float(latest_loc.latitude),
                    "longitude": _finite_float(latest_loc.longitude),
                    "speed": _finite_float(latest_loc.speed),
                    "heading": _finite_float(latest_loc.heading),
                    "datetime": latest_loc.datetime.isoformat(),
                    "age_seconds": max(0.0, (now - latest_loc.datetime).total_seconds()),
                }

            latest_wind = db.session.execute(
                db.select(WindMeasurement)
                .where(WindMeasurement.id > startup_max_ids["wind"])
                .order_by(WindMeasurement.id.desc())
                .limit(1)
            ).scalar()
            if latest_wind:
                wind_data = {
                    "speed": _finite_float(latest_wind.speed),
                    "heading": _finite_float(latest_wind.heading),
                    "datetime": latest_wind.datetime.isoformat(),
                    "age_seconds": max(0.0, (now - latest_wind.datetime).total_seconds()),
                }

            recent_logs = db.session.execute(
                db.select(Log)
                .where(Log.id > startup_max_ids["log"])
                .order_by(Log.id.desc())
                .limit(100)
            ).scalars().all()
            for lg in recent_logs:
                if lg.sensor not in logs_data:
                    logs_data[lg.sensor] = {
                        "description": lg.description,
                        "datetime": lg.datetime.isoformat(),
                        "age_seconds": max(0.0, (now - lg.datetime).total_seconds()),
                    }

        storage = _check_disk_space_guard(allow_db=include_db)

        # Overlay live_cache and snapshot version/paused flags atomically
        with live_cache_lock:
            for g_type, cached in live_cache["gas"].items():
                db_entry = gas_data.get(g_type)
                if db_entry is None or cached["datetime"].isoformat() >= db_entry["datetime"]:
                    gas_data[g_type] = {
                        "concentration": _finite_float(cached["concentration"]),
                        "unit": cached["unit"],
                        "datetime": cached["datetime"].isoformat(),
                        "age_seconds": max(0.0, (now - cached["datetime"]).total_seconds()),
                    }
            if live_cache["location"] is not None:
                c_loc = live_cache["location"]
                if loc_data is None or c_loc["datetime"].isoformat() >= loc_data["datetime"]:
                    loc_data = {
                        "latitude": _finite_float(c_loc["latitude"]),
                        "longitude": _finite_float(c_loc["longitude"]),
                        "speed": _finite_float(c_loc["speed"]),
                        "heading": _finite_float(c_loc["heading"]),
                        "datetime": c_loc["datetime"].isoformat(),
                        "age_seconds": max(0.0, (now - c_loc["datetime"]).total_seconds()),
                    }
            if live_cache["wind"] is not None:
                c_wind = live_cache["wind"]
                if wind_data is None or c_wind["datetime"].isoformat() >= wind_data["datetime"]:
                    wind_data = {
                        "speed": _finite_float(c_wind["speed"]),
                        "heading": _finite_float(c_wind["heading"]),
                        "datetime": c_wind["datetime"].isoformat(),
                        "age_seconds": max(0.0, (now - c_wind["datetime"]).total_seconds()),
                    }
            for sensor, c_log in live_cache["logs"].items():
                db_log = logs_data.get(sensor)
                if db_log is None or c_log["datetime"].isoformat() >= db_log["datetime"]:
                    logs_data[sensor] = {
                        "description": c_log["description"],
                        "datetime": c_log["datetime"].isoformat(),
                        "age_seconds": max(0.0, (now - c_log["datetime"]).total_seconds()),
                    }

            camp_ver = state_versions["campaigns"]
            sett_ver = state_versions["settings"]
            paused = not app.config.get("ACCEPT_MEASUREMENT_DATA", True)
            version = live_cache_version[0]

        payload = {
            "server_time": now.isoformat(),
            "paused": paused,
            "campaigns_version": camp_ver,
            "settings_version": sett_ver,
            "storage": storage,
            "gas": gas_data,
            "location": loc_data,
            "wind": wind_data,
            "logs": logs_data,
        }
        return payload, version

    def _build_live_payload(include_db: bool = True) -> dict:
        return _build_live_payload_with_version(include_db=include_db)[0]

    @app.get('/api/live')
    def api_live():
        return jsonify(_build_live_payload(include_db=True))

    @app.get('/api/live/stream')
    def api_live_stream():
        if request.method == "HEAD":
            return Response("", status=200, mimetype="text/event-stream")

        if not sse_semaphore.acquire(blocking=False):
            return {"error": "Too many live stream clients"}, 503

        released = False
        release_lock = threading.Lock()

        def release_once() -> None:
            nonlocal released
            with release_lock:
                if not released:
                    released = True
                    sse_semaphore.release()

        once = request.args.get('once', '').lower() in ('1', 'true', 'yes')

        def event_stream():
            try:
                try:
                    snapshot, last_version = _build_live_payload_with_version(include_db=True)
                finally:
                    db.session.remove()
                yield f"data: {json.dumps(snapshot, allow_nan=False)}\n\n"
                if once:
                    return

                deadline = time.monotonic() + SSE_MAX_LIFETIME_SECONDS
                while time.monotonic() < deadline:
                    wait_timeout = min(2.0, max(0.0, deadline - time.monotonic()))
                    with live_cache_cond:
                        if live_cache_version[0] == last_version:
                            live_cache_cond.wait(timeout=wait_timeout)
                        cur_version = live_cache_version[0]
                    if cur_version != last_version:
                        time.sleep(0.05)
                    if time.monotonic() >= deadline:
                        break
                    payload, last_version = _build_live_payload_with_version(include_db=False)
                    yield f"data: {json.dumps(payload, allow_nan=False)}\n\n"
            except GeneratorExit:
                return
            finally:
                release_once()

        try:
            resp = Response(
                stream_with_context(event_stream()),
                mimetype="text/event-stream",
                headers={
                    "Cache-Control": "no-cache",
                    "X-Accel-Buffering": "no",
                    "Connection": "keep-alive",
                },
            )
            resp.call_on_close(release_once)
            return resp
        except Exception:
            release_once()
            raise

    @app.get('/api/auth/status')
    def api_auth_status():
        return jsonify({"unlocked": _is_admin_session_valid()})

    @app.post('/api/auth/unlock')
    def api_auth_unlock():
        client_ip = request.remote_addr or "unknown"
        now_mono = time.monotonic()
        with auth_rate_lock:
            rec = auth_attempts.get(client_ip)
            if rec is not None and rec["locked_until"] > now_mono:
                retry_after = max(1, math.ceil(rec["locked_until"] - now_mono))
                resp = jsonify({
                    "error": f"Too many failed attempts. Try again in {retry_after}s.",
                    "unlocked": False,
                    "retry_after": retry_after,
                })
                resp.status_code = 429
                resp.headers["Retry-After"] = str(retry_after)
                return resp

        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({"error": "Request must be a JSON object"}), 400

        raw_pin = payload.get("pin")
        pin = raw_pin.strip() if isinstance(raw_pin, str) else ""
        sec = load_settings()["security"]
        if re.fullmatch(r"\d{4}", pin) and _verify_pin(pin, sec["pin_hash"]):
            with auth_rate_lock:
                auth_attempts.pop(client_ip, None)
            session["admin_unlocked"] = True
            session["pin_epoch"] = sec["pin_epoch"]
            session["unlocked_at"] = time.time()
            return jsonify({"unlocked": True})

        with auth_rate_lock:
            cutoff = now_mono - AUTH_WINDOW_SECONDS
            if len(auth_attempts) > 1024:
                stale_ips = [
                    ip for ip, info in auth_attempts.items()
                    if info["locked_until"] <= now_mono and not any(t >= cutoff for t in info["failures"])
                ]
                for ip in stale_ips:
                    auth_attempts.pop(ip, None)
            rec = auth_attempts.setdefault(client_ip, {"failures": [], "locked_until": 0.0})
            rec["failures"] = [ts for ts in rec["failures"] if ts >= cutoff]
            rec["failures"].append(now_mono)
            if len(rec["failures"]) >= AUTH_MAX_FAILURES:
                rec["locked_until"] = now_mono + AUTH_LOCKOUT_SECONDS
                rec["failures"].clear()
        return jsonify({"error": "Incorrect 4-digit PIN", "unlocked": False}), 403

    @app.post('/api/auth/lock')
    def api_auth_lock():
        _clear_admin_session()
        return jsonify({"unlocked": False})

    @app.post('/api/auth/pin')
    def api_auth_change_pin():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({"error": "Request must be a JSON object"}), 400
        raw_current = payload.get("current_pin")
        raw_new = payload.get("pin")
        current_pin = raw_current.strip() if isinstance(raw_current, str) else ""
        new_pin = raw_new.strip() if isinstance(raw_new, str) else ""
        with _settings_lock:
            current = load_settings()
            if not re.fullmatch(r"\d{4}", current_pin) or not _verify_pin(current_pin, current["security"]["pin_hash"]):
                return jsonify({"error": "Incorrect current PIN"}), 403
            if not re.fullmatch(r"\d{4}", new_pin):
                return jsonify({"error": "PIN must be exactly 4 digits"}), 400
            current["security"]["pin_hash"] = _hash_pin(new_pin)
            current["security"].pop("pin", None)
            new_epoch = int(current["security"].get("pin_epoch") or 1) + 1
            current["security"]["pin_epoch"] = new_epoch
            save_settings(current)
        session["admin_unlocked"] = True
        session["pin_epoch"] = new_epoch
        session["unlocked_at"] = time.time()
        return jsonify({"status": "saved"})

    storage_cache = {"at": 0.0, "data": None}
    storage_cache_lock = threading.Lock()
    disk_guard_state = {"critical": False, "auto_stopped": False}

    def _get_storage_status() -> dict:
        db_size_mb = None
        disk_target = os.path.dirname(__file__)
        db_uri = app.config.get("SQLALCHEMY_DATABASE_URI", "")
        if db_uri.startswith("sqlite:///") and db_uri != "sqlite:///:memory:":
            rel_path = db_uri[len("sqlite:///"):]
            candidates = [
                rel_path,
                os.path.join(app.instance_path, rel_path),
                os.path.join(os.path.dirname(__file__), "instance", rel_path),
            ]
            for p in candidates:
                if os.path.exists(p):
                    db_size_mb = round(os.path.getsize(p) / (1024 * 1024), 2)
                    disk_target = os.path.dirname(os.path.abspath(p)) or disk_target
                    break
        try:
            du = shutil.disk_usage(disk_target)
            total_gb = round(du.total / (1024 ** 3), 2)
            free_gb = round(du.free / (1024 ** 3), 2)
            free_pct = round((du.free / du.total) * 100.0, 1) if du.total > 0 else 0.0
            low_disk = free_pct < 20.0
            critical_disk = free_pct < 10.0
        except OSError:
            total_gb = None
            free_gb = None
            free_pct = None
            low_disk = False
            critical_disk = False
        return {
            "db_size_mb": db_size_mb,
            "total_gb": total_gb,
            "free_gb": free_gb,
            "free_pct": free_pct,
            "low_disk": low_disk,
            "critical_disk": critical_disk,
        }

    def _check_disk_space_guard(force: bool = False, allow_db: bool = True) -> dict:
        now_mono = time.monotonic()
        status = None
        with storage_cache_lock:
            if not force and storage_cache["data"] is not None and (now_mono - storage_cache["at"]) < 15.0:
                status = storage_cache["data"]
        if status is None:
            status = _get_storage_status()
            with storage_cache_lock:
                storage_cache["at"] = now_mono
                storage_cache["data"] = status

        is_critical = bool(status.get("critical_disk"))
        run_autostop = False
        notify_pause_change = False

        with storage_cache_lock:
            if is_critical:
                if not disk_guard_state["critical"]:
                    disk_guard_state["critical"] = True
                    notify_pause_change = True
                if allow_db and not disk_guard_state["auto_stopped"]:
                    disk_guard_state["auto_stopped"] = True
                    run_autostop = True
            else:
                if disk_guard_state["critical"]:
                    disk_guard_state["critical"] = False
                    disk_guard_state["auto_stopped"] = False
                    notify_pause_change = True

        if notify_pause_change:
            with live_cache_cond:
                app.config["ACCEPT_MEASUREMENT_DATA"] = not is_critical
                live_cache_version[0] += 1
                state_versions["campaigns"] += 1
                live_cache_cond.notify_all()
        elif is_critical:
            with live_cache_lock:
                if app.config.get("ACCEPT_MEASUREMENT_DATA", True):
                    app.config["ACCEPT_MEASUREMENT_DATA"] = False

        if run_autostop:
            try:
                active_camps = db.session.execute(
                    db.select(Campaign).where(Campaign.end.is_(None))
                ).scalars().all()
                if active_camps:
                    stop_dt = datetime.datetime.now().replace(microsecond=0)
                    for ac in active_camps:
                        ac.close_open_pause(stop_dt)
                        ac.end = stop_dt
                        cname = ac.name or f"Campaign #{ac.id}"
                        db.session.add(Log(
                            datetime=stop_dt,
                            sensor="Server",
                            description=(
                                f"Auto-stopped campaign #{ac.id} ({cname}): "
                                f"critical disk space ({status.get('free_pct')}% free)"
                            ),
                        ))
                    db.session.commit()
                    _notify_live_update(bump_campaigns=True)
            except Exception:
                db.session.rollback()
            finally:
                db.session.remove()

        return status

    @app.get('/api/logs')
    def api_logs():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        try:
            limit = min(max(int(request.args.get('limit', 100)), 1), 500)
        except ValueError:
            limit = 100
        sensor_filter = (request.args.get('sensor') or '').strip()
        errors_only = request.args.get('errors_only', '').lower() in ('1', 'true', 'yes')

        q = db.select(Log).order_by(Log.id.desc())
        if sensor_filter:
            q = q.where(Log.sensor == sensor_filter)
        if errors_only:
            q = q.where(
                db.or_(
                    Log.description.ilike('%error%'),
                    Log.description.ilike('%fail%'),
                    Log.description.ilike('%timeout%'),
                    Log.description.ilike('%exception%'),
                )
            )
        rows = db.session.execute(q.limit(limit)).scalars().all()

        recent_sensors = sorted({
            s for s in db.session.execute(
                db.select(Log.sensor).order_by(Log.id.desc()).limit(300)
            ).scalars().all()
            if s
        })

        storage = _get_storage_status()

        return jsonify({
            "recording_enabled": app.config.get("ACCEPT_MEASUREMENT_DATA", True),
            "db_size_mb": storage["db_size_mb"],
            "storage": storage,
            "sensors": recent_sensors,
            "logs": [
                {
                    "id": lg.id,
                    "datetime": lg.datetime.isoformat(),
                    "sensor": lg.sensor,
                    "description": lg.description,
                }
                for lg in rows
            ],
        })

    @app.post('/api/logs/prune')
    def api_logs_prune():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        if not isinstance(payload, dict):
            return jsonify({"error": "Request must be a JSON object"}), 400
        raw_days = payload.get("days", 7)
        if isinstance(raw_days, bool):
            return jsonify({"error": "days must be an integer between 1 and 365"}), 400
        try:
            days = int(raw_days)
        except (TypeError, ValueError):
            return jsonify({"error": "days must be an integer between 1 and 365"}), 400
        if not (1 <= days <= 365):
            return jsonify({"error": "days must be between 1 and 365"}), 400

        cutoff = datetime.datetime.now() - datetime.timedelta(days=days)
        res = db.session.execute(db.delete(Log).where(Log.datetime < cutoff))
        deleted = res.rowcount or 0
        db.session.commit()
        if db.engine.dialect.name == "sqlite":
            try:
                db.session.execute(db.text("PRAGMA wal_checkpoint(TRUNCATE);"))
                db.session.commit()
            except Exception:
                pass
        return jsonify({
            "deleted": deleted,
            "days": days,
            "storage": _get_storage_status(),
        })

    terminal_lock = threading.Lock()
    terminal_state = {
        "cwd": os.path.abspath(os.path.join(os.path.dirname(__file__), "..")),
    }

    @app.post('/api/terminal')
    def api_terminal():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        if os.environ.get("MDA_ENABLE_TERMINAL") != "1" and request.remote_addr not in ("127.0.0.1", "::1"):
            return {"error": "Terminal access is disabled"}, 403
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return {"error": "Request must be a JSON object"}, 400
        raw_cmd = payload.get('command')
        if raw_cmd is not None and not isinstance(raw_cmd, str):
            return {"error": "Command must be a string"}, 400
        cmd = (raw_cmd or '').strip()
        if not cmd:
            return jsonify({"cwd": terminal_state["cwd"], "exit_code": 0, "stdout": "", "stderr": ""})

        with terminal_lock:
            cwd = terminal_state["cwd"]
            if cmd == "cd" or cmd.startswith("cd "):
                target = cmd[2:].strip() or os.path.expanduser("~")
                new_dir = os.path.abspath(os.path.join(cwd, os.path.expanduser(target)))
                if os.path.isdir(new_dir):
                    terminal_state["cwd"] = new_dir
                    return jsonify({"cwd": new_dir, "exit_code": 0, "stdout": "", "stderr": ""})
                return jsonify({"cwd": cwd, "exit_code": 1, "stdout": "", "stderr": f"cd: no such directory: {target}\n"})

            try:
                proc = subprocess.run(
                    cmd,
                    shell=True,
                    cwd=cwd,
                    capture_output=True,
                    text=True,
                    timeout=15,
                )
                return jsonify({
                    "cwd": cwd,
                    "exit_code": proc.returncode,
                    "stdout": proc.stdout,
                    "stderr": proc.stderr,
                })
            except subprocess.TimeoutExpired:
                return jsonify({"cwd": cwd, "exit_code": 124, "stdout": "", "stderr": "Command timed out after 15s\n"})
            except Exception as e:
                return jsonify({"cwd": cwd, "exit_code": 1, "stdout": "", "stderr": f"{e}\n"})

    @app.get('/api/settings')
    def api_get_settings():
        return jsonify(public_settings(load_settings()))

    @app.get('/api/devices')
    def api_get_devices():
        return jsonify(load_devices_config())

    @app.post('/api/devices')
    def api_post_devices():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return jsonify({"error": "Request must be a JSON object"}), 400
        updates = payload.get("devices") if "devices" in payload else payload
        if not isinstance(updates, dict):
            return jsonify({"error": "devices must be a JSON object"}), 400

        with _settings_lock:
            current = load_devices_config()
            for dev_key, patch in updates.items():
                if dev_key not in current or not isinstance(patch, dict):
                    continue
                entry = dict(current[dev_key])
                if "enabled" in patch:
                    entry["enabled"] = bool(patch["enabled"])
                if "host" in patch and "host" in entry:
                    host_val = str(patch["host"] or "").strip()
                    if not host_val:
                        return jsonify({"error": f"{dev_key}: host cannot be empty"}), 400
                    entry["host"] = host_val
                if "port" in patch:
                    if isinstance(entry.get("port"), int):
                        try:
                            p_int = int(patch["port"])
                            if not (1 <= p_int <= 65535):
                                return jsonify({"error": f"{dev_key}: port must be 1–65535"}), 400
                            entry["port"] = p_int
                        except (TypeError, ValueError):
                            return jsonify({"error": f"{dev_key}: invalid port number"}), 400
                    else:
                        entry["port"] = str(patch["port"] or "").strip()
                if "interval" in patch:
                    try:
                        iv = float(patch["interval"])
                        if not (0.2 <= iv <= 300.0):
                            return jsonify({"error": f"{dev_key}: interval must be 0.2–300s"}), 400
                        entry["interval"] = iv
                    except (TypeError, ValueError):
                        return jsonify({"error": f"{dev_key}: invalid interval"}), 400
                if "stale_after" in patch:
                    try:
                        sa = int(patch["stale_after"])
                        if not (1 <= sa <= 3600):
                            return jsonify({"error": f"{dev_key}: stale_after must be 1–3600s"}), 400
                        entry["stale_after"] = sa
                    except (TypeError, ValueError):
                        return jsonify({"error": f"{dev_key}: invalid stale_after"}), 400
                if "offline_after" in patch:
                    try:
                        oa = int(patch["offline_after"])
                        if not (1 <= oa <= 7200):
                            return jsonify({"error": f"{dev_key}: offline_after must be 1–7200s"}), 400
                        entry["offline_after"] = oa
                    except (TypeError, ValueError):
                        return jsonify({"error": f"{dev_key}: invalid offline_after"}), 400
                if "species" in patch and isinstance(patch["species"], list):
                    clean_sp = [str(s).strip() for s in patch["species"] if isinstance(s, str) and str(s).strip()]
                    entry["species"] = clean_sp
                if dev_key == "Grimm11D":
                    if "auto_restart_enabled" in patch:
                        entry["auto_restart_enabled"] = bool(patch["auto_restart_enabled"])
                    if "auto_restart_timeout" in patch:
                        try:
                            val = int(round(float(patch["auto_restart_timeout"])))
                            if val < 15 or val > 3600:
                                return jsonify({"error": "Grimm11D auto_restart_timeout must be between 15 and 3600s"}), 400
                            entry["auto_restart_timeout"] = val
                        except (TypeError, ValueError):
                            return jsonify({"error": "Invalid auto_restart_timeout for Grimm11D"}), 400
                current[dev_key] = entry
            save_devices_config(current)
        _notify_live_update(bump_settings=True)
        return jsonify({"ok": True, "devices": current})

    @app.get('/api/serial-ports')
    def api_serial_ports():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        ports = []
        for pattern in ("/dev/serial/by-id/*", "/dev/ttyUSB*", "/dev/ttyACM*"):
            for p in sorted(glob.glob(pattern)):
                if p not in ports:
                    ports.append(p)
        return jsonify({"ports": ports})

    grimm_cmd_lock = threading.Lock()
    grimm_cmd_queue: List[str] = []

    @app.post('/api/devices/grimm/command')
    def api_grimm_command():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        cmd = str(payload.get("command") or "").strip().upper()
        if cmd not in ("R", "S", "M"):
            return jsonify({"error": "command must be 'R' (Run/Restart), 'S' (Stop), or 'M' (Mass mode)"}), 400
        with grimm_cmd_lock:
            if len(grimm_cmd_queue) >= 32:
                grimm_cmd_queue.pop(0)
            grimm_cmd_queue.append(cmd)
        labels = {"R": "Run / Restart (R)", "S": "Stop (S)", "M": "Mass Mode (M)"}
        return jsonify({
            "ok": True,
            "command": cmd,
            "message": f"Queued {labels[cmd]} for Grimm 11-D (will execute on next poll cycle)",
        })

    @app.get('/api/devices/grimm/commands/poll')
    def api_grimm_commands_poll():
        with grimm_cmd_lock:
            cmds = list(grimm_cmd_queue)
            grimm_cmd_queue.clear()
        return jsonify({"commands": cmds})

    envea_cmd_lock = threading.Lock()
    envea_cmd_queues: dict[str, List[str]] = {
        "AC32e": [],
        "O342e": [],
        "CO12e": [],
    }

    @app.post('/api/devices/envea/<sensor>/command')
    def api_envea_command(sensor: str):
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        if sensor not in envea_cmd_queues:
            return jsonify({"error": f"Unsupported Envea sensor: {sensor}"}), 400
        payload = request.get_json(silent=True) or {}
        cmd = str(payload.get("command") or "").strip().lower()
        labels = {
            "measure": "Measure",
            "standby": "Stand-by",
            "ref_zero": "Reference Zero",
            "zero": "Zero",
            "reset": "Analyzer Reset",
        }
        if cmd not in labels:
            return jsonify({"error": "Invalid command (allowed: measure, standby, ref_zero, zero, reset)"}), 400
        if cmd == "ref_zero" and sensor == "O342e":
            return jsonify({"error": "Reference Zero is not supported on O342e"}), 400
        with envea_cmd_lock:
            q = envea_cmd_queues[sensor]
            if len(q) >= 32:
                q.pop(0)
            q.append(cmd)
        return jsonify({
            "ok": True,
            "sensor": sensor,
            "command": cmd,
            "message": f"Queued {labels[cmd]} for {sensor} (will execute on next poll cycle)",
        })

    @app.get('/api/devices/envea/<sensor>/commands/poll')
    def api_envea_commands_poll(sensor: str):
        if sensor not in envea_cmd_queues:
            return jsonify({"commands": []})
        with envea_cmd_lock:
            cmds = list(envea_cmd_queues[sensor])
            envea_cmd_queues[sensor].clear()
        return jsonify({"commands": cmds})

    @app.get('/api/network-scan')
    def api_network_scan():
        denied = _require_admin_pin()
        if denied is not None:
            return denied

        arp_bin = shutil.which("arp-scan") or shutil.which("arp-scan", path="/usr/sbin:/sbin:/usr/local/sbin")
        if not arp_bin:
            return jsonify({"error": "arp-scan is not installed (install with: sudo apt install arp-scan)"}), 500

        hosts = []
        arp_err = None

        # Try sudo -n arp-scan --localnet first, then arp-scan --localnet
        for cmd in (["sudo", "-n", arp_bin, "--localnet"], [arp_bin, "--localnet"]):
            try:
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
                if proc.returncode == 0:
                    arp_err = None
                    for line in (proc.stdout or "").splitlines():
                        m = re.match(r"^(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-fA-F:]{17})\s*(.*)$", line.strip())
                        if m:
                            hosts.append({
                                "ip": m.group(1),
                                "mac": m.group(2).lower(),
                                "vendor": m.group(3).strip(),
                            })
                    break
                else:
                    arp_err = (proc.stderr or proc.stdout or "").strip()
            except subprocess.TimeoutExpired:
                arp_err = "arp-scan timed out after 15s"
                break
            except Exception as e:
                arp_err = str(e)

        if arp_err is not None:
            return jsonify({"error": f"arp-scan failed: {arp_err}"}), 500

        # Deduplicate by IP and sort numerically
        seen = set()
        unique_hosts = []
        for h in hosts:
            if h["ip"] not in seen:
                seen.add(h["ip"])
                unique_hosts.append(h)
        unique_hosts.sort(key=lambda h: tuple(int(p) for p in h["ip"].split(".")))

        return jsonify({
            "method": "arp-scan",
            "hosts": unique_hosts,
        })

    @app.post('/api/service/restart')
    def api_service_restart():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        payload = request.get_json(silent=True) or {}
        svc = str(payload.get("service") or "").strip().lower()
        unit_map = {
            "publishers": "mdau_pub.service",
            "server": "mdau_server.service",
        }
        unit = unit_map.get(svc)
        if not unit:
            return jsonify({"error": "service must be 'publishers' or 'server'"}), 400

        try:
            chk = subprocess.run(
                ["systemctl", "list-unit-files", unit],
                capture_output=True, text=True, timeout=3,
            )
            if unit not in (chk.stdout or ""):
                return jsonify({"error": f"{unit} is not installed on this machine"}), 404
        except FileNotFoundError:
            return jsonify({"error": "systemctl is not available on this machine"}), 404
        except Exception as e:
            return jsonify({"error": f"Failed to check {unit}: {e}"}), 500

        if svc == "server":
            marker_path = os.path.join(app.instance_path, ".graceful_restart")
            try:
                os.makedirs(app.instance_path, exist_ok=True)
                with open(marker_path, "w", encoding="utf-8") as f:
                    f.write(str(time.time()))
            except OSError:
                pass

            def _delayed_restart():
                time.sleep(0.4)
                try:
                    subprocess.run(["sudo", "-n", "systemctl", "restart", unit], timeout=10)
                except Exception:
                    pass
            threading.Thread(target=_delayed_restart, daemon=True).start()
            return jsonify({"ok": True, "message": f"Restarting {unit}..."})

        try:
            res = subprocess.run(
                ["sudo", "-n", "systemctl", "restart", unit],
                capture_output=True, text=True, timeout=15,
            )
            if res.returncode != 0:
                err = (res.stderr or res.stdout or f"exit {res.returncode}").strip()
                return jsonify({"error": f"Failed to restart {unit}: {err}"}), 500
            return jsonify({"ok": True, "message": f"Restarted {unit}"})
        except Exception as e:
            return jsonify({"error": f"Failed to restart {unit}: {e}"}), 500

    @app.post('/api/settings')
    def api_post_settings():
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return {"error": "Request must be a JSON object"}, 400
        # Alert threshold/action updates are accessible from the PIN-free Alerts tab;
        # all other settings (e.g. map) still require the admin PIN.
        non_alert_keys = [k for k in payload.keys() if k != "alerts"]
        if non_alert_keys or "alerts" not in payload:
            denied = _require_admin_pin()
            if denied is not None:
                return denied

        with _settings_lock:
            current = load_settings()
            if "map" in payload and payload["map"] is not None:
                if not isinstance(payload["map"], dict):
                    return {"error": "Invalid map settings"}, 400
                m = payload["map"]
                valid_layers = {"OSM", "Local", "LocalG", "MBTiles", "MBTilesG"}
                if "default_layer" in m:
                    dl = m.get("default_layer")
                    if isinstance(dl, str) and dl in valid_layers:
                        current["map"]["default_layer"] = dl
                    else:
                        return {"error": "Invalid default_layer"}, 400
                valid_palettes = {"default", "plasma", "turbo"}
                if "color_palette" in m:
                    cp = m.get("color_palette")
                    if isinstance(cp, str) and cp in valid_palettes:
                        current["map"]["color_palette"] = cp
                    else:
                        return {"error": "Invalid color_palette"}, 400
                if "active_mbtiles" in m:
                    am = m.get("active_mbtiles")
                    if am == "" or (isinstance(am, str) and _MBTILES_NAME_RE.match(am)):
                        current["map"]["active_mbtiles"] = am
                    else:
                        return {"error": "Invalid active_mbtiles filename"}, 400
                if isinstance(m.get("mbtiles_descriptions"), dict):
                    descs = dict(current["map"].get("mbtiles_descriptions") or {})
                    for k, v in m["mbtiles_descriptions"].items():
                        if isinstance(k, str) and _MBTILES_NAME_RE.match(k) and isinstance(v, str):
                            descs[k] = v.strip()
                    current["map"]["mbtiles_descriptions"] = descs
                if isinstance(m.get("cached_layers"), list):
                    current["map"]["cached_layers"] = [
                        l for l in m["cached_layers"] if isinstance(l, str) and l in ("Local", "LocalG")
                    ]
                if "cache_bbox" in m:
                    bbox = m.get("cache_bbox")
                    if not isinstance(bbox, dict):
                        return {"error": "Invalid cache_bbox coordinates"}, 400
                    parsed_bbox = {}
                    for coord_key in ("lat_min", "lat_max", "lon_min", "lon_max"):
                        raw_coord = bbox.get(coord_key)
                        if isinstance(raw_coord, bool):
                            return {"error": "Invalid cache_bbox coordinates"}, 400
                        try:
                            coord_val = float(raw_coord)
                        except (TypeError, ValueError):
                            return {"error": "Invalid cache_bbox coordinates"}, 400
                        if not math.isfinite(coord_val):
                            return {"error": "Invalid cache_bbox coordinates"}, 400
                        parsed_bbox[coord_key] = coord_val
                    if not (
                        -85.0511 <= parsed_bbox["lat_min"] <= parsed_bbox["lat_max"] <= 85.0511
                        and -180.0 <= parsed_bbox["lon_min"] <= parsed_bbox["lon_max"] <= 180.0
                    ):
                        return {"error": "Invalid cache_bbox coordinates"}, 400
                    current["map"]["cache_bbox"] = parsed_bbox
                if isinstance(m.get("cache_zooms"), list):
                    zooms_set = set()
                    for z in m["cache_zooms"]:
                        if isinstance(z, bool):
                            return {"error": "Invalid cache_zooms"}, 400
                        try:
                            zi = int(z)
                        except (TypeError, ValueError):
                            return {"error": "Invalid cache_zooms"}, 400
                        if isinstance(z, float) and (not math.isfinite(z) or z != zi):
                            return {"error": "Invalid cache_zooms"}, 400
                        if 1 <= zi <= 19:
                            zooms_set.add(zi)
                    current["map"]["cache_zooms"] = sorted(zooms_set)
                if "tile_source_url" in m:
                    t_url = (m.get("tile_source_url") or "").strip() if isinstance(m.get("tile_source_url"), str) else ""
                    if not _is_valid_tile_source_url(t_url):
                        return {"error": "Tile source URL must start with http:// or https:// and include {z}, {x}, {y}"}, 400
                    current["map"]["tile_source_url"] = t_url

            if "alerts" in payload and payload["alerts"] is not None:
                if not isinstance(payload["alerts"], dict):
                    return {"error": "Invalid alerts settings"}, 400
                a = payload["alerts"]
                if "enabled" in a:
                    if not isinstance(a["enabled"], bool):
                        return {"error": "alerts.enabled must be a boolean"}, 400
                    current["alerts"]["enabled"] = a["enabled"]
                if "trigger_mode" in a:
                    if not isinstance(a["trigger_mode"], str) or a["trigger_mode"] not in ("count", "duration"):
                        return {"error": "alerts.trigger_mode must be 'count' or 'duration'"}, 400
                    current["alerts"]["trigger_mode"] = a["trigger_mode"]
                if "consecutive_count" in a:
                    raw_cnt = a["consecutive_count"]
                    if isinstance(raw_cnt, bool):
                        return {"error": "alerts.consecutive_count must be an integer"}, 400
                    try:
                        cnt = int(raw_cnt)
                    except (TypeError, ValueError):
                        return {"error": "alerts.consecutive_count must be an integer"}, 400
                    if isinstance(raw_cnt, float) and (not math.isfinite(raw_cnt) or raw_cnt != cnt):
                        return {"error": "alerts.consecutive_count must be an integer"}, 400
                    if not (1 <= cnt <= 100):
                        return {"error": "alerts.consecutive_count must be between 1 and 100"}, 400
                    current["alerts"]["consecutive_count"] = cnt
                if "duration_seconds" in a:
                    raw_dur = a["duration_seconds"]
                    if isinstance(raw_dur, bool):
                        return {"error": "alerts.duration_seconds must be an integer"}, 400
                    try:
                        dur = int(raw_dur)
                    except (TypeError, ValueError):
                        return {"error": "alerts.duration_seconds must be an integer"}, 400
                    if isinstance(raw_dur, float) and (not math.isfinite(raw_dur) or raw_dur != dur):
                        return {"error": "alerts.duration_seconds must be an integer"}, 400
                    if not (1 <= dur <= 3600):
                        return {"error": "alerts.duration_seconds must be between 1 and 3600"}, 400
                    current["alerts"]["duration_seconds"] = dur
                for rkey, rmax in (("recovery_count", 100), ("recovery_seconds", 3600)):
                    if rkey in a:
                        raw_rv = a[rkey]
                        if isinstance(raw_rv, bool):
                            return {"error": f"alerts.{rkey} must be an integer"}, 400
                        try:
                            rv = int(raw_rv)
                        except (TypeError, ValueError):
                            return {"error": f"alerts.{rkey} must be an integer"}, 400
                        if isinstance(raw_rv, float) and (not math.isfinite(raw_rv) or raw_rv != rv):
                            return {"error": f"alerts.{rkey} must be an integer"}, 400
                        if not (1 <= rv <= rmax):
                            return {"error": f"alerts.{rkey} must be between 1 and {rmax}"}, 400
                        current["alerts"][rkey] = rv
                if "merge_radius_m" in a:
                    raw_mr = a["merge_radius_m"]
                    if isinstance(raw_mr, bool):
                        return {"error": "alerts.merge_radius_m must be an integer"}, 400
                    try:
                        mr = int(raw_mr)
                    except (TypeError, ValueError):
                        return {"error": "alerts.merge_radius_m must be an integer"}, 400
                    if isinstance(raw_mr, float) and (not math.isfinite(raw_mr) or raw_mr != mr):
                        return {"error": "alerts.merge_radius_m must be an integer"}, 400
                    if not (0 <= mr <= 500):
                        return {"error": "alerts.merge_radius_m must be between 0 and 500"}, 400
                    current["alerts"]["merge_radius_m"] = mr
                if isinstance(a.get("species_enabled"), dict):
                    known_en = current["alerts"]["species_enabled"]
                    for sp, en in a["species_enabled"].items():
                        if sp in known_en:
                            if not isinstance(en, bool):
                                return {"error": f"alerts.species_enabled.{sp} must be a boolean"}, 400
                            known_en[sp] = en
                if isinstance(a.get("thresholds"), dict):
                    known = current["alerts"]["thresholds"]
                    for sp, val in a["thresholds"].items():
                        if sp not in known:
                            continue
                        if val is None or val == "":
                            known[sp] = None
                        elif isinstance(val, bool):
                            return {"error": f"Invalid threshold for {sp}"}, 400
                        else:
                            try:
                                num = float(val)
                            except (TypeError, ValueError):
                                return {"error": f"Invalid threshold for {sp}"}, 400
                            if not math.isfinite(num) or num <= 0:
                                return {"error": f"Threshold for {sp} must be > 0"}, 400
                            known[sp] = num
                if isinstance(a.get("map_actions"), dict):
                    known_act = current["alerts"]["map_actions"]
                    for act in ("flash_border", "jump_to_peak", "play_sound"):
                        if act in a["map_actions"]:
                            if not isinstance(a["map_actions"][act], bool):
                                return {"error": f"alerts.map_actions.{act} must be a boolean"}, 400
                            known_act[act] = a["map_actions"][act]
                if isinstance(a.get("dashboard_actions"), dict):
                    known_dash = current["alerts"]["dashboard_actions"]
                    for act in ("show_banner", "highlight_cards", "flash_border", "play_sound"):
                        if act in a["dashboard_actions"]:
                            if not isinstance(a["dashboard_actions"][act], bool):
                                return {"error": f"alerts.dashboard_actions.{act} must be a boolean"}, 400
                            known_dash[act] = a["dashboard_actions"][act]

            if "dashboard" in payload and payload["dashboard"] is not None:
                if not isinstance(payload["dashboard"], dict):
                    return {"error": "Invalid dashboard settings"}, 400
                d = payload["dashboard"]
                if "show_stale_values" in d:
                    if not isinstance(d["show_stale_values"], bool):
                        return {"error": "dashboard.show_stale_values must be a boolean"}, 400
                    current.setdefault("dashboard", {})["show_stale_values"] = d["show_stale_values"]

            save_settings(current)
        _notify_live_update(bump_settings=True)
        return jsonify({"status": "saved", "settings": public_settings(current)})

    @app.get('/api/offline-maps')
    def api_offline_maps():
        m_settings = load_settings()["map"]
        return jsonify({
            "active_mbtiles": m_settings.get("active_mbtiles") or "",
            "maps": _list_mbtiles(m_settings),
        })

    @app.get('/tiles/mbtiles/<map_name>/<int:z>/<int:x>/<int:y>.<ext>')
    def serve_mbtiles_tile(map_name: str, z: int, x: int, y: int, ext: str):
        if not _MBTILES_NAME_RE.match(map_name):
            return {"error": "Invalid map name"}, 400
        path = os.path.join(MAPS_DIR, map_name)
        if not os.path.isfile(path):
            return {"error": "Map not found"}, 404
        tms_y = (1 << z) - 1 - y
        try:
            conn = _get_mbtiles_conn(path)
            row = conn.execute(
                "SELECT tile_data FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ?",
                (z, x, tms_y),
            ).fetchone()
        except sqlite3.Error as e:
            _evict_mbtiles_conn(path)
            return {"error": f"MBTiles read error: {e}"}, 500

        if not row or row[0] is None:
            return ("", 404)

        data = bytes(row[0])
        ext_lower = ext.lower()
        mime_map = {
            "pbf": "application/x-protobuf",
            "mvt": "application/x-protobuf",
            "png": "image/png",
            "jpg": "image/jpeg",
            "jpeg": "image/jpeg",
            "webp": "image/webp",
        }
        mimetype = mime_map.get(ext_lower, "application/octet-stream")
        resp = Response(data, status=200, mimetype=mimetype)
        if ext_lower in ("pbf", "mvt") and len(data) >= 2 and data[:2] == b"\x1f\x8b":
            resp.headers["Content-Encoding"] = "gzip"
        resp.headers["Cache-Control"] = "public, max-age=86400"
        return resp

    @app.get('/api/map-tiles/status')
    def api_map_tiles_status():
        tiles_root = os.path.join(os.path.dirname(__file__), "static", "tiles")
        layers = {}
        for label, folder in (("Local", "osm"), ("LocalG", "osm_grayscale")):
            folder_path = os.path.join(tiles_root, folder)
            count = 0
            total_bytes = 0
            zooms = {}
            if os.path.isdir(folder_path):
                for z_entry in sorted(os.listdir(folder_path), key=lambda s: int(s) if s.isdigit() else 999):
                    z_path = os.path.join(folder_path, z_entry)
                    if not os.path.isdir(z_path) or not z_entry.isdigit():
                        continue
                    z_count = 0
                    z_bytes = 0
                    for root_dir, _, files in os.walk(z_path):
                        for fname in files:
                            if fname.endswith(".png"):
                                z_count += 1
                                try:
                                    z_bytes += os.path.getsize(os.path.join(root_dir, fname))
                                except OSError:
                                    pass
                    if z_count > 0:
                        zooms[z_entry] = {
                            "count": z_count,
                            "size_mb": round(z_bytes / (1024 * 1024), 2),
                        }
                    count += z_count
                    total_bytes += z_bytes
            layers[label] = {
                "count": count,
                "size_mb": round(total_bytes / (1024 * 1024), 2),
                "zooms": zooms,
            }
        return jsonify({"layers": layers})

    tile_cache_lock = threading.Lock()
    tile_cache_state = {
        "running": False,
        "cancel": False,
        "total": 0,
        "done": 0,
        "downloaded": 0,
        "failed": 0,
        "message": "Idle",
    }

    def _deg2num(lat_deg: float, lon_deg: float, zoom: int):
        lat_rad = math.radians(lat_deg)
        n = 2.0 ** zoom
        xtile = int((lon_deg + 180.0) / 360.0 * n)
        ytile = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
        return xtile, ytile

    def _tile_ranges(bbox: dict, zooms: list):
        ranges = []
        for z in zooms:
            x0, y1 = _deg2num(bbox["lat_min"], bbox["lon_min"], z)
            x1, y0 = _deg2num(bbox["lat_max"], bbox["lon_max"], z)
            xmin, xmax = min(x0, x1), max(x0, x1)
            ymin, ymax = min(y0, y1), max(y0, y1)
            ranges.append((z, xmin, xmax, ymin, ymax))
        return ranges

    @app.post('/api/map-tiles/cache')
    def api_map_tiles_cache():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        import hashlib as _hashlib
        import time as _time
        import requests as _requests
        from PIL import Image

        OSM_BLOCKED_TILE_SHA256 = "109722facb0459991ce2c9983b3ae40232e84be7273aaa454071b50049e3d88b"

        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            return {"error": "Request must be a JSON object"}, 400
        m = payload.get("map")
        if m is None:
            m = load_settings()["map"]
        elif not isinstance(m, dict):
            return {"error": "Invalid map configuration"}, 400
        tile_source_url = (m.get("tile_source_url") or load_settings()["map"].get("tile_source_url") or "").strip()
        if not _is_valid_tile_source_url(tile_source_url):
            return {"error": "Tile source URL must start with http:// or https:// and include {z}, {x}, {y}"}, 400
        layers = [l for l in m.get("cached_layers", []) if isinstance(l, str) and l in ("Local", "LocalG")]
        if not layers:
            return {"error": "Select at least one offline layer to cache"}, 400
        try:
            raw_bbox = m["cache_bbox"]
            if not isinstance(raw_bbox, dict):
                return {"error": "Invalid bounding box or zoom levels"}, 400
            bbox = {}
            for k in ("lat_min", "lat_max", "lon_min", "lon_max"):
                if isinstance(raw_bbox[k], bool):
                    return {"error": "Invalid bounding box or zoom levels"}, 400
                bbox[k] = float(raw_bbox[k])
            raw_zooms = m.get("cache_zooms", [])
            if not isinstance(raw_zooms, list):
                return {"error": "Invalid bounding box or zoom levels"}, 400
            zooms = []
            for z in raw_zooms:
                if isinstance(z, bool):
                    return {"error": "Invalid bounding box or zoom levels"}, 400
                zi = int(z)
                if 1 <= zi <= 19:
                    zooms.append(zi)
            zooms = sorted(set(zooms))
        except (KeyError, TypeError, ValueError):
            return {"error": "Invalid bounding box or zoom levels"}, 400
        if not (
            math.isfinite(bbox["lat_min"]) and math.isfinite(bbox["lat_max"])
            and math.isfinite(bbox["lon_min"]) and math.isfinite(bbox["lon_max"])
            and -85.0511 <= bbox["lat_min"] <= bbox["lat_max"] <= 85.0511
            and -180.0 <= bbox["lon_min"] <= bbox["lon_max"] <= 180.0
        ):
            return {"error": "Bounding box coordinates out of valid Web Mercator bounds"}, 400
        if not zooms:
            return {"error": "Select at least one zoom level"}, 400

        ranges = _tile_ranges(bbox, zooms)
        total_tiles = sum((xmax - xmin + 1) * (ymax - ymin + 1) for _, xmin, xmax, ymin, ymax in ranges)
        if total_tiles > 50000:
            return {"error": f"Too many tiles ({total_tiles:,}); reduce zoom or area (max 50,000 tiles)"}, 400

        with tile_cache_lock:
            if tile_cache_state["running"]:
                return {"error": "Tile download already running"}, 409
            tile_cache_state.update({
                "running": True,
                "cancel": False,
                "total": total_tiles * len(layers),
                "done": 0,
                "downloaded": 0,
                "failed": 0,
                "message": "Downloading tiles...",
            })

        tiles_root = os.path.join(os.path.dirname(__file__), "static", "tiles")
        want_local = "Local" in layers
        want_gray = "LocalG" in layers

        def worker():
            headers = {"User-Agent": "EnvBike-MDA/1.0 (offline field cache)"}
            session = _requests.Session()
            session.headers.update(headers)
            try:
                for z, xmin, xmax, ymin, ymax in ranges:
                    for x in range(xmin, xmax + 1):
                        for y in range(ymin, ymax + 1):
                            with tile_cache_lock:
                                if tile_cache_state["cancel"]:
                                    tile_cache_state["message"] = "Cancelled"
                                    return
                            color_path = os.path.join(tiles_root, "osm", str(z), str(x), f"{y}.png")
                            gray_path = os.path.join(tiles_root, "osm_grayscale", str(z), str(x), f"{y}.png")
                            need_color = want_local and not os.path.isfile(color_path)
                            need_gray = want_gray and not os.path.isfile(gray_path)

                            if need_color or need_gray:
                                tile_ok = False
                                try:
                                    img_bytes = None
                                    if os.path.isfile(color_path):
                                        with open(color_path, "rb") as f:
                                            img_bytes = f.read()
                                    else:
                                        _time.sleep(0.06)
                                        tile_url = (
                                            tile_source_url
                                            .replace("{z}", str(z))
                                            .replace("{x}", str(x))
                                            .replace("{y}", str(y))
                                        )
                                        r = session.get(tile_url, timeout=10)
                                        if r.status_code in (403, 429):
                                            with tile_cache_lock:
                                                tile_cache_state["failed"] += (1 if need_color else 0) + (1 if need_gray else 0)
                                                tile_cache_state["done"] += len(layers)
                                                tile_cache_state["message"] = f"Blocked/Rate-limited by tile server (HTTP {r.status_code})"
                                            return
                                        ctype = r.headers.get("Content-Type", "").lower()
                                        if r.status_code == 200 and ctype.startswith("image/"):
                                            if _hashlib.sha256(r.content).hexdigest() == OSM_BLOCKED_TILE_SHA256:
                                                with tile_cache_lock:
                                                    tile_cache_state["failed"] += (1 if need_color else 0) + (1 if need_gray else 0)
                                                    tile_cache_state["done"] += len(layers)
                                                    tile_cache_state["message"] = "Tile server returned an 'Access blocked' placeholder tile"
                                                return
                                            img_bytes = r.content

                                    if img_bytes:
                                        with Image.open(io.BytesIO(img_bytes)) as im:
                                            im.load()
                                            if need_color:
                                                os.makedirs(os.path.dirname(color_path), exist_ok=True)
                                                tmp_color = f"{color_path}.tmp"
                                                with open(tmp_color, "wb") as f:
                                                    f.write(img_bytes)
                                                os.replace(tmp_color, color_path)
                                            if need_gray:
                                                os.makedirs(os.path.dirname(gray_path), exist_ok=True)
                                                tmp_gray = f"{gray_path}.tmp"
                                                gray_im = im.convert("L")
                                                gray_im.save(tmp_gray, format="PNG")
                                                os.replace(tmp_gray, gray_path)
                                        tile_ok = True
                                except Exception:
                                    tile_ok = False

                                with tile_cache_lock:
                                    delta = (1 if need_color else 0) + (1 if need_gray else 0)
                                    if tile_ok:
                                        tile_cache_state["downloaded"] += delta
                                    else:
                                        tile_cache_state["failed"] += delta

                            with tile_cache_lock:
                                tile_cache_state["done"] += len(layers)
                with tile_cache_lock:
                    tile_cache_state["message"] = "Done"
            except Exception as e:
                with tile_cache_lock:
                    tile_cache_state["message"] = f"Error: {e}"
            finally:
                session.close()
                with tile_cache_lock:
                    tile_cache_state["running"] = False

        threading.Thread(target=worker, daemon=True).start()
        return jsonify({"status": "started", "total": total_tiles * len(layers)})

    @app.get('/api/map-tiles/cache/status')
    def api_map_tiles_cache_status():
        with tile_cache_lock:
            return jsonify(dict(tile_cache_state))

    @app.post('/api/map-tiles/cache/cancel')
    def api_map_tiles_cache_cancel():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        with tile_cache_lock:
            tile_cache_state["cancel"] = True
            return jsonify({"status": "cancelling"})

    @app.post('/api/map-tiles/clear')
    def api_map_tiles_clear():
        denied = _require_admin_pin()
        if denied is not None:
            return denied
        import shutil

        with tile_cache_lock:
            if tile_cache_state["running"]:
                return {"error": "Cannot clear cache while tile download is running"}, 409

        payload = request.get_json(silent=True)
        if payload is None:
            payload = {}
        if not isinstance(payload, dict):
            return {"error": "Invalid JSON payload"}, 400

        raw_layers = payload.get("layers")
        if not isinstance(raw_layers, list):
            return {"error": "Select at least one layer to clear"}, 400
        layers = [l for l in raw_layers if l in ("Local", "LocalG")]
        if not layers:
            return {"error": "Select at least one valid layer (Local or LocalG)"}, 400

        raw_zooms = payload.get("zooms")
        zooms = None
        if raw_zooms is not None:
            if not isinstance(raw_zooms, list):
                return {"error": "Invalid zoom levels"}, 400
            if len(raw_zooms) > 0:
                try:
                    zooms = sorted({int(z) for z in raw_zooms if 1 <= int(z) <= 19})
                except (TypeError, ValueError):
                    return {"error": "Invalid zoom levels"}, 400
                if not zooms:
                    return {"error": "Invalid zoom levels"}, 400

        folder_map = {"Local": "osm", "LocalG": "osm_grayscale"}
        tiles_root = os.path.join(os.path.dirname(__file__), "static", "tiles")
        deleted_tiles = 0
        freed_bytes = 0

        for label in layers:
            layer_dir = os.path.join(tiles_root, folder_map[label])
            if not os.path.isdir(layer_dir):
                continue
            target_dirs = (
                [os.path.join(layer_dir, str(z)) for z in zooms]
                if zooms is not None
                else [layer_dir]
            )
            for tdir in target_dirs:
                if not os.path.isdir(tdir):
                    continue
                for root_dir, _, files in os.walk(tdir):
                    for fname in files:
                        if fname.endswith(".png"):
                            deleted_tiles += 1
                            try:
                                freed_bytes += os.path.getsize(os.path.join(root_dir, fname))
                            except OSError:
                                pass
                shutil.rmtree(tdir, ignore_errors=True)
            if os.path.isdir(layer_dir) and not os.listdir(layer_dir):
                try:
                    os.rmdir(layer_dir)
                except OSError:
                    pass

        return jsonify({
            "status": "cleared",
            "deleted_tiles": deleted_tiles,
            "freed_mb": round(freed_bytes / (1024 * 1024), 2),
        })

    @app.get('/campaign/<int:campaign_id>/download')
    def campaign_download(campaign_id: int):
        target = db.session.execute(
            db.select(Campaign).where(Campaign.id == campaign_id)
        ).scalar()
        if not target:
            return {"error": "Campaign not found"}, 404

        start_dt = target.start
        end_dt = target.end or datetime.datetime.now()
        fmt = request.args.get('format', 'json').lower()

        is_static = (target.mode == 'static')
        buf = datetime.timedelta(seconds=15)
        if is_static:
            locs = []
            loc_times = []
        else:
            locs = db.session.execute(
                db.select(LocationMeasurement)
                .where(LocationMeasurement.datetime >= start_dt - buf)
                .where(LocationMeasurement.datetime <= end_dt + buf)
                .order_by(LocationMeasurement.datetime.asc())
            ).scalars().all()
            locs = Interpolator.filter_plausible_locations(locs)
            loc_times = [l.datetime for l in locs]

        safe_name = re.sub(r'[^A-Za-z0-9._-]+', '_', target.name or f'campaign_{target.id}').strip('_')
        base_fname = f"{safe_name}_{start_dt.strftime('%Y-%m-%d_%H-%M')}"

        if fmt == 'csv':
            winds = db.session.execute(
                db.select(WindMeasurement)
                .where(WindMeasurement.datetime >= start_dt - buf)
                .where(WindMeasurement.datetime <= end_dt + buf)
                .order_by(WindMeasurement.datetime.asc())
            ).scalars().all()
            wind_times = [w.datetime for w in winds]
            static_lat = target.fixed_lat if (target.mode == 'static' and target.fixed_lat is not None) else ''
            static_lon = target.fixed_lon if (target.mode == 'static' and target.fixed_lon is not None) else ''

            def generate_csv():
                out = io.StringIO()
                writer = csv.writer(out)
                writer.writerow(['datetime', 'type', 'concentration', 'unit', 'latitude', 'longitude', 'heading', 'speed', 'wind_speed', 'wind_heading'])
                row_count = 0
                gas_csv_q = (
                    db.select(GasMeasurement)
                    .where(GasMeasurement.datetime >= start_dt)
                    .where(GasMeasurement.datetime <= end_dt)
                )
                csv_pause_clause = target.exclude_paused_clause(GasMeasurement.datetime, end_dt)
                if csv_pause_clause is not None:
                    gas_csv_q = gas_csv_q.where(csv_pause_clause)
                gases_iter = (
                    db.session.execute(
                        gas_csv_q.order_by(GasMeasurement.datetime.asc())
                    )
                    .scalars()
                    .yield_per(500)
                )
                for g in gases_iter:
                    loc = _nearest_location(g.datetime, loc_times, locs)
                    wind = _nearest_location(g.datetime, wind_times, winds)
                    writer.writerow([
                        g.datetime.isoformat(),
                        g.type,
                        g.concentration,
                        g.unit,
                        loc.latitude if loc else static_lat,
                        loc.longitude if loc else static_lon,
                        loc.heading if loc else '',
                        loc.speed if loc else '',
                        wind.speed if wind else '',
                        wind.heading if wind else '',
                    ])
                    row_count += 1
                    if row_count % 500 == 0:
                        yield out.getvalue()
                        out.seek(0)
                        out.truncate(0)
                notes_iter = db.session.execute(
                    db.select(CampaignNote)
                    .where(CampaignNote.campaign_id == target.id)
                    .order_by(CampaignNote.datetime.asc(), CampaignNote.id.asc())
                ).scalars().all()
                for n in notes_iter:
                    writer.writerow([
                        n.datetime.isoformat(),
                        f"NOTE:{n.label}",
                        n.note or '',
                        '',
                        n.latitude,
                        n.longitude,
                        '',
                        '',
                        '',
                        '',
                    ])
                remainder = out.getvalue()
                if remainder:
                    yield remainder

            return Response(
                stream_with_context(generate_csv()),
                mimetype='text/csv',
                headers={'Content-Disposition': f'attachment; filename="{base_fname}.csv"'},
            )

        campaign_meta = {
            'id': target.id,
            'name': target.name,
            'author': target.author,
            'description': target.description,
            'mode': target.mode or 'mobile',
            'fixed_lat': target.fixed_lat,
            'fixed_lon': target.fixed_lon,
            'location_label': target.location_label,
            'start': start_dt.isoformat(),
            'end': target.end.isoformat() if target.end else None,
        }

        def generate_json():
            yield '{\n  "campaign": ' + json.dumps(campaign_meta, allow_nan=False) + ',\n  "gas": {'
            gas_types_q = (
                db.select(GasMeasurement.type)
                .where(GasMeasurement.datetime >= start_dt)
                .where(GasMeasurement.datetime <= end_dt)
            )
            gas_types_pause_clause = target.exclude_paused_clause(GasMeasurement.datetime, end_dt)
            if gas_types_pause_clause is not None:
                gas_types_q = gas_types_q.where(gas_types_pause_clause)
            gas_types = db.session.execute(
                gas_types_q.distinct().order_by(GasMeasurement.type.asc())
            ).scalars().all()

            for t_idx, gas_type in enumerate(gas_types):
                prefix = ',\n    ' if t_idx > 0 else '\n    '
                yield prefix + json.dumps(gas_type, allow_nan=False) + ': ['
                gas_json_q = (
                    db.select(GasMeasurement)
                    .where(GasMeasurement.datetime >= start_dt)
                    .where(GasMeasurement.datetime <= end_dt)
                    .where(GasMeasurement.type == gas_type)
                )
                json_pause_clause = target.exclude_paused_clause(GasMeasurement.datetime, end_dt)
                if json_pause_clause is not None:
                    gas_json_q = gas_json_q.where(json_pause_clause)
                gases_iter = (
                    db.session.execute(
                        gas_json_q.order_by(GasMeasurement.datetime.asc())
                    )
                    .scalars()
                    .yield_per(500)
                )
                chunks = []
                first_item = True
                for g in gases_iter:
                    loc = _nearest_location(g.datetime, loc_times, locs)
                    item = {
                        'datetime': g.datetime.isoformat(),
                        'type': g.type,
                        'concentration': _finite_float(g.concentration),
                        'unit': g.unit,
                        'latitude': _finite_float(loc.latitude) if loc else (_finite_float(target.fixed_lat) if is_static else None),
                        'longitude': _finite_float(loc.longitude) if loc else (_finite_float(target.fixed_lon) if is_static else None),
                        'heading': _finite_float(loc.heading) if loc else None,
                        'speed': _finite_float(loc.speed) if loc else None,
                    }
                    chunks.append(('' if first_item else ', ') + json.dumps(item, allow_nan=False))
                    first_item = False
                    if len(chunks) >= 500:
                        yield ''.join(chunks)
                        chunks.clear()
                if chunks:
                    yield ''.join(chunks)
                yield ']'

            yield ('\n  }' if gas_types else '}') + ',\n  "wind": ['
            winds_q = (
                db.select(WindMeasurement)
                .where(WindMeasurement.datetime >= start_dt)
                .where(WindMeasurement.datetime <= end_dt)
            )
            wind_pause_clause = target.exclude_paused_clause(WindMeasurement.datetime, end_dt)
            if wind_pause_clause is not None:
                winds_q = winds_q.where(wind_pause_clause)
            winds_iter = (
                db.session.execute(
                    winds_q.order_by(WindMeasurement.datetime.asc())
                )
                .scalars()
                .yield_per(500)
            )
            wind_chunks = []
            first_wind = True
            for w in winds_iter:
                w_item = {
                    'datetime': w.datetime.isoformat(),
                    'speed': _finite_float(w.speed),
                    'heading': _finite_float(w.heading),
                }
                wind_chunks.append(('' if first_wind else ', ') + json.dumps(w_item, allow_nan=False))
                first_wind = False
                if len(wind_chunks) >= 500:
                    yield ''.join(wind_chunks)
                    wind_chunks.clear()
            if wind_chunks:
                yield ''.join(wind_chunks)
            yield '\n  ],\n  "notes": ['
            notes_rows = db.session.execute(
                db.select(CampaignNote)
                .where(CampaignNote.campaign_id == target.id)
                .order_by(CampaignNote.datetime.asc(), CampaignNote.id.asc())
            ).scalars().all()
            note_chunks = [
                ('' if idx == 0 else ', ') + json.dumps({
                    'datetime': n.datetime.isoformat(),
                    'label': n.label,
                    'note': n.note or '',
                    'latitude': _finite_float(n.latitude),
                    'longitude': _finite_float(n.longitude),
                }, allow_nan=False)
                for idx, n in enumerate(notes_rows)
            ]
            if note_chunks:
                yield ''.join(note_chunks)
            yield ']\n}\n'

        return Response(
            stream_with_context(generate_json()),
            mimetype='application/json',
            headers={'Content-Disposition': f'attachment; filename="{base_fname}.json"'},
        )

    @app.route('/campaign/edit/<int:campaign_id>')
    def campaign_edit(campaign_id: int):
        edit_campaign = db.session.execute(
            db.select(Campaign)
            .where(Campaign.id == campaign_id)
        ).scalar()
        if not edit_campaign:
            return redirect('/campaign')

        return render_template('campaign.html', campaign=edit_campaign)

    @app.route('/campaign/<int:campaign_id>/stats')
    def campaign_stats(campaign_id: int):
        campaign: Campaign = db.session.execute(
            db.select(Campaign)
            .where(Campaign.id == campaign_id)
        ).scalar()
        if not campaign:
            return {"error": "Campaign not found"}, 404

        stats = [get_campaign_statistics_for_gas(gas, campaign) for gas in ['CH4', 'CO2']]
        return jsonify(stats)

    @app.route('/map/<int:campaign_id>/screenshot/<width>/<height>')
    def screenshot(campaign_id: int, width: str, height: str):
        show_campaign = db.session.execute(db.select(Campaign).where(Campaign.id == campaign_id)).scalar()
        if not show_campaign:
            return redirect('/campaign')
        end_dt = show_campaign.end or datetime.datetime.now()
        available_species = db.session.execute(
            db.select(GasMeasurement.type)
            .where(GasMeasurement.datetime >= show_campaign.start)
            .where(GasMeasurement.datetime <= end_dt)
            .distinct()
        ).scalars().all()
        return render_template(
            'index.html',
            campaign=show_campaign,
            height=height,
            width=width,
            available_species=available_species,
            map_settings=load_settings()["map"],
            alert_settings=load_settings()["alerts"],
        )

    @app.route('/windrose')
    def windrose():
        start = datetime.datetime.strptime(request.args.get('start'), '%Y-%m-%dT%H-%M-%S')
        end = datetime.datetime.strptime(request.args.get('end'), '%Y-%m-%dT%H-%M-%S')
        station = request.args.get('station')

        return send_file(create_windrose(start, end, station), mimetype='image/png')

    @app.route('/wind-mean')
    def wind_mean():
        start = datetime.datetime.strptime(request.args.get('start'), '%Y-%m-%dT%H-%M-%S')
        end = datetime.datetime.strptime(request.args.get('end'), '%Y-%m-%dT%H-%M-%S')
        station = request.args.get('station')

        return jsonify(get_average_wind_speed_and_direction(start, end, station))

    @app.post('/campaign/delete/<int:campaign_id>')
    def campaign_delete(campaign_id: int):
        db.session.execute((db.delete(Campaign).where(Campaign.id == campaign_id)))
        db.session.commit()
        _notify_live_update(bump_campaigns=True)

        return redirect('/campaign')

    @app.post('/enable-measurements/<int:enable>')
    def enable_measurements(enable: int):
        with live_cache_cond:
            app.config["ACCEPT_MEASUREMENT_DATA"] = (enable != 0)
            live_cache_version[0] += 1
            state_versions["campaigns"] += 1
            live_cache_cond.notify_all()
        return redirect('/campaign')

    @app.route('/stats')
    def stats():
        def get_gas_stats_by_datetime(gas_type: str, start: datetime, end: datetime):
            ch4_measurements: List[GasMeasurement] = db.session.execute(
                db.select(GasMeasurement)
                .where(GasMeasurement.datetime >= start)
                .where(GasMeasurement.datetime <= end)
                .where(GasMeasurement.type == gas_type)
            ).scalars().all()

            concentrations = [measurement.concentration for measurement in ch4_measurements]

            return f"""
            start: {start} <br>
            end: {end} <br>
            {gas_type} min: {min(concentrations):.3f} ppm <br>
            {gas_type} max: {max(concentrations):.3f} ppm <br>
            {gas_type} mean: {sum(concentrations)/len(concentrations):.3f} ppm <br>
            <hr>
            """

        output = ""
        output += get_gas_stats_by_datetime(
            "CH4",
            datetime.datetime.strptime(request.args.get('start'), '%Y-%m-%dT%H:%M:%S'),
            datetime.datetime.strptime(request.args.get('end'), '%Y-%m-%dT%H:%M:%S'))
        return output

    @app.route("/baselines")
    def baselines():
        return send_file(plot_baselines("CH4"), mimetype='image/png')

    @app.route('/')
    def index():
        return redirect('/campaign')

    with app.app_context():
        if db.engine.dialect.name == "sqlite":
            @event.listens_for(db.engine, "connect")
            def _set_sqlite_pragma(dbapi_connection, connection_record):
                cursor = dbapi_connection.cursor()
                cursor.execute("PRAGMA busy_timeout=5000;")
                cursor.execute("PRAGMA synchronous=NORMAL;")
                cursor.execute("PRAGMA cache_size=-16000;")
                cursor.execute("PRAGMA temp_store=MEMORY;")
                cursor.close()
            db.session.execute(db.text("PRAGMA journal_mode=WAL;"))
        db.create_all()
        # Safe schema migration for existing SQLite DBs (Static Campaign Mode columns)
        existing_camp_cols = {
            row[1] for row in db.session.execute(db.text("PRAGMA table_info(campaign)")).fetchall()
        }
        for col_name, col_ddl in (
            ("mode", "TEXT DEFAULT 'mobile'"),
            ("location_label", "TEXT"),
            ("fixed_lat", "REAL"),
            ("fixed_lon", "REAL"),
            ("paused_intervals", "TEXT"),
        ):
            if col_name not in existing_camp_cols:
                db.session.execute(db.text(f"ALTER TABLE campaign ADD COLUMN {col_name} {col_ddl}"))
        for tbl in ('gas_measurement', 'location_measurement', 'wind_measurement', 'log'):
            db.session.execute(db.text(f"CREATE INDEX IF NOT EXISTS ix_{tbl}_datetime ON {tbl} (datetime)"))
        db.session.execute(db.text("CREATE INDEX IF NOT EXISTS ix_gas_measurement_type_datetime ON gas_measurement (type, datetime)"))
        db.session.execute(db.text("CREATE INDEX IF NOT EXISTS ix_log_sensor_datetime ON log (sensor, datetime)"))
        db.session.commit()
        for key, model_cls in measurement_type_look_up.items():
            startup_max_ids[key] = db.session.execute(
                db.select(db.func.max(model_cls.id))
            ).scalar() or 0

        # Recover any orphaned campaigns left open across an unexpected shutdown/reboot
        graceful_marker = os.path.join(app.instance_path, ".graceful_restart")
        skip_orphan_recovery = False
        if os.path.exists(graceful_marker):
            try:
                with open(graceful_marker, "r", encoding="utf-8") as f:
                    raw_ts = f.read().strip()
                marker_ts = float(raw_ts) if raw_ts else os.path.getmtime(graceful_marker)
                if abs(time.time() - marker_ts) < 120.0:
                    skip_orphan_recovery = True
            except (OSError, ValueError):
                pass
            try:
                os.remove(graceful_marker)
            except OSError:
                pass

        recovered = []
        if not skip_orphan_recovery:
            dangling = db.session.execute(
                db.select(Campaign).where(Campaign.end.is_(None))
            ).scalars().all()
            if dangling:
                boot_now = datetime.datetime.now().replace(microsecond=0)
                for oc in dangling:
                    latest_candidates = []
                    for model_cls in (GasMeasurement, LocationMeasurement, WindMeasurement):
                        mx = db.session.execute(
                            db.select(db.func.max(model_cls.datetime))
                            .where(model_cls.datetime >= oc.start)
                        ).scalar()
                        if mx is not None:
                            latest_candidates.append(mx)
                    closed_at = (max(latest_candidates) if latest_candidates else oc.start).replace(microsecond=0)
                    oc.close_open_pause(closed_at)
                    oc.end = closed_at
                    cname = oc.name or f"Campaign #{oc.id}"
                    db.session.add(Log(
                        datetime=boot_now,
                        sensor="Server",
                        description=f"Recovered orphaned campaign #{oc.id} ({cname}) -> closed at {closed_at.isoformat()}",
                    ))
                    recovered.append({
                        "id": oc.id,
                        "name": cname,
                        "closed_at": closed_at.strftime('%Y.%m.%d %H:%M:%S'),
                    })
                db.session.commit()
        app.config["RECOVERED_CAMPAIGNS"] = recovered

    return app


if __name__ == "__main__":
    app = create_app()
    app.run(
        host="0.0.0.0",
        debug=os.environ.get("FLASK_DEBUG") == "1")
