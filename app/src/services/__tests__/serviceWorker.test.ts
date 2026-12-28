import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ORIGIN = 'https://app.test';
const source = readFileSync(resolve(process.cwd(), 'public', 'sw.js'), 'utf8');

const absolute = (request: string | { url: string }) =>
  new URL(typeof request === 'string' ? request : request.url, ORIGIN).href;

class MemoryCache {
  entries = new Map<string, Response>();
  async match(request: string | { url: string }) { return this.entries.get(absolute(request))?.clone(); }
  async put(request: string | { url: string }, response: Response) { this.entries.set(absolute(request), response); }
  async delete(request: string | { url: string }) { return this.entries.delete(absolute(request)); }
  async keys() { return [...this.entries.keys()].map(url => ({ url })); }
  async addAll() {}
}

let cache: MemoryCache;
let network: ReturnType<typeof vi.fn>;
let onFetch: (event: unknown) => void;
let onInstall: (event: unknown) => void;

function page(body: string): Response {
  return new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

function script(body: string): Response {
  return new Response(body, { headers: { 'content-type': 'text/javascript' } });
}

async function request(path: string, mode = 'cors'): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  let answer!: Promise<Response>;
  onFetch({
    request: { url: `${ORIGIN}${path}`, method: 'GET', mode, destination: '' },
    respondWith: (value: Promise<Response>) => { answer = value; },
    waitUntil: (value: Promise<unknown>) => { pending.push(value); },
  });
  const response = await answer;
  await Promise.all(pending);
  await new Promise(done => setTimeout(done, 0));
  return response;
}

beforeEach(() => {
  cache = new MemoryCache();
  network = vi.fn();
  const handlers = new Map<string, (event: unknown) => void>();
  const scope = {
    location: { origin: ORIGIN },
    addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
    skipWaiting: async () => {},
  };
  const caches = { open: async () => cache, match: (req: string | { url: string }) => cache.match(req) };
  new Function('self', 'caches', 'fetch', source)(scope, caches, network);
  onFetch = handlers.get('fetch')!;
  onInstall = handlers.get('install')!;
});

describe('offline service worker', () => {
  it('starts offline with the page and scripts of the last visit', async () => {
    network.mockResolvedValueOnce(page('v1')).mockResolvedValueOnce(script('code'));
    await request('/', 'navigate');
    await request('/assets/index-1.js');

    network.mockRejectedValue(new TypeError('offline'));
    expect(await (await request('/', 'navigate')).text()).toBe('v1');
    expect(await (await request('/assets/index-1.js')).text()).toBe('code');
  });

  it('starts offline after a single visit', async () => {
    await cache.put('/index.html', page('<script src="/assets/index-1.js"></script><link href="/assets/index-1.css">'));
    network.mockImplementation(async (url: string) => (url.startsWith('/assets/') ? script(url) : new Response('', { status: 404 })));
    let installed!: Promise<unknown>;
    onInstall({ waitUntil: (value: Promise<unknown>) => { installed = value; } });
    await installed;

    network.mockRejectedValue(new TypeError('offline'));
    expect(await (await request('/assets/index-1.js')).text()).toBe('/assets/index-1.js');
    expect(await (await request('/assets/index-1.css')).text()).toBe('/assets/index-1.css');
  });

  it('opens a riwayah offline that was opened before, and prefers the newest copy', async () => {
    network.mockResolvedValueOnce(script('old')).mockResolvedValueOnce(script('new'));
    await request('/riwayat/warsh/verses.json');
    expect(await (await request('/riwayat/warsh/verses.json')).text()).toBe('new');
    network.mockRejectedValue(new TypeError('offline'));
    expect(await (await request('/riwayat/warsh/verses.json')).text()).toBe('new');
  });

  it('removes the scripts of the previous version', async () => {
    network.mockResolvedValueOnce(page('v1')).mockResolvedValueOnce(script('old'));
    await request('/', 'navigate');
    await request('/assets/index-1.js');
    network.mockResolvedValueOnce(page('v2'));
    await request('/', 'navigate');
    expect([...cache.entries.keys()]).toEqual([`${ORIGIN}/`, `${ORIGIN}/index.html`]);
  });

  it('precaches the new version scripts when the page changes and drops old ones', async () => {
    network.mockResolvedValueOnce(page('<script src="/assets/old.js"></script>'))
      .mockResolvedValueOnce(script('old'));
    await request('/', 'navigate');
    await request('/assets/old.js');

    network.mockResolvedValueOnce(page('<script src="/assets/new.js"></script>'))
      .mockResolvedValueOnce(script('new'));
    await request('/', 'navigate');

    expect([...cache.entries.keys()].sort()).toEqual([
      `${ORIGIN}/`,
      `${ORIGIN}/assets/new.js`,
      `${ORIGIN}/index.html`,
    ]);
  });

  it('never stores the HTML page in place of a missing script', async () => {
    network.mockResolvedValueOnce(page('not found page')).mockResolvedValueOnce(script('code'));
    await request('/assets/index-2.js');
    expect(await (await request('/assets/index-2.js')).text()).toBe('code');
  });

  it('answers with a network error instead of nothing when a file is not available', async () => {
    network.mockRejectedValue(new TypeError('offline'));
    expect((await request('/riwayat/x.json')).type).toBe('error');
    expect((await request('/', 'navigate')).type).toBe('error');
  });
});
