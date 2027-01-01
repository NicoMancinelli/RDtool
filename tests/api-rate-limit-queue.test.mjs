import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const apiSrc = readFileSync(join(__dirname, '..', 'src', 'modules', '04-api.js'), 'utf8');
const marker = '_torrentHostCache:';
const head = apiSrc.slice(0, apiSrc.indexOf(marker)).replace(/,\s*$/, '\n') + '};';
const API = new Function(head.replace('const API =', 'var API =') + '\nreturn API;')();

beforeEach(() => {
    globalThis.State = { apiKey: 'test-key', settings: { apiRateLimit: '1' } };
    globalThis.Config = { clearKey: () => {} };
    API._queue = [];
    API._activeCount = 0;
});
afterEach(() => vi.useRealTimers());

describe('API queued retries', () => {
    it('retries a rate-limited request at a concurrency limit of one without self-queue deadlock', async () => {
        vi.useFakeTimers();
        const requests = [];
        globalThis.GM_xmlhttpRequest = vi.fn((options) => requests.push(options));

        const result = API.get('/user');
        expect(requests).toHaveLength(1);

        requests[0].onload({ status: 429, responseText: '', responseHeaders: 'Retry-After: 1' });
        await vi.advanceTimersByTimeAsync(1000);
        expect(requests).toHaveLength(2);

        requests[1].onload({ status: 200, responseText: '{"username":"ok"}', responseHeaders: '' });
        await expect(result).resolves.toEqual({ ok: true, data: { username: 'ok' } });
    });

    it('does not send a queued request under a replacement API key', async () => {
        vi.useFakeTimers();
        const requests = [];
        globalThis.GM_xmlhttpRequest = vi.fn((options) => requests.push(options));

        const first = API.get('/first');
        const queued = API.get('/queued');
        expect(requests).toHaveLength(1);
        expect(requests[0].headers.Authorization).toBe('Bearer test-key');

        globalThis.State.apiKey = 'replacement-key';
        requests[0].onload({ status: 200, responseText: '{}', responseHeaders: '' });
        await vi.advanceTimersByTimeAsync(250);

        await expect(first).resolves.toEqual({ ok: true, data: {} });
        await expect(queued).resolves.toMatchObject({ ok: false, errorType: 'stale' });
        expect(requests).toHaveLength(1);
    });
});
