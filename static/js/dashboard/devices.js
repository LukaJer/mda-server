// --- Devices subtab & Service Control ---
const KNOWN_DEVICE_SPECIES = {
    AC32e: ['NO', 'NO2', 'NOx'],
    O342e: ['O3'],
    CO12e: ['CO'],
    Grimm11D: ['PM10', 'PM4', 'PM2.5', 'PM1'],
    Picarro: ['CH4', 'CO2', 'H2O'],
};
let detectedSerialPorts = [];
let devicesDirty = false;

function renderDevicesEditor(cfg) {
    const listEl = document.getElementById('devices-editor-list');
    if (!listEl || !cfg || typeof cfg !== 'object') return;
    const html = Object.entries(cfg).map(([key, dev]) => {
        const isModbus = typeof dev.host === 'string';
        const isSerial = !isModbus && typeof dev.port === 'string';
        const speciesOptions = KNOWN_DEVICE_SPECIES[key] || (Array.isArray(dev.species) ? dev.species : []);
        const currentSpecies = Array.isArray(dev.species) ? dev.species : [];

        let connFields = '';
        if (isModbus) {
            connFields = `
                <div>
                    <label>Host / IP</label>
                    <input type="text" class="dev-host" data-dev="${escapeHtml(key)}" value="${escapeHtml(dev.host || '')}">
                </div>
                <div>
                    <label>TCP Port</label>
                    <input type="number" class="dev-tcp-port" data-dev="${escapeHtml(key)}" min="1" max="65535" value="${escapeHtml(String(dev.port ?? 502))}">
                </div>`;
        } else if (isSerial) {
            const curPort = dev.port || '';
            const portOpts = ['<option value="">-- Select detected port --</option>']
                .concat(detectedSerialPorts.map(p => `<option value="${escapeHtml(p)}" ${p === curPort ? 'selected' : ''}>${escapeHtml(p)}</option>`));
            connFields = `
                <div style="grid-column:span 2;">
                    <label>Serial Port</label>
                    <div style="display:flex;flex-direction:column;gap:6px;">
                        <select class="settings-select dev-serial-select" data-dev="${escapeHtml(key)}">${portOpts.join('')}</select>
                        <input type="text" class="dev-serial-port" data-dev="${escapeHtml(key)}" value="${escapeHtml(curPort)}" placeholder="/dev/serial/by-id/...">
                    </div>
                </div>`;
        }

        let speciesHtml = '';
        if (speciesOptions.length > 0) {
            const chips = speciesOptions.map(sp => {
                const checked = currentSpecies.includes(sp) ? 'checked' : '';
                return `<label class="species-chip"><input type="checkbox" class="dev-species-cb" data-dev="${escapeHtml(key)}" value="${escapeHtml(sp)}" ${checked}>${escapeHtml(sp)}</label>`;
            }).join('');
            speciesHtml = `
                <div>
                    <label style="display:block;margin-bottom:4px;">Enabled Species</label>
                    <div class="species-chip-list">${chips}</div>
                </div>`;
        }

        let grimmExtrasHtml = '';
        if (key === 'Grimm11D') {
            const autoRestart = Boolean(dev.auto_restart_enabled);
            const autoTimeout = dev.auto_restart_timeout ?? 60;
            grimmExtrasHtml = `
                <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);display:flex;flex-direction:column;gap:10px;">
                    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:12px;">
                        <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:13px;">
                            <input type="checkbox" class="dev-grimm-auto-restart" data-dev="${escapeHtml(key)}" ${autoRestart ? 'checked' : ''}>
                            <span>Auto-send <code>R\\r</code> if no mass data arrives</span>
                        </label>
                        <div style="display:inline-flex;align-items:center;gap:6px;">
                            <label style="font-size:12px;color:var(--muted);">Timeout (s)</label>
                            <input type="number" class="dev-grimm-auto-timeout" data-dev="${escapeHtml(key)}" min="15" max="3600" step="1" value="${escapeHtml(String(autoTimeout))}" style="width:84px;">
                        </div>
                    </div>
                    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                        <span style="font-size:12px;color:var(--muted);margin-right:4px;">Serial Commands:</span>
                        <button type="button" class="btn btn-ghost btn-sm grimm-cmd-btn" data-cmd="R" title="Send R\\r (Run / Restart measurement)">&#9654; Run / Restart (R)</button>
                        <button type="button" class="btn btn-ghost btn-sm grimm-cmd-btn" data-cmd="S" title="Send S\\r (Stop measurement)">&#9209; Stop (S)</button>
                        <button type="button" class="btn btn-ghost btn-sm grimm-cmd-btn" data-cmd="M" title="Send M\\r — switch output to PM10/PM4/PM2.5/PM1 mass concentration (µg/m³) instead of particle counts">&#9878; Mass Mode (M)</button>
                        <span class="subtitle" id="grimm-cmd-status"></span>
                    </div>
                    <div class="subtitle" style="font-size:11px;"><strong>Mass Mode (M)</strong> switches serial output to PM10/PM4/PM2.5/PM1 mass concentrations (µg/m³) instead of raw particle counts (required for EnvBike).</div>
                </div>`;
        }

        let enveaExtrasHtml = '';
        if (key === 'AC32e' || key === 'O342e' || key === 'CO12e') {
            const refZeroBtn = key !== 'O342e'
                ? `<button type="button" class="btn btn-ghost btn-sm envea-cmd-btn" data-dev="${escapeHtml(key)}" data-cmd="ref_zero" title="Run internal reference zero to check baseline drift (~1–2 min)">&#9678; Ref Zero</button>`
                : '';
            enveaExtrasHtml = `
                <div style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                    <span style="font-size:12px;color:var(--muted);margin-right:4px;">Controls:</span>
                    <button type="button" class="btn btn-ghost btn-sm envea-cmd-btn" data-dev="${escapeHtml(key)}" data-cmd="measure" title="Resume normal ambient air sampling">&#9654; Measure</button>
                    <button type="button" class="btn btn-ghost btn-sm envea-cmd-btn" data-dev="${escapeHtml(key)}" data-cmd="standby" title="Pause sampling while keeping analyzer warm">&#9208; Stand-by</button>
                    ${refZeroBtn}
                    <button type="button" class="btn btn-ghost btn-sm envea-cmd-btn" data-dev="${escapeHtml(key)}" data-cmd="zero" title="Switch to zero-gas check mode (requires zero air/scrubber)">&#9675; Zero</button>
                    <button type="button" class="btn btn-danger btn-sm envea-cmd-btn" data-dev="${escapeHtml(key)}" data-cmd="reset" title="Soft-reboot analyzer firmware (triggers fresh warm-up)">&#8635; Reset</button>
                    <span class="subtitle" id="envea-cmd-status-${escapeHtml(key)}"></span>
                </div>`;
        }

        return `
            <div class="device-cfg-card" data-dev-card="${escapeHtml(key)}">
                <div class="device-cfg-head">
                    <div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;">
                        <strong>${escapeHtml(dev.name || key)}</strong>
                        <span class="subtitle">${escapeHtml(dev.subtitle || key)}</span>
                        <span class="badge" id="dev-live-mode-${escapeHtml(key)}" style="display:none;"></span>
                    </div>
                    <label class="toggle-switch" title="Enable ${escapeHtml(key)}">
                        <input type="checkbox" class="dev-enabled" data-dev="${escapeHtml(key)}" ${dev.enabled ? 'checked' : ''}>
                        <span class="toggle-slider"></span>
                    </label>
                </div>
                <div class="device-cfg-grid">
                    ${connFields}
                    <div>
                        <label>Interval (s)</label>
                        <input type="number" class="dev-interval" data-dev="${escapeHtml(key)}" min="0.2" max="300" step="0.1" value="${escapeHtml(String(dev.interval ?? 1.0))}">
                    </div>
                    <div>
                        <label>Stale After (s)</label>
                        <input type="number" class="dev-stale" data-dev="${escapeHtml(key)}" min="1" max="3600" step="1" value="${escapeHtml(String(dev.stale_after ?? 15))}">
                    </div>
                    <div>
                        <label>Offline After (s)</label>
                        <input type="number" class="dev-offline" data-dev="${escapeHtml(key)}" min="1" max="7200" step="1" value="${escapeHtml(String(dev.offline_after ?? 120))}">
                    </div>
                </div>
                ${speciesHtml}
                ${grimmExtrasHtml}
                ${enveaExtrasHtml}
            </div>`;
    }).join('');
    listEl.innerHTML = html;
    Object.keys(latestSensorMode).forEach(updateDeviceModeBadge);

    listEl.querySelectorAll('.dev-serial-select').forEach(sel => {
        sel.addEventListener('change', () => {
            const dev = sel.dataset.dev;
            const inp = listEl.querySelector(`.dev-serial-port[data-dev="${dev}"]`);
            if (inp && sel.value) {
                inp.value = sel.value;
                devicesDirty = true;
            }
        });
    });
    listEl.querySelectorAll('input, select').forEach(el => {
        el.addEventListener('input', () => { devicesDirty = true; });
        el.addEventListener('change', () => { devicesDirty = true; });
    });
    listEl.querySelectorAll('.envea-cmd-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const dev = btn.dataset.dev;
            const cmd = btn.dataset.cmd;
            if (!dev || !cmd) return;
            if (cmd === 'reset' && !confirm(`Reset ${dev} analyzer? This will reboot the instrument.`)) {
                return;
            }
            const statusEl = document.getElementById(`envea-cmd-status-${dev}`);
            if (statusEl) statusEl.textContent = `Sending ${cmd}...`;
            try {
                const resp = await fetch(`/api/devices/envea/${encodeURIComponent(dev)}/command`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ command: cmd }),
                });
                if (resp.status === 401) {
                    adminUnlocked = false;
                    syncAdminLockUI();
                    return;
                }
                const data = await resp.json().catch(() => ({}));
                if (resp.ok) {
                    const msg = data.message || `Queued ${cmd}`;
                    if (statusEl) {
                        statusEl.textContent = msg;
                        setTimeout(() => { if (statusEl.textContent === msg) statusEl.textContent = ''; }, 5000);
                    }
                } else {
                    if (statusEl) statusEl.textContent = data.error || `Error (${resp.status})`;
                }
            } catch (e) {
                if (statusEl) statusEl.textContent = 'Request failed';
            }
        });
    });

    listEl.querySelectorAll('.grimm-cmd-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const cmd = btn.dataset.cmd;
            const statusEl = document.getElementById('grimm-cmd-status');
            if (!cmd) return;
            if (statusEl) statusEl.textContent = `Sending ${cmd}...`;
            try {
                const resp = await fetch('/api/devices/grimm/command', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ command: cmd }),
                });
                if (resp.status === 401) {
                    adminUnlocked = false;
                    syncAdminLockUI();
                    return;
                }
                const data = await resp.json();
                if (!resp.ok) {
                    if (statusEl) statusEl.textContent = data.error || `Command failed (HTTP ${resp.status})`;
                    return;
                }
                if (statusEl) {
                    statusEl.textContent = data.message || `Queued '${cmd}'`;
                    setTimeout(() => { if (statusEl.textContent === (data.message || `Queued '${cmd}'`)) statusEl.textContent = ''; }, 5000);
                }
            } catch (_) {
                if (statusEl) statusEl.textContent = 'Command request failed';
            }
        });
    });
}

