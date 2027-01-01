import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const utilsSrc = readFileSync(join(__dirname, '..', 'src', 'modules', '03-utils.js'), 'utf8');
const helperSrc = utilsSrc.slice(0, utilsSrc.indexOf('    const Updates ='));
const { isSafeRemoteUrl, isSafeHistorySourceUrl } = new Function(
    helperSrc + '\nreturn { isSafeRemoteUrl, isSafeHistorySourceUrl };'
)();

describe('external URL safety', () => {
    it.each(['https://example.test/file', 'http://example.test/file?token=abc'])(
        'allows ordinary remote URLs: %s',
        (url) => expect(isSafeRemoteUrl(url)).toBe(true)
    );

    it.each([
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///etc/passwd',
        'blob:https://example.test/id',
        'ftp://example.test/file',
        '//example.test/file',
        'not a url'
    ])('rejects unsafe or non-web URLs: %s', (url) => {
        expect(isSafeRemoteUrl(url)).toBe(false);
    });

    it('allows magnets only for the submit/retry history path', () => {
        expect(isSafeHistorySourceUrl('magnet:?xt=urn:btih:abc')).toBe(true);
        expect(isSafeHistorySourceUrl('javascript:alert(1)')).toBe(false);
    });
});
