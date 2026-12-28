<template>
  <div v-show="visible && !isMinimized" class="modal-backdrop" @click.self="handleBackdropClick">
    <div class="update-modal glass-panel anim-scale" @click.stop>
      <!-- Header — title + minimize/close -->
      <div class="modal-header">
        <span v-if="!isBusy || isDone" class="update-badge">
          <Layers :size="13" />
          {{ dialogMode === 'app_update' ? 'Update' : 'Setup' }}
        </span>
        <span v-else class="update-badge badge-busy">{{ modalTitle }}</span>
        <div class="header-actions">
          <button
            type="button"
            class="btn-icon close-btn"
            @click="minimize"
            title="Minimize to background"
            aria-label="Minimize to background"
          >
            <Minimize2 :size="15" />
          </button>
          <button
            v-if="!isBusy || isDone"
            class="btn-icon close-btn"
            @click="close"
            title="Close"
            aria-label="Close"
          >
            <X :size="15" />
          </button>
        </div>
      </div>

      <!-- Big title -->
      <h3 class="modal-title">{{ modalTitle }}</h3>
      <span class="modal-subtitle">{{ modalSubtitle }}</span>

      <!-- App Update Checking State -->
      <div v-if="dialogMode === 'app_update' && versionService.updateState.value === 'checking'" class="update-checking-box">
        <Loader2 class="animate-spin" :size="16" />
        <span>Checking GitHub Releases for newer versions…</span>
      </div>

      <!-- App Update Up-to-Date State -->
      <div
        v-else-if="dialogMode === 'app_update' && !versionService.hasUpdate.value && !effectiveErrorMessage"
        class="update-uptodate-box"
      >
        <CheckCircle2 :size="16" class="text-success" />
        <span>Quran Recite2Text v{{ versionService.currentVersion.value }} is the latest release.</span>
      </div>

      <!-- App Update Version Row -->
      <div v-else-if="dialogMode === 'app_update' && versionService.hasUpdate.value" class="version-banner">
        <span class="ver-val">v{{ versionService.currentVersion.value }}</span>
        <ArrowRight :size="14" class="arrow-icon" />
        <span class="ver-val ver-new">v{{ versionService.latestVersion.value }}</span>
      </div>

      <!-- Release Notes / Changelog for App Update -->
      <div v-if="dialogMode === 'app_update' && versionService.hasUpdate.value" class="changelog-content">
        <pre class="changelog-text">{{ versionService.changelog.value || 'Bug fixes, performance optimizations, and stability improvements.' }}</pre>
      </div>

      <!-- Component Checklist for Setup Modes -->
      <div v-if="dialogMode !== 'app_update'" class="setup-checklist">
        <div class="checklist-item" :class="{ 'done': isPythonDone, 'active': !errorMessage && currentProgress < 25 }">
          <div class="check-bullet">
            <CheckCircle2 v-if="isPythonDone" :size="13" class="text-success" />
            <AlertTriangle v-else-if="hasPythonFailure" :size="13" class="text-danger" />
            <div v-else class="bullet-dot"></div>
          </div>
          <span class="check-label">Python 3.11 Runtime (~19 MB)</span>
        </div>
        <div class="checklist-item" :class="{ 'done': isPackagesDone, 'active': !errorMessage && currentProgress >= 25 && currentProgress < 85 }">
          <div class="check-bullet">
            <CheckCircle2 v-if="isPackagesDone" :size="13" class="text-success" />
            <AlertTriangle v-else-if="hasPackagesFailure" :size="13" class="text-danger" />
            <div v-else class="bullet-dot"></div>
          </div>
          <span class="check-label">Alignment Packages (NumPy, ONNX, SciPy)</span>
        </div>
        <div class="checklist-item" :class="{ 'done': isModelsDone, 'active': !errorMessage && currentProgress >= 85 && !isDone }">
          <div class="check-bullet">
            <CheckCircle2 v-if="isModelsDone" :size="13" class="text-success" />
            <AlertTriangle v-else-if="hasModelsFailure" :size="13" class="text-danger" />
            <div v-else class="bullet-dot"></div>
          </div>
          <span class="check-label">Speech Models &amp; Workspace Ready</span>
        </div>
      </div>

      <!-- Dynamic Progress Section -->
      <div v-if="isBusy || isDone" class="progress-section">
        <div class="progress-info-row">
          <span class="progress-status-text">{{ currentStatusText }}</span>
          <span class="progress-percent-text">{{ currentProgress }}%</span>
        </div>
        <div class="progress-bar-track">
          <div 
            class="progress-bar-fill" 
            :class="{ 'done-bar': isDone }"
            :style="{ width: `${currentProgress}%` }"
          ></div>
        </div>
      </div>

      <!-- Error Box -->
      <div v-if="effectiveErrorMessage" class="error-box">
        <AlertTriangle :size="14" class="error-icon" />
        <span>{{ effectiveErrorMessage }}</span>
      </div>

      <!-- Manual Recovery Cards when partial downloads failed -->
      <div v-if="missingItems.length > 0 && !isDone" class="manual-recovery-list">
        <div v-for="item in missingItems" :key="item.id" class="recovery-card">
          <div class="recovery-header">
            <span class="recovery-title">{{ item.title }}</span>
          </div>
          <p class="recovery-instructions">{{ item.instructions }}</p>
          <p v-if="item.reason" class="recovery-reason">{{ item.reason }}</p>
          <div v-if="item.target_dir || item.target_path" class="recovery-path">
            <code>{{ item.target_dir || item.target_path }}</code>
          </div>
          <div class="recovery-actions">
            <a
              v-if="item.url && item.url.startsWith('http')"
              :href="item.url"
              target="_blank"
              rel="noopener"
              class="btn-mini btn-mini-primary"
            >
              <ExternalLink :size="12" />
              <span>Download File</span>
            </a>
            <button
              v-if="item.target_dir"
              type="button"
              class="btn-mini"
              @click="openTargetFolder(item.target_dir)"
            >
              <FolderOpen :size="12" />
              <span>Open Folder</span>
            </button>
            <button
              v-if="item.target_dir || item.target_path"
              type="button"
              class="btn-mini"
              @click="copyTargetText(item)"
            >
              <Copy :size="12" />
              <span>{{ copiedItemId === item.id ? 'Copied' : 'Copy Path' }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- Modal Footer -->
      <div class="modal-footer">
        <button
          v-if="isBusy && !isDone"
          class="btn btn-secondary"
          @click="minimize"
        >
          Run in background
        </button>
        <button
          v-else-if="!isDone"
          class="btn btn-secondary"
          @click="handleCancel"
        >
          {{ dialogMode === 'app_init' || versionService.hasUpdate.value ? 'Later' : 'Close' }}
        </button>

        <button 
          v-if="errorMessage && dialogMode === 'app_init' && !isDone" 
          class="btn btn-primary" 
          @click="retryAppInit"
          :disabled="isRetrying"
        >
          <Loader2 v-if="isRetrying" class="animate-spin" :size="14" />
          <RefreshCw v-else :size="14" />
          <span>{{ isRetrying ? 'Retrying...' : 'Retry Setup' }}</span>
        </button>

        <button
          v-if="isDone"
          class="btn btn-primary btn-done"
          @click="close"
        >
          <CheckCircle2 :size="14" />
          <span>Done</span>
        </button>

        <button
          v-else-if="dialogMode === 'app_update' && !versionService.hasUpdate.value"
          class="btn btn-primary"
          @click="recheckUpdates"
          :disabled="versionService.updateState.value === 'checking'"
        >
          <Loader2 v-if="versionService.updateState.value === 'checking'" class="animate-spin" :size="14" />
          <RefreshCw v-else :size="14" />
          <span>{{ versionService.updateState.value === 'checking' ? 'Checking...' : 'Check Again' }}</span>
        </button>

        <template v-else-if="dialogMode === 'app_update'">
          <button
            v-if="effectiveErrorMessage && versionService.downloadUrl.value && !isBusy"
            class="btn btn-secondary"
            @click="openFallbackDownload"
          >
            <ExternalLink :size="14" />
            <span>Open Release Page</span>
          </button>
          <button
            class="btn btn-primary btn-update"
            @click="startUpdate"
            :disabled="isBusy"
          >
            <Loader2 v-if="isBusy" class="animate-spin" :size="14" />
            <DownloadCloud v-else :size="14" />
            <span>{{ updateButtonText }}</span>
          </button>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watchEffect, onMounted, onUnmounted } from 'vue';
