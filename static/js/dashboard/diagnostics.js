// Tabs & Diagnostics polling
let activeTab = 'dashboard';
let activeSubtab = 'alerts-map';
function isDiagnosticsVisible() {
    return activeTab === 'settings' && activeSubtab === 'diagnostics';
}
let diagTimer = null;
let lastDiagSensorsKey = null;

function classifyLogMsg(desc) {
    const lower = (desc || '').toLowerCase();
    if (lower.includes('error') || lower.includes('fail') || lower.includes('timeout') || lower.includes('exception')) {
        return 'log-msg-err';
    }
    if (lower.includes('warm') || lower.includes('waiting') || lower.includes('disconnected') || lower.includes('unconnected')) {
        return 'log-msg-warn';
    }
    if (desc === 'OK') return 'log-msg-ok';
    return '';
}

function formatLogTime(isoStr) {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return isoStr;
    return d.toLocaleTimeString([], {
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hour12: false
    });
}

let adminUnlocked = window.ENVBIKE_BOOT.adminUnlocked;

function syncAdminLockUI() {
    const dg = document.getElementById('diag-pin-gate');
    const dp = document.getElementById('diag-protected');
    const sg = document.getElementById('settings-pin-gate');
    const sp = document.getElementById('settings-protected');
    if (dg) dg.style.display = adminUnlocked ? 'none' : 'block';
    if (dp) dp.style.display = adminUnlocked ? 'block' : 'none';
    if (sg) sg.style.display = adminUnlocked ? 'none' : 'block';
    if (sp) sp.style.display = adminUnlocked ? 'block' : 'none';
    document.querySelectorAll('.pin-unlock-err').forEach(el => { el.textContent = ''; });
    document.querySelectorAll('.pin-unlock-input').forEach(el => { el.value = ''; });
    ['set-current-pin', 'set-new-pin', 'set-confirm-pin'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
    });
    ['settings-save-status', 'alerts-save-status', 'pin-save-status'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.textContent = '';
    });
    if (!adminUnlocked) {
        mapSettingsDirty = false;
        alertSettingsDirty = false;
    }
}
syncAdminLockUI();

document.querySelectorAll('.pin-unlock-form').forEach(form => {
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const inp = form.querySelector('.pin-unlock-input');
        const errEl = form.querySelector('.pin-unlock-err');
        if (errEl) errEl.textContent = '';
        const pin = (inp?.value || '').trim();
        try {
            const resp = await fetch('/api/auth/unlock', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pin }),
            });
            let data = {};
            try { data = await resp.json(); } catch (_) {}
            if (!resp.ok || !data.unlocked) {
                if (errEl) errEl.textContent = data.error || 'Incorrect PIN';
                if (inp) { inp.value = ''; inp.focus(); }
                return;
            }
            adminUnlocked = true;
            syncAdminLockUI();
            if (activeTab === 'settings') {
                if (activeSubtab === 'diagnostics') {
                    clearTimeout(diagTimer);
                    pollDiagnostics();
                } else if (activeSubtab === 'devices') {
                    loadDevicesUI();
                } else {
                    loadSettingsUI();
                }
            }
        } catch (err) {
            if (errEl) errEl.textContent = 'Request failed';
        }
    });
});

document.getElementById('admin-lock-btn')?.addEventListener('click', async () => {
    try { await fetch('/api/auth/lock', { method: 'POST' }); } catch (e) {}
    adminUnlocked = false;
    clearTimeout(diagTimer);
    syncAdminLockUI();
});

document.getElementById('pin-settings-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById('pin-save-status');
    const curPin = (document.getElementById('set-current-pin')?.value || '').trim();
    const p1 = (document.getElementById('set-new-pin')?.value || '').trim();
    const p2 = (document.getElementById('set-confirm-pin')?.value || '').trim();
    if (!/^\d{4}$/.test(curPin)) {
        statusEl.textContent = 'Current PIN must be 4 digits';
        document.getElementById('set-current-pin')?.focus();
        return;
    }
    if (!/^\d{4}$/.test(p1)) {
        statusEl.textContent = 'New PIN must be 4 digits';
        document.getElementById('set-new-pin')?.focus();
        return;
    }
    if (p1 !== p2) {
        statusEl.textContent = 'PINs do not match';
        document.getElementById('set-confirm-pin')?.focus();
        return;
    }
    statusEl.textContent = 'Saving...';
    try {
        const resp = await fetch('/api/auth/pin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ current_pin: curPin, pin: p1 }),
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
            statusEl.textContent = res.error || `Failed to update PIN (HTTP ${resp.status})`;
            return;
        }
        document.getElementById('set-current-pin').value = '';
        document.getElementById('set-new-pin').value = '';
        document.getElementById('set-confirm-pin').value = '';
        statusEl.textContent = 'PIN updated!';
        setTimeout(() => { if (statusEl.textContent === 'PIN updated!') statusEl.textContent = ''; }, 3000);
    } catch (err) {
        statusEl.textContent = 'Failed to update PIN';
    }
});

