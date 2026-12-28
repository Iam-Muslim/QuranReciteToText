<template>
  <div class="app-layout">
    <!-- Top Global Navigation Bar -->
    <TopNavbar 
      @open-update-modal="updateModalRef?.open()" 
    />

    <!-- First Tab: Projects Hub (Visual Studio / Editor Start Hub) -->
    <ProjectsHub v-show="projectStore.currentTab.value === 'projects'" />

    <!-- Second Tab: Main Studio Workspace (Cached in Memory for 0% CPU & Disk Spikes) -->
    <div v-show="projectStore.currentTab.value === 'studio'" class="workspace-body">
      <!-- Mobile drawer backdrops -->
      <div
        class="sidebar-backdrop"
        :class="{ visible: !projectStore.sidebarCollapsed.value }"
        @click="projectStore.sidebarCollapsed.value = true"
        aria-hidden="true"
      ></div>
      <div
        class="sidebar-backdrop issues-backdrop"
        :class="{ visible: projectStore.issuesDrawerOpen.value }"
        @click="projectStore.issuesDrawerOpen.value = false"
        aria-hidden="true"
      ></div>

      <!-- Left: Surah Project Tree (Only Active Recitations) -->
      <SurahSidebar @add-surah="alignmentModalRef?.open()" @export="exportModalRef?.open()" />

      <!-- Center: Timeline & Mushaf View (Timeline always at full useful height) -->
      <main class="center-stage">
        <!-- Interactive Multi-Res Waveform with Draggable Handles -->
        <div class="timeline-pane-wrapper">
          <WaveformEditor @word-context-menu="handleWordContextMenu" />
        </div>

        <!-- Synchronized  Mushaf View with Precision Word Tracking -->
        <div class="mushaf-pane-wrapper">
          <MushafView @word-context-menu="handleWordContextMenu" />
        </div>
      </main>

      <!-- Right: Automated Quality Check Panel (In-flow layout, does NOT cover segments) -->
      <IssuesDrawer />
    </div>

    <!-- Modals & Overlays -->
    <WordContextMenu 
      ref="contextMenuRef" 
      @open-edit-word="handleOpenEditWord" 
    />
    <EditWordModal ref="editWordModalRef" />
    <ExportModal ref="exportModalRef" />
    <AlignmentModal ref="alignmentModalRef" />
    <AudioAttachPrompt />
    <MinimizedDialogsDock />

    <!-- Web-only: prompt to download the desktop build for audio alignment -->
    <div
      v-if="!isTauri && showDownloadToast"
      class="download-toast"
      role="status"
      @click="openReleases"
    >
      <span class="download-toast__icon" aria-hidden="true">⬇</span>
      <div class="download-toast__body">
        <span class="download-toast__title">Download Windows / Linux version</span>
        <span class="download-toast__sub">to align audios</span>
      </div>
      <button class="download-toast__close" type="button" aria-label="Dismiss" @click.stop="dismissDownloadToast">×</button>
    </div>

    <!-- Desktop-only overlays (unmounted on mobile browser) -->
    <template v-if="isTauri">
      <UpdateModal ref="updateModalRef" @setup-closed="maybePromptAppUpdate" />
      <CommandPalette 
        @open-export-modal="exportModalRef?.open()" 
        @open-alignment-modal="alignmentModalRef?.open()" 
        @open-update-modal="updateModalRef?.open('app_update')" 
      />
      <HotkeyCheatSheet />
    </template>
  </div>
</template>
<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from 'vue';
import { isTauriEnvironment } from './services/api';

const isTauri = isTauriEnvironment();

const showDownloadToast = ref(false);
let downloadToastTimer: ReturnType<typeof setTimeout> | null = null;

function openReleases() {
  window.open('https://github.com/Iam-Muslim/QuranReciteToText/releases', '_blank', 'noopener,noreferrer');
}

function dismissDownloadToast() {
  showDownloadToast.value = false;
  if (downloadToastTimer !== null) {
    clearTimeout(downloadToastTimer);
    downloadToastTimer = null;
  }
}

