<template>
  <div v-show="visible && !isMinimized" class="modal-backdrop export-backdrop" @click.self="handleOverlayClick">
    <section
      class="export-dialog glass-panel anim-scale"
      role="dialog"
      aria-modal="true"
      :aria-label="tab === 'download' ? downloadTitle : 'Publish to Hugging Face'"
      @click.stop
    >
      <!-- Header -->
      <header class="export-header">
        <div class="header-brand">
          <div class="brand-mark">
            <Download v-if="tab === 'download'" :size="16" />
            <UploadCloud v-else :size="16" />
          </div>
          <div class="brand-copy">
            <h3 class="modal-title">{{ tab === 'download' ? downloadTitle : 'Publish to Hugging Face' }}</h3>
            <span class="modal-subtitle">{{ tab === 'download' ? downloadSubtitle : currentHfRepo }}</span>
          </div>
        </div>

        <div class="header-controls">
          <div class="mode-switch" role="tablist" aria-label="Export destination">
            <button
              type="button"
              role="tab"
              class="mode-tab"
              :class="{ active: tab === 'download' }"
              :aria-selected="tab === 'download'"
              @click="tab = 'download'"
            >
              <Download :size="13" />
              <span>Download JSON</span>
            </button>
            <button
              type="button"
              role="tab"
              class="mode-tab"
              :class="{ active: tab === 'upload' }"
              :aria-selected="tab === 'upload'"
              @click="switchToUploadTab"
            >
              <UploadCloud :size="13" />
              <span>Hugging Face</span>
            </button>
          </div>

          <div class="header-actions">
            <button
              type="button"
              class="btn-icon"
              title="Minimize to background"
              aria-label="Minimize to background"
              @click="minimize"
            >
              <Minimize2 :size="15" />
            </button>
            <button
              v-if="!isBusy && !isExporting"
              type="button"
              class="btn-icon"
              title="Close"
              aria-label="Close"
              @click="close"
            >
              <X :size="15" />
            </button>
          </div>
        </div>
      </header>

      <!-- Download Body -->
      <div v-if="tab === 'download'" class="export-body">
        <div class="controls-card">
          <div class="control-row">
            <div class="option-group">
              <span class="option-label">Scope</span>
              <div class="segmented-tabs" role="radiogroup" aria-label="Export scope">
                <button
                  type="button"
                  role="radio"
                  class="seg-tab"
                  :class="{ active: scope === 'current' }"
                  :aria-checked="scope === 'current'"
                  @click="setScope('current')"
                >
                  <FileText :size="12" />
                  <span>Current surah</span>
                  <span v-if="activeSurah" class="seg-badge">{{ activeSurah.surah_name_english }}</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  class="seg-tab"
                  :class="{ active: scope === 'all' }"
                  :aria-checked="scope === 'all'"
                  @click="setScope('all')"
                >
                  <Layers :size="12" />
                  <span>Whole project</span>
                  <span class="seg-count">{{ surahCount }}</span>
                </button>
              </div>
            </div>

            <div class="option-group">
              <span class="option-label">Format</span>
              <div class="segmented-tabs" role="radiogroup" aria-label="Timing JSON format">
                <button
                  type="button"
                  role="radio"
                  class="seg-tab"
                  :class="{ active: exportFormat === 'minimal' }"
                  :aria-checked="exportFormat === 'minimal'"
                  @click="setExportFormat('minimal')"
                >
                  Minimal
                </button>
                <button
                  type="button"
                  role="radio"
                  class="seg-tab"
                  :class="{ active: exportFormat === 'normal' }"
                  :aria-checked="exportFormat === 'normal'"
                  @click="setExportFormat('normal')"
                >
                  Normal
                </button>
              </div>
            </div>
          </div>

          <div v-if="scope === 'all'" class="control-row control-subrow">
            <div class="option-group">
              <span class="option-label">Package</span>
              <div class="segmented-tabs" role="radiogroup" aria-label="Project package format">
                <button
                  type="button"
                  role="radio"
                  class="seg-tab"
                  :class="{ active: allMode === 'combined' }"
                  :aria-checked="allMode === 'combined'"
                  @click="setAllMode('combined')"
                >
                  Combined JSON
                </button>
                <button
                  type="button"
                  role="radio"
                  class="seg-tab"
                  :class="{ active: allMode === 'zip' }"
                  :aria-checked="allMode === 'zip'"
                  @click="setAllMode('zip')"
                >
                  Dataset ZIP
                </button>
              </div>
            </div>

            <span class="package-hint">
              <template v-if="allMode === 'zip'">
                {{ exportFormat === 'minimal' ? 'Per-surah JSONs + projects.json + guide' : 'Per-surah JSONs + projects.json' }}
              </template>
              <template v-else>
                {{ exportFormat === 'minimal' ? 'Single combined JSON + guide' : 'Single combined JSON' }}
              </template>
            </span>
          </div>
        </div>

        <div class="guide-strip">
          <div class="guide-bar">
            <p class="format-note">
              <template v-if="exportFormat === 'minimal'">
                Omits word text (hydrate via <code>surah:ayah:word</code>). Includes <code>TIMING_JSON_FORMAT.md</code>.
              </template>
              <template v-else>
                Full canonical JSON with Arabic text &amp; phoneme timings.
              </template>
            </p>
            <button
              v-if="exportFormat === 'minimal'"
              type="button"
              class="btn-ghost"
              @click="showGuide = !showGuide"
            >
              <BookOpen :size="12" />
              <span>{{ showGuide ? 'Hide guide' : 'Format guide' }}</span>
              <ChevronDown :size="12" :class="{ 'rotated-180': showGuide }" />
            </button>
          </div>
          <div v-if="showGuide && exportFormat === 'minimal'" class="guide-drawer">
            <pre class="guide-text">{{ timingGuideMd }}</pre>
          </div>
        </div>

        <div class="preview-frame">
          <div class="preview-toolbar">
            <div class="preview-heading">
              <span class="preview-title">{{ previewLabel }}</span>
              <code v-if="canExport" class="file-chip">{{ fileName }}</code>
            </div>
            <button
              v-if="canPreview"
              type="button"
              class="btn-ghost"
              :disabled="Boolean(previewError)"
              @click="copyPreview"
            >
              <Check v-if="copied" :size="12" />
              <Copy v-else :size="12" />
              <span>{{ copied ? 'Copied' : 'Copy' }}</span>
            </button>
          </div>

          <pre v-if="canPreview && !previewError" class="preview">{{ preview }}</pre>
          <div v-else-if="previewError" class="preview-state preview-state-error">
            <AlertTriangle :size="15" />
            <span>{{ previewError }}</span>
          </div>
          <div v-else class="preview-state preview-state-zip">
            <p class="zip-lead">ZIP bundle contents:</p>
            <ul class="zip-contents">
              <li>
                <code>reciters/&lt;reciter&gt;/json/*.json</code>
                — {{ exportFormat === 'minimal' ? 'minimal 10 ms timing JSON per surah' : 'canonical timing JSON per surah' }}
              </li>
              <li><code>projects.json</code> — dataset project manifest</li>
              <li v-if="exportFormat === 'minimal'"><code>TIMING_JSON_FORMAT.md</code> — schema &amp; hydration guide</li>
            </ul>
          </div>
        </div>

        <div v-if="downloadNotice" class="notice notice-error">
          <AlertTriangle :size="15" />
          <div>
            <strong>Export failed</strong>
            <p>{{ downloadNotice }}</p>
          </div>
        </div>
      </div>

      <!-- Hugging Face Body -->
      <div v-else class="export-body">
        <div class="surface-card">
          <div class="card-head-row">
            <div class="card-identity">
              <span class="field-eyebrow">Target dataset</span>
              <a
                :href="`https://huggingface.co/datasets/${currentHfRepo}`"
                target="_blank"
                rel="noopener"
                class="hf-link"
              >
                <span>{{ currentHfRepo }}</span>
                <ExternalLink :size="11" />
              </a>
            </div>

            <div class="card-head-actions">
              <button
                v-if="hasToken"
                type="button"
                class="btn-ghost"
                :disabled="isTesting"
                title="Check the token and dataset"
                @click="testConnection"
              >
                <Loader2 v-if="isTesting" :size="12" class="spin" />
                <ShieldCheck v-else :size="12" />
                <span>{{ isTesting ? 'Testing…' : 'Test connection' }}</span>
              </button>
              <button v-if="!hasToken" type="button" class="status-chip status-danger clickable" @click="openDatasetConfig">
                <ShieldAlert :size="12" />
                <span>Set token</span>
              </button>
              <span v-else class="status-chip status-ok">
                <ShieldCheck :size="12" />
                <span>Token ready</span>
              </span>
            </div>
          </div>

          <div class="folder-field">
            <label class="inline-label" for="hf-target-folder">Folder</label>
            <code v-if="isCloudOrigin" class="folder-static">{{ activeTargetFolder }}</code>
            <div v-else class="folder-input-group">
              <input
                id="hf-target-folder"
                v-model="targetFolderInput"
                type="text"
                class="studio-input mono-input"
                placeholder="reciters/Reciter_Name"
                :disabled="isBusy"
                spellcheck="false"
                @input="onFolderInputChange"
              />
              <button
                v-if="userEditedFolder"
                type="button"
                class="btn-ghost"
                :disabled="isBusy"
                title="Reset to default folder"
                @click="resetFolderInput"
              >
                Reset
              </button>
            </div>
          </div>

          <div v-if="connectionMessage" class="notice notice-compact" :class="connectionOk ? 'notice-ok' : 'notice-error'">
            <Check v-if="connectionOk" :size="14" />
            <AlertTriangle v-else :size="14" />
            <div><p class="notice-inline">{{ connectionMessage }}</p></div>
          </div>
        </div>

        <!-- Pre-upload Git commit plan & MB size preview -->
        <div class="surface-card">
          <div class="card-head-row">
            <div class="commit-plan-title">
              <GitCommitHorizontal :size="14" class="commit-icon" />
              <span>Commit preview</span>
              <span v-if="isPlanning" class="plan-badge plan-badge-muted">
                <Loader2 :size="11" class="spin" /> Checking…
              </span>
              <span v-else-if="planUpToDate" class="plan-badge plan-badge-ok">Up to date</span>
              <span v-else-if="uploadPlan?.conflict" class="plan-badge plan-badge-warn">Remote ahead</span>
              <span v-else-if="uploadPlan?.collision" class="plan-badge plan-badge-warn">Folder taken</span>
              <span v-else-if="uploadPlan && !uploadPlan.remoteChecked" class="plan-badge plan-badge-muted">Local estimate</span>
              <span v-else-if="uploadPlan && displayUploadFileCount > 0" class="plan-badge plan-badge-ready">
                {{ isCloudOrigin ? 'Ready to sync' : 'Ready to publish' }}
              </span>
            </div>

            <div class="commit-plan-right">
              <span
                class="size-chip"
                :class="{ 'size-chip-zero': displayTotalUploadBytes === 0 && planUpToDate }"
                :title="`${displayTotalUploadBytes.toLocaleString()} bytes`"
              >
                {{ isPlanning && !uploadPlan ? 'Calculating…' : formatMegabytes(displayTotalUploadBytes) }}
              </span>
              <button
                type="button"
                class="btn-icon btn-icon-compact"
                :disabled="isPlanning || isBusy"
                title="Recalculate diff & upload size"
                aria-label="Recalculate diff and upload size"
                @click="refreshUploadPlan()"
              >
                <RefreshCw :size="13" :class="{ spin: isPlanning }" />
              </button>
            </div>
          </div>

          <div class="commit-plan-stats">
            <span>{{ projectName }} · {{ surahCount }} {{ surahCount === 1 ? 'surah' : 'surahs' }} · {{ ayahCount }} ayahs</span>
            <span v-if="uploadPlan" class="commit-diff-summary">
              <template v-if="displayAddedCount > 0">+{{ displayAddedCount }} new</template>
              <template v-if="displayModifiedCount > 0">{{ displayAddedCount > 0 ? ' · ' : '' }}~{{ displayModifiedCount }} updated</template>
              <template v-if="uploadPlan.deleteFileCount > 0">{{ (displayAddedCount + displayModifiedCount) > 0 ? ' · ' : '' }}-{{ uploadPlan.deleteFileCount }} removed</template>
              <template v-if="displaySkippedCount > 0">{{ (displayAddedCount + displayModifiedCount + uploadPlan.deleteFileCount) > 0 ? ' · ' : '' }}{{ displaySkippedCount }} unchanged</template>
              <template v-if="displayAddedCount + displayModifiedCount + uploadPlan.deleteFileCount + displaySkippedCount === 0">No changes detected</template>
            </span>
          </div>

          <div v-if="uploadPlan && (displayTimingsAndManifestBytes > 0 || (includeAudio && uploadPlan.audioBytes > 0))" class="commit-size-breakdown">
            <span>Timings &amp; manifest: {{ formatMegabytes(displayTimingsAndManifestBytes) }}</span>
            <span v-if="audioAvailable && includeAudio"> · Audio: {{ formatMegabytes(uploadPlan.audioBytes) }}</span>
            <span v-else-if="audioAvailable && !includeAudio" class="muted-note"> · Audio excluded</span>
          </div>

          <div v-if="uploadPlan?.error && !uploadPlan?.collision && !uploadPlan?.conflict" class="plan-error-line">
            <AlertTriangle :size="12" />
            <span>{{ uploadPlan.error }}</span>
          </div>

          <div v-if="displayChangedItems.length > 0" class="plan-files-toggle-wrap">
            <button type="button" class="plan-files-toggle" @click="showPlanFiles = !showPlanFiles">
              <ChevronDown :size="12" :class="{ 'rotated-180': showPlanFiles }" />
              <span>{{ showPlanFiles ? 'Hide' : 'Show' }} staged files ({{ displayChangedItems.length }})</span>
            </button>
            <div v-if="showPlanFiles" class="plan-files-list">
              <div v-for="item in displayChangedItems" :key="`${item.action}:${item.path}`" class="plan-file-row">
                <span class="plan-action-tag" :class="`tag-${item.action}`">
                  {{ item.action === 'add' ? '+' : item.action === 'modify' ? '~' : '-' }}
                </span>
                <code class="plan-file-path">{{ item.path }}</code>
                <span class="plan-file-size">{{ item.action === 'delete' ? 'delete' : formatBytes(item.bytes) }}</span>
              </div>
            </div>
          </div>

          <div class="commit-options">
            <label v-if="audioAvailable" class="audio-row">
              <input type="checkbox" v-model="includeAudio" :disabled="isUploading" />
              <span>
                Upload audio
                <small v-if="isCloudOrigin">— already-hosted files are skipped automatically</small>
              </span>
            </label>

            <input
              v-model="commitMessageInput"
              type="text"
              class="studio-input"
              :disabled="isBusy"
              :placeholder="defaultCommitPlaceholder"
              aria-label="Commit message (optional)"
            />
          </div>
        </div>

        <!-- Live upload progress -->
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

        <div v-if="activeCollision" class="notice notice-warn">
          <AlertTriangle :size="15" />
          <div>
            <strong>A project with this name or folder already exists on Hugging Face.</strong>
            <p>
              <code>{{ activeCollision.folder }}</code> is already taken. Upload to a new folder
              <code>{{ activeCollision.suggestedFolder }}</code> so nothing is overwritten.
            </p>
            <div class="notice-actions">
              <button type="button" class="btn-warning" :disabled="isBusy" @click="useSuggestedFolder(activeCollision.suggestedFolder)">
                Upload to {{ activeCollision.suggestedFolder }}
              </button>
              <button type="button" class="btn-secondary" :disabled="isBusy" @click="collision = false">
                Cancel
              </button>
            </div>
          </div>
        </div>

        <div v-if="activeConflict" class="notice notice-warn">
          <AlertTriangle :size="15" />
          <div>
            <strong>Hugging Face has a newer version of this project.</strong>
            <p>{{ activeConflictMessage }}</p>
            <div class="notice-actions">
              <button type="button" class="btn-warning" :disabled="isBusy" @click="startSync()">
                Refetch latest from Hugging Face
              </button>
              <button type="button" class="btn-secondary" :disabled="isBusy" @click="openDatasetConfig">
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
              <button type="button" class="btn-warning" :disabled="isBusy" @click="startSync('discard')">
                Discard my changes
              </button>
              <button type="button" class="btn-secondary" :disabled="isBusy" @click="startSync('keep-local-copy')">
                Keep mine as a copy
              </button>
            </div>
          </div>
        </div>

        <div v-if="syncMessage && !syncDecision" class="notice notice-compact" :class="syncOk ? 'notice-ok' : 'notice-warn'">
          <Check v-if="syncOk" :size="15" />
          <AlertTriangle v-else :size="15" />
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
          <div>
            <strong>Upload failed.</strong>
            <p>{{ error }}</p>
          </div>
        </div>
      </div>

      <!-- Anchored Footer -->
      <footer v-if="tab === 'download'" class="export-footer">
        <span class="footer-note">
          <template v-if="!canExport">Select a surah to export</template>
          <template v-else-if="scope === 'all' && allMode === 'zip'">
            {{ exportFormat === 'minimal' ? `Bundle includes ${timingGuideFilename}` : `Bundle ${fileName}` }}
          </template>
          <template v-else>
            {{ exportFormat === 'minimal' ? `Saves ${fileName} + ${timingGuideFilename}` : `Saves ${fileName}` }}
          </template>
        </span>
        <div class="footer-actions">
          <button type="button" class="btn-secondary" @click="close">Cancel</button>
          <button
            type="button"
            class="btn-primary"
            :disabled="isExporting || !canExport || Boolean(previewError)"
            @click="handleDownload"
          >
            <Loader2 v-if="isExporting" :size="14" class="spin" />
            <Download v-else :size="14" />
            <span>{{ isExporting ? 'Packaging…' : `Download ${fileName}` }}</span>
          </button>
        </div>
      </footer>

      <footer v-else class="export-footer">
        <span class="footer-note">
          {{
            isUploading
              ? (uploadLabel || progress || 'Syncing…')
              : isSyncing
                ? (progress || 'Checking updates…')
                : (surahCount > 0 ? `${surahCount} ${surahCount === 1 ? 'surah' : 'surahs'} · ${ayahCount} ayahs` : 'No surahs to upload')
          }}
        </span>
        <div class="footer-actions">
          <button v-if="isBusy" type="button" class="btn-secondary" @click="cancelUpload">Cancel</button>
          <button v-else type="button" class="btn-secondary" @click="close">Close</button>
          <button
            v-if="isCloudOrigin"
            type="button"
            class="btn-secondary"
            :disabled="isBusy"
            title="Refetch only timing files that changed on Hugging Face"
            @click="startSync()"
          >
            <RefreshCw :size="14" :class="{ spin: isSyncing }" />
            <span>{{ isSyncing ? 'Refetching…' : 'Refetch from dataset' }}</span>
          </button>
          <button type="button" class="btn-primary" :disabled="isBusy || !hasToken || surahCount === 0" @click="startUpload">
            <Loader2 v-if="isBusy" :size="14" class="spin" />
            <UploadCloud v-else :size="14" />
            <span>
              {{
                isUploading
                  ? (uploadTotalBytes > 0 ? `Syncing ${uploadPercent}%` : 'Syncing…')
                  : (displayTotalUploadBytes > 0
                    ? `${isCloudOrigin ? 'Sync Changes' : 'Publish'} (${formatMegabytes(displayTotalUploadBytes)})`
                    : (isCloudOrigin ? 'Sync Changes to Hugging Face' : 'Publish to Hugging Face'))
              }}
            </span>
          </button>
        </div>
      </footer>
    </section>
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
  exportAllCanonicalJsonPreview,
  exportMinimalSurahJson,
  exportMinimalProjectJson,
  exportMinimalProjectPreview,
  exportSurahsAsZip,
  downloadFile,
  downloadBlob,
  sanitizeBatchExportFileName,
  type ExportFormat,
} from '../services/exporters';
import { TIMING_GUIDE_FILENAME, TIMING_GUIDE_MD } from '../services/timingGuide';
import { isTauriEnvironment, saveFileToPath } from '../services/api';
import {
  getHfRepo,
  getHfToken,
  uploadProjectToHfDataset,
  syncProjectFromHf,
  inspectProjectAudioReachability,
  verifyHfConnection,
  previewHfUploadPlan,
  resolveTargetFolder,
  formatMegabytes,
  type CloudSyncStrategy,
  type HfUploadPlan,
} from '../services/cloudDataset';
import {
  Download, UploadCloud, X, Copy, Check, FileText, Layers, Loader2, Minimize2,
  ExternalLink, ShieldCheck, ShieldAlert, AlertTriangle, RefreshCw, GitCommitHorizontal, ChevronDown,
  BookOpen,
} from 'lucide-vue-next';

const visible = ref(false);
const isMinimized = ref(false);
const tab = ref<'download' | 'upload'>('download');

const scope = ref<'current' | 'all'>('current');
const exportFormat = ref<ExportFormat>('minimal');
const allMode = ref<'combined' | 'zip'>('combined');
const copied = ref(false);
const isExporting = ref(false);
const showGuide = ref(false);
const downloadNotice = ref('');
const timingGuideFilename = TIMING_GUIDE_FILENAME;
const timingGuideMd = TIMING_GUIDE_MD;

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

const targetFolderInput = ref('');
const userEditedFolder = ref(false);
const commitMessageInput = ref('');
const isPlanning = ref(false);
const uploadPlan = ref<HfUploadPlan | null>(null);
const showPlanFiles = ref(false);
let planAbort: AbortController | null = null;
let folderPlanTimer: ReturnType<typeof setTimeout> | null = null;

const project = computed(() => projectStore.project);
const projectName = computed(() => project.value.project_name);
const activeSurah = computed(() => projectStore.activeSurah.value);
const surahCount = computed(() => project.value.surahs?.length || 0);

const downloadTitle = computed(() => 'Download timing JSON');
const downloadSubtitle = computed(() =>
  exportFormat.value === 'minimal'
    ? 'Compact 10 ms timings — word text omitted'
    : 'Standard canonical JSON with Arabic text & phonemes');
const ayahCount = computed(() =>
  (project.value.surahs || []).reduce((total, surah) => total + (surah.ayahs?.length || 0), 0));
const isCloudOrigin = computed(() => Boolean(project.value.settings?.cloud_origin && project.value.settings?.cloud_folder));
const isBusy = computed(() => isUploading.value || isSyncing.value);

const proposedFolder = computed(() => {
  try {
    return resolveTargetFolder(project.value);
  } catch {
    return '';
  }
});

const activeTargetFolder = computed(() => {
  if (isCloudOrigin.value) return proposedFolder.value;
  return targetFolderInput.value.trim().replace(/^\/+|\/+$/g, '') || proposedFolder.value;
});

const displayItems = computed(() => {
  const plan = uploadPlan.value;
  if (!plan) return [];
  return includeAudio.value
    ? plan.items
    : plan.items.filter(item => item.kind !== 'audio');
});

const displayChangedItems = computed(() =>
  displayItems.value.filter(item => item.action === 'add' || item.action === 'modify' || item.action === 'delete'));

const displayAddedCount = computed(() => displayItems.value.filter(item => item.action === 'add').length);
const displayModifiedCount = computed(() => displayItems.value.filter(item => item.action === 'modify').length);
const displaySkippedCount = computed(() => displayItems.value.filter(item => item.action === 'unchanged').length);
const displayUploadFileCount = computed(() => displayAddedCount.value + displayModifiedCount.value);
const displayTimingsAndManifestBytes = computed(() => {
  const plan = uploadPlan.value;
  if (!plan) return 0;
  return plan.timingsBytes + plan.peaksBytes + plan.manifestBytes;
});
const displayTotalUploadBytes = computed(() => {
  const plan = uploadPlan.value;
  if (!plan) return 0;
  return displayTimingsAndManifestBytes.value + (includeAudio.value ? plan.audioBytes : 0);
});
const planUpToDate = computed(() => {
  const plan = uploadPlan.value;
  if (!plan || !plan.remoteChecked || plan.collision || plan.conflict) return false;
  return displayUploadFileCount.value === 0 && plan.deleteFileCount === 0;
});

const activeCollision = computed(() => {
  if (collision.value) {
    return { folder: collisionFolder.value, suggestedFolder: collisionSuggested.value };
  }
  if (uploadPlan.value?.collision) {
    return {
      folder: uploadPlan.value.collision.folder,
      suggestedFolder: uploadPlan.value.collision.suggestedFolder,
    };
  }
  return null;
});

const activeConflict = computed(() => conflict.value || Boolean(uploadPlan.value?.conflict));
const activeConflictMessage = computed(() => {
  if (conflict.value && error.value) return error.value;
  return uploadPlan.value?.conflict?.message
    || 'Syncing or pushing your edits is blocked while the remote dataset is newer. Refetch the latest version from Hugging Face first.';
});

const defaultCommitPlaceholder = computed(() => {
  const count = displayUploadFileCount.value;
  const del = uploadPlan.value?.deleteFileCount ?? 0;
  const verb = isCloudOrigin.value ? 'Sync' : 'Publish';
  const name = projectName.value || 'Recitation';
  return `Commit message (optional): ${verb} ${name}: ${count} updated, ${del} removed`;
});

function safeExportBase(name: string): string {
  try {
    return sanitizeBatchExportFileName(name || 'quran_timings');
  } catch {
    return 'quran_timings';
  }
}

const fileName = computed(() => {
  const safeProject = safeExportBase(projectName.value);
  if (scope.value === 'current') {
    const number = String(activeSurah.value?.surah_number ?? 1).padStart(3, '0');
    return `${number}.json`;
  }
  if (allMode.value === 'zip') {
    return `${safeProject}_dataset.zip`;
  }
  return `${safeProject}_all_surahs.json`;
});

const canPreview = computed(() =>
  surahCount.value > 0 &&
  (scope.value === 'current' ? Boolean(activeSurah.value) : allMode.value === 'combined'));
const PREVIEW_CHAR_LIMIT = 80_000;

/** Keep the on-screen preview small; a 114-surah document is tens of MB. */
function clipTextPreview(text: string): string {
  if (text.length <= PREVIEW_CHAR_LIMIT) return text;
  return `${text.slice(0, PREVIEW_CHAR_LIMIT)}\n\n… preview truncated. The full file is generated when you copy or download.`;
}