let diagClearedAfterId = 0;
let latestDiagLogId = 0;

async function pollDiagnostics() {
    if (!adminUnlocked || document.hidden || !isDiagnosticsVisible()) return;
    const sensor = document.getElementById('diag-sensor').value;
    const errorsOnly = document.getElementById('diag-errors-only').checked ? '1' : '0';
    const params = new URLSearchParams({ limit: '150', errors_only: errorsOnly });
    if (sensor) params.set('sensor', sensor);

    try {
        const resp = await fetch(`/api/logs?${params.toString()}`);
        if (resp.status === 401) {
            adminUnlocked = false;
            clearTimeout(diagTimer);
            syncAdminLockUI();
            return;
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        if (!adminUnlocked || !isDiagnosticsVisible()) return;

        const sensors = data.sensors || [];
        const sensorsKey = JSON.stringify(sensors);
        if (sensorsKey !== lastDiagSensorsKey) {
            lastDiagSensorsKey = sensorsKey;
            const sel = document.getElementById('diag-sensor');
            const current = sel.value;
            const opts = ['<option value="">All sources</option>']
                .concat(sensors.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`));
            sel.innerHTML = opts.join('');
            if ([...sel.options].some(o => o.value === current)) sel.value = current;
        }

        const metaEl = document.getElementById('diag-meta');
        if (metaEl) {
            const st = data.storage || {};
            const parts = [];
            if (st.free_gb !== null && st.free_gb !== undefined) {
                parts.push(`Disk: ${st.free_gb} GB free (${st.free_pct}%)`);
            }
            const dbMb = (st.db_size_mb !== null && st.db_size_mb !== undefined) ? st.db_size_mb : data.db_size_mb;
            if (dbMb !== null && dbMb !== undefined) {
                parts.push(`DB: ${dbMb} MB`);
            }
            metaEl.textContent = parts.join(' \u00b7 ');
            metaEl.style.color = st.low_disk ? 'var(--red)' : '';
            metaEl.style.fontWeight = st.low_disk ? '700' : '';
        }

        const term = document.getElementById('diag-terminal');
        const atBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 40;
        const rawLogs = data.logs || [];
        for (const lg of rawLogs) {
            if ((lg.id || 0) > latestDiagLogId) latestDiagLogId = lg.id;
        }
        const ordered = [...rawLogs].reverse().filter(lg => (lg.id || 0) > diagClearedAfterId);
        if (!ordered.length) {
            term.textContent = diagClearedAfterId > 0
                ? '(cleared \u2014 waiting for new logs)'
                : '(no matching log entries)';
        } else {
            term.innerHTML = ordered.map(lg => {
                const ts = escapeHtml(formatLogTime(lg.datetime));
                const src = escapeHtml(lg.sensor.padEnd(10, ' '));
                const msg = escapeHtml(lg.description);
                const cls = classifyLogMsg(lg.description);
                return `<div class="diag-line"><span class="diag-ts">${ts}</span> <span class="diag-src">[${src}]</span> <span class="${cls}">${msg}</span></div>`;
            }).join('');
            if (atBottom) term.scrollTop = term.scrollHeight;
        }
    } catch (err) {
        document.getElementById('diag-terminal').textContent = '[error] failed to fetch /api/logs';
    } finally {
        clearTimeout(diagTimer);
        if (adminUnlocked && !document.hidden && isDiagnosticsVisible()) {
            diagTimer = setTimeout(pollDiagnostics, 3000);
        }
    }
}

document.getElementById('diag-clear')?.addEventListener('click', () => {
    diagClearedAfterId = latestDiagLogId;
    const term = document.getElementById('diag-terminal');
    if (term) term.textContent = '(cleared \u2014 waiting for new logs)';
});

document.getElementById('prune-logs-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const statusEl = document.getElementById('prune-logs-status');
    const daysVal = parseInt(document.getElementById('prune-logs-days')?.value || '7', 10);
    if (!Number.isFinite(daysVal) || daysVal < 1 || daysVal > 365) {
        if (statusEl) statusEl.textContent = 'Enter 1–365 days';
        return;
    }
    if (statusEl) statusEl.textContent = 'Pruning...';
    try {
        const resp = await fetch('/api/logs/prune', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ days: daysVal }),
        });
        if (resp.status === 401) {
            adminUnlocked = false;
            clearTimeout(diagTimer);
            syncAdminLockUI();
            return;
        }
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        if (statusEl) {
            statusEl.textContent = `Deleted ${data.deleted} log${data.deleted === 1 ? '' : 's'}`;
            setTimeout(() => { statusEl.textContent = ''; }, 4000);
        }
        pollDiagnostics();
    } catch (err) {
        if (statusEl) statusEl.textContent = err.message || 'Prune failed';
    }
});

document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${activeTab}`));
        clearTimeout(diagTimer);
        if (activeTab === 'plot') {
            if (!tsSuppressTabLoad) loadTimeseries();
            requestAnimationFrame(() => {
                drawTimeseries();
                if (typeof viewerMap !== 'undefined' && viewerMap) viewerMap.invalidateSize();
            });
        } else if (activeTab === 'settings') {
            if (adminUnlocked) {
                if (activeSubtab === 'diagnostics') pollDiagnostics();
                else if (activeSubtab === 'devices') loadDevicesUI();
                else loadSettingsUI();
            } else {
                document.querySelector('#settings-pin-gate .pin-unlock-input')?.focus();
            }
        }
    });
});

