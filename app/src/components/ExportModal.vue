<template>
  <div v-show="visible && !isMinimized" class="modal-overlay" @click.self="handleOverlayClick">
    <div class="export-modal">
      <header class="modal-header">
        <div class="header-left">
          <div class="header-icon"><Download v-if="tab === 'download'" :size="16" /><UploadCloud v-else :size="16" /></div>
          <div>
            <h3 class="modal-title">{{ tab === 'download' ? 'Download timing JSON' : 'Publish to Hugging Face' }}</h3>
            <span class="modal-subtitle">{{ tab === 'download' ? 'Canonical word timings, exactly as they will be stored' : currentHfRepo }}</span>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="btn-icon" title="Minimize to background" aria-label="Minimize to background" @click="minimize">
            <Minimize2 :size="15" />
          </button>
          <button v-if="!isBusy && !isExporting" type="button" class="btn-icon" title="Close" aria-label="Close" @click="close">
            <X :size="15" />
          </button>
        </div>
      </header>

      <div class="mode-tabs">
        <button class="mode-tab" :class="{ active: tab === 'download' }" @click="tab = 'download'">
          <Download :size="13" /><span>Download JSON</span>
        </button>
        <button class="mode-tab" :class="{ active: tab === 'upload' }" @click="tab = 'upload'; resetUpload()">
          <span class="hf-emoji">🤗</span><span>Upload to Hugging Face</span>
        </button>
      </div>

      <!-- Download -->
      <div v-if="tab === 'download'" class="tab-body">
        <div class="scope-row">
          <button class="pill" :class="{ active: scope === 'current' }" @click="setScope('current')">
            <FileText :size="12" />
            <span>Current surah{{ activeSurah ? ` · ${activeSurah.surah_name_english}` : '' }}</span>
          </button>
          <button class="pill" :class="{ active: scope === 'all' }" @click="setScope('all')">
            <Layers :size="12" />
            <span>Whole project · {{ surahCount }} {{ surahCount === 1 ? 'surah' : 'surahs' }}</span>
          </button>

          <div v-if="scope === 'all'" class="mode-pills">
            <button class="pill" :class="{ active: allMode === 'combined' }" @click="setAllMode('combined')">Combined JSON</button>
            <button class="pill" :class="{ active: allMode === 'zip' }" @click="setAllMode('zip')">Dataset ZIP</button>
          </div>
        </div>

        <div class="preview-head">
          <span class="preview-title">{{ previewLabel }}</span>
          <button v-if="canPreview" class="copy-btn" @click="copyPreview">
            <Check v-if="copied" :size="12" /><Copy v-else :size="12" />
            <span>{{ copied ? 'Copied' : 'Copy' }}</span>
          </button>
        </div>
        <pre v-if="canPreview" class="preview">{{ preview }}</pre>
        <p v-else class="preview-empty">ZIP contains one JSON file per surah plus the projects.json manifest.</p>

        <footer class="modal-footer">
          <button class="btn btn-secondary" @click="close">Cancel</button>
          <button class="btn btn-primary" :disabled="isExporting || surahCount === 0" @click="handleDownload">
            <Loader2 v-if="isExporting" :size="14" class="spin" /><Download v-else :size="14" />
            <span>{{ isExporting ? 'Packaging…' : `Download ${fileName}` }}</span>
          </button>
        </footer>
      </div>

      <!-- Hugging Face -->
      <div v-else class="tab-body">
        <div class="hf-card">
          <div>
            <span class="card-label">Target dataset</span>
            <a :href="`https://huggingface.co/datasets/${currentHfRepo}`" target="_blank" rel="noopener" class="hf-link">
              {{ currentHfRepo }} <ExternalLink :size="11" />
            </a>
            <div class="hf-folder">Folder: <code>{{ proposedFolder }}</code></div>
          </div>
          <div class="hf-card-actions">
            <button
              v-if="hasToken"
              class="token-btn test-btn"
              :disabled="isTesting"
              title="Check the token and dataset"
              @click="testConnection"
            >
              <Loader2 v-if="isTesting" :size="12" class="spin" />
              <ShieldCheck v-else :size="12" />
              <span>{{ isTesting ? 'Testing…' : 'Test' }}</span>
            </button>
            <button v-if="!hasToken" class="token-btn" @click="openDatasetConfig">
              <ShieldAlert :size="12" /><span>Set token</span>
            </button>
            <span v-else class="token-pill"><ShieldCheck :size="12" /><span>Token ready</span></span>
          </div>
        </div>

        <div v-if="connectionMessage" class="notice" :class="connectionOk ? 'notice-ok' : 'notice-error'">
          <Check v-if="connectionOk" :size="14" />
          <AlertTriangle v-else :size="14" />
          <div><p class="notice-inline">{{ connectionMessage }}</p></div>
        </div>

        <!-- Live upload progress: percent is weighted by file size. -->
        <div v-if="isUploading" class="upload-progress">
          <div class="progress-head">
            <span>{{ uploadLabel || progress || 'Preparing…' }}</span>
            <span v-if="uploadTotalBytes > 0">
              {{ uploadPercent }}% · {{ formatBytes(uploadedBytes) }} / {{ formatBytes(uploadTotalBytes) }}
            </span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: `${uploadPercent}%` }"></div>
          </div>
        </div>

        <div class="hf-card">
          <div>
            <span class="card-label">{{ surahCount }} {{ surahCount === 1 ? 'surah' : 'surahs' }} · {{ ayahCount }} ayahs</span>
            <div class="hf-folder">{{ projectName }} → json/001.json … json/{{ String(surahCount).padStart(3, '0') }}.json</div>
          </div>
          <span v-if="isCloudOrigin" class="token-pill"><CloudCheck :size="12" /><span>Synced</span></span>
        </div>

        <label v-if="audioAvailable" class="audio-row">
          <input type="checkbox" v-model="includeAudio" :disabled="isUploading" />
          <span>
            Upload audio files too (audio/001.mp3 …)
            <small v-if="isCloudOrigin">— already-hosted files are detected and skipped automatically.</small>
          </span>
        </label>

        <div v-if="collision" class="notice notice-warn">
          <AlertTriangle :size="15" />
          <div>
            <strong>A project with this name already exists on Hugging Face.</strong>
            <p>
              <code>{{ collisionFolder }}</code> is already taken. Upload to a new folder
              <code>{{ collisionSuggested }}</code> so nothing is overwritten.
            </p>
            <div class="notice-actions">
              <button class="btn btn-warning" :disabled="isBusy" @click="upload(false, collisionSuggested)">
                Upload to {{ collisionSuggested }}
              </button>
              <button class="btn btn-secondary" :disabled="isBusy" @click="collision = false">
                Cancel
              </button>
            </div>
          </div>
        </div>

        <div v-if="conflict" class="notice notice-warn">
          <AlertTriangle :size="15" />
          <div>
            <strong>Hugging Face has a newer version of this project.</strong>
            <p>{{ error || 'Syncing or pushing your edits is blocked while the remote dataset is newer. Refetch the latest version from Hugging Face first.' }}</p>
            <div class="notice-actions">
              <button class="btn btn-warning" :disabled="isBusy" @click="startSync()">
                Refetch latest from Hugging Face
              </button>
              <button class="btn btn-secondary" :disabled="isBusy" @click="openDatasetConfig">
                Open Projects Hub
              </button>
            </div>
          </div>
        </div>

        <div v-if="syncDecision" class="notice notice-warn">
          <AlertTriangle :size="15" />
          <div>
            <strong>Local edits and newer remote commits.</strong>
            <p>{{ syncMessage }}</p>
            <div class="notice-actions">
              <button class="btn btn-warning" :disabled="isBusy" @click="startSync('discard')">
                Discard my changes
              </button>
              <button class="btn btn-secondary" :disabled="isBusy" @click="startSync('keep-local-copy')">
                Keep mine as a copy
              </button>
            </div>
          </div>
        </div>

        <div v-if="syncMessage && !syncDecision" class="notice" :class="syncOk ? 'notice-ok' : 'notice-warn'">
          <Check v-if="syncOk" :size="15" /><AlertTriangle v-else :size="15" />
          <div><p class="notice-inline">{{ syncMessage }}</p></div>
        </div>

        <div v-if="success" class="notice notice-ok">
          <Check :size="15" />
          <div>
            <strong>{{ uploadedFiles.length === 0 ? 'Already up to date.' : 'Published.' }}</strong>
            <p v-if="uploadedFiles.length">{{ uploadedFiles.length }} files committed to <code>{{ uploadedFolder }}</code>.</p>
            <p v-if="syncSummary" class="sync-summary">
              {{ syncSummary.updated }} updated · {{ syncSummary.removed }} removed · {{ syncSummary.unchanged }} unchanged
            </p>
          </div>
        </div>

        <div v-if="error && !conflict" class="notice notice-error">
          <AlertTriangle :size="15" />
          <div><strong>Upload failed.</strong><p>{{ error }}</p></div>
        </div>

        <footer class="modal-footer">
          <button v-if="isBusy" class="btn btn-secondary" @click="cancelUpload">Cancel</button>
          <button v-else class="btn btn-secondary" @click="close">Close</button>
          <button
            v-if="isCloudOrigin"
            class="btn btn-secondary"
            :disabled="isBusy"
            title="Refetch only timing files that changed on Hugging Face"
            @click="startSync()"
          >
            <RefreshCw :size="14" :class="{ spin: isSyncing }" />
            <span>{{ isSyncing ? 'Refetching…' : 'Refetch from dataset' }}</span>
          </button>
          <button class="btn btn-primary" :disabled="isBusy || !hasToken || surahCount === 0" @click="startUpload">
            <Loader2 v-if="isBusy" :size="14" class="spin" /><UploadCloud v-else :size="14" />
            <span>
              {{
                isUploading
                  ? (uploadTotalBytes > 0 ? `Syncing ${uploadPercent}%` : 'Syncing…')
                  : (isCloudOrigin ? 'Sync Changes to Hugging Face' : 'Publish to Hugging Face')
              }}
            </span>
          </button>
        </footer>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watchEffect, onMounted, onUnmounted } from 'vue';