/** A broken project must show the exact validation error instead of crashing the dialog. */
const previewResult = computed<{ text: string; error: string }>(() => {
  if (!canPreview.value) return { text: '', error: '' };
  try {
    if (scope.value === 'current') {
      const surah = activeSurah.value;
      if (!surah) return { text: '', error: '' };
      const raw = exportFormat.value === 'minimal'
        ? exportMinimalSurahJson(surah, true, project.value.settings?.riwayah)
        : exportCanonicalJson(surah, true);
      return { text: clipTextPreview(raw), error: '' };
    }
    const preview = exportFormat.value === 'minimal'
      ? exportMinimalProjectPreview(project.value)
      : exportAllCanonicalJsonPreview(project.value);
    return { text: preview.text, error: '' };
  } catch (err) {
    return { text: '', error: err instanceof Error ? err.message : String(err) };
  }
});
const preview = computed(() => previewResult.value.text);
const previewError = computed(() => previewResult.value.error);

const canExport = computed(() => {
  if (isExporting.value || surahCount.value === 0) return false;
  return scope.value === 'current' ? Boolean(activeSurah.value) : true;
});

/** The complete document, built only when the user copies or downloads. */
function buildFullExportJson(): string {
  if (scope.value === 'current') {
    if (!activeSurah.value) return '';
    return exportFormat.value === 'minimal'
      ? exportMinimalSurahJson(activeSurah.value, true, project.value.settings?.riwayah)
      : exportCanonicalJson(activeSurah.value, true);
  }
  return exportFormat.value === 'minimal'
    ? exportMinimalProjectJson(project.value)
    : exportAllCanonicalJson(project.value, true);
}
const previewLabel = computed(() => {
  const kind = exportFormat.value === 'minimal' ? 'Minimal' : 'Normal';
  if (scope.value === 'current') {
    return activeSurah.value
      ? `Surah ${String(activeSurah.value.surah_number).padStart(3, '0')} · ${kind} JSON`
      : 'No active surah';
  }
  return allMode.value === 'zip'
    ? `${kind} dataset ZIP`
    : `${kind} project JSON`;
});