import { projectStore } from '../services/projectStore';
import { versionService } from '../services/VersionService';
import { revealInExplorer } from '../services/api';
import {
  upsertBackgroundDialog,
  removeBackgroundDialog,
} from '../services/backgroundDialogs';
import { 
  X, 
  Minimize2,
  ArrowRight, 
  DownloadCloud, 
  Loader2, 
  AlertTriangle, 
  CheckCircle2, 
  Layers,
  RefreshCw,
  ExternalLink,
  FolderOpen,
  Copy
} from 'lucide-vue-next';

export type DialogMode = 'app_init' | 'app_update';

export interface SetupMissingItem {
  id: string;
  title: string;
  url: string;
  target_path: string;
  target_dir: string;
  instructions: string;
  reason: string;
}

interface EngineStatusPayload {
  ready: boolean;
  installing: boolean;
  progress: number;
  python: string;
  message: string;
  error: string;
  missing_items?: SetupMissingItem[];
}

const emit = defineEmits<{
  (e: 'setup-closed'): void;
}>();

const visible = ref(false);
const isMinimized = ref(false);
const dialogMode = ref<DialogMode>('app_update');
const setupProgress = ref(0);
const setupStatusMessage = ref('');
const errorMessage = ref('');
const missingItems = ref<SetupMissingItem[]>([]);
const copiedItemId = ref<string | null>(null);
const isDone = ref(false);
const isRetrying = ref(false);

