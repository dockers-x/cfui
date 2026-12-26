/* =========================================================================
   CloudFlared UI — Bootstrap
   ========================================================================= */
(() => {
    'use strict';
    const { state, $, loadLanguage, initTheme, updateMetricsVisibility, addLog,
            fetchVersion, fetchConfig, fetchFeatures, fetchStatus, syncWorkspaceFromRoute,
            currentWorkspace, refreshTunnelManager, fetchMCPStatus, refreshDDNS, fetchS3Settings, t,
            wireUI, wireLocalAuth, initializeLocalAuth, wireTunnel, wireLogs, wireServices, wireBackup, wireS3,
            disconnectLogStream, toast } = window.cfui;

    let workspaceEpoch = 0;
    let localReady = false;
    let oauthModules;

    // Keep the console out of the local critical path. Register its handlers
    // once, including when the user moves between workspaces via Back/Forward.
    function loadConsole() {
        if (!oauthModules) {
            oauthModules = Promise.all([import('/js/app-oauth-data.js'), import('/js/app-oauth-setup.js')])
                .then(() => import('/js/app-oauth.js'))
                .then(() => window.cfui.wireOAuth())
                .catch(err => { oauthModules = null; throw err; });
        }
        return oauthModules;
    }

    function pollWhenVisible(task, interval, enabled) {
        let pending = false;
        async function poll() {
            if (!localReady || document.hidden || pending || !enabled()) return;
            pending = true;
            try { await task(); } finally { pending = false; }
        }
        setInterval(poll, interval);
        document.addEventListener('visibilitychange', poll);
    }

    function loadSelectedTab() {
        if (!localReady || currentWorkspace() !== 'local') return;
        const { features, localTab } = state;
        if (localTab === 'manager' && features.tunnel_manager) refreshTunnelManager();
        if (localTab === 'mcp' && features.mcp) fetchMCPStatus();
        if (localTab === 'ddns' && features.ddns) refreshDDNS();
        if (localTab === 's3' && features.s3_webdav) fetchS3Settings();
    }

    async function loadWorkspaceData() {
        const epoch = ++workspaceEpoch;
        localReady = false;
        if (currentWorkspace() === 'cloudflare') {
            disconnectLogStream(true);
            if (!state.features.oauth_enabled) return window.cfuiBoot?.ready();
            const layout = $('oauth-layout');
            layout.inert = true;
            layout.setAttribute('aria-busy', 'true');
            try {
                await loadConsole();
                if (epoch !== workspaceEpoch) return;
                const status = await window.cfui.fetchOAuthStatus();
                if (epoch !== workspaceEpoch) return;
                // Account and zone lookups can be slow. Keep navigation and
                // logout available as soon as the local session is known.
                if (status?.logged_in) {
                    $('oauth-resource-body').textContent = t('oauth_overview_loading');
                    window.cfuiBoot?.ready();
                }
                await window.cfui.loadOAuthOverview();
                if (epoch === workspaceEpoch) window.cfuiBoot?.ready();
            } finally {
                if (epoch === workspaceEpoch) {
                    layout.inert = false;
                    layout.removeAttribute('aria-busy');
                }
            }
            return;
        }
        window.cfui.closeOAuthLiveStreams?.();
        await fetchConfig({ required: true });
        if (epoch !== workspaceEpoch) return;
        await fetchStatus({ required: true });
        if (epoch !== workspaceEpoch) return;
        localReady = true;
        window.cfuiBoot?.ready();
        loadSelectedTab();
    }

    async function init() {
        initTheme();
        wireUI();
        wireLocalAuth();
        wireTunnel();
        wireLogs();
        wireServices();
        wireBackup();
        wireS3();
        fetchVersion();
        await Promise.all([loadLanguage(state.currentLang, { required: true }), initializeLocalAuth()]);
        updateMetricsVisibility();
        addLog({ key: 'system_ready' }, 'system');
        await fetchFeatures({ required: true });
        syncWorkspaceFromRoute({ replaceDefault: true });
        document.addEventListener('tabchange', loadSelectedTab);
        document.addEventListener('workspacechange', () => {
            loadWorkspaceData().catch(err => toast.err(err.message));
        });
        pollWhenVisible(fetchStatus, 2000, () => true);
        pollWhenVisible(window.cfui.fetchDDNSStatus, 10000, () => !$('panel-ddns').hidden);
        await loadWorkspaceData();
    }

    window.addEventListener('beforeunload', () => disconnectLogStream(true));

    init().catch((err) => {
        window.cfuiBoot?.fail();
        console.error('init failed', err);
        toast.err('Initialization failed: ' + err.message);
    });
})();
