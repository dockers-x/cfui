/* =========================================================================
   CloudFlared UI — Features, Tunnel Manager, DDNS, MCP
   ========================================================================= */
(() => {
    'use strict';
    const { state, $, t, apiGet, apiSend, toast, setBusy, flashField, setTokenVisible } = window.cfui;
    let settingsEpoch = 0;
    let settingsEdits = 0;
    let configEpoch = 0;
    let writingConfig = null;
    const checkRows = new Map();
    const routeRows = [];
    let ruleCheckEpoch = 0;
    const latestRuleCheckEpoch = new Map();

    /* ====================================================================
       Features
       ==================================================================== */

    async function fetchFeatures({ required = false } = {}) {
        try {
            const data = await apiGet('/features');
            state.features = data;
            applyFeatureVisibility(data);
            if ($('feature-manager-toggle')) $('feature-manager-toggle').checked = !!data.tunnel_manager;
            if ($('feature-ddns-toggle')) { $('feature-ddns-toggle').checked = !!data.ddns; $('feature-ddns-toggle').disabled = !data.tunnel_manager; }
            if ($('feature-mcp-toggle')) $('feature-mcp-toggle').checked = !!data.mcp;
            renderS3FeatureToggle(data);
            window.cfui.renderLocalAuthFeature?.();
        } catch (err) {
            if (required) throw err;
            console.error('features fetch failed', err);
        }
    }

    function applyFeatureVisibility(data) {
        const show = (id, on) => { const el = $(id); if (el) el.hidden = !on; };
        const classic = data.classic_enabled !== false;
        show('tab-oauth', false);
        show('tab-local', classic);
        show('tab-manager', classic && !!data.tunnel_manager);
        show('tab-ddns', classic && !!data.ddns);
        show('tab-mcp', classic && !!data.mcp);
        show('tab-s3', classic && !!data.s3_webdav);
        show('tab-features', classic);
    }

    const permissionLabelKeys = {
        account_tunnel_edit: 'verify_permission_tunnel_edit',
        zone_read: 'verify_permission_zone_read',
        zone_dns_edit: 'verify_permission_dns_edit',
    };

    async function saveFeature(key, value) {
        if (key === 'ddns' && value && !state.features?.tunnel_manager) {
            $('feature-ddns-toggle').checked = false;
            toast.err(t('feature_ddns_requires_manager'));
            return;
        }
        try {
            const data = await apiSend('/features', 'POST', { [key]: value });
            state.features = data;
            applyFeatureVisibility(data);
            if ($('feature-manager-toggle')) $('feature-manager-toggle').checked = !!data.tunnel_manager;
            if ($('feature-ddns-toggle')) { $('feature-ddns-toggle').checked = !!data.ddns; $('feature-ddns-toggle').disabled = !data.tunnel_manager; }
            if ($('feature-mcp-toggle')) $('feature-mcp-toggle').checked = !!data.mcp;
            renderS3FeatureToggle(data);
            toast.ok(t('feature_updated'));
        } catch (err) {
            toast.err(err.message);
            await fetchFeatures();
        }
    }

    function renderS3FeatureToggle(data = state.features) {
        const toggle = $('feature-s3-toggle');
        if (!toggle) return;
        const availability = data?.availability?.s3_webdav;
        toggle.checked = !!data?.s3_webdav;
        toggle.disabled = false;
        const reason = $('feature-s3-reason');
        if (reason) {
            reason.textContent = data?.s3_webdav ? '' : (availability?.can_enable ? t('s3_feature_can_enable') : (window.cfui.s3AvailabilityText?.(availability) || availability?.message || t('s3_configure_first')));
        }
    }

    /* ====================================================================
       Tunnel Manager
       ==================================================================== */

    function tunnelProfiles() {
        return Array.isArray(state.config?.tunnels) ? state.config.tunnels : [];
    }

    function activeTunnelKey() {
        return state.config?.active_tunnel_key || tunnelProfiles()[0]?.key || 'default';
    }

    function selectExistingTunnelKey(key) {
        const profiles = tunnelProfiles();
        if (profiles.some((profile) => profile.key === key)) return key;
        return activeTunnelKey();
    }

    function tunnelProfileByKey(key) {
        return tunnelProfiles().find((profile) => profile.key === key) || null;
    }

    function tunnelDisplayName(profile) {
        if (!profile) return activeTunnelKey();
        return profile.name || profile.key;
    }

    function tunnelManagerKey() {
        return selectExistingTunnelKey(state.tunnelManager.selectedTunnelKey || activeTunnelKey());
    }

    function tunnelManagerQuery() {
        return '?tunnel_key=' + encodeURIComponent(tunnelManagerKey());
    }

    function appendTunnelProfileOptionGroups(select, profiles, activeKey) {
        select.innerHTML = '';
        const appendGroup = (label, items) => {
            if (!items.length) return;
            const group = document.createElement('optgroup');
            group.label = label;
            for (const profile of items) {
                const opt = document.createElement('option');
                opt.value = profile.key;
                opt.textContent = tunnelDisplayName(profile);
                group.appendChild(opt);
            }
            select.appendChild(group);
        };
        appendGroup(t('active_local_tunnel'), profiles.filter((profile) => profile.key === activeKey));
        appendGroup(t('other_tunnel_profiles'), profiles.filter((profile) => profile.key !== activeKey));
    }

    function renderTunnelManagerProfileSummary() {
        const summary = $('manager-tunnel-summary');
        if (!summary) return;
        const selected = tunnelProfileByKey(tunnelManagerKey());
        if (!selected) {
            summary.textContent = '';
            summary.removeAttribute('data-state');
            return;
        }
        const active = tunnelProfileByKey(activeTunnelKey());
        const selectedName = tunnelDisplayName(selected);
        const activeName = tunnelDisplayName(active);
        const isActive = selected.key === active?.key;
        const key = isActive ? 'remote_manager_profile_summary_active' : 'remote_manager_profile_summary_inactive';
        const text = t(key, { name: selectedName, active: activeName });
        summary.textContent = text;
        summary.title = text;
        summary.setAttribute('data-state', isActive ? 'ok' : 'info');
    }

    function renderTunnelManagerProfileSelector() {
        const select = $('manager-tunnel-select');
        if (!select) {
            renderTunnelManagerProfileSummary();
            return;
        }
        const profiles = tunnelProfiles();
        const current = tunnelManagerKey();
        // Local editor, S3 and OAuth handoffs can also select a profile.
        const manager = state.tunnelManager;
        if (profiles.length && manager.boundKey !== current) {
            manager.selectedTunnelKey = current;
            manager.boundKey = current;
            manager.settings = {};
            settingsEdits = 0;
            resetManagerRoutes();
            $('manager-settings').open = true;
            renderTunnelManagerSettings(manager.settings);
        }
        appendTunnelProfileOptionGroups(select, profiles, activeTunnelKey());
        select.value = current;
        select.disabled = profiles.length <= 1;
        select.title = t('remote_manager_tunnel_help');
        renderTunnelManagerProfileSummary();
    }

    function resetManagerRoutes() {
        Object.assign(state.tunnelManager, {
            zones: [], zonesLoaded: false, config: null, checks: {}, checkSnapshot: null,
        });
        checkRows.clear();
        routeRows.length = 0;
        latestRuleCheckEpoch.clear();
        $('manager-config-panel').hidden = true;
        $('manager-verify-result').hidden = true;
        $('manager-rule-search').value = '';
        $('manager-rules-list').classList.remove('is-filtered');
        $('manager-rules-list').replaceChildren();
        $('manager-saved-list').replaceChildren();
        renderTunnelManagerZones();
    }

    function onManagerTunnelChange() {
        state.tunnelManager.selectedTunnelKey = $('manager-tunnel-select').value;
        refreshTunnelManager();
    }

    async function refreshTunnelManager() {
        const settings = await fetchTunnelManagerSettings();
        if (settings) await refreshManagerRoutes();
    }

    async function refreshManagerRoutes() {
        await Promise.all([
            maybeLoadTunnelManagerZones(true),
            canLoadTunnelManagerDetails() && loadTunnelManagerConfig(true),
        ]);
    }

    function applyManagerSettings(data) {
        const previous = state.tunnelManager.settings;
        if (previous.account_id !== data.account_id || previous.tunnel_id !== data.tunnel_id ||
            canLoadTunnelManagerDetails(previous) !== canLoadTunnelManagerDetails(data)) {
            resetManagerRoutes();
            if (!settingsEdits) $('manager-settings').open = !canLoadTunnelManagerDetails(data);
        }
        state.tunnelManager.settings = data;
        renderTunnelManagerSettings(data);
    }

    async function fetchTunnelManagerSettings() {
        const key = tunnelManagerKey(), epoch = ++settingsEpoch;
        const current = () => key === tunnelManagerKey() && epoch === settingsEpoch;
        try {
            renderTunnelManagerProfileSelector();
            const data = await apiGet('/tunnel-manager/settings' + tunnelManagerQuery());
            if (!current()) return;
            applyManagerSettings(data);
            return data;
        } catch (err) {
            if (!current()) return;
            setManagerStatus('error', t('error_generic', { err: err.message }));
            window.cfui.addLog({ key: 'tunnel_manager_settings_failed', params: { err: err.message } }, 'error');
        }
    }

    function renderTunnelManagerSettings(s) {
        // Refresh status and localized labels without replacing a draft.
        if (!settingsEdits) {
            $('manager-enable-toggle').checked = !!s.enabled;
            $('manager-account-id').value = s.account_id || '';
            $('manager-tunnel-id').value = s.tunnel_id || '';
            $('manager-auth-mode').value = s.auth_mode === 'key' ? 'key' : 'token';
            $('manager-api-email').value = s.api_email || '';
            $('manager-api-token').value = s.api_token || '';
            $('manager-api-key').value = s.api_key || '';
        }
        $('manager-token-state').textContent = t(s.api_token_set ? 'api_token_configured' : 'api_token_not_saved');
        $('manager-key-state').textContent = t(s.api_key_set ? 'api_key_configured' : 'api_key_not_saved');
        updateManagerAuthMode();
        const selected = tunnelProfileByKey(tunnelManagerKey());
        renderTunnelManagerProfileSummary();
        const profile = { name: tunnelDisplayName(selected) };
        if (!s.enabled) setManagerStatus('disabled', t('manager_status_disabled_for_tunnel', profile));
        else if (!canLoadTunnelManagerDetails(s)) setManagerStatus('warn', t('manager_status_setup_for_tunnel', profile));
        else setManagerStatus('ok', t('manager_status_ready_for_tunnel', profile));
        $('manager-account-help').textContent = t('account_id_help');
        $('manager-tunnel-help').textContent = t('tunnel_id_help');
        if (s.derived_from_token) {
            $('manager-account-help').textContent = t('account_id_derived_from_token');
            $('manager-tunnel-help').textContent = t('tunnel_id_derived_from_token');
        } else if (s.derive_token_failed) {
            $('manager-account-help').textContent = t('token_identity_parse_failed');
            $('manager-tunnel-help').textContent = t('token_identity_parse_failed');
        }
    }

    function updateManagerAuthMode() {
        const keyMode = $('manager-auth-mode')?.value === 'key';
        if ($('manager-token-field')) $('manager-token-field').hidden = keyMode;
        if ($('manager-key-fields')) $('manager-key-fields').hidden = !keyMode;
    }

    function setManagerStatus(s, text) { const el = $('manager-status'); if (el) { el.setAttribute('data-state', s); el.querySelector('.text').textContent = text; } }

    function bindSecretVisibilityToggle(buttonId, inputId) {
        const btn = $(buttonId);
        const input = $(inputId);
        if (!btn || !input) return;
        btn.addEventListener('mousedown', (e) => e.preventDefault());
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            setTokenVisible(input, btn, input.type === 'password');
        });
    }

    async function saveTunnelManagerSettings({ showFeedback = true } = {}) {
        const btn = $('manager-save-settings');
        const edits = settingsEdits;
        const key = tunnelManagerKey(), epoch = ++settingsEpoch;
        const current = () => key === tunnelManagerKey() && epoch === settingsEpoch;
        if (showFeedback) setBusy(btn, true, t('saving'));
        const payload = {
            enabled: $('manager-enable-toggle').checked,
            account_id: $('manager-account-id').value.trim(),
            tunnel_id: $('manager-tunnel-id').value.trim(),
            api_token: $('manager-auth-mode').value === 'token' ? $('manager-api-token').value.trim() : '',
            api_email: $('manager-auth-mode').value === 'key' ? $('manager-api-email').value.trim() : '',
            api_key: $('manager-auth-mode').value === 'key' ? $('manager-api-key').value.trim() : '',
        };
        try {
            const data = await apiSend('/tunnel-manager/settings' + tunnelManagerQuery(), 'POST', payload);
            if (!current()) return;
            if (edits === settingsEdits) settingsEdits = 0;
            applyManagerSettings(data);
            state.tunnelManager.zonesLoaded = false;
            if (showFeedback) { toast.ok(t('manager_settings_saved')); flashField('manager-save-settings'); }
            await refreshManagerRoutes();
        } catch (err) {
            if (!current()) return;
            setManagerStatus('error', err.message);
            if (showFeedback) toast.err(t('manager_settings_save_failed') + ': ' + err.message);
        } finally { if (showFeedback) setBusy(btn, false); }
    }

    function canLoadTunnelManagerZones(s = state.tunnelManager.settings) { return !!(s?.enabled && s?.account_id && (s?.api_token_set || s?.api_key_set)); }
    function canLoadTunnelManagerDetails(s = state.tunnelManager.settings) { return !!(s?.enabled && s?.account_id && s?.tunnel_id && (s?.api_token_set || s?.api_key_set)); }

    async function loadTunnelManagerZones(silent = false) {
        const settings = state.tunnelManager.settings;
        const btn = silent ? null : $('manager-refresh-zones');
        if (btn) setBusy(btn, true);
        try {
            if (!silent) setManagerStatus('loading', t('manager_status_loading_zones'));
            const data = await apiGet('/tunnel-manager/zones' + tunnelManagerQuery());
            if (settings !== state.tunnelManager.settings) return;
            state.tunnelManager.zones = data.zones || [];
            state.tunnelManager.zonesLoaded = true;
            renderTunnelManagerZones();
            if (!silent) { setManagerStatus('ok', t('manager_status_zones_loaded')); toast.ok(t('manager_status_zones_loaded')); }
        } catch (err) { if (!silent && settings === state.tunnelManager.settings) { setManagerStatus('error', err.message); toast.err(t('zone_load_failed') + ': ' + err.message); } }
        finally { if (btn) setBusy(btn, false); }
    }

    async function maybeLoadTunnelManagerZones(quiet = true) {
        if (!canLoadTunnelManagerZones()) { state.tunnelManager.zones = []; renderTunnelManagerZones(); return; }
        if (state.tunnelManager.zonesLoaded) { renderTunnelManagerZones(); return; }
        await loadTunnelManagerZones(quiet);
    }

    function renderTunnelManagerZones() {
        const sel = $('manager-entry-domain-select');
        if (!sel) return;
        const current = $('manager-entry-domain').value.trim() || sel.value;
        sel.innerHTML = '';
        const manual = document.createElement('option'); manual.value = ''; manual.textContent = t('manual_domain_option'); sel.appendChild(manual);
        for (const z of (state.tunnelManager.zones || [])) { const opt = document.createElement('option'); opt.value = z.name; opt.textContent = z.status ? `${z.name} (${z.status})` : z.name; sel.appendChild(opt); }
        const names = new Set((state.tunnelManager.zones || []).map((z) => z.name));
        if (current && names.has(current)) sel.value = current;
        else if (!current && state.tunnelManager.zones.length) sel.value = state.tunnelManager.zones[0].name;
        else sel.value = '';
        updateDomainInputMode();
    }

    function updateDomainInputMode() {
        const sel = $('manager-entry-domain-select'), input = $('manager-entry-domain');
        if (!sel || !input) return;
        const manual = !sel.value;
        input.hidden = !manual; input.disabled = !manual;
        if (!manual) input.value = sel.value;
    }

    // Freeze the displayed indexes as soon as the user begins editing or
    // confirming a change, even if a background refresh is still in flight.
    function freezeManagerSnapshot() {
        configEpoch++;
        if ($('manager-status').dataset.state === 'loading') setManagerStatus('ok', t('manager_status_loaded'));
        setBusy($('manager-load-config'), false);
    }

    async function loadTunnelManagerConfig(silent = false) {
        const key = tunnelManagerKey(), previous = state.tunnelManager.config;
        if (previous && (writingConfig === previous || !$('manager-entry-dialog').hidden)) return null;
        const epoch = ++configEpoch;
        const settings = state.tunnelManager.settings;
        const current = () => epoch === configEpoch && key === tunnelManagerKey() && settings === state.tunnelManager.settings;
        const btn = silent ? null : $('manager-load-config');
        if (btn) setBusy(btn, true);
        try {
            setManagerStatus('loading', t('manager_status_loading'));
            const data = await apiGet('/tunnel-manager/config' + tunnelManagerQuery());
            if (!current() || previous !== state.tunnelManager.config) return null;
            state.tunnelManager.config = data;
            renderTunnelManagerConfig(data);
            if (data.tunnel_name && data.tunnel_name !== tunnelProfileByKey(key)?.name) await window.cfui.fetchConfig?.({ preserveDraft: true });
            if (!current() || data !== state.tunnelManager.config) return null;
            setManagerStatus('ok', t('manager_status_loaded'));
            if (!silent) toast.ok(t('manager_config_loaded'));
            return data;
        } catch (err) {
            if (current() && previous === state.tunnelManager.config) {
                setManagerStatus('error', err.message);
                if (!silent) toast.err(t('manager_config_load_failed') + ': ' + err.message);
            }
            return null;
        }
        finally { if (btn && !writingConfig) setBusy(btn, false); }
    }

    function renderTunnelManagerConfig(cfg) {
        $('manager-config-panel').hidden = false;
        const snapshot = tunnelManagerCheckSnapshot(cfg);
        if (state.tunnelManager.checkSnapshot !== snapshot) {
            state.tunnelManager.checkSnapshot = snapshot;
            state.tunnelManager.checks = {};
            latestRuleCheckEpoch.clear();
        }
        const meta = $('manager-config-meta');
        meta.innerHTML = '';
        const tunnelPart = cfg.tunnel_name
            ? `${t('tunnel_label')} ${cfg.tunnel_name} (${cfg.tunnel_id || $('manager-tunnel-id').value})`
            : t('tunnel_label') + ' ' + (cfg.tunnel_id || $('manager-tunnel-id').value);
        const parts = [tunnelPart, t('version_label') + ' ' + (cfg.version || 0), (cfg.entries?.length || 0) + ' ' + t('rules_label')];
        parts.forEach((p, i) => { if (i > 0) { const sep = document.createElement('span'); sep.className = 'sep'; meta.appendChild(sep); } const span = document.createElement('span'); span.textContent = p; meta.appendChild(span); });
        checkRows.clear();
        routeRows.length = 0;
        renderSavedRoutes(cfg);
        const list = $('manager-rules-list');
        list.innerHTML = '';
        list.ondragstart = null;
        list.ondragover = null;
        list.ondrop = null;
        list.ondragend = null;
        if (!cfg.entries?.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = t('no_ingress_rules'); list.appendChild(empty); renderRuleCheckSummary([]); filterRoutes(); return; }
        const entries = cfg.entries || [];
        for (const entry of cfg.entries) {
            const catchAll = isCatchAllTunnelRule(entry, entries);
            const row = document.createElement('div'); row.className = catchAll ? 'rule rule--fixed' : 'rule rule--draggable';
            row.dataset.ruleIndex = String(entry.index);
            if (catchAll) row.dataset.catchAll = 'true';
            else {
                row.dataset.draggable = 'true';
                row.draggable = true;
                row.title = t('tunnel_rule_reorder_handle');
            }
            const handle = tunnelRuleDragHandle(catchAll);
            const body = tunnelRuleBody(entry);
            if (!catchAll) {
                const group = renderRuleChecks(entry);
                checkRows.set(entry.index, { group, hostname: String(entry.hostname || '').trim().toLowerCase() });
                body.appendChild(group);
            }
            const actions = document.createElement('div'); actions.className = 'actions';
            if (!catchAll) {
                const up = tunnelRuleMoveButton(t('tunnel_rule_move_up'), '↑', () => moveTunnelManagerEntry(entry.index, -1));
                const down = tunnelRuleMoveButton(t('tunnel_rule_move_down'), '↓', () => moveTunnelManagerEntry(entry.index, 1));
                actions.append(up, down);
                const test = document.createElement('button'); test.className = 'btn btn--sm'; test.type = 'button';
                test.innerHTML = `<span class="spinner" aria-hidden="true"></span><span class="text">${t('rule_check')}</span>`;
                test.addEventListener('click', () => checkTunnelManagerRules([entry.index], test));
                actions.append(test);
            }
            const edit = document.createElement('button'); edit.className = 'btn btn--sm'; edit.type = 'button'; edit.textContent = t('edit'); edit.addEventListener('click', () => openTunnelEntryDialog(entry));
            const del = document.createElement('button'); del.className = 'btn btn--sm btn--ghost'; del.type = 'button'; del.textContent = t('delete'); del.addEventListener('click', () => confirmDeleteEntry(entry));
            actions.append(edit);
            if (!catchAll) actions.append(routeAction('disable', entry));
            actions.append(del);
            row.append(handle, body, actions); list.appendChild(row);
            indexRoute(row, entry);
        }
        bindTunnelRuleDragSort(list);
        renderRuleCheckSummary(entries);
        filterRoutes();
    }

    function tunnelRuleBody(entry) {
        const body = document.createElement('div'); body.className = 'body';
        const title = document.createElement('div'); title.className = 'title'; title.textContent = entry.hostname || (entry.path ? '*' : t('catch_all_rule'));
        const detail = document.createElement('div'); detail.className = 'detail';
        const noTls = entry.no_tls_verify ? ` · ${t('no_tls_verify_detail')}` : '';
        detail.textContent = `${entry.path || '/'} → ${entry.service}${noTls}`;
        body.append(title, detail);
        return body;
    }

    // Saved copies must not participate in live indexes, drag sorting or checks.
    function renderSavedRoutes(cfg) {
        const warning = $('manager-route-warning');
        warning.textContent = cfg.warning || '';
        warning.hidden = !cfg.warning;
        const list = $('manager-saved-list');
        list.replaceChildren();
        $('manager-saved-routes').hidden = !cfg.disabled_entries?.length;
        for (const entry of cfg.disabled_entries || []) {
            const row = document.createElement('div');
            row.className = 'rule rule--saved';
            const body = tunnelRuleBody(entry);
            const badge = document.createElement('span');
            badge.className = 'pill';
            badge.dataset.state = entry.active ? 'warn' : 'disabled';
            badge.textContent = t(entry.active ? 'route_already_active' : 'disabled');
            body.querySelector('.title').prepend(badge);
            if (entry.restore_dns) {
                const hint = document.createElement('div');
                hint.className = 'route-dns-hint';
                hint.textContent = t(entry.active ? 'route_dns_check' : 'route_dns_restore');
                body.append(hint);
            }
            const actions = document.createElement('div');
            actions.className = 'actions';
            if (!entry.active || entry.restore_dns) actions.append(routeAction('enable', entry));
            actions.append(routeAction('forget', entry));
            row.append(body, actions);
            list.append(row);
            indexRoute(row, entry, true);
        }
    }

    function indexRoute(row, entry, saved = false) {
        const text = [entry.hostname, entry.path, entry.service, entry.comment].join(' ').toLowerCase();
        routeRows.push({ row, text, saved });
    }

    // Filtering changes visibility only. Keep server indexes intact for edits
    // and bulk checks, and never reorder a partial view of the priority list.
    function filterRoutes() {
        const query = $('manager-rule-search').value.trim().toLowerCase();
        const list = $('manager-rules-list');
        list.classList.toggle('is-filtered', !!query);
        let count = 0, savedVisible = false;
        for (const { row, text, saved } of routeRows) {
            const match = !query || text.includes(query);
            if (match) count++;
            if (match && saved) savedVisible = true;
            if (match === row.hidden) row.hidden = !match;
            if (row.dataset.draggable && row.draggable === !!query) {
                row.draggable = !query;
                row.title = query ? '' : t('tunnel_rule_reorder_handle');
            }
        }
        $('manager-saved-routes').hidden = !savedVisible;
        const result = $('manager-rule-matches');
        result.textContent = query ? t('route_matches', { count, total: routeRows.length }) : '';
        result.hidden = !query;
    }

    function routeAction(action, entry) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.routeAction = action;
        button.className = 'btn btn--sm' + (action === 'forget' ? ' btn--ghost' : '');
        const label = t(action === 'enable' && entry.active ? 'route_retry_dns' : 'route_' + action);
        button.setAttribute('aria-label', `${label}: ${entry.hostname || '*'} ${entry.path || '/'}`);
        button.innerHTML = '<span class="spinner" aria-hidden="true"></span><span class="text"></span>';
        button.querySelector('.text').textContent = label;
        button.addEventListener('click', () => changeRouteState(action, entry, button));
        return button;
    }

    async function changeRouteState(action, entry, button) {
        const cfg = state.tunnelManager.config;
        freezeManagerSnapshot();
        const route = `${entry.hostname || '*'} ${entry.path || '/'}`;
        const request = { action, tunnel_id: cfg.tunnel_id, version: cfg.version };
        if (action === 'disable') {
            const host = rule => (rule.hostname || '').trim().toLowerCase().replace(/\.$/, '');
            const shared = [...cfg.entries, ...(cfg.disabled_entries || [])].some(other => other !== entry && host(other) === host(entry));
            const options = { title: t('route_disable_title', { route }), message: t('route_disable_body'), okText: t('route_disable') };
            if (!host(entry) || host(entry).includes('*') || shared) {
                options.message += ' ' + t('route_dns_keep');
                if (!await window.cfui.confirm(options)) return;
            } else {
                const result = await window.cfui.confirmWithOption({ ...options, optionLabel: t('route_remove_dns'), optionChecked: false });
                if (!result.confirmed) return;
                request.remove_dns = result.optionChecked;
            }
            request.index = entry.index;
        } else {
            if (action === 'forget' && !await window.cfui.confirm({
                title: t('route_forget_title', { route }), message: t('route_forget_body'), okText: t('route_forget'),
            })) return;
            request.id = entry.id;
        }
        if (cfg !== state.tunnelManager.config) return;
        await writeRoutes('/state', 'POST', request, {
            button, success: { disable: 'route_disabled', enable: 'route_enabled', forget: 'route_forgotten' }[action],
        });
    }

    // All writes refer to indexes in the displayed snapshot. A delayed read
    // or a response for a previously selected profile must not replace it.
    async function writeRoutes(path, method, body, { success, failure, button }) {
        const cfg = state.tunnelManager.config, key = tunnelManagerKey();
        const panel = $('manager-config-panel'), reload = $('manager-load-config');
        if (!cfg || writingConfig) return false;
        const current = () => key === tunnelManagerKey() && cfg === state.tunnelManager.config;
        freezeManagerSnapshot();
        writingConfig = cfg;
        panel.inert = true;
        reload.disabled = true;
        setBusy(button, true);
        try {
            const data = await apiSend('/tunnel-manager/entries' + path + tunnelManagerQuery(), method, body);
            if (!current()) return false;
            if (data.tunnel_id !== cfg.tunnel_id || !Array.isArray(data.entries)) throw new Error(t('route_unconfirmed'));
            data.tunnel_name ||= cfg.tunnel_name;
            state.tunnelManager.config = data;
            renderTunnelManagerConfig(data);
            if (data.warning) toast.warn(data.warning);
            else toast.ok(t(success));
            return true;
        } catch (err) {
            if (!current()) return false;
            toast.err(failure ? t(failure) + ': ' + err.message : err.message);
            if (path === '/state') {
                // A timeout is not proof of failure. Re-read, never replay the PUT.
                writingConfig = null;
                if (!await loadTunnelManagerConfig(true) && current()) resetManagerRoutes();
            } else if (path === '/reorder') renderTunnelManagerConfig(cfg);
            return false;
        } finally {
            writingConfig = null;
            panel.inert = false;
            reload.disabled = false;
            setBusy(button, false);
        }
    }

    const dnsCheckKeys = { untested: 'rule_dns_untested', ok: 'rule_dns_ok', missing: 'rule_dns_missing', conflict: 'rule_dns_conflict', error: 'rule_dns_error' };
    const originCheckKeys = { untested: 'rule_origin_untested', ok: 'rule_origin_ok', timeout: 'rule_origin_timeout', tls_error: 'rule_origin_tls_error', dns_error: 'rule_origin_dns_error', connection_refused: 'rule_origin_refused', skipped: 'rule_origin_skipped', error: 'rule_origin_error' };

    function renderRuleChecks(entry) {
        const checks = state.tunnelManager.checks?.[entry.index] || {};
        const group = document.createElement('div');
        group.className = 'rule-checks';
        group.setAttribute('role', 'status');
        group.setAttribute('aria-live', 'polite');
        group.append(
            ruleCheckBadge('dns', checks.dns || { status: 'untested' }),
            ruleCheckBadge('origin', checks.origin || { status: 'untested' }),
        );
        return group;
    }

    function ruleCheckBadge(kind, result) {
        const status = result.status || 'untested';
        const badge = document.createElement('span');
        badge.className = 'rule-check-badge';
        badge.dataset.state = checkVisualState(status);
        const labelKey = kind === 'dns' ? dnsCheckKeys[status] : originCheckKeys[status];
        const label = t(labelKey || (kind === 'dns' ? 'rule_dns_error' : 'rule_origin_error'));
        let detail = '';
        if (kind === 'origin' && result.http_status) detail += ` · HTTP ${result.http_status}`;
        if (kind === 'origin' && result.latency_ms) detail += ` · ${result.latency_ms} ms`;
        badge.textContent = `${kind === 'dns' ? 'DNS' : t('rule_origin')}: ${label}${detail}`;
        if (result.error) badge.title = result.error;
        else if (kind === 'dns' && result.content) badge.title = `${result.type || ''} ${result.content}`.trim();
        return badge;
    }

    function checkVisualState(status) {
        if (status === 'ok') return 'ok';
        if (status === 'untested' || status === 'skipped') return 'neutral';
        if (status === 'missing' || status === 'timeout') return 'warn';
        return 'error';
    }

    function tunnelManagerCheckSnapshot(cfg = state.tunnelManager.config) {
        if (!cfg) return '';
        return [tunnelManagerKey(), String(cfg.tunnel_id || ''), String(cfg.version ?? '')].join(':');
    }

    function renderRuleCheckSummary(entries = state.tunnelManager.config?.entries || []) {
        const node = $('manager-check-summary');
        if (!node) return;
        const counts = { checked: 0, total: 0, dns: 0, origin: 0, issues: 0 };
        for (const entry of entries) {
            if (!String(entry.hostname || '').trim()) continue;
            counts.total++;
            const item = state.tunnelManager.checks[entry.index];
            if (!item) continue;
            counts.checked++;
            if (item.dns?.status === 'ok') counts.dns++;
            if (item.origin?.status === 'ok') counts.origin++;
            if (item.dns?.status !== 'ok' || !['ok', 'skipped'].includes(item.origin?.status)) counts.issues++;
        }
        node.textContent = t('rule_check_summary', counts);
        node.dataset.state = counts.issues ? 'warn' : (counts.checked ? 'ok' : 'neutral');
    }

    async function checkTunnelManagerRules(indexes, button) {
        if (button.hasAttribute('aria-busy')) return;
        const requestedKey = tunnelManagerKey();
        const requestedSnapshot = tunnelManagerCheckSnapshot();
        const requestEpoch = ++ruleCheckEpoch;
        const requestedIndexes = indexes?.length
            ? indexes
            : (state.tunnelManager.config?.entries || []).filter((entry) => String(entry.hostname || '').trim()).map((entry) => entry.index);
        for (const index of requestedIndexes) latestRuleCheckEpoch.set(`${requestedSnapshot}:${index}`, requestEpoch);
        if (indexes.length) {
            button.setAttribute('aria-busy', 'true');
            button.setAttribute('aria-disabled', 'true');
        } else setBusy(button, true, t('rule_checking'));
        try {
            const data = await apiSend('/tunnel-manager/checks' + tunnelManagerQuery(), 'POST', { indexes: indexes || [] });
            const current = state.tunnelManager.config;
            const responseSnapshot = current
                ? [requestedKey, String(data.tunnel_id || ''), String(data.version ?? '')].join(':')
                : '';
            if (requestedKey !== tunnelManagerKey() || requestedSnapshot !== tunnelManagerCheckSnapshot() || responseSnapshot !== requestedSnapshot) return;
            for (const result of (data.results || [])) {
                const epochKey = `${requestedSnapshot}:${result.index}`;
                const row = checkRows.get(result.index);
                if (!row || latestRuleCheckEpoch.get(epochKey) !== requestEpoch || row.hostname !== String(result.hostname || '').trim().toLowerCase()) continue;
                state.tunnelManager.checks[result.index] = result;
                row.group.replaceChildren(ruleCheckBadge('dns', result.dns || {}), ruleCheckBadge('origin', result.origin || {}));
            }
            renderRuleCheckSummary();
            if (!indexes.length) toast.ok(t('rule_check_complete'));
        } catch (err) {
            if (requestedSnapshot === tunnelManagerCheckSnapshot()) toast.err(t('rule_check_failed') + ': ' + err.message);
        } finally {
            if (indexes.length) {
                button.removeAttribute('aria-busy');
                button.removeAttribute('aria-disabled');
            } else setBusy(button, false);
        }
    }

    async function confirmDeleteEntry(entry) {
        const cfg = state.tunnelManager.config;
        freezeManagerSnapshot();
        const ok = await window.cfui.confirm({
            title: t('delete_rule_title'), okText: t('delete'),
            message: t('delete_rule_message', { hostname: entry.hostname || t('catch_all_rule'), path: entry.path || '/' }),
        });
        if (ok && cfg === state.tunnelManager.config) {
            await writeRoutes(`/${entry.index}`, 'DELETE', undefined, { success: 'tunnel_rule_deleted', failure: 'tunnel_rule_delete_failed' });
        }
    }

    function isCatchAllTunnelRule(entry, entries = []) {
        const last = entries[entries.length - 1];
        return !!last && entry.index === last.index && ['', '*'].includes(String(entry.hostname || '').trim()) && !String(entry.path || '').trim() && !!String(entry.service || '').trim();
    }

    function tunnelRuleMoveButton(label, text, onClick) {
        const button = document.createElement('button');
        button.className = 'btn btn--sm btn--ghost btn--square';
        button.type = 'button';
        button.textContent = text;
        button.title = label;
        button.setAttribute('aria-label', label);
        button.addEventListener('click', onClick);
        return button;
    }

    function tunnelRuleDragHandle(disabled = false) {
        const handle = document.createElement('span');
        handle.className = 'rule-drag-handle';
        handle.title = disabled ? '' : t('tunnel_rule_reorder_handle');
        handle.setAttribute('aria-hidden', 'true');
        handle.innerHTML = '<svg viewBox="0 0 16 20" fill="currentColor" aria-hidden="true"><circle cx="5" cy="4" r="1.4"></circle><circle cx="11" cy="4" r="1.4"></circle><circle cx="5" cy="10" r="1.4"></circle><circle cx="11" cy="10" r="1.4"></circle><circle cx="5" cy="16" r="1.4"></circle><circle cx="11" cy="16" r="1.4"></circle></svg>';
        return handle;
    }

    function bindTunnelRuleDragSort(list) {
        list.ondragstart = (event) => {
            if (list.classList.contains('is-filtered') || event.target.closest('button')) {
                event.preventDefault();
                return;
            }
            const row = event.target.closest('.rule[data-draggable="true"]');
            if (!row) return;
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', row.dataset.ruleIndex || '');
            row.classList.add('rule--dragging');
        };
        list.ondragover = (event) => {
            const dragging = list.querySelector('.rule--dragging');
            if (!dragging) return;
            event.preventDefault();
            const before = tunnelRuleDragTarget(list, event.clientY);
            if (before) list.insertBefore(dragging, before);
            else list.insertBefore(dragging, list.querySelector('.rule[data-catch-all="true"]'));
        };
        list.ondrop = async (event) => {
            const dragging = list.querySelector('.rule--dragging');
            if (!dragging) return;
            event.preventDefault();
            dragging.classList.remove('rule--dragging');
            await reorderTunnelManagerEntries(tunnelRuleOrderFromDOM(list));
        };
        list.ondragend = () => {
            list.querySelector('.rule--dragging')?.classList.remove('rule--dragging');
        };
    }

    function tunnelRuleDragTarget(list, y) {
        const rows = [...list.querySelectorAll('.rule[data-draggable="true"]:not(.rule--dragging)')];
        return rows.reduce((closest, row) => {
            const box = row.getBoundingClientRect();
            const offset = y - box.top - box.height / 2;
            if (offset < 0 && offset > closest.offset) return { offset, row };
            return closest;
        }, { offset: Number.NEGATIVE_INFINITY, row: null }).row;
    }

    function tunnelRuleOrderFromDOM(list) {
        return [...list.querySelectorAll('.rule[data-rule-index]')]
            .map((row) => Number(row.dataset.ruleIndex))
            .filter((index) => Number.isInteger(index));
    }

    function openTunnelEntryDialog(entry = null) {
        const dialog = $('manager-entry-dialog'); if (!dialog) return;
        freezeManagerSnapshot();
        if (entry) fillTunnelEntryForm(entry); else resetTunnelEntryForm();
        const editing = $('manager-entry-index').value !== '';
        $('manager-entry-dialog-title').textContent = t(editing ? 'edit_published_app_title' : 'published_app_title');
        $('manager-entry-submit').querySelector('.text').textContent = t(editing ? 'update_rule' : 'add_rule');
        window.cfui.openDialog(dialog);
    }

    function fillTunnelEntryForm(entry) {
        const host = splitHostname(entry.hostname || ''), svc = splitService(entry.service || '');
        $('manager-entry-index').value = entry.index == null ? '' : String(entry.index);
        $('manager-entry-comment').value = entry.comment || '';
        $('manager-entry-subdomain').value = host.subdomain; $('manager-entry-domain').value = host.domain;
        renderTunnelManagerZones();
        $('manager-entry-path').value = entry.path || '';
        $('manager-entry-service-type').value = svc.type; $('manager-entry-service').value = svc.value;
        $('manager-entry-http-host-header').value = entry.http_host_header || '';
        $('manager-entry-origin-server-name').value = entry.origin_server_name || '';
        $('manager-entry-no-tls').checked = !!entry.no_tls_verify;
        updateServicePlaceholder();
    }

    function resetTunnelEntryForm() {
        $('manager-entry-index').value = ''; $('manager-entry-subdomain').value = ''; $('manager-entry-domain').value = '';
        $('manager-entry-comment').value = '';
        renderTunnelManagerZones();
        $('manager-entry-path').value = ''; $('manager-entry-service-type').value = 'http'; $('manager-entry-service').value = '';
        $('manager-entry-http-host-header').value = ''; $('manager-entry-origin-server-name').value = ''; $('manager-entry-no-tls').checked = false;
        updateServicePlaceholder();
    }

    function updateServicePlaceholder() {
        const sel = $('manager-entry-service-type'), input = $('manager-entry-service');
        if (!sel || !input) return;
        const ph = { http: 'localhost:8080', https: 'localhost:8443', ssh: 'localhost:22', rdp: 'localhost:3389', tcp: 'localhost:5432', unix: '/var/run/app.sock', http_status: '404', raw: 'http://localhost:8080' };
        input.placeholder = ph[sel.value] || ph.http;
    }

    function splitHostname(h) { h = (h || '').trim(); if (!h || !h.includes('.')) return { subdomain: h, domain: '' }; const p = h.split('.'); return { subdomain: p.shift(), domain: p.join('.') }; }
    function splitService(s) { s = (s || '').trim(); if (s.startsWith('http_status:')) return { type: 'http_status', value: s.slice(12) }; const m = s.match(/^([a-z_]+):\/\/(.+)$/i); if (m) return { type: ['http','https','ssh','rdp','tcp','unix'].includes(m[1]) ? m[1] : 'raw', value: m[2] }; return { type: 'raw', value: s }; }
    function buildHostname(sub, dom) { sub = (sub || '').trim().replace(/^\.+|\.+$/g, ''); dom = (dom || '').trim().replace(/^\.+|\.+$/g, ''); return sub ? (dom ? `${sub}.${dom}` : sub) : dom; }
    function buildService(type, value) { value = (value || '').trim(); if (type === 'raw') return value; if (type === 'http_status') return value.startsWith('http_status:') ? value : `http_status:${value || '404'}`; return value.startsWith(`${type}:`) ? value : `${type}://${value}`; }

    async function submitTunnelManagerEntry(e) {
        e.preventDefault();
        const index = $('manager-entry-index').value;
        const entry = { hostname: buildHostname($('manager-entry-subdomain').value, $('manager-entry-domain').value), path: $('manager-entry-path').value.trim(), service: buildService($('manager-entry-service-type').value, $('manager-entry-service').value), comment: $('manager-entry-comment')?.value.trim() || '', no_tls_verify: $('manager-entry-no-tls').checked, http_host_header: $('manager-entry-http-host-header').value.trim(), origin_server_name: $('manager-entry-origin-server-name').value.trim() };
        if (!entry.service) { toast.err(t('service_required')); return; }
        const added = index === '';
        const saved = await writeRoutes(added ? '' : `/${index}`, added ? 'POST' : 'PUT', entry, {
            button: $('manager-entry-submit'), success: added ? 'tunnel_rule_added' : 'tunnel_rule_updated', failure: 'tunnel_rule_save_failed',
        });
        if (saved) {
            resetTunnelEntryForm();
            window.cfui.closeDialog($('manager-entry-dialog'));
        }
    }

    async function moveTunnelManagerEntry(index, delta) {
        const entries = state.tunnelManager.config?.entries || [];
        const movable = entries.filter((entry) => !isCatchAllTunnelRule(entry, entries));
        const from = movable.findIndex((entry) => entry.index === index);
        if (from < 0) return;
        const to = from + delta;
        if (to < 0 || to >= movable.length) return;
        const next = movable.slice();
        const [entry] = next.splice(from, 1);
        next.splice(to, 0, entry);
        const catchAll = entries.find((entry) => isCatchAllTunnelRule(entry, entries));
        const order = next.map((entry) => entry.index);
        if (catchAll) order.push(catchAll.index);
        await reorderTunnelManagerEntries(order);
    }

    async function reorderTunnelManagerEntries(order) {
        if (!order.length || $('manager-rule-search').value.trim()) return;
        await writeRoutes('/reorder', 'POST', { order }, { success: 'tunnel_rule_reordered', failure: 'tunnel_rule_reorder_failed' });
    }

    async function verifyTokenPermissions() {
        const btn = $('manager-verify-permissions'), result = $('manager-verify-result');
        const authMode = $('manager-auth-mode')?.value || 'token';
        const payload = { auth_mode: authMode, api_token: authMode === 'token' ? $('manager-api-token')?.value.trim() : '', api_email: authMode === 'key' ? $('manager-api-email')?.value.trim() : '', api_key: authMode === 'key' ? $('manager-api-key')?.value.trim() : '' };
        if (authMode === 'token' && !payload.api_token && !state.tunnelManager.settings?.api_token_set) {
            result.hidden = false; result.innerHTML = '';
            const span = document.createElement('span'); span.className = 'pill'; span.setAttribute('data-state', 'error'); span.textContent = t('verify_enter_token'); result.appendChild(span);
            toast.err(t('verify_enter_token')); return;
        }
        setBusy(btn, true, t('verify_checking')); result.hidden = false; result.innerHTML = '';
        const loading = document.createElement('span'); loading.className = 'pill'; loading.setAttribute('data-state', 'loading'); loading.textContent = t('verify_checking'); result.appendChild(loading);
        try {
            const data = await apiSend('/tunnel-manager/verify-token' + tunnelManagerQuery(), 'POST', payload);
            if (!loading.isConnected || result.hidden) return;
            result.innerHTML = '';
            if (data.token_status === 'inactive' || data.token_status === 'revoked') { const s = document.createElement('span'); s.className = 'pill'; s.setAttribute('data-state', 'error'); s.textContent = t('verify_token_status') + ': ' + data.token_status; result.appendChild(s); return; }
            let hasUnknown = false;
            for (const p of (data.permissions || [])) { const status = p.status || (p.granted ? 'granted' : 'denied'); hasUnknown ||= p.required && status === 'unknown'; const s = document.createElement('span'); s.className = 'pill'; s.setAttribute('data-state', status === 'granted' ? 'ok' : (status === 'unknown' ? 'warn' : (p.required ? 'error' : 'warn'))); const dot = document.createElement('span'); dot.className = 'dot'; const txt = document.createElement('span'); const key = permissionLabelKeys[p.name]; txt.textContent = ' ' + (key ? t(key) : p.description) + (status === 'unknown' ? ` · ${t('verify_permission_unknown')}` : ''); s.append(dot, txt); result.appendChild(s); }
            const messageKey = data.valid ? 'verify_permissions_passed' : (hasUnknown ? 'verify_permissions_unverified' : 'verify_permissions_failed');
            toast[data.valid ? 'ok' : 'err'](t(messageKey));
        } catch (err) {
            if (!loading.isConnected || result.hidden) return;
            result.innerHTML = ''; const s = document.createElement('span'); s.className = 'pill'; s.setAttribute('data-state', 'error'); s.textContent = err.message; result.appendChild(s); toast.err(t('verify_failed') + ': ' + err.message); }
        finally { setBusy(btn, false); }
    }

    /* ====================================================================
       MCP
       ==================================================================== */

    async function fetchMCPStatus() {
        try { const data = await apiGet('/mcp/status'); state.mcp.status = data; state.mcp.tokens = data.tokens || []; renderMCPStatus(data); renderMCPTokens(); }
        catch (err) { setMCPStatus('error', err.message); }
    }

    function setMCPStatus(s, text) { const el = $('mcp-status'); if (el) { el.setAttribute('data-state', s); el.querySelector('.text').textContent = text; } }

    function renderMCPStatus(status) {
        const endpoint = status.endpoint || '/mcp';
        const absolute = `${window.location.origin}${endpoint}`;
        $('mcp-endpoint').value = absolute;
        const example = $('mcp-config-example');
        if (example) example.textContent = `{\n  "mcpServers": {\n    "cfui": {\n      "url": "${absolute}",\n      "headers": {\n        "Authorization": "Bearer YOUR_TOKEN"\n      }\n    }\n  }\n}`;
        setMCPStatus(status.enabled ? 'ok' : 'disabled', t(status.enabled ? 'mcp_status_enabled' : 'mcp_status_disabled'));
    }

    function renderMCPTokens() {
        const list = $('mcp-token-list'); if (!list) return; list.innerHTML = '';
        const tokens = state.mcp.tokens || [];
        if (!tokens.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = t('mcp_no_tokens'); list.appendChild(empty); return; }
        for (const token of tokens) {
            const row = document.createElement('div'); row.className = 'rule';
            const body = document.createElement('div'); body.className = 'body';
            const title = document.createElement('div'); title.className = 'title'; title.textContent = token.name || t('mcp_token');
            const detail = document.createElement('div'); detail.className = 'detail'; detail.textContent = token.created_at ? `${token.masked} · ${new Date(token.created_at).toLocaleString()}` : token.masked;
            body.append(title, detail);
            const actions = document.createElement('div'); actions.className = 'actions';
            const del = document.createElement('button'); del.className = 'btn btn--sm btn--ghost'; del.type = 'button'; del.textContent = t('delete'); del.addEventListener('click', () => confirmDeleteMCPToken(token));
            actions.append(del); row.append(body, actions); list.appendChild(row);
        }
    }

    async function confirmDeleteMCPToken(token) { const { confirm } = window.cfui; const ok = await confirm({ title: t('delete_mcp_token_title'), message: t('delete_mcp_token_message', { name: token.name || t('mcp_token') }), okText: t('delete') }); if (ok) await deleteMCPToken(token.id); }

    async function deleteMCPToken(id) {
        try { await apiSend(`/mcp/tokens/${encodeURIComponent(id)}`, 'DELETE'); await fetchMCPStatus(); toast.ok(t('mcp_token_deleted')); }
        catch (err) { toast.err(t('mcp_token_delete_failed') + ': ' + err.message); }
    }

    function showCreatedMCPToken(token) {
        const box = $('mcp-created-token'), code = $('mcp-created-value');
        if (!box || !code) return;
        code.textContent = token || ''; box.hidden = !token;
        if (token) navigator.clipboard?.writeText(token).then(() => toast.ok(t('copied_to_clipboard')), () => {});
    }

    async function createMCPToken(e) {
        e.preventDefault();
        const name = $('mcp-token-name').value.trim(), token = $('mcp-token-input').value.trim();
        if (token && token.length < 16) { const { confirm } = window.cfui; const ok = await confirm({ title: t('weak_token_title'), message: t('weak_token_message'), okText: t('continue'), okClass: 'btn--primary' }); if (!ok) return; }
        const btn = $('mcp-token-create'); setBusy(btn, true, t('creating'));
        try { const data = await apiSend('/mcp/tokens', 'POST', { name, token }); $('mcp-token-name').value = ''; $('mcp-token-input').value = ''; showCreatedMCPToken(data.token); await fetchMCPStatus(); toast.ok(t('mcp_token_created')); }
        catch (err) { toast.err(t('mcp_token_create_failed') + ': ' + err.message); }
        finally { setBusy(btn, false); }
    }

    /* ====================================================================
       DDNS
       ==================================================================== */

    async function refreshDDNS() { await fetchDDNSConfig(); await fetchDDNSStatus(); }

    async function fetchDDNSConfig() { try { const data = await apiGet('/ddns/config'); state.ddns.config = data; renderDDNSConfig(data); } catch (err) { setDDNSStatus('error', err.message); } }

    function ddnsSourcesByType(sources, type) {
        return (sources || [])
            .filter((s) => s.ip_type === type)
            .map((s) => s.url)
            .filter(Boolean);
    }

    function effectiveDDNSSources(cfg) {
        if (cfg?.ip_sources?.length) return cfg.ip_sources;
        return cfg?.default_ip_sources || [];
    }

    function setDDNSSourceTextareas(sources) {
        const v4 = ddnsSourcesByType(sources, 'ipv4').join('\n');
        const v6 = ddnsSourcesByType(sources, 'ipv6').join('\n');
        if ($('ddns-ipv4-textarea')) $('ddns-ipv4-textarea').value = v4;
        if ($('ddns-ipv6-textarea')) $('ddns-ipv6-textarea').value = v6;
    }

    function renderDDNSConfig(cfg) {
        const credsMissing = !cfg.has_credentials;
        $('ddns-no-creds').hidden = !credsMissing;
        $('ddns-main').hidden = credsMissing;
        if (!credsMissing) {
            setDDNSSourceTextareas(effectiveDDNSSources(cfg));
            $('ddns-interval').value = String(cfg.interval_mins || 5); $('ddns-max-retries').value = String(cfg.max_retries || 3);
            $('ddns-only-on-change').checked = cfg.only_on_change !== false;
            $('ddns-bypass-proxy').checked = !cfg.use_proxy;
            renderDDNSRecords(cfg.records || []);
        }
        renderDDNSAvailability(cfg);
    }

    function renderDDNSAvailability(cfg) {
        if (!cfg.has_credentials) setDDNSStatus('warn', t('ddns_status_no_credentials'));
        else setDDNSStatus(cfg.enabled ? 'ok' : 'disabled', t(cfg.enabled ? 'ddns_status_running' : 'ddns_status_disabled'));
    }

    async function fetchDDNSStatus() { try { const data = await apiGet('/ddns/status'); state.ddns.status = data; renderDDNSStatus(data); } catch { /* */ } }

    function renderDDNSStatus(data) {
        if ($('ddns-ipv4-value')) $('ddns-ipv4-value').textContent = data.current_v4 || t('ddns_unknown');
        if ($('ddns-ipv6-value')) $('ddns-ipv6-value').textContent = data.current_v6 || t('ddns_unknown');
        if ($('ddns-last-check')) $('ddns-last-check').textContent = data.last_check ? `${t('ddns_last_check')}: ${new Date(data.last_check).toLocaleString()}` : '—';
        if ($('ddns-sync-log-list') && data.results) {
            const list = $('ddns-sync-log-list'); list.innerHTML = '';
            const results = data.results.slice().reverse();
            if (!results.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = t('ddns_no_sync_history'); list.appendChild(empty); }
            else for (const r of results) {
                const row = document.createElement('div'); row.className = 'item';
                const ts = document.createElement('span'); ts.className = 'ts'; ts.textContent = new Date(r.time).toLocaleTimeString();
                const ind = document.createElement('span'); ind.className = `indicator ${r.success ? 'ok' : 'err'}`; ind.textContent = r.success ? '✓' : '✗';
                const host = document.createElement('span'); host.className = 'host'; host.textContent = r.hostname || '';
                const ip = document.createElement('span'); ip.className = 'ip'; ip.textContent = r.ip || '';
                const msg = document.createElement('span'); msg.className = 'msg'; msg.textContent = r.message || '';
                row.append(ts, ind, host, ip, msg); list.appendChild(row);
            }
        }
    }

    function setDDNSStatus(s, text) { const el = $('ddns-status'); if (el) { el.setAttribute('data-state', s); el.querySelector('.text').textContent = text; } }

    async function ddnsSaveSettings() {
        const btn = $('ddns-save-settings'); setBusy(btn, true, t('saving'));
        const v4 = $('ddns-ipv4-textarea').value.split('\n').map((l) => l.trim()).filter(Boolean);
        const v6 = $('ddns-ipv6-textarea').value.split('\n').map((l) => l.trim()).filter(Boolean);
        const sources = [...v4.map((url) => ({ url, ip_type: 'ipv4' })), ...v6.map((url) => ({ url, ip_type: 'ipv6' }))];
        const payload = { enabled: state.ddns.config?.enabled ?? false, ip_sources: sources, interval_mins: parseInt($('ddns-interval').value, 10) || 5, max_retries: parseInt($('ddns-max-retries').value, 10) || 3, only_on_change: $('ddns-only-on-change').checked, use_proxy: !$('ddns-bypass-proxy').checked };
        try { const data = await apiSend('/ddns/config', 'POST', payload); state.ddns.config = data; renderDDNSConfig(data); toast.ok(t('ddns_settings_saved')); }
        catch (err) { toast.err(t('ddns_save_failed') + ': ' + err.message); }
        finally { setBusy(btn, false); }
    }

    function resetDDNSSourcesToDefault() {
        const defaults = state.ddns.config?.default_ip_sources || [];
        if (!defaults.length) return;
        setDDNSSourceTextareas(defaults);
        toast.info(t('ddns_sources_restored'));
    }

    async function ddnsSyncNow() {
        const btn = $('ddns-sync-now'); setBusy(btn, true, t('ddns_status_syncing'));
        try { const data = await apiSend('/ddns/sync-now', 'POST'); state.ddns.status = data; renderDDNSStatus(data); setDDNSStatus('ok', t('ddns_status_running')); toast.ok(t('ddns_sync_triggered')); }
        catch (err) { setDDNSStatus('error', err.message); toast.err(t('ddns_sync_failed') + ': ' + err.message); }
        finally { setBusy(btn, false); }
    }

    function defaultDDNSRecordValue(type) { return type === 'AAAA' ? '{IPV6}' : '{IPV4}'; }
    function defaultDDNSRecordComment(value) { const trimmed = (value || '').trim(); return trimmed || 'cfui'; }
    function normalizeDDNSRecordValue(type, value) { const trimmed = (value || '').trim(); return trimmed || defaultDDNSRecordValue(type); }
    function formatDDNSRecordValue(rec) { const n = normalizeDDNSRecordValue(rec.type, rec.value); if (n === '{IPV4}') return `{IPV4} · ${t('ddns_record_value_auto_ipv4')}`; if (n === '{IPV6}') return `{IPV6} · ${t('ddns_record_value_auto_ipv6')}`; return n; }

    function syncDDNSRecordValueFields() {
        const g4 = $('ddns-record-ipv4-value-group'), g6 = $('ddns-record-ipv6-value-group');
        if (!g4 || !g6) return;
        const show4 = $('ddns-record-ipv4')?.checked, show6 = $('ddns-record-ipv6')?.checked;
        g4.hidden = !show4; g6.hidden = !show6;
        if ($('ddns-record-ipv4-value')) { if (!$('ddns-record-ipv4-value').value.trim()) $('ddns-record-ipv4-value').value = defaultDDNSRecordValue('A'); $('ddns-record-ipv4-value').disabled = !show4; }
        if ($('ddns-record-ipv6-value')) { if (!$('ddns-record-ipv6-value').value.trim()) $('ddns-record-ipv6-value').value = defaultDDNSRecordValue('AAAA'); $('ddns-record-ipv6-value').disabled = !show6; }
    }

    function renderDDNSRecords(records) {
        const list = $('ddns-records-list'); if (!list) return; list.innerHTML = '';
        if (!records?.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = t('ddns_no_records'); list.appendChild(empty); return; }
        records.forEach((rec, i) => {
            const row = document.createElement('div'); row.className = 'rule';
            const body = document.createElement('div'); body.className = 'body';
            const title = document.createElement('div'); title.className = 'title'; title.textContent = rec.name || '—';
            const detail = document.createElement('div'); detail.className = 'detail';
            const ttlText = rec.ttl === 1 ? t('ddns_ttl_auto') : rec.ttl + 's';
            detail.textContent = `${rec.type} · ${t('ddns_record_value')}: ${formatDDNSRecordValue(rec)} · ${t('ddns_record_comment')}: ${defaultDDNSRecordComment(rec.comment)} · ${t('ddns_record_ttl')}: ${ttlText}${rec.proxied ? ` · ${t('ddns_record_proxied')}` : ''}`;
            body.append(title, detail);
            const actions = document.createElement('div'); actions.className = 'actions';
            const editBtn = document.createElement('button'); editBtn.type = 'button'; editBtn.className = 'btn btn--sm'; editBtn.textContent = t('edit'); editBtn.addEventListener('click', () => openDDNSRecordDialog(i, rec));
            const delBtn = document.createElement('button'); delBtn.type = 'button'; delBtn.className = 'btn btn--sm btn--ghost'; delBtn.textContent = t('delete'); delBtn.addEventListener('click', () => confirmDeleteDDNSRecord(i, rec));
            actions.append(editBtn, delBtn); row.append(body, actions); list.appendChild(row);
        });
    }

    async function confirmDeleteDDNSRecord(index, rec) {
        const result = await window.cfui.confirmWithOption({
            title: t('delete_ddns_record_title'),
            message: t('delete_ddns_record_message', { name: rec.name || '' }),
            optionLabel: t('delete_ddns_record_cloudflare'),
            optionChecked: true,
            okText: t('delete'),
        });
        if (result.confirmed) await deleteDDNSRecord(index, result.optionChecked);
    }

    function ddnsRecordSubdomain(rec) {
        const hostname = (rec?.name || '').trim();
        const zoneName = (rec?.zone_name || '').trim();
        if (!hostname || !zoneName) return hostname;
        const suffix = `.${zoneName}`;
        return hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : hostname;
    }

    function ensureDDNSZoneOption(zoneID, zoneName) {
        const sel = $('ddns-record-zone-select');
        if (!sel || !zoneID) return;
        const exists = Array.from(sel.options).some((opt) => opt.value === zoneID);
        if (!exists) {
            const opt = document.createElement('option');
            opt.value = zoneID;
            opt.textContent = zoneName || zoneID;
            sel.appendChild(opt);
        }
        sel.value = zoneID;
    }

    function selectDDNSRecordZone(rec) {
        ensureDDNSZoneOption(rec?.zone_id || '', rec?.zone_name || '');
    }

    function openDDNSRecordDialog(index = null, rec = null) {
        const dialog = $('ddns-record-dialog'); if (!dialog) return;
        if (rec) fillDDNSRecordForm(index, rec); else resetDDNSRecordForm();
        const editing = rec != null;
        $('ddns-record-dialog-title').textContent = t(editing ? 'ddns_edit_record' : 'ddns_add_record');
        $('ddns-record-submit').querySelector('.text').textContent = t(editing ? 'update_rule' : 'ddns_add_record');
        window.cfui.openDialog(dialog);
        loadDDNSZones().then(() => { if (rec) selectDDNSRecordZone(rec); });
    }

    function fillDDNSRecordForm(index, rec) {
        $('ddns-record-subdomain').value = rec.subdomain || ddnsRecordSubdomain(rec);
        selectDDNSRecordZone(rec);
        $('ddns-record-ipv4').checked = rec.type === 'A'; $('ddns-record-ipv6').checked = rec.type === 'AAAA';
        $('ddns-record-ipv4-value').value = normalizeDDNSRecordValue('A', rec.type === 'A' ? rec.value : '');
        $('ddns-record-ipv6-value').value = normalizeDDNSRecordValue('AAAA', rec.type === 'AAAA' ? rec.value : '');
        $('ddns-record-ttl-select').value = String(rec.ttl || 1);
        $('ddns-record-comment').value = defaultDDNSRecordComment(rec.comment);
        $('ddns-record-proxied').checked = rec.proxied !== false;
        $('ddns-record-form').dataset.editIndex = String(index);
        $('ddns-record-ipv4').disabled = true; $('ddns-record-ipv6').disabled = true;
        syncDDNSRecordValueFields();
    }

    function resetDDNSRecordForm() {
        $('ddns-record-subdomain').value = '';
        $('ddns-record-ipv4').checked = true; $('ddns-record-ipv6').checked = true;
        $('ddns-record-ipv4-value').value = defaultDDNSRecordValue('A'); $('ddns-record-ipv6-value').value = defaultDDNSRecordValue('AAAA');
        $('ddns-record-comment').value = 'cfui';
        $('ddns-record-ttl-select').value = '1'; $('ddns-record-proxied').checked = true;
        delete $('ddns-record-form').dataset.editIndex;
        $('ddns-record-ipv4').disabled = false; $('ddns-record-ipv6').disabled = false;
        syncDDNSRecordValueFields();
    }

    async function ddnsSubmitRecord(e) {
        e.preventDefault();
        const editing = $('ddns-record-form').dataset.editIndex;
        const sel = $('ddns-record-zone-select');
        const zoneName = sel?.selectedOptions[0]?.textContent?.replace(/ \(.*\)/, '') || '';
        const entry = { subdomain: $('ddns-record-subdomain').value.trim(), zone_id: sel?.value, zone_name: zoneName, ipv4: $('ddns-record-ipv4').checked, ipv6: $('ddns-record-ipv6').checked, ipv4_value: normalizeDDNSRecordValue('A', $('ddns-record-ipv4-value').value), ipv6_value: normalizeDDNSRecordValue('AAAA', $('ddns-record-ipv6-value').value), comment: defaultDDNSRecordComment($('ddns-record-comment').value), proxied: $('ddns-record-proxied').checked, ttl: parseInt($('ddns-record-ttl-select').value, 10) || 1 };
        if (editing) entry.value = entry.ipv4 ? normalizeDDNSRecordValue('A', $('ddns-record-ipv4-value').value) : normalizeDDNSRecordValue('AAAA', $('ddns-record-ipv6-value').value);
        if (!entry.ipv4 && !entry.ipv6) { toast.err(t('ddns_record_ip_required')); return; }
        const btn = $('ddns-record-submit'); setBusy(btn, true);
        try { const url = editing ? `/ddns/records/${editing}` : '/ddns/records'; const data = await apiSend(url, editing ? 'PUT' : 'POST', entry); state.ddns.config = data; renderDDNSConfig(data); resetDDNSRecordForm(); window.cfui.closeDialog($('ddns-record-dialog')); toast.ok(t(editing ? 'ddns_record_updated' : 'ddns_record_added')); }
        catch (err) { toast.err(t('ddns_record_save_failed') + ': ' + err.message); }
        finally { setBusy(btn, false); }
    }

    async function deleteDDNSRecord(index, deleteRemote) { try { const params = new URLSearchParams({ delete_remote: String(!!deleteRemote) }); const data = await apiSend(`/ddns/records/${index}?${params.toString()}`, 'DELETE'); state.ddns.config = data; renderDDNSConfig(data); toast.ok(t('ddns_record_deleted')); } catch (err) { toast.err(t('ddns_record_delete_failed') + ': ' + err.message); } }

    async function loadDDNSZones() {
        if (state.ddns.zonesLoaded) { renderDDNSZones(); return; }
        try { const data = await apiGet('/ddns/zones'); state.ddns.zones = data.zones || []; state.ddns.zonesLoaded = true; renderDDNSZones(); }
        catch (err) { toast.err(t('zone_load_failed') + ': ' + err.message); }
    }

    function renderDDNSZones() { const sel = $('ddns-record-zone-select'); if (!sel) return; sel.innerHTML = ''; for (const z of state.ddns.zones) { const opt = document.createElement('option'); opt.value = z.id; opt.textContent = z.name + (z.status ? ` (${z.status})` : ''); sel.appendChild(opt); } if (!sel.value && state.ddns.zones.length) sel.value = state.ddns.zones[0].id; }

    function switchDDNSSubTab(name) {
        const sources = $('ddns-subtab-sources'), auto = $('ddns-subtab-auto');
        const isSrc = name === 'sources';
        if (sources) { sources.setAttribute('aria-selected', String(isSrc)); sources.tabIndex = isSrc ? 0 : -1; }
        if (auto) { auto.setAttribute('aria-selected', String(!isSrc)); auto.tabIndex = isSrc ? -1 : 0; }
        $('ddns-panel-sources').hidden = !isSrc; $('ddns-panel-auto').hidden = isSrc;
    }

    /* ====================================================================
       Wire all service event listeners
       ==================================================================== */

    function wireServices() {
        $('ddns-open-manager').addEventListener('click', () => {
            if (window.cfui.activateTab('manager')) {
                $('manager-settings').open = true;
                $('manager-settings').querySelector('summary').focus();
            }
        });
        /* Features */
        $('feature-manager-toggle')?.addEventListener('change', (e) => saveFeature('tunnel_manager', e.target.checked));
        $('feature-ddns-toggle')?.addEventListener('change', (e) => saveFeature('ddns', e.target.checked));
        $('feature-mcp-toggle')?.addEventListener('change', (e) => saveFeature('mcp', e.target.checked));
        $('feature-s3-toggle')?.addEventListener('change', (e) => saveFeature('s3_webdav', e.target.checked));

        /* Manager */
        $('manager-settings').addEventListener('input', () => { settingsEdits++; });
        $('manager-rule-search')?.addEventListener('input', filterRoutes);
        $('manager-tunnel-select')?.addEventListener('change', onManagerTunnelChange);
        $('manager-auth-mode')?.addEventListener('change', updateManagerAuthMode);
        $('manager-save-settings')?.addEventListener('click', () => saveTunnelManagerSettings({ showFeedback: true }));
        $('manager-load-config')?.addEventListener('click', () => loadTunnelManagerConfig(false));
        $('manager-refresh-zones')?.addEventListener('click', () => loadTunnelManagerZones(false));
        $('manager-add-entry-btn')?.addEventListener('click', () => openTunnelEntryDialog());
        $('manager-check-all')?.addEventListener('click', (event) => checkTunnelManagerRules([], event.currentTarget));
        $('manager-entry-form')?.addEventListener('submit', submitTunnelManagerEntry);
        $('manager-entry-domain-select')?.addEventListener('change', updateDomainInputMode);
        $('manager-entry-service-type')?.addEventListener('change', updateServicePlaceholder);
        $('manager-verify-permissions')?.addEventListener('click', verifyTokenPermissions);
        bindSecretVisibilityToggle('manager-api-token-toggle', 'manager-api-token');
        bindSecretVisibilityToggle('manager-api-key-toggle', 'manager-api-key');

        /* MCP */
        $('mcp-help-toggle')?.addEventListener('click', () => { const panel = $('mcp-help-panel'); const hidden = panel.hidden; panel.hidden = !hidden; $('mcp-help-toggle').setAttribute('aria-expanded', String(hidden)); });
        $('mcp-token-form')?.addEventListener('submit', createMCPToken);
        $('mcp-copy-created')?.addEventListener('click', () => { const v = $('mcp-created-value')?.textContent || ''; navigator.clipboard?.writeText(v).then(() => toast.ok(t('copied_to_clipboard')), () => toast.err(t('copy_failed'))); });

        /* DDNS */
        $('ddns-sync-now')?.addEventListener('click', ddnsSyncNow);
        $('ddns-save-settings')?.addEventListener('click', ddnsSaveSettings);
        $('ddns-reset-sources')?.addEventListener('click', resetDDNSSourcesToDefault);
        $('ddns-add-record-btn')?.addEventListener('click', () => openDDNSRecordDialog());
        $('ddns-record-form')?.addEventListener('submit', ddnsSubmitRecord);
        $('ddns-record-ipv4')?.addEventListener('change', syncDDNSRecordValueFields);
        $('ddns-record-ipv6')?.addEventListener('change', syncDDNSRecordValueFields);
        $('ddns-subtab-sources')?.addEventListener('click', () => switchDDNSSubTab('sources'));
        $('ddns-subtab-auto')?.addEventListener('click', () => switchDDNSSubTab('auto'));

        /* Help popover dismiss on outside click */
        document.addEventListener('click', (e) => { window.cfui.$$('details.help-popover[open]').forEach((p) => { if (!p.contains(e.target)) p.removeAttribute('open'); }); });

        document.addEventListener('localechange', () => {
            if (state.ddns.config) renderDDNSAvailability(state.ddns.config);
            renderTunnelManagerProfileSelector();
            if (state.tunnelManager.settings) renderTunnelManagerSettings(state.tunnelManager.settings);
            if (state.tunnelManager.config) renderTunnelManagerConfig(state.tunnelManager.config);
        });
    }

    /* ---- Export ---- */
    const ns = window.cfui;
    ns.fetchFeatures = fetchFeatures;
    ns.refreshTunnelManager = refreshTunnelManager;
    ns.saveFeature = saveFeature;
    ns.renderS3FeatureToggle = renderS3FeatureToggle;
    ns.fetchTunnelManagerSettings = fetchTunnelManagerSettings;
    ns.renderTunnelManagerProfileSelector = renderTunnelManagerProfileSelector;
    ns.maybeLoadTunnelManagerZones = maybeLoadTunnelManagerZones;
    ns.loadTunnelManagerConfig = loadTunnelManagerConfig;
    ns.openTunnelEntryDialog = openTunnelEntryDialog;
    ns.canLoadTunnelManagerZones = canLoadTunnelManagerZones;
    ns.fetchMCPStatus = fetchMCPStatus;
    ns.refreshDDNS = refreshDDNS;
    ns.fetchDDNSStatus = fetchDDNSStatus;
    ns.wireServices = wireServices;
})();