let abortController: AbortController | null = null;
let unlistenFn: (() => void) | null = null;
let autoCloseTimer: ReturnType<typeof setTimeout> | null = null;
let copyResetTimer: ReturnType<typeof setTimeout> | null = null;

const isBusy = computed(() => {
  if (dialogMode.value === 'app_update') {
    return versionService.updateState.value === 'downloading' || versionService.updateState.value === 'installing';
  }
  return !isDone.value && !errorMessage.value && setupProgress.value > 0 && setupProgress.value < 100;
});

const missingIdSet = computed(() => new Set(missingItems.value.map((i) => i.id)));

const hasPythonFailure = computed(() => {
  if (!errorMessage.value) return false;
  return missingIdSet.value.has('portable_python') || missingIdSet.value.has('python_venv');
});

const hasPackagesFailure = computed(() => {
  if (!errorMessage.value) return false;
  return hasPythonFailure.value || missingIdSet.value.has('python_deps') || missingIdSet.value.has('deps_marker');
});

const hasModelsFailure = computed(() => {
  if (!errorMessage.value) return false;
  return missingIdSet.value.has('silero_vad') || missingIdSet.value.has('zipformer_model') || missingIdSet.value.has('models_dir') || missingIdSet.value.has('project_root');
});

const isPythonDone = computed(() => {
  if (isDone.value) return true;
  if (errorMessage.value && missingItems.value.length > 0) return !hasPythonFailure.value;
  return currentProgress.value >= 25;
});

const isPackagesDone = computed(() => {
  if (isDone.value) return true;
  if (errorMessage.value && missingItems.value.length > 0) return !hasPackagesFailure.value;
  return currentProgress.value >= 85;
});

const isModelsDone = computed(() => {
  if (isDone.value) return true;
  if (errorMessage.value && missingItems.value.length > 0) return !hasModelsFailure.value;
  return false;
});

const effectiveErrorMessage = computed(() => {
  if (dialogMode.value === 'app_update') {
    return errorMessage.value || versionService.updateError.value;
  }
  return errorMessage.value;
});

const modalTitle = computed(() => {
  if (dialogMode.value === 'app_init') return 'Initializing Quran Recite Studio';
  if (versionService.updateState.value === 'checking') return 'Checking for Updates';
  if (versionService.updateState.value === 'error' && !versionService.hasUpdate.value) return 'Update Check Failed';
  if (!versionService.hasUpdate.value) return "You're Up to Date";
  return 'New Update Available';
});

const modalSubtitle = computed(() => {
  if (dialogMode.value === 'app_update') {
    if (versionService.updateState.value === 'checking') return 'Contacting GitHub Releases…';
    if (versionService.updateState.value === 'error') {
      return versionService.hasUpdate.value
        ? 'Update download failed — check your connection and retry'
        : 'Unable to reach update server right now';
    }
    if (!versionService.hasUpdate.value) return 'No newer desktop release is available on GitHub';
    return versionService.isNativeUpdateSupported.value
      ? 'A signed update package is ready to install automatically'
      : 'A newer release of Quran Recite2Text is available on GitHub';
  }
  return 'Preparing portable Python runtime, dependencies & speech models';
});