function clearDownloadFeedback() {
  downloadNotice.value = '';
  copied.value = false;
}

function setScope(next: 'current' | 'all') {
  if (scope.value === next) return;
  scope.value = next;
  clearDownloadFeedback();
}
function setExportFormat(next: ExportFormat) {
  if (exportFormat.value === next) return;
  exportFormat.value = next;
  clearDownloadFeedback();
}
function setAllMode(next: 'combined' | 'zip') {
  if (allMode.value === next) return;
  allMode.value = next;
  clearDownloadFeedback();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function copyPreview() {
  if (!canPreview.value || previewError.value) return;
  clearDownloadFeedback();
  try {
    const full = buildFullExportJson();
    if (!full) throw new Error('There is no timing JSON to copy for this scope.');
    // Yield first so the button state paints before a large document is built.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    await navigator.clipboard.writeText(full);
    copied.value = true;
    setTimeout(() => { copied.value = false; }, 1500);
  } catch (err) {
    downloadNotice.value = errorMessage(err);
  }
}

async function open() {
  if (isBusy.value || isExporting.value || isMinimized.value) {
    restoreModal();
    return;
  }
  isMinimized.value = false;
  visible.value = true;
  tab.value = 'download';
  exportFormat.value = 'minimal';
  scope.value = activeSurah.value && surahCount.value === 1 ? 'current' : surahCount.value > 1 ? 'all' : 'current';
  showGuide.value = false;
  clearDownloadFeedback();
  currentHfRepo.value = getHfRepo();
  currentHfToken.value = getHfToken();
  targetFolderInput.value = proposedFolder.value;
  userEditedFolder.value = false;
  commitMessageInput.value = '';
  uploadPlan.value = null;
  showPlanFiles.value = false;
  resetUpload();
  await projectStore.splitSharedSurahAudio().catch(() => 0);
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
    : (downloadNotice.value && !isExporting.value) || (error.value && !conflict.value) || conflict.value || syncDecision.value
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
        : downloadNotice.value
          ? 'Export failed'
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
        : downloadNotice.value
          ? downloadNotice.value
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

function siblingGuidePath(targetPath: string, guideFilename: string): string {
  const lastSlash = Math.max(targetPath.lastIndexOf('/'), targetPath.lastIndexOf('\\'));
  if (lastSlash < 0) return guideFilename;
  return `${targetPath.slice(0, lastSlash + 1)}${guideFilename}`;
}

/**
 * Saves a standalone timing JSON, attaching `TIMING_JSON_FORMAT.md` for minimal exports.
 * Desktop writes the guide into the same directory; Web triggers both downloads.
 */
async function saveJsonExport(content: string, filename: string, includeGuide: boolean): Promise<boolean> {
  if (isTauriEnvironment()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const target = await save({
      defaultPath: filename,
      filters: [{ name: 'Timing JSON', extensions: ['json'] }],
    });
    if (!target) return false;
    await saveFileToPath(target, content);
    if (includeGuide) {
      const guideTarget = siblingGuidePath(target, TIMING_GUIDE_FILENAME);
      if (guideTarget !== target) {
        await saveFileToPath(guideTarget, TIMING_GUIDE_MD);
      }
    }
    return true;
  }
  downloadFile(content, filename, 'application/json');
  if (includeGuide) {
    await new Promise<void>(resolve => setTimeout(resolve, 120));
    downloadFile(TIMING_GUIDE_MD, TIMING_GUIDE_FILENAME, 'text/markdown');
  }
  return true;
}

async function handleDownload() {
  if (!canExport.value) return;
  clearDownloadFeedback();
  isExporting.value = true;
  let finished = false;
  try {
    // Let the "Packaging…" state paint before serializing a full mushaf.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (scope.value === 'all' && allMode.value === 'zip') {
      const blob = await exportSurahsAsZip(project.value, true, exportFormat.value);
      downloadBlob(blob, fileName.value);
    } else if (!(await saveJsonExport(buildFullExportJson(), fileName.value, exportFormat.value === 'minimal'))) {
      return;
    }
    finished = true;
  } catch (err) {
    console.error('Export failed:', err);
    // Keep export errors inside the Download tab. Upload state is unrelated.
    downloadNotice.value = errorMessage(err);
  } finally {
    isExporting.value = false;
  }
  if (finished) close();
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

function switchToUploadTab() {
  tab.value = 'upload';
  currentHfRepo.value = getHfRepo();
  currentHfToken.value = getHfToken();
  if (!userEditedFolder.value) {
    targetFolderInput.value = proposedFolder.value;
  }
  resetUpload();
  void refreshUploadPlan();
}

function onFolderInputChange() {
  userEditedFolder.value = true;
  collision.value = false;
  if (folderPlanTimer) clearTimeout(folderPlanTimer);
  folderPlanTimer = setTimeout(() => {
    void refreshUploadPlan();
  }, 420);
}

function resetFolderInput() {
  userEditedFolder.value = false;
  targetFolderInput.value = proposedFolder.value;
  collision.value = false;
  void refreshUploadPlan();
}

function useSuggestedFolder(suggested: string) {
  targetFolderInput.value = suggested;
  userEditedFolder.value = true;
  collision.value = false;
  void upload(false, suggested);
}

async function refreshUploadPlan(explicitFolder?: string) {
  if (surahCount.value === 0) {
    uploadPlan.value = null;
    return;
  }
  planAbort?.abort();
  const controller = new AbortController();
  planAbort = controller;
  isPlanning.value = true;

  try {
    await projectStore.splitSharedSurahAudio().catch(() => 0);
    const folderOverride = explicitFolder ?? ((isCloudOrigin.value || userEditedFolder.value) ? activeTargetFolder.value : '');
    const plan = await previewHfUploadPlan(project.value, {
      repo: currentHfRepo.value,
      token: currentHfToken.value,
      ...(folderOverride ? { targetFolder: folderOverride } : {}),
      projectId: projectIdentity(),
      uploadAudio: audioAvailable.value,
      abortSignal: controller.signal,
    });
    if (!controller.signal.aborted && planAbort === controller) {
      uploadPlan.value = plan;
    }
  } finally {
    if (planAbort === controller) {
      isPlanning.value = false;
      planAbort = null;
    }
  }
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
  if (surahCount.value === 0) {
    error.value = 'This project has no surahs to upload yet.';
    return;
  }
  const explicitFolder = (isCloudOrigin.value || userEditedFolder.value) ? activeTargetFolder.value : '';
  await upload(false, explicitFolder);
}

async function upload(overwrite: boolean, folder: string, force = false) {
  planAbort?.abort();
  collision.value = false;
  conflict.value = false;
  error.value = '';
  syncSummary.value = null;
  syncMessage.value = '';
  syncOk.value = false;
  uploadPercent.value = 0;
  uploadLabel.value = '';
  uploadedBytes.value = 0;
  uploadTotalBytes.value = 0;
  isUploading.value = true;
  progress.value = 'Preparing files…';
  uploadAbort = new AbortController();

  try {
    await projectStore.splitSharedSurahAudio(msg => { progress.value = msg; }).catch(() => 0);
    const result = await uploadProjectToHfDataset(project.value, {
      overwrite,
      ...(folder ? { targetFolder: folder } : {}),
      ...(commitMessageInput.value.trim() ? { commitMessage: commitMessageInput.value.trim() } : {}),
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
      targetFolderInput.value = result.folder || targetFolderInput.value;
      userEditedFolder.value = false;
      commitMessageInput.value = '';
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
      void refreshUploadPlan(result.folder);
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
    void refreshUploadPlan();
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
  planAbort?.abort();
  if (folderPlanTimer) clearTimeout(folderPlanTimer);
  window.removeEventListener('keydown', handleKeydown);
  removeBackgroundDialog('export');
});
</script>

<style scoped>
.export-backdrop {
  padding: 20px;
}

.export-dialog {
  width: min(740px, calc(100vw - 32px));
  max-height: min(820px, calc(100vh - 40px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: var(--radius-xl);
  border: 1px solid var(--border-medium);
  background: var(--bg-surface);
  box-shadow: var(--shadow-e4);
}

/* ---------- Header ---------- */
.export-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}

.header-brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.brand-mark {
  width: 32px;
  height: 32px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: var(--radius-md);
  background: var(--accent-primary);
  color: #fff;
}

.brand-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.modal-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--text-main);
  line-height: 1.25;
}

.modal-subtitle {
  font-size: var(--text-xs);
  color: var(--text-muted);
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.header-controls {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.mode-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--radius-md);
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
}

.mode-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border: 0;
  border-radius: calc(var(--radius-md) - 3px);
  background: transparent;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition: color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}

.mode-tab:hover {
  color: var(--text-main);
}

.mode-tab.active {
  color: var(--text-main);
  background: var(--bg-surface-elevated);
  box-shadow: var(--shadow-e1), inset 0 0 0 1px var(--border-subtle);
}

/* ---------- Body ---------- */
.export-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

/* Scope / Format controls */
.controls-card {
  display: flex;
  flex-direction: column;
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.control-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  padding: 9px 12px;
}

.control-subrow {
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  border-bottom-left-radius: calc(var(--radius-md) - 1px);
  border-bottom-right-radius: calc(var(--radius-md) - 1px);
}

.package-hint {
  font-size: 11px;
  color: var(--text-muted);
}

.option-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.option-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-muted);
}