function handleGlobalKeydown(e: KeyboardEvent) {
  if (!isTauri || !(e.ctrlKey || e.metaKey)) return;
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
  const key = e.key.toLowerCase();
  // Ctrl+B: Toggle Recitations Sidebar
  if (key === 'b') {
    e.preventDefault();
    projectStore.sidebarCollapsed.value = !projectStore.sidebarCollapsed.value;
  }
  // Ctrl+Shift+A: Align New Recitation Audio (the studio's + button)
  if (key === 'a' && e.shiftKey && projectStore.currentTab.value === 'studio') {
    e.preventDefault();
    alignmentModalRef.value?.open();
  }
}
import { projectStore } from './services/projectStore';
import { versionService } from './services/VersionService';
import TopNavbar from './components/TopNavbar.vue';
import ProjectsHub from './components/ProjectsHub.vue';
import SurahSidebar from './components/SurahSidebar.vue';
import WaveformEditor from './components/WaveformEditor.vue';
import MushafView from './components/MushafView.vue';
import IssuesDrawer from './components/IssuesDrawer.vue';
import WordContextMenu from './components/WordContextMenu.vue';
import EditWordModal from './components/EditWordModal.vue';
import ExportModal from './components/ExportModal.vue';
import AlignmentModal from './components/AlignmentModal.vue';
import AudioAttachPrompt from './components/AudioAttachPrompt.vue';
import MinimizedDialogsDock from './components/MinimizedDialogsDock.vue';
import UpdateModal from './components/UpdateModal.vue';
import CommandPalette from './components/CommandPalette.vue';
import HotkeyCheatSheet from './components/HotkeyCheatSheet.vue';
import type { AlignedWord } from './types/aligner';

const contextMenuRef = ref<InstanceType<typeof WordContextMenu> | null>(null);
const editWordModalRef = ref<InstanceType<typeof EditWordModal> | null>(null);
const exportModalRef = ref<InstanceType<typeof ExportModal> | null>(null);
const alignmentModalRef = ref<InstanceType<typeof AlignmentModal> | null>(null);
const updateModalRef = ref<InstanceType<typeof UpdateModal> | null>(null);
let startupUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let stopCloseListener: (() => void) | null = null;
const FOCUS_RECHECK_INTERVAL_MS = 30 * 60 * 1000;
let lastUpdateCheckAt = 0;

/** Edits made moments before closing are still waiting for the autosave. */
async function saveBeforeClosing() {
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    stopCloseListener = await getCurrentWindow().onCloseRequested(() => projectStore.settleBeforeExit());
  } catch (error) {
    console.warn('Could not watch for the window closing:', error);
  }
}

/** Opened by the Rust side once Python setup is confirmed missing. */
function openEngineSetup() {
 updateModalRef.value?.open('app_init', { autoStart: true });
}

function maybePromptAppUpdate() {
  if (!isTauri) return;
  if (!versionService.shouldAutoPrompt()) return;
  if (updateModalRef.value?.isOpen()) return;
  versionService.markAutoPrompted();
  updateModalRef.value?.open('app_update');
}

/**
 * Desktop apps are often left open for days. Re-check when the window becomes
 * visible again (throttled) so a release published mid-session is noticed
 * without waiting for the 4-hour background poll.
 */
function recheckForUpdatesOnFocus() {
  if (!isTauri || document.visibilityState !== 'visible') return;
  if (updateModalRef.value?.isOpen()) return;
  const state = versionService.updateState.value;
  if (state === 'downloading' || state === 'installing' || state === 'done') return;
  const now = Date.now();
  if (now - lastUpdateCheckAt < FOCUS_RECHECK_INTERVAL_MS) return;
  lastUpdateCheckAt = now;
  void versionService.checkForUpdates({ silent: true }).then(() => maybePromptAppUpdate());
}

watch(
  [() => versionService.hasUpdate.value, () => versionService.latestVersion.value],
  ([hasUp]) => {
    if (hasUp) maybePromptAppUpdate();
  }
);

onMounted(async () => {
  projectStore.currentTab.value = 'projects';

  // Web build: nudge visitors to the desktop build for audio alignment.
  if (!isTauri) {
    showDownloadToast.value = true;
    downloadToastTimer = setTimeout(() => {
      showDownloadToast.value = false;
      downloadToastTimer = null;
    }, 10000);
  }

  // Small screens: start with the sidebar closed (it becomes a drawer)
  try {
    if (window.innerWidth <= 760) projectStore.sidebarCollapsed.value = true;
  } catch (error) {
     console.warn('Could not read window size:', error);
   }

  if (isTauri) {
    void saveBeforeClosing();
    versionService.startBackgroundPolling();
    window.addEventListener('keydown', handleGlobalKeydown);
    window.addEventListener('quran-open-setup', openEngineSetup);
    window.addEventListener('focus', recheckForUpdatesOnFocus);
    document.addEventListener('visibilitychange', recheckForUpdatesOnFocus);

    try {
      const { invoke } = await import('@tauri-apps/api/core');
      const isInstalled = await invoke<boolean>('is_engine_installed');
      if (!isInstalled) {
        updateModalRef.value?.open('app_init');
      }
    } catch (error) {
      console.warn('Engine install check failed:', error);
    }

    // App updates must never depend on the Python engine being installed.
    // Users who are still completing setup also need update notifications.
    startupUpdateTimer = setTimeout(() => {
      startupUpdateTimer = null;
      lastUpdateCheckAt = Date.now();
      void versionService.init().then(() => maybePromptAppUpdate());
    }, 1200);
  }
});

