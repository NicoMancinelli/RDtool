// @vitest-environment jsdom
/* global document */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const scannerSrc = readFileSync(join(__dirname, '..', 'src', 'modules', '09-scanner.js'), 'utf8');

function loadScanner() {
    const State = {
        settings: { maxLinksPerScan: 20, inlinePageIcons: false },
        scannedLinksMap: new Map(),
        pageCollapsedDomains: new Set(),
        liveHosts: {},
        isExpanded: false
    };
    const Config = { hostRegex: /supported\.example\/file\// };
    const UI = { updateBadge() {}, updateFabVisibility() {} };
    const Tabs = { Page: { refresh() {} } };
    const DOM = {};
    const fn = new Function('State', 'Config', 'UI', 'Tabs', 'DOM', 'API', 'GM_setValue', scannerSrc
        .replace(/^const Scanner = /m, 'var Scanner = ') + '\nreturn Scanner;');
    return { Scanner: fn(State, Config, UI, Tabs, DOM, {}, () => {}), State };
}

describe('Scanner bounded passes', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    it('marks irrelevant links and continues past a capped scan to find later supported links', () => {
        const { Scanner, State } = loadScanner();
        const scheduled = [];
        Scanner._scheduleScan = (delay) => scheduled.push(delay);

        for (let i = 0; i < 20; i++) {
            const link = document.createElement('a');
            link.href = 'https://ordinary.example/page/' + i;
            document.body.append(link);
        }
        const supported = document.createElement('a');
        supported.href = 'https://supported.example/file/movie';
        document.body.append(supported);

        Scanner._scanDocument(document);
        expect(document.querySelectorAll('[data-rd-scanned]').length).toBe(20);
        expect(State.scannedLinksMap.size).toBe(0);
        expect(scheduled).toEqual([50]);

        Scanner._scanDocument(document);
        expect(State.scannedLinksMap.has(supported.href)).toBe(true);
        expect(supported.dataset.rdScanned).toBe('true');
    });

    it('rescans an SPA-recycled anchor when its href changes', () => {
        const { Scanner } = loadScanner();
        const scheduled = [];
        Scanner._scheduleScan = (delay) => scheduled.push(delay);
        const link = document.createElement('a');
        link.dataset.rdScanned = 'true';
        link.className = 'rd-processed';
        const icon = document.createElement('span');
        icon.className = 'rd-inline-icon';
        document.body.append(link, icon);

        Scanner._handleMutations([{ type: 'attributes', attributeName: 'href', target: link }]);
        expect(link.hasAttribute('data-rd-scanned')).toBe(false);
        expect(link.classList.contains('rd-processed')).toBe(false);
        expect(icon.isConnected).toBe(false);
        expect(scheduled).toHaveLength(1);
    });
});