.segmented-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
}

.seg-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  font-family: var(--font-ui);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--dur-fast) var(--ease-out), background var(--dur-fast) var(--ease-out);
}

.seg-tab:hover {
  color: var(--text-main);
}

.seg-tab.active {
  color: var(--text-main);
  background: var(--bg-surface-elevated);
  box-shadow: inset 0 0 0 1px var(--border-subtle);
}

.seg-badge {
  color: var(--text-secondary);
  font-size: 11px;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.seg-count {
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-surface-hover);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 10px;
  font-weight: 600;
}

.seg-tab.active .seg-count {
  background: var(--accent-subtle);
  color: var(--accent-primary);
}

/* Format Guide strip */
.guide-strip {
  display: flex;
  flex-direction: column;
  padding: 8px 12px;
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.guide-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.format-note {
  flex: 1;
  min-width: 220px;
  margin: 0;
  font-size: var(--text-xs);
  line-height: 1.45;
  color: var(--text-muted);
}

.format-note code {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
}

.guide-drawer {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
  max-height: 210px;
  overflow: auto;
}

.guide-text {
  margin: 0;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.5;
  color: var(--text-secondary);
  white-space: pre-wrap;
  word-break: break-word;
}

.rotated-180 {
  transform: rotate(180deg);
  transition: transform var(--dur-fast) var(--ease-out);
}

/* Preview Frame */
.preview-frame {
  flex: 0 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-input);
  overflow: hidden;
}