function updateSerialPortDropdowns() {
    const listEl = document.getElementById('devices-editor-list');
    if (!listEl) return;
    listEl.querySelectorAll('.dev-serial-select').forEach(sel => {
        const dev = sel.dataset.dev;
        const inp = listEl.querySelector(`.dev-serial-port[data-dev="${dev}"]`);
        const curPort = inp ? inp.value.trim() : sel.value;
        const portOpts = ['<option value="">-- Select detected port --</option>']
            .concat(detectedSerialPorts.map(p => `<option value="${escapeHtml(p)}" ${p === curPort ? 'selected' : ''}>${escapeHtml(p)}</option>`));
        sel.innerHTML = portOpts.join('');
    });
}

async function loadDevicesUI({ portsOnly = false } = {}) {
    if (!adminUnlocked) return;
    try {
        const pResp = await fetch('/api/serial-ports');
        if (pResp.status === 401) {
            adminUnlocked = false;
            syncAdminLockUI();
            return;
        }
        if (pResp.ok) {
            const pData = await pResp.json();
            detectedSerialPorts = pData.ports || [];
        }
        if (portsOnly || devicesDirty) {
            updateSerialPortDropdowns();
            return;
        }
        const dResp = await fetch('/api/devices');
        if (dResp.ok) {
            const dData = await dResp.json();
            devicesDirty = false;
            renderDevicesEditor(dData);
        }
    } catch (e) {}
}