import {
  upsertBackgroundDialog,
  removeBackgroundDialog,
} from '../services/backgroundDialogs';
import { projectStore } from '../services/projectStore';
import {
  exportCanonicalJson,
  exportAllCanonicalJson,
  exportSurahsAsZip,
  downloadFile,
  downloadBlob,
  sanitizeBatchExportFileName,
} from '../services/exporters';
import { isTauriEnvironment, saveFileToPath } from '../services/api';
import {
  getHfRepo,
  getHfToken,
  uploadProjectToHfDataset,
  syncProjectFromHf,
  inspectProjectAudioReachability,
  verifyHfConnection,
  type CloudSyncStrategy,
} from '../services/cloudDataset';
import {
  Download, UploadCloud, X, Copy, Check, FileText, Layers, Loader2, Minimize2,
  ExternalLink, ShieldCheck, ShieldAlert, AlertTriangle, CloudCheck, RefreshCw,
} from 'lucide-vue-next';

const visible = ref(false);
const isMinimized = ref(false);
const tab = ref<'download' | 'upload'>('download');

const scope = ref<'current' | 'all'>('current');
const allMode = ref<'combined' | 'zip'>('combined');
const copied = ref(false);
const isExporting = ref(false);

const currentHfRepo = ref(getHfRepo());
const currentHfToken = ref(getHfToken());
const hasToken = computed(() => currentHfToken.value.startsWith('hf_'));