.preview-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  background: var(--bg-surface-elevated);
  border-bottom: 1px solid var(--border-subtle);
}

.preview-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.preview-title {
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-secondary);
}

.file-chip {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.preview {
  margin: 0;
  padding: 11px 14px;
  max-height: 260px;
  min-height: 0;
  overflow: auto;
  font-family: var(--font-mono);
  font-size: 11px;
  line-height: 1.55;
  color: var(--text-main);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}

.preview-state {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 14px;
  font-size: var(--text-xs);
  line-height: 1.5;
}

.preview-state-error {
  color: var(--ruby-primary);
  background: var(--ruby-bg);
  white-space: pre-wrap;
  word-break: break-word;
}

.preview-state-zip {
  flex-direction: column;
  gap: 6px;
  color: var(--text-secondary);
}

.zip-lead {
  margin: 0;
  font-weight: 600;
  color: var(--text-main);
}

.zip-contents {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  color: var(--text-muted);
}

.zip-contents code {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-secondary);
}

/* ---------- Shared Quiet Controls ---------- */
.btn-ghost {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-secondary);
  font-family: var(--font-ui);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.25;
  cursor: pointer;
  transition:
    background var(--dur-fast) var(--ease-out),
    color var(--dur-fast) var(--ease-out),
    border-color var(--dur-fast) var(--ease-out);
}

