import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configSrc = readFileSync(join(root, 'src/modules/01-config.js'), 'utf8');
const utilsSrc = readFileSync(join(root, 'src/modules/03-utils.js'), 'utf8');

function loadConfig() {
    globalThis.State = { settings: { useApiHostRegex: false, customHosts: '' }, dynamicHosts: [], apiHostRegex: null };
    globalThis.GM_getValue = () => '';
    globalThis.GM_setValue = () => {};
    return new Function(configSrc.replace('const Config =', 'var Config =') + '\nreturn Config;')();
}

let Config;
beforeEach(() => { Config = loadConfig(); });

describe('adversarial persisted configuration', () => {
    it('treats dynamic API host names literally', () => {
        globalThis.State.dynamicHosts = ['files+.example(test)'];
        const regex = Config.getActiveRegex();
        expect(regex.test('https://files+.example(test)/abc')).toBe(true);
        expect(regex.test('https://filesZZ.exampletest/abc')).toBe(false);
    });

    it('does not crash when a corrupt custom-host setting is not a string', () => {
        globalThis.State.settings.customHosts = { split: null };
        expect(() => Config.getActiveRegex()).not.toThrow();
    });

    it('restores defaults for wrong-type saved setting values', () => {
        const helper = utilsSrc.match(/function migrateSettings\(raw\)[ ]\{[\s\S]*?\n {4}\}/)?.[0];
        expect(helper).toBeTruthy();
        const migrate = new Function('Config', helper + '\nreturn migrateSettings;')({
            defaultSettings: { hijack: false, cloudLimit: '100', queueConcurrency: '3' }
        });
        expect(migrate({ hijack: 'yes', cloudLimit: 100, queueConcurrency: {} })).toEqual({
            hijack: false, cloudLimit: '100', queueConcurrency: '3'
        });
    });
});
