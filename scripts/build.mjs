#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, rmSync } from 'fs';
import { spawnSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const srcDir = join(root, 'src');
const distDir = join(root, 'dist');
const modulesDir = join(srcDir, 'modules');
const configPath = join(modulesDir, '01-config.js');
const headerPath = join(srcDir, 'userscript-header.txt');
const pkgPath = join(root, 'package.json');
const lockPath = join(root, 'package-lock.json');

const MODULE_ORDER = [
    '01-config.js',
    '02-state.js',
    '03-utils.js',
    '04-api.js',
    '05-dom.js',
    '05b-list-renderer.js',
    '06-ui.js',
    '07-core.js',
    '07b-torrent-picker.js',
    '08-subtitles.js',
    'tabs/00-index.js',
    'tabs/shared.js',
    'tabs/links.js',
    'tabs/page.js',
    'tabs/torrents.js',
    'tabs/cloud.js',
    'tabs/settings.js',
    '09-scanner.js',
    '10-media.js',
    '11-mobile.js',
    '12-init.js'
];

function readConfigVersion() {
    const configText = readFileSync(configPath, 'utf8');
    const match = configText.match(/VERSION:\s*['"]([^'"]+)['"]/);
    if (!match || !/^\d+\.\d+(?:\.\d+)?$/.test(match?.[1])) {
        console.error('01-config.js VERSION must be numeric MAJOR.MINOR or MAJOR.MINOR.PATCH');
        process.exit(1);
    }
    return match[1];
}

function syncUserscriptHeaderVersion(header, version) {
    if (!/^\/\/ @version\s+/m.test(header)) {
        console.error('userscript-header.txt missing @version line');
        process.exit(1);
    }
    return header.replace(/^(\/\/ @version\s+).+$/m, `$1${version}`);
}

function syncPackageMetadataVersion(version) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const semver = /^\d+\.\d+$/.test(version) ? `${version}.0` : version;
    if (pkg.version !== semver) {
        pkg.version = semver;
        writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
        console.log(`Synced package.json version to ${semver}`);
    }

    // Keep npm's root package metadata in lockstep. A stale root lockfile
    // version makes release artifacts harder to audit and can make npm reject
    // installs in stricter environments.
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    let lockChanged = false;
    if (lock.version !== semver) {
        lock.version = semver;
        lockChanged = true;
    }
    if (lock.packages?.[''] && lock.packages[''].version !== semver) {
        lock.packages[''].version = semver;
        lockChanged = true;
    }
    if (lockChanged) {
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
        console.log(`Synced package-lock.json version to ${semver}`);
    }
}

function collectModules() {
    const ordered = [];
    const seen = new Set();
    for (const rel of MODULE_ORDER) {
        const path = join(modulesDir, rel);
        try {
            readFileSync(path, 'utf8');
            ordered.push(rel);
            seen.add(rel);
        } catch {
            // Optional module not yet added
        }
    }
    // Append any other root-level .js modules not in order (excluding 08-tabs.js legacy)
    const rootFiles = readdirSync(modulesDir).filter((f) => f.endsWith('.js') && f !== '08-tabs.js').sort();
    for (const f of rootFiles) {
        if (!seen.has(f)) {
            ordered.push(f);
            seen.add(f);
        }
    }
    return ordered;
}

mkdirSync(distDir, { recursive: true });

const version = readConfigVersion();
let header = readFileSync(headerPath, 'utf8');
header = syncUserscriptHeaderVersion(header, version);
const css = readFileSync(join(srcDir, 'styles.css'), 'utf8');

const modules = collectModules();
// JSON.stringify produces a valid JavaScript string for every CSS character
// (including backticks and `${...}`), avoiding a malformed release bundle.
const styleBlock = `// --- Step 1: CSS via GM_addStyle ---\nGM_addStyle(${JSON.stringify(css)});\n`;
const body = modules.map((f) => readFileSync(join(modulesDir, f), 'utf8')).join('\n\n');
const iife = `(function() {\n'use strict';\n\n${styleBlock}\n${body}\n})();\n`;

const outfile = join(distDir, 'real-debrid-suite.user.js');
const temporaryOutfile = outfile + '.tmp.js';
writeFileSync(temporaryOutfile, header + '\n\n' + iife);

// Never replace the installable bundle with code Node cannot parse. This is a
// release-integrity check, not a runtime dependency on Node.
const syntaxCheck = spawnSync(process.execPath, ['--check', temporaryOutfile], { encoding: 'utf8' });
if (syntaxCheck.status !== 0) {
    rmSync(temporaryOutfile, { force: true });
    console.error(syntaxCheck.stderr || 'Generated bundle failed syntax validation');
    process.exit(1);
}
renameSync(temporaryOutfile, outfile);

// Only persist metadata after the complete generated bundle has parsed. A
// syntax error in a module must not leave a failed build with unrelated
// version/header changes staged for release.
writeFileSync(headerPath, header);
syncPackageMetadataVersion(version);

const size = Math.round(readFileSync(outfile, 'utf8').length / 1024);
console.log(`Built ${outfile} (${size} KB, ${modules.length} modules)`);

if (!readFileSync(outfile, 'utf8').includes('// @version')) {
    console.error('Build missing @version in header');
    process.exit(1);
}