const isUploading = ref(false);
const progress = ref('');
const uploadPercent = ref(0);
const uploadLabel = ref('');
const uploadedBytes = ref(0);
const uploadTotalBytes = ref(0);
const isTesting = ref(false);
const connectionMessage = ref('');
const connectionOk = ref(false);
const uploadedFiles = ref<string[]>([]);
const uploadedFolder = ref('');
const success = ref(false);
const error = ref('');

const collision = ref(false);
const collisionFolder = ref('');
const collisionSuggested = ref('');
const conflict = ref(false);
const syncSummary = ref<{ updated: number; removed: number; unchanged: number } | null>(null);
const isSyncing = ref(false);
const syncDecision = ref(false);
const syncMessage = ref('');
const syncOk = ref(false);
let uploadAbort: AbortController | null = null;

const includeAudio = ref(false);
const audioAvailable = ref(false);

const project = computed(() => projectStore.project);
const projectName = computed(() => project.value.project_name);
const activeSurah = computed(() => projectStore.activeSurah.value);
const surahCount = computed(() => project.value.surahs?.length || 0);
const ayahCount = computed(() =>
  (project.value.surahs || []).reduce((total, surah) => total + (surah.ayahs?.length || 0), 0));
const isCloudOrigin = computed(() => Boolean(project.value.settings?.cloud_origin && project.value.settings?.cloud_folder));
const isBusy = computed(() => isUploading.value || isSyncing.value);

