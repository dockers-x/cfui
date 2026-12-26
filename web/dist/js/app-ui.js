/* =========================================================================
   CloudFlared UI — i18n, theme, dialog, tabs
   ========================================================================= */
(() => {
    'use strict';
    const { state, $, $$, t } = window.cfui;

    /* ---- i18n ---- */

    async function loadLanguage(lang, { required = false } = {}) {
        try {
            const res = await fetch(`/api/i18n/${lang}`);
            if (!res.ok) throw new Error('load failed');
            state.translations = await res.json();
        } catch (err) {
            console.error('i18n load failed', lang, err);
            if (lang !== 'en') { await loadLanguage('en', { required }); return; }
            if (required) throw err;
            state.translations = {};
        }
        state.currentLang = lang;
        localStorage.setItem('lang', lang);
        document.documentElement.lang = lang;
        applyTranslations();
        applyLogTranslations();
        document.dispatchEvent(new CustomEvent('localechange', { detail: { lang } }));
    }

    function applyTranslations() {
        $$('[data-i18n]').forEach((el) => {
            const key = el.getAttribute('data-i18n');
            if (key) el.textContent = t(key);
        });
        $$('[data-i18n-attr]').forEach((el) => {
            const spec = el.getAttribute('data-i18n-attr');
            if (!spec) return;
            spec.split(';').forEach((part) => {
                const [attr, key] = part.split('|');
                if (attr && key) el.setAttribute(attr, t(key));
            });
        });
        updateWorkspaceChrome();
        revealSelectedLocalTab(document.querySelector('.tabs'));
    }

    function applyLogTranslations() {
        const container = $('logs-container');
        if (!container) return;
        container.innerHTML = '';
        for (const entry of state.logs) {
            const renderKeyed = window.cfui.renderKeyedLogLine;
            if (renderKeyed) renderKeyed(entry); else {
                /* fallback before app-logs loads */
                const row = document.createElement('div');
                row.className = `line ${entry.level}`;
                const ts = document.createElement('span');
                ts.className = 'ts';
                ts.textContent = window.cfui.formatTime(entry.ts);
                const msg = document.createElement('span');
                msg.className = 'msg';
                msg.textContent = t(entry.key, entry.params);
                row.append(ts, msg);
                container.appendChild(row);
            }
        }
        container.scrollTop = container.scrollHeight;
    }

    /* ---- Theme ---- */

    function initTheme() {
        document.documentElement.setAttribute('data-theme', state.currentTheme);
        $('theme-btn').setAttribute('aria-pressed', String(state.currentTheme === 'dark'));
    }

    function toggleTheme(event) {
        $('theme-btn').toggleAttribute('data-animate', event?.detail > 0);
        state.currentTheme = state.currentTheme === 'light' ? 'dark' : 'light';
        initTheme();
        localStorage.setItem('theme', state.currentTheme);
    }

    /* ---- Dialog ---- */

    const inertDialogSiblings = new Set();

    function syncDialogBackground() {
        for (const sibling of inertDialogSiblings) sibling.inert = false;
        inertDialogSiblings.clear();

        for (let branch = state.activeDialog; branch && branch !== document.body; branch = branch.parentElement) {
            for (const sibling of branch.parentElement.children) {
                if (sibling === branch || sibling.id === 'toast-viewport' || sibling.inert) continue;
                sibling.inert = true;
                inertDialogSiblings.add(sibling);
            }
        }
        document.body.classList.toggle('modal-open', !!state.activeDialog);
    }

    function dialogControls(dialog) {
        return $$('a[href], button, input, select, textarea, summary, [tabindex]', dialog)
            .filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0);
    }

    function openDialog(dialog, options = {}) {
        if (!dialog) return;
        if (state.activeDialog === dialog) {
            options.initialFocus?.focus({ preventScroll: true });
            return;
        }
        if (state.activeDialog) {
            if (options.stack) {
                state.dialogStack.push({ dialog: state.activeDialog, lastFocused: state.lastFocused });
            } else {
                closeDialog(state.activeDialog);
            }
        }
        state.lastFocused = document.activeElement;
        state.activeDialog = dialog;
        dialog.hidden = false;
        syncDialogBackground();
        const controls = dialogControls(dialog);
        const target = options.initialFocus || controls.find((el) => el.matches('input, select, textarea')) || controls[0];
        if (!target) dialog.tabIndex = -1;
        (target || dialog).focus({ preventScroll: true });
    }

    function closeDialog(dialog) {
        if (!dialog || dialog.hidden) return;
        const focusTarget = state.lastFocused;
        const wasActive = state.activeDialog === dialog;
        dialog.hidden = true;
        if (dialog.id === 'confirm-dialog' && state.confirmResolver) {
            state.confirmResolver(false);
            state.confirmResolver = null;
        }
        if (!wasActive) {
            const index = state.dialogStack.findIndex((entry) => entry.dialog === dialog);
            if (index >= 0) {
                const [closed] = state.dialogStack.splice(index, 1);
                const next = state.dialogStack[index];
                if (next) next.lastFocused = closed.lastFocused;
                else state.lastFocused = closed.lastFocused;
            }
            return;
        }

        const previous = state.dialogStack.pop();
        state.activeDialog = previous?.dialog || null;
        state.lastFocused = previous?.lastFocused || null;
        syncDialogBackground();
        if (state.activeDialog) {
            if (state.activeDialog.contains(focusTarget)) focusTarget?.focus();
            if (!state.activeDialog.contains(document.activeElement)) dialogControls(state.activeDialog)[0]?.focus();
        } else if (focusTarget?.focus) {
            focusTarget.focus();
        }
    }

    function closeAllDialogs() {
        let hadOpenDialog = false;
        $$('.modal-backdrop').forEach((dialog) => {
            if (!dialog.hidden) hadOpenDialog = true;
            dialog.hidden = true;
        });
        state.activeDialog = null;
        state.dialogStack = [];
        state.lastFocused = null;
        syncDialogBackground();
        if (state.confirmResolver) {
            state.confirmResolver(false);
            state.confirmResolver = null;
        }
        return hadOpenDialog;
    }

    function prepareConfirm({ title, message, okText, okClass = 'btn--danger' }) {
        const dialog = $('confirm-dialog');
        if (!dialog) return null;
        if (state.confirmResolver) state.confirmResolver(false);
        $('confirm-title').textContent = title || t('confirm_title');
        $('confirm-message').textContent = message || '';
        $('confirm-ok').className = `btn ${okClass}`;
        $('confirm-ok-text').textContent = okText || t('confirm');
        const optionBody = $('confirm-option-body');
        if (optionBody) optionBody.hidden = true;
        return dialog;
    }

    function confirm(options) {
        return new Promise((resolve) => {
            const dialog = prepareConfirm(options);
            if (!dialog) return resolve(false);
            state.confirmResolver = resolve;
            openDialog(dialog, { stack: true, initialFocus: $('confirm-cancel') });
        });
    }

    function confirmWithOption({ optionLabel, optionChecked = true, ...options }) {
        return new Promise((resolve) => {
            const dialog = prepareConfirm(options);
            if (!dialog) return resolve({ confirmed: false, optionChecked });
            const optionBody = $('confirm-option-body');
            const option = $('confirm-option');
            if (optionBody) optionBody.hidden = false;
            if (option) option.checked = !!optionChecked;
            $('confirm-option-label').textContent = optionLabel || '';
            state.confirmResolver = (confirmed) => resolve({
                confirmed,
                optionChecked: option ? option.checked : !!optionChecked,
            });
            openDialog(dialog, { stack: true, initialFocus: $('confirm-cancel') });
        });
    }

    /* ---- Workspace routing + local tabs ---- */

    function normalizeWorkspace(value) {
        return value === 'cloudflare' ? 'cloudflare' : 'local';
    }

    function workspaceFromPath(pathname = window.location.pathname) {
        const path = pathname.replace(/\/+$/, '') || '/';
        if (path === '/cloudflare' || path.startsWith('/cloudflare/')) return 'cloudflare';
        if (path === '/local' || path.startsWith('/local/')) return 'local';
        return '';
    }

    function defaultWorkspace() {
        return state.features?.mode === 'oauth' ? 'cloudflare' : 'local';
    }

    function workspacePath(workspace) {
        return normalizeWorkspace(workspace) === 'cloudflare' ? '/cloudflare' : '/local';
    }

    function currentWorkspace() {
        return normalizeWorkspace(state.workspace);
    }

    function updateWorkspaceChrome() {
        const workspace = currentWorkspace();
        const titleKey = workspace === 'cloudflare' ? 'oauth_console_title' : 'app_title';
        document.title = t(titleKey);
    }

    function visibleLocalTabs() {
        return $$('.tab').filter((tab) => tab.dataset.tab !== 'oauth' && !tab.hidden);
    }

    function revealLocalTab(list, tab) {
        if (!tab) return;
        const { left, right } = tab.getBoundingClientRect();
        const bounds = list.getBoundingClientRect();
        if (left < bounds.left) list.scrollLeft += left - bounds.left;
        else if (right > bounds.right) list.scrollLeft += right - bounds.right;
    }

    function revealSelectedLocalTab(list) {
        if (list?.clientWidth) revealLocalTab(list, list.querySelector('[aria-selected="true"]'));
    }

    function activateTab(name) {
        if (name === 'oauth') {
            setWorkspace('cloudflare');
            return true;
        }
        const tab = visibleLocalTabs().find((candidate) => candidate.dataset.tab === name);
        if (!tab) return false;
        if (currentWorkspace() !== 'local') setWorkspace('local');
        $$('.tab').forEach((t_) => {
            const sel = t_ === tab;
            t_.setAttribute('aria-selected', String(sel));
            t_.tabIndex = sel ? 0 : -1;
        });
        $$('.tab-panel').forEach((p) => { p.hidden = p.id !== `panel-${name}`; });
        revealLocalTab(tab.parentElement, tab);
        state.localTab = name;
        localStorage.setItem('lastLocalTab', name);
        localStorage.setItem('lastTab', name);
        document.dispatchEvent(new CustomEvent('tabchange', { detail: { name } }));
        return true;
    }

    function activateDefaultLocalTab() {
        const candidates = [
            localStorage.getItem('lastLocalTab'),
            localStorage.getItem('lastTab') === 'oauth' ? '' : localStorage.getItem('lastTab'),
            'local',
        ].filter(Boolean);
        for (const name of candidates) {
            if (activateTab(name)) return;
        }
        const first = visibleLocalTabs()[0];
        if (first) activateTab(first.dataset.tab);
    }

    function applyWorkspacePanels() {
        const workspace = currentWorkspace();
        document.documentElement.dataset.workspace = workspace;
        updateWorkspaceChrome();
        if (workspace === 'cloudflare') {
            $$('.tab').forEach((tab) => {
                tab.setAttribute('aria-selected', 'false');
                tab.tabIndex = -1;
            });
            $$('.tab-panel').forEach((panel) => { panel.hidden = panel.id !== 'panel-oauth'; });
            localStorage.setItem('workspace', 'cloudflare');
            document.dispatchEvent(new CustomEvent('tabchange', { detail: { name: 'oauth' } }));
            return;
        }
        localStorage.setItem('workspace', 'local');
        const oauthPanel = $('panel-oauth');
        if (oauthPanel) oauthPanel.hidden = true;
        activateDefaultLocalTab();
    }

    function setWorkspace(workspace, options = {}) {
        const next = normalizeWorkspace(workspace);
        const previous = currentWorkspace();
        state.workspace = next;
        if (previous !== next) closeAllDialogs();
        applyWorkspacePanels();
        if (options.updateRoute !== false) {
            const target = workspacePath(next);
            const currentPath = window.location.pathname.replace(/\/+$/, '') || '/';
            if (currentPath !== target) {
                const method = options.replace ? 'replaceState' : 'pushState';
                history[method]({ workspace: next }, '', target);
            }
        }
        if (previous !== next) {
            document.dispatchEvent(new CustomEvent('workspacechange', { detail: { workspace: next } }));
        }
    }

    function syncWorkspaceFromRoute(options = {}) {
        const explicit = workspaceFromPath();
        const workspace = explicit || defaultWorkspace();
        setWorkspace(workspace, { updateRoute: false });
        if (!explicit && options.replaceDefault && workspace === 'cloudflare') {
            history.replaceState({ workspace }, '', workspacePath(workspace));
        }
        return workspace;
    }

    function restoreLastTab() {
        return syncWorkspaceFromRoute({ replaceDefault: true });
    }

    /* ---- Language menu ---- */

    function openLangMenu(event) {
        const menu = $('lang-menu');
        if (!menu) return;
        menu.toggleAttribute('data-animate', event?.detail > 0);
        $$('[data-lang]', menu).forEach((b) => {
            b.setAttribute('aria-pressed', String(b.dataset.lang === state.currentLang));
        });
        openDialog(menu, { initialFocus: menu.querySelector('[aria-pressed="true"]') });
    }

    /* ---- Wire document-level UI listeners ---- */

    function wireUI() {
        /* Dialog keyboard (Escape + Tab-trap) */
        document.addEventListener('keydown', (e) => {
            if (!state.activeDialog) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                if (state.activeDialog.dataset.modalStatic !== 'true') closeDialog(state.activeDialog);
                return;
            }
            if (e.key !== 'Tab') return;
            const focusable = dialogControls(state.activeDialog);
            if (!focusable.length) { e.preventDefault(); return; }
            const first = focusable[0], last = focusable[focusable.length - 1];
            const active = document.activeElement;
            if (e.shiftKey && (active === first || !focusable.includes(active))) { e.preventDefault(); last.focus(); }
            else if (!e.shiftKey && (active === last || !focusable.includes(active))) { e.preventDefault(); first.focus(); }
        });

        /* Dialog backdrop / close-button click */
        document.addEventListener('click', (e) => {
            const workspaceLink = e.target.closest('[data-workspace-link]');
            if (workspaceLink) {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                setWorkspace(workspaceLink.dataset.workspaceTarget);
                document.querySelector('.brand-name')?.focus({ preventScroll: true });
                return;
            }
            const close = e.target.closest('[data-close-dialog]');
            if (close) { e.preventDefault(); const dlg = close.closest('.modal-backdrop'); if (dlg) closeDialog(dlg); return; }
            if (e.target.classList?.contains('modal-backdrop') && e.target.dataset.modalStatic !== 'true') closeDialog(e.target);
        });

        /* Confirm OK */
        $('confirm-ok')?.addEventListener('click', () => {
            const resolver = state.confirmResolver;
            state.confirmResolver = null;
            if (resolver) resolver(true);
            closeDialog($('confirm-dialog'));
        });

        /* Tabs click */
        const localTabList = document.querySelector('.tabs');
        if (localTabList && typeof ResizeObserver === 'function') {
            const observer = new ResizeObserver(() => revealSelectedLocalTab(localTabList));
            observer.observe(localTabList);
        }
        document.addEventListener('click', (e) => {
            const tab = e.target.closest('.tab');
            if (tab && !tab.hidden) { e.preventDefault(); activateTab(tab.dataset.tab); }
        });

        /* Tabs keyboard */
        document.addEventListener('keydown', (e) => {
            if (!e.target.classList?.contains('tab')) return;
            const tabs = visibleLocalTabs();
            const index = tabs.indexOf(e.target);
            if (index < 0) return;
            let next;
            switch (e.key) {
                case 'Home': next = tabs[0]; break;
                case 'End': next = tabs.at(-1); break;
                case 'ArrowLeft': next = tabs[(index - 1 + tabs.length) % tabs.length]; break;
                case 'ArrowRight': next = tabs[(index + 1) % tabs.length]; break;
                default: return;
            }
            e.preventDefault();
            activateTab(next.dataset.tab);
            next.focus({ preventScroll: true });
        });

        /* Header actions */
        $('theme-btn')?.addEventListener('click', toggleTheme);
        $('lang-btn')?.addEventListener('click', openLangMenu);
        window.addEventListener('popstate', () => syncWorkspaceFromRoute());

        /* Language buttons */
        $$('[data-lang]').forEach((b) => {
            b.addEventListener('click', () => { loadLanguage(b.dataset.lang); closeDialog($('lang-menu')); });
        });
    }

    /* ---- Export ---- */
    const ns = window.cfui;
    ns.loadLanguage = loadLanguage;
    ns.applyTranslations = applyTranslations;
    ns.applyLogTranslations = applyLogTranslations;
    ns.initTheme = initTheme;
    ns.toggleTheme = toggleTheme;
    ns.openDialog = openDialog;
    ns.closeDialog = closeDialog;
    ns.closeAllDialogs = closeAllDialogs;
    ns.confirm = confirm;
    ns.confirmWithOption = confirmWithOption;
    ns.activateTab = activateTab;
    ns.restoreLastTab = restoreLastTab;
    ns.setWorkspace = setWorkspace;
    ns.syncWorkspaceFromRoute = syncWorkspaceFromRoute;
    ns.currentWorkspace = currentWorkspace;
    ns.wireUI = wireUI;
})();