const currentProgress = computed(() => {
  if (dialogMode.value === 'app_update') {
    return versionService.downloadProgress.value;
  }
  return setupProgress.value;
});

const currentStatusText = computed(() => {
  if (dialogMode.value === 'app_update') {
    if (versionService.updateState.value === 'installing') return 'Installing update package...';
    if (versionService.updateState.value === 'done') return 'Update ready. Relaunching application...';
    if (versionService.totalBytes.value > 0) {
      const dlMb = (versionService.downloadedBytes.value / (1024 * 1024)).toFixed(1);
      const totalMb = (versionService.totalBytes.value / (1024 * 1024)).toFixed(1);
      return `Downloading update (${dlMb} / ${totalMb} MB)...`;
    }
    return 'Downloading update package...';
  }
  return setupStatusMessage.value || (isDone.value ? 'Ready!' : 'Preparing components...');
});

const updateButtonText = computed(() => {
  if (versionService.updateState.value === 'downloading') return `Downloading (${versionService.downloadProgress.value}%)`;
  if (versionService.updateState.value === 'installing') return 'Installing & Restarting...';
  if (versionService.updateState.value === 'done') return 'Relaunching...';
  if (effectiveErrorMessage.value) {
    return versionService.isNativeUpdateSupported.value ? 'Retry Update' : 'Download Release';
  }
  return versionService.isNativeUpdateSupported.value ? 'Update & Restart' : 'Download Release';
});

function handleBackdropClick() {
  if (isBusy.value && !isDone.value) {
    minimize();
    return;
  }
  close();
}

function handleKeydown(e: KeyboardEvent) {
  if (!visible.value || isMinimized.value || e.key !== 'Escape') return;
  if (isBusy.value && !isDone.value) {
    minimize();
  } else {
    close();
  }
}

function clearTimersAndListeners() {
  if (autoCloseTimer !== null) {
    clearTimeout(autoCloseTimer);
    autoCloseTimer = null;
  }
  if (copyResetTimer !== null) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
  }
  if (unlistenFn) {
    unlistenFn();
    unlistenFn = null;
  }
}

onMounted(() => window.addEventListener('keydown', handleKeydown));
onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  clearTimersAndListeners();
  removeBackgroundDialog('update-setup');
});

async function openTargetFolder(targetDir: string) {
  if (!targetDir) return;
  try {
    await revealInExplorer(targetDir);
  } catch (err) {
    console.warn('Could not open target folder:', err);
  }
}

async function copyTargetText(item: SetupMissingItem) {
  const value = item.target_dir || item.target_path;
  if (!value || typeof navigator === 'undefined' || !navigator.clipboard) return;
  try {
    await navigator.clipboard.writeText(value);
    copiedItemId.value = item.id;
    if (copyResetTimer !== null) clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copiedItemId.value = null;
      copyResetTimer = null;
    }, 1800);
  } catch (err) {
    console.warn('Could not copy path:', err);
  }
}

function handleCancel() {
  if (abortController) {
    abortController.abort();
    abortController = null;
  }
  if (dialogMode.value === 'app_update' && versionService.hasUpdate.value) {
    versionService.deferCurrentUpdate();
  }
  close();
}

function markSetupReady() {
  if (isDone.value) return;
  isDone.value = true;
  errorMessage.value = '';
  missingItems.value = [];
  setupProgress.value = 100;
  setupStatusMessage.value = 'Quran Recite Studio is ready!';
  window.dispatchEvent(new CustomEvent('quran-engine-ready'));
  if (autoCloseTimer !== null) clearTimeout(autoCloseTimer);
  const closeDelayMs = isMinimized.value ? 2600 : 1200;
  autoCloseTimer = setTimeout(() => {
    autoCloseTimer = null;
    close();
    // Automatically check for app updates right after initial setup
    void versionService.checkForUpdates({ silent: true });
  }, closeDelayMs);
}