const proposedFolder = computed(() => {
  if (project.value.settings?.cloud_folder) return project.value.settings.cloud_folder;
  const raw = project.value.reciter || project.value.settings?.reciter_name || projectName.value;
  const clean = raw.replace(/[^a-zA-Z0-9_\u0600-\u06FF\s-]/g, '').trim().replace(/\s+/g, '_');
  return `reciters/${clean}`;
});

const fileName = computed(() => {
  const safeProject = sanitizeBatchExportFileName(projectName.value);
  if (scope.value === 'current') {
    const number = String(activeSurah.value?.surah_number ?? 1).padStart(3, '0');
    return `${number}.json`;
  }
  return allMode.value === 'zip' ? `${safeProject}_dataset.zip` : `${safeProject}_all_surahs.json`;
});

const canPreview = computed(() =>
  scope.value === 'current' ? Boolean(activeSurah.value) : allMode.value === 'combined');
const preview = computed(() => {
  if (scope.value === 'current') {
    return activeSurah.value ? exportCanonicalJson(activeSurah.value) : '';
  }
  return exportAllCanonicalJson(project.value);
});
const previewLabel = computed(() => {
  if (scope.value === 'current') return activeSurah.value ? `Surah ${String(activeSurah.value.surah_number).padStart(3, '0')}.json` : 'No active surah';
  return allMode.value === 'zip' ? 'Dataset ZIP' : 'Combined project JSON';
});

function setScope(next: 'current' | 'all') {
  scope.value = next;
}
function setAllMode(next: 'combined' | 'zip') {
  allMode.value = next;
}

async function copyPreview() {
  if (!canPreview.value) return;
  await navigator.clipboard.writeText(preview.value);
  copied.value = true;
  setTimeout(() => { copied.value = false; }, 1500);
}

async function open() {
  if (isBusy.value || isExporting.value || isMinimized.value) {
    restoreModal();
    return;
  }
  isMinimized.value = false;
  visible.value = true;
  tab.value = 'download';
  scope.value = activeSurah.value && surahCount.value === 1 ? 'current' : surahCount.value > 1 ? 'all' : 'current';
  currentHfRepo.value = getHfRepo();
  currentHfToken.value = getHfToken();
  resetUpload();
  try {
    const status = await inspectProjectAudioReachability(project.value);
    audioAvailable.value = status.reachableCount > 0;
    // Audio is on by default whenever there is something publishable. Files
    // already hosted in this project's folder are skipped by the sync service.
    includeAudio.value = audioAvailable.value;
  } catch (err) {
    console.warn('Audio reachability check failed:', err);
    audioAvailable.value = false;
    includeAudio.value = false;
  }
}

function close() {
  if (isBusy.value || isExporting.value) {
    minimize();
    return;
  }
  isMinimized.value = false;
  visible.value = false;
  removeBackgroundDialog('export');
}

