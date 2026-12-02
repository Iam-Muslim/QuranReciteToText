import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { versionService } from '../VersionService';

function ensureMockStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockStorage,
    configurable: true,
  });
  return mockStorage;
}

describe('VersionService', () => {
  beforeEach(() => {
    ensureMockStorage();
    localStorage.clear();
    versionService.currentVersion.value = '1.0.0';
    versionService.latestVersion.value = '1.0.0';
    versionService.hasUpdate.value = false;
    versionService.changelog.value = '';
    versionService.downloadUrl.value = '';
    versionService.releaseDate.value = '';
    versionService.updateState.value = 'idle';
    versionService.updateError.value = '';
    versionService.isNativeUpdateSupported.value = false;
    versionService.isDeferred.value = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes and compares semver strings accurately', () => {
    expect(versionService.normalizeVersion('v1.2.3-beta.1')).toBe('1.2.3');
    expect(versionService.compareSemver('v1.2.0', '1.1.9')).toBe(1);
    expect(versionService.compareSemver('1.0.0', 'v1.0.0')).toBe(0);
    expect(versionService.compareSemver('1.0.0', '1.0.1')).toBe(-1);
  });

  it('detects newer GitHub Release and selects platform installer asset when available', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          tag_name: 'v1.2.0',
          draft: false,
          prerelease: false,
          body: 'Auto-update fixes',
          published_at: '2026-12-01T00:00:00Z',
          html_url: 'https://github.com/Iam-Muslim/QuranReciteToText/releases/tag/v1.2.0',
          assets: [
            {
              name: 'QuranRecite2Text.Windows.exe',
              browser_download_url:
                'https://github.com/Iam-Muslim/QuranReciteToText/releases/download/v1.2.0/QuranRecite2Text.Windows.exe',
            },
            {
              name: 'QuranRecite2Text.Windows.exe.sig',
              browser_download_url:
                'https://github.com/Iam-Muslim/QuranReciteToText/releases/download/v1.2.0/QuranRecite2Text.Windows.exe.sig',
            },
          ],
        },
      ],
    } as any);

    const info = await versionService.checkForUpdates();

    expect(info.hasUpdate).toBe(true);
    expect(info.latestVersion).toBe('1.2.0');
    expect(versionService.updateState.value).toBe('available');
    expect(versionService.shouldAutoPrompt()).toBe(true);
    expect(versionService.formatWindowTitle()).toBe('Quran Recite2Text — Update v1.2.0 Available');
  });

  it('suppresses auto-prompt and updates window title state when user chooses Later', async () => {
    versionService.hasUpdate.value = true;
    versionService.latestVersion.value = '1.3.0';
    versionService.updateState.value = 'available';

    expect(versionService.shouldAutoPrompt()).toBe(true);

    versionService.deferCurrentUpdate();

    expect(versionService.isDeferred.value).toBe(true);
    expect(versionService.shouldAutoPrompt()).toBe(false);
    expect(versionService.formatWindowTitle()).toBe('Quran Recite2Text — Update v1.3.0 Pending');

    // A brand-new version should re-enable auto-prompting and reset active deferral on next check
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          tag_name: 'v1.4.0',
          draft: false,
          prerelease: false,
          body: 'Newer release',
          html_url: 'https://github.com/Iam-Muslim/QuranReciteToText/releases/tag/v1.4.0',
          assets: [],
        },
      ],
    } as any);

    await versionService.checkForUpdates();
    expect(versionService.isDeferred.value).toBe(false);
    expect(versionService.shouldAutoPrompt()).toBe(true);
  });

  it('reports explicit error on manual check failure but stays quiet on silent check', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network offline'));

    const silentResult = await versionService.checkForUpdates({ silent: true });
    expect(silentResult.error).toBeUndefined();
    expect(versionService.updateState.value).toBe('idle');

    const manualResult = await versionService.checkForUpdates();
    expect(manualResult.error).toContain('Network offline');
    expect(versionService.updateState.value).toBe('error');
  });

  it('fast-paths offline checks without blocking startup and recovers via clearUpdateError', async () => {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      value: false,
      configurable: true,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const silentOffline = await versionService.checkForUpdates({ silent: true });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(silentOffline.error).toBeUndefined();
      expect(versionService.updateState.value).toBe('idle');

      const manualOffline = await versionService.checkForUpdates();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(manualOffline.error).toContain('Offline');
      expect(versionService.updateState.value).toBe('error');

      // Preserves known pending update state when an error is cleared
      versionService.hasUpdate.value = true;
      versionService.latestVersion.value = '1.5.0';
      versionService.clearUpdateError();
      expect(versionService.updateError.value).toBe('');
      expect(versionService.updateState.value).toBe('available');
    } finally {
      Object.defineProperty(globalThis.navigator, 'onLine', {
        value: true,
        configurable: true,
      });
    }
  });

  it('handles GitHub server 503 outage and AbortError timeouts gracefully', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 503,
    } as any);

    const outageResult = await versionService.checkForUpdates();
    expect(outageResult.error).toContain('HTTP 503');
    expect(versionService.updateState.value).toBe('error');

    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(abortErr);

    const timeoutResult = await versionService.checkForUpdates();
    expect(timeoutResult.error).toContain('timed out');
    expect(versionService.updateState.value).toBe('error');
  });
});