function open(mode: DialogMode = 'app_update', options?: { autoStart?: boolean }) {
  if (isMinimized.value && isBusy.value) {
    restoreModal();
    return;
  }
  clearTimersAndListeners();
  isMinimized.value = false;
  dialogMode.value = mode;
  visible.value = true;
  errorMessage.value = '';
  missingItems.value = [];
  copiedItemId.value = null;
  isDone.value = false;
  isRetrying.value = false;
  setupProgress.value = 0;
  setupStatusMessage.value = '';

  if (mode === 'app_init') {
    startAppInitListening(Boolean(options?.autoStart));
  } else if (
    mode === 'app_update' &&
    !versionService.hasUpdate.value &&
    versionService.updateState.value !== 'checking' &&
    versionService.updateState.value !== 'downloading' &&
    versionService.updateState.value !== 'installing'
  ) {
    void versionService.checkForUpdates();
  } else if (
    mode === 'app_update' &&
    versionService.hasUpdate.value &&
    versionService.updateState.value === 'error'
  ) {
    versionService.clearUpdateError();
  }
}

function minimize() {
  visible.value = false;
  isMinimized.value = true;
}

function restoreModal() {
  isMinimized.value = false;
  visible.value = true;
}

function close() {
  clearTimersAndListeners();
  isMinimized.value = false;
  visible.value = false;
  removeBackgroundDialog('update-setup');
  // The startup update check can find an update while this setup dialog is
  // open. Its auto-prompt is suppressed until the dialog closes, so retry now.
  if (dialogMode.value === 'app_init') emit('setup-closed');
}

watchEffect(() => {
  if (!isMinimized.value) {
    removeBackgroundDialog('update-setup');
    return;
  }

  const updateState = versionService.updateState.value;
  const appUpdateDone = dialogMode.value === 'app_update' && updateState === 'done';
  const completed = isDone.value || appUpdateDone;
  const hasErr = Boolean(effectiveErrorMessage.value);
  const status = hasErr
    ? 'error'
    : completed
      ? 'done'
      : isBusy.value
        ? 'running'
        : 'idle';

  const title = dialogMode.value === 'app_update'
    ? (completed ? 'Update ready' : 'Updating Quran Recite Studio')
    : (completed ? 'Studio setup complete' : hasErr ? 'Setup needs attention' : 'Preparing Studio Engine');

  const subtitle = hasErr
    ? 'Click to review missing components'
    : completed
      ? (dialogMode.value === 'app_update' ? 'Relaunching application…' : 'Quran Recite Studio is ready!')
      : isBusy.value
        ? `${currentStatusText.value} · ${currentProgress.value}%`
        : 'Minimized — click to reopen';

  const percent = completed
    ? 100
    : isBusy.value
      ? currentProgress.value
      : null;

  upsertBackgroundDialog({
    id: 'update-setup',
    title,
    subtitle,
    percent,
    status,
    canStop: false,
    onRestore: restoreModal,
    onDismiss: close,
  });
});

async function startUpdate() {
  await versionService.downloadAndInstall(() => projectStore.settleBeforeExit());
}

async function recheckUpdates() {
  await versionService.checkForUpdates();
}

async function openFallbackDownload() {
  await versionService.openExternalUrl(versionService.downloadUrl.value);
}

async function attachInstallListener() {
  if (unlistenFn) return;
  const { listen } = await import('@tauri-apps/api/event');
  unlistenFn = await listen<{
    message: string;
    progress?: number;
    ready?: boolean;
    error?: string;
    missing_items?: SetupMissingItem[];
  }>('install-status', (event) => {
    if (event.payload.error) {
      errorMessage.value = event.payload.error;
      missingItems.value = Array.isArray(event.payload.missing_items)
        ? event.payload.missing_items
        : [];
      setupStatusMessage.value = 'Setup completed with missing components.';
      return;
    }
    errorMessage.value = '';
    missingItems.value = [];
    setupStatusMessage.value = typeof event.payload.message === 'string' && event.payload.message.length > 0
      ? event.payload.message
      : 'Installing...';
    if (typeof event.payload.progress === 'number') {
      // Strictly monotonic during an active attempt
      setupProgress.value = Math.max(setupProgress.value, event.payload.progress);
    }
    if (event.payload.ready || event.payload.progress === 100) {
      markSetupReady();
    }
  });
}

/**
 * App Init: Listens to install-status AND reconciles current Rust engine state
 * so early startup errors or completions before mount are never missed.
 */