function minimize() {
  visible.value = false;
  isMinimized.value = true;
}

function restoreModal() {
  isMinimized.value = false;
  visible.value = true;
}

function handleOverlayClick() {
  if (isBusy.value || isExporting.value) {
    minimize();
    return;
  }
  close();
}

watchEffect(() => {
  if (!isMinimized.value) {
    removeBackgroundDialog('export');
    return;
  }

  const running = isUploading.value || isSyncing.value || isExporting.value;
  const status = running
    ? 'running'
    : (error.value && !conflict.value) || conflict.value || syncDecision.value
      ? 'error'
      : success.value || syncOk.value
        ? 'done'
        : 'idle';

  const title = isUploading.value
    ? (isCloudOrigin.value ? 'Syncing to Hugging Face' : 'Uploading to Hugging Face')
    : isSyncing.value
      ? 'Refetching from Hugging Face'
      : isExporting.value
        ? 'Packaging Export'
        : success.value
          ? 'Published to Hugging Face'
          : syncOk.value
            ? 'Dataset Synced'
            : conflict.value || syncDecision.value
              ? 'Sync conflict detected'
              : error.value
                ? 'Upload failed'
                : 'Export & Hugging Face';

  const subtitle = isUploading.value
    ? (uploadTotalBytes.value > 0
        ? `${uploadPercent.value}% · ${formatBytes(uploadedBytes.value)} / ${formatBytes(uploadTotalBytes.value)}`
        : (uploadLabel.value || progress.value || 'Preparing upload…'))
    : isSyncing.value
      ? (progress.value || 'Checking Hugging Face dataset…')
      : isExporting.value
        ? 'Creating export file…'
        : success.value
          ? (uploadedFiles.value.length > 0
              ? `${uploadedFiles.value.length} file(s) synced to ${uploadedFolder.value}`
              : 'Already up to date')
          : syncOk.value
            ? (syncMessage.value || 'Synced with Hugging Face')
            : conflict.value || syncDecision.value
              ? 'Click to review and refetch'
              : error.value
                ? error.value
                : 'Minimized — click to reopen';

  const percent = isUploading.value
    ? (uploadTotalBytes.value > 0 ? uploadPercent.value : null)
    : (success.value || syncOk.value)
      ? 100
      : null;

  upsertBackgroundDialog({
    id: 'export',
    title,
    subtitle,
    percent,
    status,
    canStop: isUploading.value,
    onRestore: restoreModal,
    onStop: cancelUpload,
    onDismiss: () => {
      isMinimized.value = false;
      visible.value = false;
      resetUpload();
    },
  });
});

/** Desktop: native save dialog. Web: normal browser download. */
async function saveJson(content: string, filename: string): Promise<boolean> {
  if (isTauriEnvironment()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const target = await save({
      defaultPath: filename,
      filters: [{ name: 'Timing JSON', extensions: ['json'] }],
    });
    if (!target) return false;
    await saveFileToPath(target, content);
    return true;
  }
  downloadFile(content, filename, 'application/json');
  return true;
}

async function handleDownload() {
  if (isExporting.value) return;
  isExporting.value = true;
  try {
    if (scope.value === 'all' && allMode.value === 'zip') {
      downloadBlob(await exportSurahsAsZip(project.value), fileName.value);
    } else if (!(await saveJson(preview.value, fileName.value))) {
      return;
    }
    close();
  } catch (err) {
    console.error('Export failed:', err);
    error.value = err instanceof Error ? err.message : String(err);
    tab.value = 'upload';
  } finally {
    isExporting.value = false;
  }
}