.btn-ghost:hover:not(:disabled) {
  background: var(--bg-surface-hover);
  border-color: var(--border-medium);
  color: var(--text-main);
}

.btn-ghost:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn-icon-compact {
  padding: 5px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
}

.btn-warning {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 13px;
  border: none;
  border-radius: var(--radius-sm);
  background: var(--amber-primary);
  color: #fff;
  font-size: var(--text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: opacity var(--dur-fast) var(--ease-out);
}

.btn-warning:hover:not(:disabled) {
  opacity: 0.92;
}

.btn-warning:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ---------- Hugging Face Cards ---------- */
.surface-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface-elevated);
}

.card-head-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.card-identity {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.field-eyebrow {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}

.card-title {
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-main);
}

.hf-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--accent-primary);
  text-decoration: none;
  word-break: break-word;
}

.hf-link:hover {
  color: var(--accent-hover);
  text-decoration: underline;
}

.card-head-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: var(--radius-pill);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}

.status-ok {
  background: var(--emerald-bg);
  border: 1px solid var(--emerald-border);
  color: var(--emerald-primary);
}

.status-danger {
  background: var(--ruby-bg);
  border: 1px solid var(--ruby-border);
  color: var(--ruby-primary);
}

.status-chip.clickable {
  cursor: pointer;
}