function collectDevicesPayload() {
    const listEl = document.getElementById('devices-editor-list');
    const out = {};
    if (!listEl) return out;
    listEl.querySelectorAll('[data-dev-card]').forEach(card => {
        const key = card.dataset.devCard;
        if (!key) return;
        const patch = {
            enabled: Boolean(card.querySelector('.dev-enabled')?.checked),
            interval: parseFloat(card.querySelector('.dev-interval')?.value || '1'),
            stale_after: parseInt(card.querySelector('.dev-stale')?.value || '15', 10),
            offline_after: parseInt(card.querySelector('.dev-offline')?.value || '120', 10),
        };
        const hostInp = card.querySelector('.dev-host');
        const tcpPortInp = card.querySelector('.dev-tcp-port');
        const serialPortInp = card.querySelector('.dev-serial-port');
        if (hostInp) patch.host = hostInp.value.trim();
        if (tcpPortInp) patch.port = parseInt(tcpPortInp.value || '502', 10);
        if (serialPortInp) patch.port = serialPortInp.value.trim();
        const spCbs = card.querySelectorAll('.dev-species-cb');
        if (spCbs.length > 0) {
            patch.species = Array.from(spCbs).filter(cb => cb.checked).map(cb => cb.value);
        }
        const grimmAutoCb = card.querySelector('.dev-grimm-auto-restart');
        const grimmAutoTimeout = card.querySelector('.dev-grimm-auto-timeout');
        if (grimmAutoCb) patch.auto_restart_enabled = Boolean(grimmAutoCb.checked);
        if (grimmAutoTimeout) patch.auto_restart_timeout = parseInt(grimmAutoTimeout.value || '60', 10);
        out[key] = patch;
    });
    return { devices: out };
}