function resetUpload() {
  uploadAbort?.abort();
  uploadAbort = null;
  success.value = false;
  error.value = '';
  collision.value = false;
  collisionFolder.value = '';
  collisionSuggested.value = '';
  conflict.value = false;
  syncSummary.value = null;
  syncDecision.value = false;
  syncMessage.value = '';
  syncOk.value = false;
  progress.value = '';
  uploadPercent.value = 0;
  uploadLabel.value = '';
  uploadedBytes.value = 0;
  uploadTotalBytes.value = 0;
  connectionMessage.value = '';
  connectionOk.value = false;
  uploadedFiles.value = [];
  uploadedFolder.value = '';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

async function testConnection() {
  if (isTesting.value) return;
  isTesting.value = true;
  connectionMessage.value = '';
  try {
    const status = await verifyHfConnection(currentHfRepo.value, currentHfToken.value);
    connectionOk.value = status.ok;
    if (!status.ok) {
      connectionMessage.value = status.error ?? 'Connection failed.';
    } else if (status.repoExists) {
      connectionMessage.value = `Connected as ${status.user || 'your account'} — dataset is reachable.`;
    } else {
      connectionMessage.value = `Connected as ${status.user || 'your account'} — the dataset will be created on first publish.`;
    }
  } catch (err) {
    connectionOk.value = false;
    connectionMessage.value = err instanceof Error ? err.message : String(err);
  } finally {
    isTesting.value = false;
  }
}

function openDatasetConfig() {
  close();
  projectStore.currentTab.value = 'projects';
  window.dispatchEvent(new CustomEvent('open-dataset-config'));
}

function projectIdentity(): string {
  return project.value.settings?.cloud_project_id || project.value.id || '';
}

async function startUpload() {
  resetUpload();
  if (!hasToken.value) {
    error.value = 'Set a Hugging Face write token first.';
    return;
  }
  // The upload service reads the manifest and returns a collision itself, so
  // there is no separate round-trip just to check the folder. Only pass an
  // explicit folder for already-linked projects or collision-suggested folders.
  await upload(false, isCloudOrigin.value ? proposedFolder.value : '');
}

async function upload(overwrite: boolean, folder: string, force = false) {
  collision.value = false;
  conflict.value = false;
  error.value = '';
  syncSummary.value = null;
  syncMessage.value = '';
  syncOk.value = false;
  isUploading.value = true;
  progress.value = 'Preparing files…';
  uploadAbort = new AbortController();

  try {
    const result = await uploadProjectToHfDataset(project.value, {
      overwrite,
      ...(folder ? { targetFolder: folder } : {}),
      repo: currentHfRepo.value,
      token: currentHfToken.value,
      uploadAudio: includeAudio.value,
      projectId: projectIdentity(),
      force,
      abortSignal: uploadAbort.signal,
      onProgress: status => { progress.value = status; },
      onUploadProgress: p => {
        uploadPercent.value = p.percent;
        uploadLabel.value = p.label;
        uploadedBytes.value = p.uploadedBytes;
        uploadTotalBytes.value = p.totalBytes;
      },
    });

    if (result.success) {
      success.value = true;
      uploadedFiles.value = result.uploadedFiles ?? [];
      uploadedFolder.value = result.folder;
      syncSummary.value = result.upToDate
        ? null
        : {
          updated: (result.uploadedFiles ?? []).length,
          removed: (result.deletedFiles ?? []).length,
          unchanged: (result.skippedFiles ?? []).length,
        };
      if (result.upToDate) {
        syncOk.value = true;
        syncMessage.value = 'Already up to date — nothing to upload.';
      }
    } else if (result.collision) {
      collision.value = true;
      collisionFolder.value = result.folder;
      collisionSuggested.value = result.suggestedFolder ?? '';
    } else if (result.conflict) {
      conflict.value = true;
      error.value = result.error || 'The remote dataset changed since your last sync.';
    } else {
      error.value = result.error || 'Upload failed.';
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    isUploading.value = false;
    progress.value = '';
    uploadAbort = null;
  }
}

function cancelUpload() {
  uploadAbort?.abort();
}

/**
 * Pull-only sync. One click checks the remote commit; if the remote is ahead it
 * downloads only the timing files whose content actually changed. Local edits
 * trigger a single, simple choice instead of a merge UI.
 */
async function startSync(strategy?: CloudSyncStrategy) {
  if (!isCloudOrigin.value) {
    error.value = 'Publish this project first to link it to a dataset.';
    return;
  }
  uploadAbort?.abort();
  uploadAbort = new AbortController();
  conflict.value = false;
  collision.value = false;
  success.value = false;
  syncSummary.value = null;
  syncDecision.value = false;
  syncMessage.value = '';
  syncOk.value = false;
  error.value = '';
  isSyncing.value = true;
  progress.value = 'Checking for updates…';

  try {
    const result = await syncProjectFromHf(project.value, {
      repo: project.value.settings?.cloud_repo || currentHfRepo.value,
      token: currentHfToken.value,
      strategy,
      abortSignal: uploadAbort.signal,
      onProgress: status => { progress.value = status; },
      onDownloadProgress: (loaded, total) => {
        progress.value = total > 0 ? `Downloading timings ${loaded}/${total}…` : 'Checking for updates…';
      },
    });

    if (result.needsDecision) {
      syncDecision.value = true;
      syncMessage.value = 'The dataset has newer commits and this project also has local edits.';
      return;
    }
    if (!result.success) {
      error.value = result.error || 'Sync failed.';
      return;
    }

    syncOk.value = true;
    if (result.upToDate) {
      syncMessage.value = 'Already up to date — no files downloaded.';
      return;
    }

    const parts = [
      `${result.updated ?? 0} updated`,
      `${result.added ?? 0} added`,
      `${result.removed ?? 0} removed`,
    ];
    if (result.copyFile) parts.push(`your edits kept in ${result.copyFile}`);
    syncMessage.value = `Synced: ${parts.join(' · ')}. ${result.downloaded ?? 0} timing files downloaded.`;

    try {
      const status = await inspectProjectAudioReachability(project.value);
      audioAvailable.value = status.reachableCount > 0;
      includeAudio.value = audioAvailable.value;
    } catch (err) {
      console.warn('Audio reachability check failed:', err);
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
  } finally {
    isSyncing.value = false;
    progress.value = '';
    uploadAbort = null;
  }
}

defineExpose({ open, close });

function handleKeydown(event: KeyboardEvent) {
  if (!visible.value || isMinimized.value || event.key !== 'Escape') return;
  if (isBusy.value || isExporting.value) {
    minimize();
  } else {
    close();
  }
}
onMounted(() => window.addEventListener('keydown', handleKeydown));
onUnmounted(() => {
  window.removeEventListener('keydown', handleKeydown);
  removeBackgroundDialog('export');
});
</script>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(5, 6, 10, 0.72);
  backdrop-filter: blur(14px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.export-modal {
  width: 720px;
  max-width: 95vw;
  max-height: 88vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-e3);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: var(--bg-surface-elevated);
  border-bottom: 1px solid var(--border-subtle);
}

.header-left { display: flex; align-items: center; gap: 10px; }
.header-actions { display: flex; align-items: center; gap: 4px; }

.header-icon {
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  background: var(--accent-subtle);
  color: var(--accent-primary);
  display: flex;
  align-items: center;
  justify-content: center;
}

.modal-title { margin: 0; font-size: 14px; font-weight: 700; color: var(--text-main); }
.modal-subtitle { font-size: 11px; color: var(--text-muted); }

.btn-icon {
  background: transparent;
  border: none;
  color: var(--text-muted);
  cursor: pointer;
  padding: 4px;
  border-radius: var(--radius-sm);
}
.btn-icon:hover { color: var(--text-main); background: var(--bg-input); }

.mode-tabs {
  display: flex;
  gap: 6px;
  padding: 8px 16px 0;
  background: var(--bg-input);
  border-bottom: 1px solid var(--border-subtle);
}

.mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-muted);
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  cursor: pointer;
}
.mode-tab.active { color: var(--accent-primary); border-bottom-color: var(--accent-primary); background: var(--bg-surface); }

.hf-emoji { font-size: 12px; }

.tab-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  overflow-y: auto;
  min-height: 0;
}