.folder-field {
  display: flex;
  align-items: center;
  gap: 10px;
}

.inline-label {
  font-size: var(--text-xs);
  font-weight: 500;
  color: var(--text-muted);
  white-space: nowrap;
}

.folder-static {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent-primary);
  word-break: break-all;
}

.folder-input-group {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}

.studio-input {
  width: 100%;
  min-width: 0;
  padding: 6px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-input);
  color: var(--text-main);
  font-family: var(--font-ui);
  font-size: var(--text-xs);
  transition: border-color var(--dur-fast) var(--ease-out);
}

.studio-input:focus {
  outline: none;
  border-color: var(--border-focus);
}

.mono-input {
  font-family: var(--font-mono);
  font-size: 11.5px;
}

/* Commit Plan */
.commit-plan-title {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
}

.commit-icon {
  color: var(--accent-primary);
}

.commit-plan-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.plan-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: var(--radius-pill);
  font-size: 10.5px;
  font-weight: 600;
}

.plan-badge-ready {
  background: var(--sky-bg);
  color: var(--sky-primary);
}

.plan-badge-ok {
  background: var(--emerald-bg);
  color: var(--emerald-primary);
}

.plan-badge-warn {
  background: var(--amber-bg);
  color: var(--amber-primary);
}

.plan-badge-muted {
  background: var(--bg-input);
  color: var(--text-muted);
  border: 1px solid var(--border-subtle);
}

