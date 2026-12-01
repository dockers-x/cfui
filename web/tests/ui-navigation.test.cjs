const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../dist/js/app-ui.js'), 'utf8');

test('changing language reveals the selected local tab when earlier labels grow', async () => {
    let precedingWidth = 60;
    const translatedTab = {
        getAttribute: () => 'remote_tunnel_tab',
        set textContent(value) {
            assert.equal(value, 'Remote Tunnel Manager');
            precedingWidth = 90;
        },
    };
    const selectedTab = {
        getBoundingClientRect() {
            const left = precedingWidth - tabList.scrollLeft;
            return { left, right: left + 40 };
        },
    };
    const tabList = {
        scrollLeft: 0,
        clientWidth: 100,
        querySelector: () => selectedTab,
        getBoundingClientRect: () => ({ left: 0, right: 100 }),
    };
    const state = { workspace: 'local' };
    const cfui = {
        state,
        $: () => null,
        $$: (selector) => selector === '[data-i18n]' ? [translatedTab] : [],
        t: (key) => state.translations[key] || key,
    };
    const document = { documentElement: {}, querySelector: () => tabList, dispatchEvent() {} };
    vm.runInNewContext(source, {
        window: { cfui }, document, localStorage: { setItem() {} }, CustomEvent: class {},
        fetch: async () => ({ ok: true, json: async () => ({ remote_tunnel_tab: 'Remote Tunnel Manager' }) }),
    });

    await cfui.loadLanguage('en');

    assert.equal(tabList.scrollLeft, 30);
    assert.equal(selectedTab.getBoundingClientRect().right, tabList.getBoundingClientRect().right);
});