async function saveDevicesConfig(restartPublishersAfter = false) {
    const statusEl = document.getElementById('devices-save-status');
    if (statusEl) statusEl.textContent = 'Saving...';
    try {
        const resp = await fetch('/api/devices', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(collectDevicesPayload()),
        });
        if (resp.status === 401) {
            adminUnlocked = false;
            syncAdminLockUI();
            return;
        }
        const data = await resp.json();
        if (!resp.ok) {
            if (statusEl) statusEl.textContent = data.error || `Save failed (HTTP ${resp.status})`;
            return;
        }
        devicesDirty = false;
        if (data.devices) {
            rebuildDevicesDerivedState(data.devices);
            buildTelemetryCards();
            if (typeof initTimeseriesControls === 'function' && !tsCampaignId) initTimeseriesControls();
            renderDevicesEditor(data.devices);
        }
        if (restartPublishersAfter) {
            if (statusEl) statusEl.textContent = 'Saved! Restarting publishers...';
            await restartService('publishers', statusEl);
        } else {
            if (statusEl) {
                statusEl.textContent = 'Saved!';
                setTimeout(() => { if (statusEl.textContent === 'Saved!') statusEl.textContent = ''; }, 3000);
            }
        }
    } catch (err) {
        if (statusEl) statusEl.textContent = 'Failed to save devices';
    }
}

async function restartService(service, targetStatusEl = null) {
    const statusEl = targetStatusEl || document.getElementById('service-control-status');
    if (statusEl) statusEl.textContent = `Restarting ${service}...`;
    try {
        const resp = await fetch('/api/service/restart', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ service }),
        });
        if (resp.status === 401) {
            adminUnlocked = false;
            syncAdminLockUI();
            return;
        }
        const data = await resp.json();
        if (!resp.ok) {
            if (statusEl) statusEl.textContent = data.error || `Restart failed (HTTP ${resp.status})`;
            return;
        }
        if (statusEl) {
            statusEl.textContent = data.message || `Restarted ${service}`;
            setTimeout(() => { statusEl.textContent = ''; }, 5000);
        }
    } catch (err) {
        if (statusEl) statusEl.textContent = `Restart request failed`;
    }
}