.size-chip {
  padding: 3px 9px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--accent-border);
  background: var(--accent-subtle);
  color: var(--accent-primary);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.size-chip-zero {
  background: var(--emerald-bg);
  border-color: var(--emerald-border);
  color: var(--emerald-primary);
}

.commit-plan-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.commit-diff-summary {
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 500;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.commit-size-breakdown {
  font-size: 11px;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.muted-note {
  color: var(--text-muted);
}

.plan-error-line {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--amber-primary);
}

.plan-files-toggle-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.plan-files-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  align-self: flex-start;
  padding: 2px 0;
  background: transparent;
  border: none;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent-primary);
  cursor: pointer;
}

.plan-files-list {
  max-height: 120px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 8px;
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
}

.plan-file-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  line-height: 1.4;
}

.plan-action-tag {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: var(--radius-xs);
  font-family: var(--font-mono);
  font-weight: 700;
  flex-shrink: 0;
}

.tag-add {
  background: var(--emerald-bg);
  color: var(--emerald-primary);
}

.tag-modify {
  background: var(--sky-bg);
  color: var(--sky-primary);
}

.tag-delete {
  background: var(--ruby-bg);
  color: var(--ruby-primary);
}

.plan-file-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  color: var(--text-main);
}

.plan-file-size {
  font-family: var(--font-mono);
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.commit-options {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--border-subtle);
}

.audio-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  cursor: pointer;
}

.audio-row input[type='checkbox'] {
  accent-color: var(--accent-primary);
}

.audio-row small {
  color: var(--text-muted);
}

.sync-summary {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--text-muted);
}

/* Progress & Notices */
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
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-main);
}

.progress-head span:last-child {
  font-family: var(--font-mono);
  color: var(--text-secondary);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.progress-track {
  height: 6px;
  border-radius: var(--radius-pill);
  background: var(--bg-input);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  border-radius: inherit;
  background: var(--accent-primary);
  transition: width 120ms linear;
}

.notice {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  border: 1px solid var(--border-subtle);
}

.notice-compact {
  padding: 8px 10px;
}

.notice p {
  margin: 2px 0 0;
  color: var(--text-secondary);
}

.notice code {
  font-family: var(--font-mono);
  font-size: 11px;
}

.notice-warn {
  background: var(--amber-bg);
  border-color: var(--amber-border);
  color: var(--amber-primary);
}

.notice-ok {
  background: var(--emerald-bg);
  border-color: var(--emerald-border);
  color: var(--emerald-primary);
}

.notice-error {
  background: var(--ruby-bg);
  border-color: var(--ruby-border);
  color: var(--ruby-primary);
}

.notice-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.notice-inline {
  margin: 0;
  color: inherit;
  font-size: var(--text-xs);
}

/* ---------- Anchored Footer ---------- */
.export-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 20px;
  border-top: 1px solid var(--border-subtle);
  background: var(--bg-surface-elevated);
}

.footer-note {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.spin {
  animation: spin 0.9s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 640px) {
  .export-backdrop {
    padding: 0;
  }

  .export-dialog {
    width: 100vw;
    max-width: 100vw;
    height: 100dvh;
    max-height: 100dvh;
    border-radius: 0;
    border: none;
  }

  .export-header {
    flex-wrap: wrap;
    padding: 14px 16px;
  }

  .header-controls {
    width: 100%;
    justify-content: space-between;
  }

  .export-body {
    padding: 14px 16px;
  }

  .export-footer {
    flex-direction: column;
    align-items: stretch;
    padding: 12px 16px;
  }

  .footer-note {
    display: none;
  }

  .footer-actions {
    justify-content: flex-end;
  }
}
</style>