document.querySelectorAll('.subtab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        activeSubtab = btn.dataset.subtab;
        document.querySelectorAll('.subtab-btn').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.subtab-panel').forEach(p => p.classList.toggle('active', p.id === `subtab-${activeSubtab}`));
        clearTimeout(diagTimer);
        if (!adminUnlocked) return;
        if (activeSubtab === 'diagnostics') {
            pollDiagnostics();
        } else if (activeSubtab === 'devices') {
            loadDevicesUI();
        } else if (activeSubtab === 'alerts-map') {
            loadSettingsUI();
        }
    });
});


// Interactive shell terminal
const shellHistory = [];
let shellHistIdx = -1;
const shellOut = document.getElementById('shell-output');
const shellInput = document.getElementById('shell-input');
const shellCwd = document.getElementById('shell-cwd');

function appendShell(html) {
    if (shellOut.textContent === 'Ready. Type a command below.') {
        shellOut.innerHTML = '';
    }
    shellOut.insertAdjacentHTML('beforeend', html);
    shellOut.scrollTop = shellOut.scrollHeight;
}

document.getElementById('shell-clear')?.addEventListener('click', () => {
    shellOut.textContent = '';
});

shellInput?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && shellHistory.length) {
        e.preventDefault();
        shellHistIdx = shellHistIdx <= 0 ? shellHistory.length - 1 : shellHistIdx - 1;
        shellInput.value = shellHistory[shellHistIdx];
    } else if (e.key === 'ArrowDown' && shellHistory.length) {
        e.preventDefault();
        if (shellHistIdx >= shellHistory.length - 1) {
            shellHistIdx = shellHistory.length;
            shellInput.value = '';
        } else {
            shellHistIdx += 1;
            shellInput.value = shellHistory[shellHistIdx];
        }
    }
});