async function startAppInitListening(autoStartIfIdle: boolean) {
  setupStatusMessage.value = 'Preparing Python environment...';
  setupProgress.value = 5;

  try {
    const isTauri = typeof window !== 'undefined' && (('__TAURI__' in (window as any)) || ('__TAURI_INTERNALS__' in (window as any)));
    if (!isTauri) {
      setupProgress.value = 100;
      isDone.value = true;
      setupStatusMessage.value = 'Environment active in dev mode';
      autoCloseTimer = setTimeout(() => close(), 800);
      return;
    }

    await attachInstallListener();

    const { invoke } = await import('@tauri-apps/api/core');
    const status = await invoke<EngineStatusPayload>('get_engine_status');

    if (status.ready) {
      markSetupReady();
      return;
    }

    if (status.installing) {
      setupProgress.value = Math.max(5, status.progress || 5);
      if (status.message) setupStatusMessage.value = status.message;
      return;
    }

    if (status.error && !autoStartIfIdle) {
      errorMessage.value = status.error;
      missingItems.value = Array.isArray(status.missing_items) ? status.missing_items : [];
      setupStatusMessage.value = 'Setup completed with missing components.';
      return;
    }

    // Boot setup hasn't started / exited idle, or user explicitly clicked Setup -> trigger now.
    await retryAppInit();
  } catch (err) {
    errorMessage.value = err instanceof Error && err.message.length > 0 ? err.message : 'Setup listener failed';
  }
}

async function retryAppInit() {
  if (isRetrying.value) return;
  isRetrying.value = true;
  errorMessage.value = '';
  missingItems.value = [];
  isDone.value = false;
  setupStatusMessage.value = 'Preparing Python environment...';
  setupProgress.value = 5;
  try {
    await attachInstallListener();
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('ensure_engine');
  } catch (err) {
    const msg = err instanceof Error && err.message.length > 0 ? err.message : String(err);
    if (!errorMessage.value) {
      errorMessage.value = msg;
    }
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const status = await invoke<EngineStatusPayload>('get_engine_status');
      if (status.ready) {
        markSetupReady();
        return;
      }
      if (Array.isArray(status.missing_items) && status.missing_items.length > 0) {
        missingItems.value = status.missing_items;
      }
    } catch {
      // Ignore secondary status query failures
    }
  } finally {
    isRetrying.value = false;
  }
}

defineExpose({
  open,
  close,
  isOpen: () => visible.value || isMinimized.value,
});
</script>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(4, 5, 9, 0.64);
  backdrop-filter: blur(12px);
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  animation: fade-in var(--dur-base) var(--ease-out) both;
}

.update-modal {
  width: 100%;
  max-width: 500px;
  max-height: 90vh;
  background: var(--bg-surface);
  border: 1px solid var(--border-medium);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-e4);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px 0;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.update-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--accent-primary);
  background: var(--accent-subtle);
  border: 1px solid var(--accent-border);
  border-radius: var(--radius-pill);
  padding: 3px 10px;
}
.update-badge.badge-busy {
  color: var(--text-secondary);
  background: rgba(255, 255, 255, 0.04);
  border-color: var(--border-subtle);
}

.modal-title {
  margin: 10px 18px 0;
  font-size: 1.1rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--text-main);
}

.modal-subtitle {
  display: block;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: 3px 18px 0;
}

.close-btn {
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px;
  border-radius: var(--radius-xs);
  display: flex;
  align-items: center;
  justify-content: center;
  transition: color var(--dur-fast) var(--ease-out),
              background var(--dur-fast) var(--ease-out);
}

.close-btn:hover {
  background: var(--bg-surface-hover);
  color: var(--text-main);
}

/* Version row — single quiet mono line */
.version-banner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 14px 18px 4px;
  font-family: var(--font-mono);
}
.ver-val {
  font-size: 0.88rem;
  font-weight: 600;
  color: var(--text-muted);
}
.ver-val.ver-new {
  color: var(--accent-primary);
  text-shadow: var(--shadow-e1);
}
.arrow-icon {
  color: var(--text-dim);
}

