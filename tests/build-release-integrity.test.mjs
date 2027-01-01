import { afterEach, describe, expect, it } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandboxes = [];

function sandbox() {
    const root = mkdtempSync(join(tmpdir(), 'rdtool-build-'));
    sandboxes.push(root);
    for (const entry of ['scripts', 'src', 'package.json', 'package-lock.json']) {
        cpSync(join(repoRoot, entry), join(root, entry), { recursive: true });
    }
    return root;
}

function run(root, script) {
    return spawnSync(process.execPath, [join(root, 'scripts', script)], {
        cwd: root,
        encoding: 'utf8'
    });
}

afterEach(() => {
    for (const root of sandboxes.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('release scripts', () => {
    it('keeps the prior bundle and metadata intact when a generated bundle cannot parse', () => {
        const root = sandbox();
        const bundle = join(root, 'dist', 'real-debrid-suite.user.js');
        const header = join(root, 'src', 'userscript-header.txt');
        const pkg = join(root, 'package.json');
        const lock = join(root, 'package-lock.json');
        cpSync(join(repoRoot, 'dist'), join(root, 'dist'), { recursive: true });
        const before = {
            bundle: readFileSync(bundle, 'utf8'),
            header: readFileSync(header, 'utf8'),
            pkg: readFileSync(pkg, 'utf8'),
            lock: readFileSync(lock, 'utf8')
        };

        writeFileSync(join(root, 'src', 'modules', '12-init.js'), 'const broken = ;\n');
        const result = run(root, 'build.mjs');

        expect(result.status).not.toBe(0);
        expect(readFileSync(bundle, 'utf8')).toBe(before.bundle);
        expect(readFileSync(header, 'utf8')).toBe(before.header);
        expect(readFileSync(pkg, 'utf8')).toBe(before.pkg);
        expect(readFileSync(lock, 'utf8')).toBe(before.lock);
    });

    it('serializes CSS containing template syntax without corrupting the installable bundle', () => {
        const root = sandbox();
        const styles = join(root, 'src', 'styles.css');
        writeFileSync(styles, '.x::before { content: "`${notInterpolated}`"; }\n');

        const result = run(root, 'build.mjs');
        const bundle = readFileSync(join(root, 'dist', 'real-debrid-suite.user.js'), 'utf8');

        expect(result.status, result.stderr).toBe(0);
        expect(bundle).toContain('GM_addStyle(".x::before { content: \\"`${notInterpolated}`\\"; }\\n");');
    });

    it('does not partially overwrite modular sources when split markers are missing', () => {
        const root = sandbox();
        const dist = join(root, 'dist');
        const module = join(root, 'src', 'modules', '01-config.js');
        cpSync(join(repoRoot, 'scripts', 'split-source.mjs'), join(root, 'scripts', 'split-source.mjs'));
        rmSync(dist, { recursive: true, force: true });
        cpSync(join(repoRoot, 'dist'), dist, { recursive: true });
        const originalModule = readFileSync(module, 'utf8');
        const originalHeader = readFileSync(join(root, 'src', 'userscript-header.txt'), 'utf8');
        const originalStyles = readFileSync(join(root, 'src', 'styles.css'), 'utf8');
        writeFileSync(join(dist, 'real-debrid-suite.user.js'), [
            '// ==UserScript==', '// ==/UserScript==',
            '(function() {', "'use strict';", 'GM_addStyle(".x{}");', '})();'
        ].join('\n'));

        const result = run(root, 'split-source.mjs');

        expect(result.status).not.toBe(0);
        expect(readFileSync(module, 'utf8')).toBe(originalModule);
        expect(readFileSync(join(root, 'src', 'userscript-header.txt'), 'utf8')).toBe(originalHeader);
        expect(readFileSync(join(root, 'src', 'styles.css'), 'utf8')).toBe(originalStyles);
    });
});