document.getElementById('shell-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const cmd = shellInput.value.trim();
    if (!cmd) return;
    shellHistory.push(cmd);
    shellHistIdx = shellHistory.length;
    shellInput.value = '';
    appendShell(`<div class="diag-line"><span class="diag-src">${escapeHtml(shellCwd.textContent)}</span> ${escapeHtml(cmd)}</div>`);
    try {
        const resp = await fetch('/api/terminal', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ command: cmd }),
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
            appendShell(`<div class="diag-line log-msg-err">${escapeHtml(res.error || `HTTP ${resp.status}`)}</div>`);
            return;
        }
        if (res.cwd) {
            const shortCwd = res.cwd.split('/').slice(-2).join('/') || '/';
            shellCwd.textContent = `${shortCwd}$`;
        }
        if (res.stdout) appendShell(`<div class="diag-line">${escapeHtml(res.stdout)}</div>`);
        if (res.stderr) appendShell(`<div class="diag-line log-msg-err">${escapeHtml(res.stderr)}</div>`);
        if (res.exit_code !== 0) {
            appendShell(`<div class="diag-line log-msg-warn">[exit ${res.exit_code}]</div>`);
        }
    } catch (err) {
        appendShell(`<div class="diag-line log-msg-err">[request failed]</div>`);
    }
});

let activeCampLogId = null;

function buildCampaignLogParams() {
    const params = new URLSearchParams();
    const sensor = document.getElementById('camp-log-sensor')?.value || '';
    const errorsOnly = document.getElementById('camp-log-errors-only')?.checked ? '1' : '0';
    if (sensor) params.set('sensor', sensor);
    params.set('errors_only', errorsOnly);
    return params;
}

function updateCampaignLogDownloadHref() {
    const dl = document.getElementById('camp-log-download');
    if (!dl || !activeCampLogId) return;
    const params = buildCampaignLogParams();
    params.set('download', '1');
    dl.href = `/api/campaign/${activeCampLogId}/logs?${params.toString()}`;
}

async function fetchCampaignLogs() {
    if (!activeCampLogId) return;
    const term = document.getElementById('camp-log-terminal');
    const meta = document.getElementById('camp-log-meta');
    updateCampaignLogDownloadHref();
    try {
        const params = buildCampaignLogParams();
        const resp = await fetch(`/api/campaign/${activeCampLogId}/logs?${params.toString()}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        const sel = document.getElementById('camp-log-sensor');
        if (sel) {
            const current = sel.value;
            const opts = ['<option value="">All sources</option>']
                .concat((data.sensors || []).map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`));
            sel.innerHTML = opts.join('');
            if ([...sel.options].some(o => o.value === current)) sel.value = current;
        }
        const logs = data.logs || [];
        if (meta) meta.textContent = `${logs.length} entr${logs.length === 1 ? 'y' : 'ies'}`;
        if (!logs.length) {
            term.textContent = '(no log entries for this campaign)';
        } else {
            term.innerHTML = logs.map(lg => {
                const ts = escapeHtml(formatLogTime(lg.datetime));
                const src = escapeHtml(lg.sensor.padEnd(10, ' '));
                const msg = escapeHtml(lg.description);
                const cls = classifyLogMsg(lg.description);
                return `<div class="diag-line"><span class="diag-ts">${ts}</span> <span class="diag-src">[${src}]</span> <span class="${cls}">${msg}</span></div>`;
            }).join('');
            term.scrollTop = term.scrollHeight;
        }
    } catch (err) {
        if (term) term.textContent = '[error] failed to load campaign logs';
        if (meta) meta.textContent = '';
    }
}

function openCampaignLogs(campaignId, campaignName) {
    activeCampLogId = campaignId;
    const modal = document.getElementById('campaign-logs-modal');
    const title = document.getElementById('camp-log-title');
    const term = document.getElementById('camp-log-terminal');
    const sel = document.getElementById('camp-log-sensor');
    const errCb = document.getElementById('camp-log-errors-only');
    if (title) title.textContent = `Campaign Logs \u2014 ${campaignName}`;
    if (sel) sel.value = '';
    if (errCb) errCb.checked = false;
    if (term) term.textContent = 'Loading...';
    modal?.classList.add('open');
    fetchCampaignLogs();
}

function closeCampaignLogs() {
    activeCampLogId = null;
    document.getElementById('campaign-logs-modal')?.classList.remove('open');
}

document.getElementById('camp-log-close')?.addEventListener('click', closeCampaignLogs);
document.getElementById('campaign-logs-modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'campaign-logs-modal') closeCampaignLogs();
});
document.getElementById('camp-log-sensor')?.addEventListener('change', fetchCampaignLogs);
document.getElementById('camp-log-errors-only')?.addEventListener('change', fetchCampaignLogs);

