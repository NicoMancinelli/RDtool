import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const configSrc = readFileSync(join(__dirname, '..', 'src', 'modules', '01-config.js'), 'utf8');

function loadConfig() {
    globalThis.State = { settings: { useApiHostRegex: false, customHosts: '' }, dynamicHosts: [], apiHostRegex: null };
    globalThis.GM_getValue = () => '';
    globalThis.GM_setValue = () => {};
    return new Function(configSrc.replace('const Config =', 'var Config =') + '\nreturn Config;')();
}

let Config;
beforeEach(() => { Config = loadConfig(); });

describe('Config host regex resilience', () => {
    it('recognizes built-in host paths but skips bare homepages', () => {
        const regex = Config.getActiveRegex();
        expect(regex.test('https://mediafire.com/file/1234567890abcde/movie.mkv')).toBe(true);
        expect(regex.test('https://mediafire.com/')).toBe(false);
    });

    it('requires a path for dynamic bare domains', () => {
        globalThis.State.dynamicHosts = ['example-host.test'];
        const regex = Config.getActiveRegex();
        expect(regex.test('https://example-host.test/')).toBe(false);
        expect(regex.test('https://example-host.test/file/abc')).toBe(true);
    });

    it('compiles API regex payloads from string, object, and slash-delimited array forms', () => {
        expect(Config.compileApiHostRegex(['/foo\\.test/file/', '/bar\\.test/d/']).test('https://bar.test/d/a')).toBe(true);
        expect(Config.compileApiHostRegex({ regex: 'baz\\.test' }).test('https://baz.test/a')).toBe(true);
        expect(Config.compileApiHostRegex('qux\\.test').test('https://qux.test/a')).toBe(true);
    });

    it('rejects invalid API regex payloads without throwing', () => {
        expect(Config.compileApiHostRegex(['['])).toBeNull();
        expect(Config.compileApiHostRegex([])).toBeNull();
    });

    it('falls back to built-in hosts when a saved custom pattern is malformed', () => {
        globalThis.State.settings.customHosts = '[';
        expect(() => Config.getActiveRegex()).not.toThrow();
        expect(Config.getActiveRegex().test('https://pixeldrain.com/u/abc')).toBe(true);
    });
});

describe('Config shortcut matching', () => {
    it('matches exactly the requested modifiers and key case-insensitively', () => {
        expect(Config.matchesShortcut({ altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, key: 'R' }, 'Alt + r')).toBe(true);
        expect(Config.matchesShortcut({ altKey: true, ctrlKey: true, shiftKey: false, metaKey: false, key: 'r' }, 'alt+r')).toBe(false);
    });

    it('supports command aliases and rejects shortcuts with no key', () => {
        expect(Config.matchesShortcut({ altKey: false, ctrlKey: false, shiftKey: false, metaKey: true, key: 'k' }, 'command+k')).toBe(true);
        expect(Config.matchesShortcut({ altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, key: 'r' }, 'alt')).toBe(false);
    });
});

describe('Config API-key storage', () => {
    it('uses GM storage and removes, rather than reads, the legacy page-local backup', () => {
        globalThis.GM_getValue = () => 'safe-gm-token';
        const removeItem = vi.fn();
        globalThis.localStorage = { getItem: vi.fn(() => 'exposed-page-token'), removeItem };
        Config = loadConfig();
        globalThis.GM_getValue = () => 'safe-gm-token';

        expect(Config.getKey()).toBe('safe-gm-token');
        expect(removeItem).toHaveBeenCalledWith('rd_api_key_backup');
        expect(globalThis.localStorage.getItem).not.toHaveBeenCalled();
    });
});