onUnmounted(() => {
  if (startupUpdateTimer !== null) {
    clearTimeout(startupUpdateTimer);
    startupUpdateTimer = null;
  }
  if (downloadToastTimer !== null) {
    clearTimeout(downloadToastTimer);
    downloadToastTimer = null;
  }
  stopCloseListener?.();
  versionService.stopBackgroundPolling();
  window.removeEventListener('keydown', handleGlobalKeydown);
  window.removeEventListener('quran-open-setup', openEngineSetup);
  window.removeEventListener('focus', recheckForUpdatesOnFocus);
  document.removeEventListener('visibilitychange', recheckForUpdatesOnFocus);
});

function handleWordContextMenu(e: MouseEvent | TouchEvent, word: AlignedWord) {
  contextMenuRef.value?.open(e, word);
}

function handleOpenEditWord(word: AlignedWord) {
  editWordModalRef.value?.open(word);
}
</script>

<style scoped>
.app-layout {
  display: flex;
  flex-direction: column;
  height: 100vh;
  height: 100dvh;
  width: 100vw;
  padding-bottom: env(safe-area-inset-bottom, 0px);
  overflow: hidden;
  background: var(--bg-base);
}

.workspace-body {
  display: flex;
  flex: 1;
  min-height: 0;
  position: relative;
  overflow: hidden;
}

.center-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
}

/* Master Timeline Pane — tightly fitted to tracks, zero empty space */
.timeline-pane-wrapper {
  width: 100%;
  overflow: hidden;
  position: relative;
  flex-shrink: 0;
  height: auto;
  display: flex;
  flex-direction: column;
}

/* Sacred Mushaf Viewer Pane */
.mushaf-pane-wrapper {
  flex: 1;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  position: relative;
  display: flex;
  flex-direction: column;
}

/* Mobile drawer backdrop (hidden on desktop) */
.sidebar-backdrop {
  display: none;
}

/* Web-only download toast */
.download-toast {
  position: fixed;
  right: 16px;
  bottom: 16px;
  z-index: 90;
  display: flex;
  align-items: center;
  gap: 10px;
  max-width: min(360px, calc(100vw - 32px));
  padding: 10px 12px;
  background: var(--bg-surface-elevated);
  color: var(--text-main, #e6e6f0);
  border: 1px solid var(--border-medium, rgba(255, 255, 255, 0.12));
  border-radius: var(--radius-md, 10px);
  box-shadow: var(--shadow-e4, 0 10px 30px rgba(0, 0, 0, 0.35));
  cursor: pointer;
  user-select: none;
  animation: download-toast-in 0.22s ease-out;
}

.download-toast__icon {
  font-size: 18px;
  line-height: 1;
  color: var(--accent-primary, #7c6cff);
}

.download-toast__body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.download-toast__title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
}

.download-toast__sub {
  font-size: 11.5px;
  color: var(--text-muted, rgba(230, 230, 240, 0.7));
  line-height: 1.2;
}

.download-toast__close {
  border: none;
  background: transparent;
  color: var(--text-muted, rgba(230, 230, 240, 0.7));
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 6px;
}

.download-toast__close:hover {
  background: var(--bg-surface-hover);
  color: var(--text-main, #e6e6f0);
}

@keyframes download-toast-in {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (max-width: 760px) {
  .download-toast {
    right: 12px;
    bottom: 12px;
    left: 12px;
    max-width: none;
  }
}

@media (max-width: 760px) {
  .workspace-body {
    position: relative;
  }

  /* Sidebar becomes an overlay drawer */
  .workspace-body > :deep(aside.surah-sidebar:not(.collapsed)) {
    position: absolute;
    top: 0;
    left: 0;
    bottom: 0;
    z-index: 60;
    width: min(80vw, 320px) !important;
    box-shadow: var(--shadow-e4);
    border-right: 1px solid var(--border-medium);
  }

  .sidebar-backdrop.visible {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 55;
    background: rgba(0, 0, 0, 0.45);
  }

  /* Cap the timeline pane so the mushaf stays visible */
  .timeline-pane-wrapper {
    height: auto;
    max-height: 42vh !important;
    min-height: 180px;
  }
}
</style>
