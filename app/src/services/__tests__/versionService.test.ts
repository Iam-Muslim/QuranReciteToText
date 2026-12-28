import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { versionService } from '../VersionService';

const DEFER_KEY = 'quran_recite_deferred_update';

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

function resetService(): void {
  const service = versionService as any;
  service.inFlightCheck = null;
  service.pollTimer = null;
  service.promptedVersionInSession = null;
  service.tauriUpdateInstance = null;
  versionService.currentVersion.value = '1.0.0';
  versionService.latestVersion.value = '1.0.0';
  versionService.hasUpdate.value = false;
  versionService.changelog.value = '';
  versionService.downloadUrl.value = '';
  versionService.releaseDate.value = '';
  versionService.updateState.value = 'idle';
  versionService.downloadProgress.value = 0;
  versionService.downloadedBytes.value = 0;
  versionService.totalBytes.value = 0;
  versionService.updateError.value = '';
  versionService.isNativeUpdateSupported.value = false;
  versionService.isDeferred.value = false;
}

function mockReleases(payload: unknown, status = 200) {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  } as any);
  return fetchSpy;
}

describe('VersionService', () => {
  beforeEach(() => {
    ensureMockStorage();
    localStorage.clear();
    resetService();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes and compares semver strings accurately', () => {
    expect(versionService.normalizeVersion('v1.2.3-beta.1')).toBe('1.2.3');
    expect(versionService.normalizeVersion('1.2')).toBe('1.2.0');
    expect(versionService.compareSemver('v1.2.0', '1.1.9')).toBe(1);
    expect(versionService.compareSemver('v1.10.0', '1.9.9')).toBe(1);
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

  it('finds v1.2.0 for a client still on 1.1.0', async () => {
    versionService.currentVersion.value = '1.1.0';
    const fetchSpy = mockReleases([
      { tag_name: 'v1.1.0', draft: false, prerelease: false, assets: [] },
      { tag_name: 'v1.1.1', draft: false, prerelease: false, assets: [] },
      { tag_name: 'v1.2.0', draft: false, prerelease: false, assets: [] },
    ]);

    const info = await versionService.checkForUpdates({ silent: true });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(info.hasUpdate).toBe(true);
    expect(info.latestVersion).toBe('1.2.0');
    expect(versionService.hasUpdate.value).toBe(true);
    expect(versionService.updateState.value).toBe('available');
  });

  it('ignores drafts and prereleases and picks the highest stable semver', async () => {
    mockReleases([
      { tag_name: 'v1.2.0', draft: false, prerelease: false, assets: [] },
      { tag_name: 'v1.3.0', draft: true, prerelease: false, assets: [] },
      { tag_name: 'v1.4.0', draft: false, prerelease: true, assets: [] },
      { tag_name: 'v1.1.1', draft: false, prerelease: false, assets: [] },
    ]);

    const info = await versionService.checkForUpdates({ silent: true });

    expect(info.hasUpdate).toBe(true);
    expect(info.latestVersion).toBe('1.2.0');
  });

  it('reports up to date when the installed version is the newest', async () => {
    versionService.currentVersion.value = '1.2.0';
    mockReleases([
      { tag_name: 'v1.2.0', draft: false, prerelease: false, assets: [] },
      { tag_name: 'v1.1.1', draft: false, prerelease: false, assets: [] },
    ]);

    const info = await versionService.checkForUpdates({ silent: true });

    expect(info.hasUpdate).toBe(false);
    expect(versionService.hasUpdate.value).toBe(false);
    expect(versionService.updateState.value).toBe('idle');
  });

  it('keeps silent rate-limit failures quiet but reports them on a manual check', async () => {
    mockReleases(null, 403);

    const silent = await versionService.checkForUpdates({ silent: true });
    expect(silent.hasUpdate).toBe(false);
    expect(versionService.updateError.value).toBe('');
    expect(versionService.updateState.value).toBe('idle');

    const manual = await versionService.checkForUpdates();
    expect(manual.hasUpdate).toBe(false);
    expect(versionService.updateState.value).toBe('error');
    expect(versionService.updateError.value).toContain('rate limit');
  });

  it('deduplicates concurrent checks into one request', async () => {
    const fetchSpy = mockReleases([
      { tag_name: 'v1.2.0', draft: false, prerelease: false, assets: [] },
    ]);

    const [first, second] = await Promise.all([
      versionService.checkForUpdates({ silent: true }),
      versionService.checkForUpdates({ silent: true }),
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(first.latestVersion).toBe('1.2.0');
    expect(second.latestVersion).toBe('1.2.0');
  });

  it('opens the release download page when no native updater is available', async () => {
    const url = 'https://github.com/Iam-Muslim/QuranReciteToText/releases/tag/v1.2.0';
    versionService.downloadUrl.value = url;
    const openSpy = vi.spyOn(versionService, 'openExternalUrl').mockResolvedValue();

    await versionService.downloadAndInstall();

    expect(openSpy).toHaveBeenCalledWith(url);
  });

  it('saves open work after the download and before the installer ends the app', async () => {
    const steps: string[] = [];
    (versionService as any).tauriUpdateInstance = {
      download: async (onEvent: (event: unknown) => void) => {
        onEvent({ event: 'Finished' });
        steps.push('download');
      },
      install: async () => { steps.push('install'); throw new Error('stop here'); },
    };
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await versionService.downloadAndInstall(async () => { steps.push('save'); });

    expect(steps).toEqual(['download', 'save', 'install']);
    expect(versionService.updateState.value).toBe('error');
  });

  it('ignores duplicate download requests while one is already running', async () => {
    versionService.updateState.value = 'downloading';
    versionService.downloadUrl.value = 'https://example.com/setup.exe';
    const openSpy = vi.spyOn(versionService, 'openExternalUrl').mockResolvedValue();

    await versionService.downloadAndInstall();

    expect(openSpy).not.toHaveBeenCalled();
    expect(versionService.updateState.value).toBe('downloading');
  });

  it('does not auto-prompt before an update is available', () => {
    expect(versionService.shouldAutoPrompt()).toBe(false);

    versionService.hasUpdate.value = true;
    versionService.updateState.value = 'checking';
    expect(versionService.shouldAutoPrompt()).toBe(false);

    versionService.updateState.value = 'available';
    expect(versionService.shouldAutoPrompt()).toBe(true);
  });

  it('defers only the exact version and only for 24 hours', () => {
    versionService.hasUpdate.value = true;
    versionService.latestVersion.value = '1.2.0';
    versionService.updateState.value = 'available';
    localStorage.setItem(DEFER_KEY, JSON.stringify({ version: '1.2.0', timestamp: Date.now() }));

    expect(versionService.shouldAutoPrompt()).toBe(false);

    // A newer release must not inherit the old version's deferral.
    versionService.latestVersion.value = '1.2.1';
    expect(versionService.shouldAutoPrompt()).toBe(true);

    // After the cooldown the same version may prompt again.
    versionService.latestVersion.value = '1.2.0';
    localStorage.setItem(
      DEFER_KEY,
      JSON.stringify({ version: '1.2.0', timestamp: Date.now() - 25 * 60 * 60 * 1000 }),
    );
    expect(versionService.shouldAutoPrompt()).toBe(true);
  });
});
