import { afterEach, describe, expect, it, vi } from 'vitest';
import { verifyHfConnection } from '../cloudDataset';

function stubFetch(handler: (url: string) => Response) {
  const mock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => handler(String(input)));
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Hugging Face dataset connection probe', () => {
  it('checks a public dataset without a token', async () => {
    const mock = stubFetch(url => {
      expect(url).toBe('https://huggingface.co/api/datasets/owner/public-dataset');
      return new Response('{}', { status: 200 });
    });

    const status = await verifyHfConnection(
      'owner/public-dataset',
      '',
      undefined,
      { requireToken: false },
    );

    expect(status.ok).toBe(true);
    expect(status.repoExists).toBe(true);
    expect(status.repo).toBe('owner/public-dataset');
    expect(mock).toHaveBeenCalledTimes(1);
    const init = mock.mock.calls[0][1];
    expect(init?.headers).toEqual({});
  });

  it('reports a missing public dataset instead of pretending it exists', async () => {
    stubFetch(() => new Response('', { status: 404 }));

    const status = await verifyHfConnection(
      'owner/missing-dataset',
      '',
      undefined,
      { requireToken: false },
    );

    expect(status.ok).toBe(true);
    expect(status.repoExists).toBe(false);
    expect(status.repo).toBe('owner/missing-dataset');
    expect(status.error).toBeUndefined();
  });

  it('explains that a private dataset needs a token', async () => {
    stubFetch(() => new Response('', { status: 401 }));

    const status = await verifyHfConnection(
      'owner/private-dataset',
      '',
      undefined,
      { requireToken: false },
    );

    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/private|token/i);
  });

  it('validates the token and finds the dataset when a token is provided', async () => {
    stubFetch(url => {
      if (url.endsWith('/api/whoami-v2')) {
        return new Response(JSON.stringify({ name: 'alice' }), { status: 200 });
      }
      if (url.endsWith('/api/datasets/owner/dataset')) {
        return new Response('{}', { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    });

    const status = await verifyHfConnection(
      'owner/dataset',
      'hf_valid_token',
      undefined,
      { requireToken: false },
    );

    expect(status.ok).toBe(true);
    expect(status.repoExists).toBe(true);
    expect(status.user).toBe('alice');
  });

  it('rejects an invalid token even when the dataset is public', async () => {
    stubFetch(url => {
      if (url.endsWith('/api/whoami-v2')) {
        return new Response('', { status: 401 });
      }
      return new Response('{}', { status: 200 });
    });

    const status = await verifyHfConnection(
      'owner/dataset',
      'hf_invalid_token',
      undefined,
      { requireToken: false },
    );

    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/rejected the token/i);
  });

  it('keeps the upload path token requirement unchanged', async () => {
    const mock = stubFetch(() => new Response('{}', { status: 200 }));

    const status = await verifyHfConnection('owner/dataset', '');

    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/token/i);
    expect(mock).not.toHaveBeenCalled();
  });

  it('never falls back to the built-in dataset for an explicit empty input', async () => {
    const mock = stubFetch(() => new Response('{}', { status: 200 }));

    const status = await verifyHfConnection(
      '',
      '',
      undefined,
      { requireToken: false },
    );

    expect(status.ok).toBe(false);
    expect(status.error).toMatch(/enter a hugging face dataset/i);
    expect(mock).not.toHaveBeenCalled();
  });
});