.changelog-content {
  margin: 12px 18px;
  background: rgba(0, 0, 0, 0.3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  padding: 12px;
  max-height: 140px;
  overflow-y: auto;
}

.changelog-text {
  margin: 0;
  font-family: inherit;
  font-size: 0.8rem;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.5;
}

.setup-checklist {
  padding: 16px 18px 4px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.checklist-item {
  display: flex;
  align-items: center;
  gap: 11px;
  font-size: 0.82rem;
  color: var(--text-dim);
  transition: color var(--dur-base) var(--ease-out);
}

.checklist-item.active {
  color: var(--text-main);
  font-weight: 500;
}

.checklist-item.done {
  color: var(--accent-primary);
}

.check-bullet {
  width: 18px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.bullet-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-dim);
}

.checklist-item.active .bullet-dot {
  background: var(--accent-primary);
  box-shadow: var(--shadow-e1);
}

.progress-section {
  padding: 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.progress-info-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 0.78rem;
}

.progress-status-text {
  color: var(--text-secondary);
  font-weight: 500;
  max-width: 80%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.progress-percent-text {
  color: var(--accent-primary);
  font-weight: 700;
  font-family: var(--font-mono);
}

.progress-bar-track {
  height: 5px;
  background: rgba(255, 255, 255, 0.07);
  border-radius: var(--radius-pill);
  overflow: hidden;
}

.progress-bar-fill {
  height: 100%;
  background: var(--accent-primary);
  transition: width var(--dur-base) var(--ease-out);
  border-radius: var(--radius-pill);
}

.progress-bar-fill.done-bar {
  background: var(--emerald-primary);
  box-shadow: var(--shadow-e1);
}

.error-box {
  margin: 10px 18px 0;
  padding: 10px 14px;
  background: var(--ruby-bg);
  border: 1px solid var(--ruby-border);
  border-radius: var(--radius-md);
  color: #fda4af;
  font-size: var(--text-xs);
  display: flex;
  align-items: flex-start;
  gap: 8px;
  animation: rise-in var(--dur-rise) var(--ease-spring) both;
}

.error-icon {
  flex-shrink: 0;
  margin-top: 2px;
}

.manual-recovery-list {
  margin: 10px 18px 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-height: 240px;
  overflow-y: auto;
  padding-right: 2px;
}

.recovery-card {
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.recovery-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.recovery-title {
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-main);
}

.recovery-instructions {
  margin: 0;
  font-size: 0.72rem;
  line-height: 1.45;
  color: var(--text-secondary);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.recovery-reason {
  margin: 0;
  font-size: 0.68rem;
  color: #fda4af;
  opacity: 0.9;
  word-break: break-word;
}

.recovery-path {
  padding: 5px 8px;
  border-radius: var(--radius-xs);
  background: rgba(0, 0, 0, 0.25);
  border: 1px solid var(--border-subtle);
  overflow-x: auto;
}

.recovery-path code {
  font-family: var(--font-mono);
  font-size: 0.68rem;
  color: var(--text-secondary);
  white-space: nowrap;
}

.recovery-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.btn-mini {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: var(--radius-xs);
  font-size: 0.7rem;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  color: var(--text-secondary);
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  transition: filter var(--dur-fast) var(--ease-out),
              color var(--dur-fast) var(--ease-out);
}

.btn-mini:hover {
  filter: brightness(1.12);
  color: var(--text-main);
}

.btn-mini-primary {
  background: var(--accent-subtle);
  border-color: var(--accent-border);
  color: var(--accent-primary);
}

.text-danger {
  color: #fda4af;
}

.modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  padding: 16px 18px 18px;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  font-size: var(--text-xs);
  font-weight: 600;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: filter var(--dur-fast) var(--ease-out),
              box-shadow var(--dur-fast) var(--ease-out);
  border: none;
}

.btn-secondary {
  background: var(--bg-surface-elevated);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.btn-secondary:hover:not(:disabled) {
  background: var(--bg-surface-hover);
  color: var(--text-main);
  border-color: var(--border-medium);
}

.btn-primary {
  background: var(--accent-primary);
  color: #ffffff;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18),
              var(--shadow-e2);
}

.btn-primary:hover:not(:disabled) {
  filter: brightness(1.1);
  box-shadow: var(--shadow-e2);
}

.btn-done {
  background: var(--emerald-primary);
}

.btn-done:hover:not(:disabled) {
  filter: brightness(1.1);
}

.btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.text-success {
  color: var(--emerald-primary);
}

.update-checking-box,
.update-uptodate-box {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 14px 18px 4px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}
</style>