.scope-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.mode-pills { display: flex; gap: 6px; margin-left: auto; }

.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  font-size: 11.5px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-muted);
  cursor: pointer;
}
.pill.active { background: var(--accent-subtle); border-color: var(--accent-border); color: var(--accent-primary); }

.preview-head { display: flex; align-items: center; justify-content: space-between; }
.preview-title { font-size: 11px; font-weight: 700; letter-spacing: 0.4px; color: var(--text-muted); }

.copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  padding: 3px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-main);
  cursor: pointer;
}

.preview {
  flex: 1;
  min-height: 240px;
  margin: 0;
  padding: 10px;
  overflow: auto;
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-main);
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  white-space: pre;
}

.preview-empty { font-size: 12px; color: var(--text-muted); }

.hf-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-input);
}

.card-label { font-size: 11px; color: var(--text-muted); display: block; }
.hf-link { display: inline-flex; align-items: center; gap: 4px; font-size: 13px; font-weight: 600; color: var(--accent-primary); text-decoration: none; }
.hf-link:hover { text-decoration: underline; }
.hf-folder { font-size: 11px; color: var(--text-muted); margin-top: 3px; }
.hf-folder code { color: var(--accent-primary); }

.token-pill, .token-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  padding: 4px 9px;
  border-radius: var(--radius-pill);
  border: 1px solid rgba(16, 185, 129, 0.3);
  background: rgba(16, 185, 129, 0.15);
  color: #10b981;
  cursor: default;
  white-space: nowrap;
}
.token-btn { border-color: rgba(225, 29, 72, 0.25); background: rgba(225, 29, 72, 0.12); color: #f43f5e; cursor: pointer; }

.audio-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-secondary); }
.audio-row small { color: var(--text-muted); }
.sync-summary { margin: 2px 0 0; font-size: 11px; color: var(--text-muted); }

