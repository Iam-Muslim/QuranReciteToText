/**
 * Version & Auto-Updater Service
 * Integrates Tauri v2 signed native updater (GitHub Releases `latest.json`)
 * with GitHub Releases REST API fallback, persistent "Later" deferral, and
 * native OS window title + top navbar update notifications.
 */

import { ref } from 'vue';
import packageJson from '../../package.json';

export interface UpdateInfo {
  hasUpdate: boolean;
  latestVersion: string;
  currentVersion: string;
  changelog: string;
  downloadUrl?: string;
  releaseDate?: string;
  isNative?: boolean;
  error?: string;
}

export interface CheckUpdatesOptions {
  /** When true, network errors keep state non-intrusive instead of setting UI error state. */
  silent?: boolean;
}

export type UpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'done'
  | 'error';

const REPO_OWNER = 'Iam-Muslim';
const REPO_NAME = 'QuranReciteToText';
const GITHUB_RELEASES_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=20`;
const GITHUB_RELEASES_PAGE = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
const APP_VERSION = typeof packageJson.version === 'string' ? packageJson.version : '1.1.0';
const BASE_APP_TITLE = 'Quran Recite2Text';
const DEFER_STORAGE_KEY = 'quran_recite_deferred_update';
const DEFER_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;
const GITHUB_API_TIMEOUT_MS = 12_000;

interface DeferredUpdateRecord {
  version: string;
  timestamp: number;
}

function isDesktopTauri(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).__TAURI_INTERNALS__);
}

function isNavigatorOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function selectPlatformReleaseUrl(release: any): string {
  const htmlUrl = typeof release?.html_url === 'string' ? release.html_url : GITHUB_RELEASES_PAGE;
  const assets: any[] = Array.isArray(release?.assets) ? release.assets : [];
  if (assets.length === 0) return htmlUrl;

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  const patterns = ua.includes('win')
    ? ['.exe', '.msi']
    : ua.includes('mac')
      ? ['.dmg', '.app.tar.gz']
      : ['.appimage', '.deb'];

  for (const ext of patterns) {
    const match = assets.find((asset) => {
      const name = typeof asset?.name === 'string' ? asset.name.toLowerCase() : '';
      return name.endsWith(ext) && !name.endsWith('.sig') && typeof asset?.browser_download_url === 'string';
    });
    if (match?.browser_download_url) {
      return match.browser_download_url;
    }
  }
  return htmlUrl;
}

class VersionService {
  public currentVersion = ref(APP_VERSION);
  public latestVersion = ref(APP_VERSION);
  public hasUpdate = ref(false);
  public changelog = ref('');
  public downloadUrl = ref('');
  public releaseDate = ref('');

  public updateState = ref<UpdateState>('idle');
  public downloadProgress = ref(0);
  public downloadedBytes = ref(0);
  public totalBytes = ref(0);
  public updateError = ref('');
  public isNativeUpdateSupported = ref(false);
  public isDeferred = ref(false);

  private tauriUpdateInstance: any = null;
  private inFlightCheck: Promise<UpdateInfo> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private promptedVersionInSession: string | null = null;

  /**
   * Initializes version resolution and runs an initial silent check for updates.
   */
  public async init(): Promise<UpdateInfo> {
    await this.resolveCurrentVersion();
    await this.syncWindowTitle();
    return this.checkForUpdates({ silent: true });
  }

  /**
   * Starts periodic background update polling (desktop only; safe to call once).
   */
  public startBackgroundPolling(intervalMs = DEFAULT_POLL_INTERVAL_MS): void {
    if (this.pollTimer !== null) return;
    this.pollTimer = setInterval(() => {
      void this.checkForUpdates({ silent: true });
    }, intervalMs);
  }

  /**
   * Stops periodic background update polling.
   */
  public stopBackgroundPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Resolves current application version (from Tauri runtime or package version).
   */
  public async resolveCurrentVersion(): Promise<string> {
    try {
      if (isDesktopTauri()) {
        const { getVersion } = await import('@tauri-apps/api/app');
        const ver = await getVersion();
        if (ver) {
          this.currentVersion.value = ver;
          return ver;
        }
      }
    } catch (error) {
      console.warn('Tauri app version check failed:', error);
    }
    return this.currentVersion.value;
  }

  /**
   * Normalizes version strings ("v1.2.3-rc.1" -> "1.2.3").
   */
  public normalizeVersion(v: string): string {
    const core = v.trim().replace(/^v/i, '').split('-')[0] || '';
    const parts = core
      .split('.')
      .map((part) => Number.parseInt(part, 10))
      .filter(Number.isFinite);
    while (parts.length < 3) parts.push(0);
    return parts.slice(0, 3).join('.');
  }

  /**
   * Compares two semantic version strings (-1 if a < b, 0 if equal, 1 if a > b).
   */
  public compareSemver(a: string, b: string): number {
    const pa = this.normalizeVersion(a).split('.').map(Number);
    const pb = this.normalizeVersion(b).split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if (pa[i] > pb[i]) return 1;
      if (pa[i] < pb[i]) return -1;
    }
    return 0;
  }

  private readDeferredRecord(): DeferredUpdateRecord | null {
    try {
      const raw = localStorage.getItem(DEFER_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed.version === 'string' &&
        typeof parsed.timestamp === 'number' &&
        Number.isFinite(parsed.timestamp)
      ) {
        return parsed;
      }
    } catch {
      // Ignore storage access errors
    }
    return null;
  }

  private isVersionActivelyDeferred(version: string): boolean {
    const normalized = this.normalizeVersion(version);
    const record = this.readDeferredRecord();
    if (!record) return false;
    if (record.version !== normalized) return false;
    return Date.now() - record.timestamp < DEFER_COOLDOWN_MS;
  }

  private clearDeferral(): void {
    this.isDeferred.value = false;
    try {
      localStorage.removeItem(DEFER_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }

  /**
   * Defers the currently detected update when the user chooses "Later",
   * keeping the title bar & window title notification active without auto-popping again.
   */
  public deferCurrentUpdate(): void {
    if (!this.hasUpdate.value) return;
    const normalized = this.normalizeVersion(this.latestVersion.value);
    this.isDeferred.value = true;
    this.promptedVersionInSession = normalized;
    try {
      const record: DeferredUpdateRecord = {
        version: normalized,
        timestamp: Date.now(),
      };
      localStorage.setItem(DEFER_STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Ignore storage access errors
    }
    void this.syncWindowTitle();
  }

  /**
   * Returns true if the app should proactively open the update prompt automatically.
   */
  public shouldAutoPrompt(): boolean {
    if (!this.hasUpdate.value || this.updateState.value !== 'available') return false;
    const normalized = this.normalizeVersion(this.latestVersion.value);
    if (this.promptedVersionInSession === normalized) return false;
    if (this.isDeferred.value || this.isVersionActivelyDeferred(normalized)) return false;
    return true;
  }

  /**
   * Marks the current update version as having been auto-prompted in this session.
   */
  public markAutoPrompted(): void {
    if (!this.hasUpdate.value) return;
    this.promptedVersionInSession = this.normalizeVersion(this.latestVersion.value);
  }

  /**
   * Formats the application window title, showing update status when an update is pending.
   */
  public formatWindowTitle(): string {
    if (!this.hasUpdate.value) return BASE_APP_TITLE;
    const ver = this.normalizeVersion(this.latestVersion.value);
    return this.isDeferred.value
      ? `${BASE_APP_TITLE} — Update v${ver} Pending`
      : `${BASE_APP_TITLE} — Update v${ver} Available`;
  }

  /**
   * Synchronizes the document title and native OS window title (taskbar / titlebar).
   */
  public async syncWindowTitle(): Promise<void> {
    const title = this.formatWindowTitle();
    if (typeof document !== 'undefined') {
      document.title = title;
    }
    if (isDesktopTauri()) {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().setTitle(title);
      } catch (error) {
        console.warn('Could not update OS window title:', error);
      }
    }
  }

  /**
   * Checks for updates from Tauri's signed native updater (GitHub Releases `latest.json`)
   * with fallback to the GitHub Releases REST API.
   */
  public async checkForUpdates(options: CheckUpdatesOptions = {}): Promise<UpdateInfo> {
    if (
      this.updateState.value === 'downloading' ||
      this.updateState.value === 'installing' ||
      this.updateState.value === 'done'
    ) {
      return {
        hasUpdate: this.hasUpdate.value,
        latestVersion: this.latestVersion.value,
        currentVersion: this.currentVersion.value,
        changelog: this.changelog.value,
        downloadUrl: this.downloadUrl.value,
        releaseDate: this.releaseDate.value,
        isNative: this.isNativeUpdateSupported.value,
      };
    }

    if (this.inFlightCheck) {
      return this.inFlightCheck;
    }

    this.inFlightCheck = this.runCheckForUpdates(options).finally(() => {
      this.inFlightCheck = null;
    });
    return this.inFlightCheck;
  }

  public clearUpdateError(): void {
    this.updateError.value = '';
    if (this.updateState.value === 'error') {
      this.updateState.value = this.hasUpdate.value ? 'available' : 'idle';
    }
  }

  private async runCheckForUpdates(options: CheckUpdatesOptions): Promise<UpdateInfo> {
    this.updateState.value = 'checking';
    this.updateError.value = '';
    this.tauriUpdateInstance = null;
    this.isNativeUpdateSupported.value = false;

    if (isNavigatorOffline()) {
      const offlineMsg = 'Offline — no internet connection detected.';
      if (!options.silent) {
        this.updateError.value = `Could not check for updates: ${offlineMsg}`;
        this.updateState.value = 'error';
        return {
          hasUpdate: this.hasUpdate.value,
          latestVersion: this.latestVersion.value,
          currentVersion: this.currentVersion.value,
          changelog: this.changelog.value,
          downloadUrl: this.downloadUrl.value,
          error: this.updateError.value,
        };
      }
      this.updateState.value = this.hasUpdate.value ? 'available' : 'idle';
      await this.syncWindowTitle();
      return {
        hasUpdate: this.hasUpdate.value,
        latestVersion: this.latestVersion.value,
        currentVersion: this.currentVersion.value,
        changelog: this.changelog.value,
        downloadUrl: this.downloadUrl.value,
      };
    }

    let checkFailureReason = '';

    // 1. Try Tauri v2 native signed updater (GitHub Releases latest.json)
    if (isDesktopTauri()) {
      try {
        const updaterModule = await import('@tauri-apps/plugin-updater' as any);
        if (updaterModule && typeof updaterModule.check === 'function') {
          const update = await updaterModule.check({ timeout: 15000 });
          if (update && update.available) {
            const ver = this.normalizeVersion(String(update.version || ''));
            this.tauriUpdateInstance = update;
            this.isNativeUpdateSupported.value = true;
            this.hasUpdate.value = true;
            this.latestVersion.value = ver;
            this.changelog.value = update.body || 'New improvements and bug fixes.';
            this.releaseDate.value = update.date || '';
            this.downloadUrl.value = `${GITHUB_RELEASES_PAGE}/tag/v${ver}`;
            this.isDeferred.value = this.isVersionActivelyDeferred(ver);
            this.updateState.value = 'available';
            await this.syncWindowTitle();
            return {
              hasUpdate: true,
              latestVersion: this.latestVersion.value,
              currentVersion: this.currentVersion.value,
              changelog: this.changelog.value,
              downloadUrl: this.downloadUrl.value,
              releaseDate: this.releaseDate.value,
              isNative: true,
            };
          }
          // `check()` succeeded and returned null/unavailable: still verify via GitHub Releases API
          // below in case an unsigned/manual release tag exists ahead of latest.json.
        }
      } catch (err) {
        checkFailureReason = err instanceof Error ? err.message : String(err);
        console.warn('Tauri native updater check skipped:', checkFailureReason);
      }
    }

    // 2. Fallback / Supplement: GitHub Releases API check
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller
      ? setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS)
      : null;

    try {
      const res = await fetch(GITHUB_RELEASES_API, {
        headers: { Accept: 'application/vnd.github.v3+json' },
        ...(controller ? { signal: controller.signal } : {}),
      });

      if (res.ok) {
        const releasesPayload: any = await res.json();
        if (Array.isArray(releasesPayload)) {
          const taggedReleases = releasesPayload.filter(
            (r: any) => !r?.prerelease && !r?.draft && typeof r?.tag_name === 'string' && r.tag_name.length > 0
          );
          const newer = taggedReleases
            .filter((r: any) => this.compareSemver(r.tag_name, this.currentVersion.value) === 1)
            .sort((a: any, b: any) => this.compareSemver(b.tag_name, a.tag_name));

          if (newer.length > 0) {
            const latestRelease = newer[0];
            const cleanVer = this.normalizeVersion(latestRelease.tag_name);
            this.hasUpdate.value = true;
            this.latestVersion.value = cleanVer;
            this.changelog.value = typeof latestRelease.body === 'string' ? latestRelease.body : '';
            this.downloadUrl.value = selectPlatformReleaseUrl(latestRelease);
            this.releaseDate.value =
              typeof latestRelease.published_at === 'string' ? latestRelease.published_at : '';
            this.isDeferred.value = this.isVersionActivelyDeferred(cleanVer);
            this.updateState.value = 'available';
            await this.syncWindowTitle();

            return {
              hasUpdate: true,
              latestVersion: this.latestVersion.value,
              currentVersion: this.currentVersion.value,
              changelog: this.changelog.value,
              downloadUrl: this.downloadUrl.value,
              releaseDate: this.releaseDate.value,
              isNative: false,
            };
          }

          // Server explicitly confirmed no newer release exists
          this.hasUpdate.value = false;
          this.latestVersion.value = this.currentVersion.value;
          this.clearDeferral();
          this.updateState.value = 'idle';
          await this.syncWindowTitle();
          return {
            hasUpdate: false,
            latestVersion: this.currentVersion.value,
            currentVersion: this.currentVersion.value,
            changelog: '',
          };
        }
      } else if (res.status === 403 || res.status === 429) {
        checkFailureReason = 'GitHub API rate limit reached — please try again shortly.';
      } else if (res.status >= 500) {
        checkFailureReason = `GitHub Releases server is temporarily unavailable (HTTP ${res.status}).`;
      } else {
        checkFailureReason = `GitHub Releases returned HTTP ${res.status}`;
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        checkFailureReason = 'GitHub Releases request timed out after 12s.';
      } else {
        checkFailureReason = error instanceof Error ? error.message : String(error);
      }
      console.warn('GitHub releases poll failed:', checkFailureReason);
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }

    // Both native updater and GitHub API failed cleanly
    if (checkFailureReason && !options.silent) {
      this.updateError.value = `Could not check for updates: ${checkFailureReason}`;
      this.updateState.value = 'error';
      return {
        hasUpdate: this.hasUpdate.value,
        latestVersion: this.latestVersion.value,
        currentVersion: this.currentVersion.value,
        changelog: this.changelog.value,
        downloadUrl: this.downloadUrl.value,
        error: this.updateError.value,
      };
    }

    this.updateState.value = this.hasUpdate.value ? 'available' : 'idle';
    await this.syncWindowTitle();
    return {
      hasUpdate: this.hasUpdate.value,
      latestVersion: this.latestVersion.value,
      currentVersion: this.currentVersion.value,
      changelog: this.changelog.value,
      downloadUrl: this.downloadUrl.value,
    };
  }

  /**
   * Opens a release or installer download URL using Tauri opener (or window.open on web).
   */
  public async openExternalUrl(url: string): Promise<void> {
    if (!url) return;
    if (isDesktopTauri()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('plugin:opener|open_url', { url });
        return;
      } catch (err) {
        console.warn('Tauri opener fallback to window.open:', err);
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  /**
   * Downloads and installs the update in-app via signed Tauri updater,
   * or opens the platform installer / release page on GitHub Releases as fallback.
   *
   * `beforeInstall` runs after the download: on Windows the installer ends the
   * app at once, so this is the last moment to save open work.
   */
  public async downloadAndInstall(beforeInstall?: () => Promise<void>): Promise<void> {
    // Guard against double-clicks / duplicate callers starting a second
    // download while one is already running or an install is pending.
    if (
      this.updateState.value === 'downloading' ||
      this.updateState.value === 'installing' ||
      this.updateState.value === 'done'
    ) {
      return;
    }

    this.updateError.value = '';

    if (this.tauriUpdateInstance) {
      if (isNavigatorOffline()) {
        this.updateState.value = 'error';
        this.updateError.value = 'Cannot download update while offline. Reconnect to the internet and retry.';
        return;
      }
      try {
        this.updateState.value = 'downloading';
        this.downloadProgress.value = 0;
        this.downloadedBytes.value = 0;
        this.totalBytes.value = 0;

        await this.tauriUpdateInstance.download((event: any) => {
          if (event.event === 'Started') {
            this.totalBytes.value = event.data?.contentLength || 0;
            this.downloadedBytes.value = 0;
          } else if (event.event === 'Progress') {
            this.downloadedBytes.value += event.data?.chunkLength || 0;
            if (this.totalBytes.value > 0) {
              this.downloadProgress.value = Math.min(
                100,
                Math.round((this.downloadedBytes.value / this.totalBytes.value) * 100)
              );
            }
          } else if (event.event === 'Finished') {
            this.downloadProgress.value = 100;
            this.updateState.value = 'installing';
          }
        });
        await beforeInstall?.();
        await this.tauriUpdateInstance.install();

        this.clearDeferral();
        this.updateState.value = 'done';

        // Seamless auto-restart after install (NSIS on Windows exits automatically; needed for macOS/Linux)
        setTimeout(async () => {
          try {
            const { relaunch } = await import('@tauri-apps/plugin-process' as any);
            await relaunch();
          } catch (error) {
            console.warn('Relaunch failed, reloading page:', error);
            window.location.reload();
          }
        }, 1000);
        return;
      } catch (err) {
        console.error('Tauri download and install error:', err);
        this.downloadProgress.value = 0;
        this.downloadedBytes.value = 0;
        this.totalBytes.value = 0;
        this.updateState.value = 'error';
        this.updateError.value = isNavigatorOffline()
          ? 'Download interrupted — you appear to be offline.'
          : err instanceof Error
            ? err.message
            : String(err);
        return;
      }
    }

    if (!this.downloadUrl.value) {
      this.updateState.value = 'error';
      this.updateError.value = 'No download URL is available for this update.';
      return;
    }

    await this.openExternalUrl(this.downloadUrl.value);
  }
}

export const versionService = new VersionService();