document.getElementById('devices-config-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    saveDevicesConfig(false);
});
document.getElementById('save-restart-pub-btn')?.addEventListener('click', () => saveDevicesConfig(true));
document.getElementById('refresh-serial-ports-btn')?.addEventListener('click', () => loadDevicesUI({ portsOnly: true }));
document.getElementById('restart-pub-btn')?.addEventListener('click', () => restartService('publishers'));
document.getElementById('restart-server-btn')?.addEventListener('click', () => {
    if (confirm('Restart the web server? The page will briefly disconnect.')) {
        restartService('server');
    }
});

async function runNetworkScan() {
    const btn = document.getElementById('network-scan-btn');
    const statusEl = document.getElementById('network-scan-status');
    const resultsEl = document.getElementById('network-scan-results');
    if (btn) {
        btn.disabled = true;
        btn.textContent = 'Scanning...';
    }
    if (statusEl) statusEl.textContent = 'Running network scan...';
    if (resultsEl) resultsEl.innerHTML = '';
    try {
        const resp = await fetch('/api/network-scan');
        if (resp.status === 401) {
            adminUnlocked = false;
            syncAdminLockUI();
            return;
        }
        const data = await resp.json();
        if (!resp.ok) {
            if (statusEl) statusEl.textContent = data.error || `Scan failed (HTTP ${resp.status})`;
            return;
        }
        const hosts = data.hosts || [];
        if (statusEl) statusEl.textContent = `Found ${hosts.length} host${hosts.length === 1 ? '' : 's'} via arp-scan --localnet.`;

        if (!resultsEl) return;
        if (hosts.length === 0) {
            resultsEl.innerHTML = '<div class="subtitle">No hosts discovered.</div>';
            return;
        }

        // Map configured device IPs to device names for quick identification
        const ipToDevices = {};
        if (typeof DEVICES_CONFIG === 'object' && DEVICES_CONFIG) {
            Object.entries(DEVICES_CONFIG).forEach(([name, cfg]) => {
                if (cfg && cfg.host) {
                    const ip = String(cfg.host).trim();
                    if (!ipToDevices[ip]) ipToDevices[ip] = [];
                    ipToDevices[ip].push(name);
                }
            });
        }

        const rowsHtml = hosts.map(h => {
            const matched = ipToDevices[h.ip] || [];
            const badgeHtml = matched.map(n => `<span class="badge" style="margin-left:6px;background:rgba(59,130,246,0.16);color:#1d4ed8;">${escapeHtml(n)}</span>`).join('');
            return `
                <tr>
                    <td style="font-family:monospace;">${escapeHtml(h.ip)}${badgeHtml}</td>
                    <td style="font-family:monospace;color:var(--muted);">${escapeHtml(h.mac || '—')}</td>
                    <td>${escapeHtml(h.vendor || '—')}</td>
                    <td style="text-align:right;">
                        <button type="button" class="btn btn-ghost btn-sm net-copy-ip-btn" data-ip="${escapeHtml(h.ip)}">Copy IP</button>
                    </td>
                </tr>
            `;
        }).join('');

        resultsEl.innerHTML = `
            <div class="table-wrap">
                <table>
                    <thead>
                        <tr>
                            <th>IP Address</th>
                            <th>MAC Address</th>
                            <th>Vendor / Info</th>
                            <th style="text-align:right;">Action</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
            </div>
        `;

        resultsEl.querySelectorAll('.net-copy-ip-btn').forEach(copyBtn => {
            copyBtn.addEventListener('click', async () => {
                const ip = copyBtn.dataset.ip || '';
                try {
                    await navigator.clipboard.writeText(ip);
                    copyBtn.textContent = 'Copied!';
                    setTimeout(() => { copyBtn.textContent = 'Copy IP'; }, 1500);
                } catch (_) {
                    copyBtn.textContent = ip;
                }
            });
        });
    } catch (err) {
        if (statusEl) statusEl.textContent = 'Network scan request failed.';
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = 'Scan Network';
        }
    }
}
document.getElementById('network-scan-btn')?.addEventListener('click', runNetworkScan);