.notice {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  font-size: 12px;
  border: 1px solid var(--border-subtle);
}
.notice p { margin: 2px 0 0; color: var(--text-muted); }
.notice-warn { background: rgba(245, 158, 11, 0.12); border-color: rgba(245, 158, 11, 0.35); color: #f59e0b; }
.notice-ok { background: rgba(16, 185, 129, 0.12); border-color: rgba(16, 185, 129, 0.35); color: #10b981; }
.notice-error { background: rgba(239, 68, 68, 0.12); border-color: rgba(239, 68, 68, 0.35); color: #ef4444; }
.notice-actions { display: flex; gap: 8px; margin-top: 8px; }
.notice-inline { margin: 0; color: inherit; font-size: 11.5px; }

.hf-card-actions { display: flex; align-items: center; gap: 6px; }
.test-btn { cursor: pointer; border-color: rgba(56, 189, 248, 0.3); background: rgba(56, 189, 248, 0.12); color: #38bdf8; }
.test-btn:disabled { opacity: 0.6; cursor: wait; }

.upload-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--accent-border);
  border-radius: var(--radius-md);
  background: var(--accent-subtle);
}
.progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-main);
}
.progress-head span:last-child { color: var(--text-muted); font-weight: 500; font-variant-numeric: tabular-nums; }
.progress-track {
  height: 6px;
  border-radius: 999px;
  background: var(--bg-input);
  overflow: hidden;
}
.progress-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--accent-primary);
  transition: width 120ms linear;
}

.modal-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 10px;
  margin-top: auto;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px 14px;
  font-size: 12.5px;
  font-weight: 600;
  border-radius: var(--radius-md);
  border: none;
  cursor: pointer;
}
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-primary { background: var(--accent-primary); color: #fff; }
.btn-secondary { background: var(--bg-input); border: 1px solid var(--border-subtle); color: var(--text-main); }
.btn-warning { background: #f59e0b; color: #fff; }

.spin { animation: spin 0.9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

@media (max-width: 640px) {
  .export-modal { width: 100vw; max-width: 100vw; height: 100dvh; max-height: 100dvh; border-radius: 0; }
  .mode-pills { margin-left: 0; }
  .btn { min-height: 40px; }
}
</style>
