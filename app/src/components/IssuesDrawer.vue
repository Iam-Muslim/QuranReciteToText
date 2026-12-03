<template>
  <aside class="issues-drawer" :class="{ 'is-open': projectStore.issuesDrawerOpen.value }" aria-label="Revise">
    <div class="drawer-head">
      <span class="drawer-title">Revise</span>
      <span class="drawer-count" :class="{ clear: pendingCount === 0 }">{{ pendingCount }}</span>
      <div class="head-actions">
        <button
          class="icon-btn"
          @click="projectStore.jumpToNextIssue()"
          :disabled="totalCount === 0"
          aria-label="Next issue"
          title="Next issue (Tab)"
        >
          <ChevronRight :size="14" />
        </button>
        <button
          class="icon-btn"
          @click="projectStore.issuesDrawerOpen.value = false"
          aria-label="Close"
        >
          <X :size="14" />
        </button>
      </div>
    </div>

    <div class="progress-track">
      <div
        class="progress-fill"
        :class="{ full: cleanPercent === 100 }"
        :style="{ width: `${cleanPercent}%` }"
      ></div>
    </div>

    <div class="tabs" role="tablist" aria-label="Issue filters">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        class="tab"
        :class="{ active: activeFilter === tab.key, 'has-critical': tab.key === 'missing' && tab.count > 0 }"
        role="tab"
        :aria-selected="activeFilter === tab.key"
        @click="activeFilter = tab.key"
      >
        <span>{{ tab.label }}</span>
        <span v-if="tab.count" class="tab-count" :class="{ critical: tab.key === 'missing' }">{{ tab.count }}</span>
      </button>
    </div>

    <div class="rows">
      <div
        v-for="issue in visibleIssues"
        :key="issue.id"
        class="row"
        :class="{
          selected: projectStore.activeWordLocation.value === issue.location,
          done: issue.resolved,
          critical: !issue.resolved && isCriticalIssue(issue),
          normal: !issue.resolved && !isCriticalIssue(issue),
        }"
        role="button"
        tabindex="0"
        @click="jumpToIssue(issue)"
        @keydown.enter.prevent="jumpToIssue(issue)"
        @keydown.space.prevent="jumpToIssue(issue)"
      >
        <div class="row-top">
          <span class="mark" :class="markClass(issue)" aria-hidden="true"></span>
          <span
            v-if="issue.type === 'missing_word' && /^\[word \d+\]$/.test(issue.word)"
            class="word word-missing"
            dir="ltr"
          >
            Missing word in Ayah {{ issue.ayah_number }}
          </span>
          <span v-else class="word" dir="rtl" lang="ar">{{ toDisplayArabic(issue.word) }}</span>
          <button
            class="check"
            :class="{ checked: issue.resolved }"
            @click.stop="toggleVerify(issue)"
            :aria-label="issue.resolved ? 'Mark unverified' : 'Mark verified'"
            :title="issue.resolved ? 'Mark unverified (V)' : 'Mark verified (V)'"
          >
            <Check :size="13" />
          </button>
        </div>

        <div class="row-bottom">
          <span
            class="reason"
            :class="{ critical: isCriticalIssue(issue), done: issue.resolved }"
            :title="issue.message"
          >
            {{ reasonLabel(issue.type) }}
          </span>
          <span class="meta" dir="ltr">Ayah {{ issue.ayah_number }} · {{ issue.timestamp.toFixed(1) }}s</span>
          <span class="detail" :title="issue.message">{{ issue.message }}</span>
        </div>
      </div>

      <div v-if="visibleIssues.length === 0" class="empty">
        <CheckCircle2 :size="26" />
        <span>{{ emptyLabel }}</span>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { projectStore } from '../services/projectStore';
import { toDisplayArabic } from '../services/arabicText';
import type { ConfidenceIssue } from '../types/aligner';
import { ChevronRight, Check, CheckCircle2, X } from 'lucide-vue-next';

type FilterKey = 'pending' | 'missing' | 'done' | 'all';
const activeFilter = ref<FilterKey>('pending');

const allIssues = computed(() => projectStore.issues.value);
const totalCount = computed(() => allIssues.value.length);
const pendingCount = computed(() => allIssues.value.filter((issue) => !issue.resolved).length);
const missingCount = computed(() => allIssues.value.filter((issue) => !issue.resolved && issue.type === 'missing_word').length);
const resolvedCount = computed(() => allIssues.value.filter((issue) => issue.resolved).length);

const cleanPercent = computed(() => {
  const stats = projectStore.surahStats.value;
  if (!stats.totalWords) return 100;
  const reviewed = Math.min(stats.totalWords, stats.cleanWords + stats.resolvedIssues);
  return Math.min(100, Math.round((reviewed / stats.totalWords) * 100));
});

const tabs = computed(() => [
  { key: 'pending' as const, label: 'Pending', count: pendingCount.value },
  { key: 'missing' as const, label: 'Missing', count: missingCount.value },
  { key: 'done' as const, label: 'Done', count: resolvedCount.value },
  { key: 'all' as const, label: 'All', count: totalCount.value },
]);

const visibleIssues = computed(() => {
  switch (activeFilter.value) {
    case 'pending':
      return allIssues.value.filter((issue) => !issue.resolved);
    case 'missing':
      return allIssues.value.filter((issue) => !issue.resolved && issue.type === 'missing_word');
    case 'done':
      return allIssues.value.filter((issue) => issue.resolved);
    default:
      return allIssues.value;
  }
});

const emptyLabel = computed(() => {
  if (activeFilter.value === 'missing') return 'No missing words';
  if (activeFilter.value === 'pending' && totalCount.value > 0) return 'All clear';
  return 'Nothing here';
});

function isCriticalIssue(issue: ConfidenceIssue): boolean {
  return issue.type === 'missing_word' || issue.severity === 'critical';
}

function markClass(issue: ConfidenceIssue): string {
  if (issue.resolved) return 'done';
  return isCriticalIssue(issue) ? 'critical' : 'normal';
}

function reasonLabel(type: ConfidenceIssue['type']): string {
  switch (type) {
    case 'missing_word': return 'Missing Word';
    case 'phoneme_mismatch': return 'Phoneme Mismatch';
    case 'phoneme_gap': return 'Silence Gap';
    case 'extra_segment': return 'Extra Segment';
    default: return type;
  }
}

function jumpToIssue(issue: ConfidenceIssue) {
  projectStore.selectWord(issue.location, true, issue.timestamp);
}

function toggleVerify(issue: ConfidenceIssue) {
  projectStore.toggleIssueVerified(issue.id);
}
</script>

<style scoped>
.issues-drawer {
  width: var(--drawer-width, 352px);
  height: 100%;
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  background: var(--bg-surface);
  border-inline-start: 1px solid var(--border-subtle);
  overflow: hidden;
  z-index: 20;
  transition: width var(--dur-base) var(--ease-out), opacity var(--dur-fast) var(--ease-out);
}

.issues-drawer:not(.is-open) {
  width: 0;
  border-color: transparent;
  opacity: 0;
  pointer-events: none;
}

@media (max-width: 760px) {
  .issues-drawer {
    position: absolute;
    inset-block: 0;
    inset-inline-end: 0;
    height: 100%;
    width: min(88vw, 360px);
    z-index: 60;
    box-shadow: var(--shadow-e4);
    transform: translateX(100%);
    transition: transform var(--dur-over) var(--ease-out), opacity var(--dur-fast) var(--ease-out);
  }

  .issues-drawer:not(.is-open) {
    width: min(88vw, 360px);
    opacity: 0;
    pointer-events: none;
  }

  .issues-drawer.is-open {
    transform: translateX(0);
    opacity: 1;
    pointer-events: auto;
  }
}

.drawer-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px 10px;
  flex-shrink: 0;
}

.drawer-title {
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--text-main);
  letter-spacing: 0.01em;
}

.drawer-count {
  font-family: var(--font-mono);
  font-size: 0.68rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  padding: 1px 7px;
}

.drawer-count.clear {
  color: var(--emerald-primary);
  border-color: var(--emerald-border);
  background: var(--emerald-bg);
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-inline-start: auto;
}

.icon-btn {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}

.icon-btn:hover:not(:disabled) {
  background: var(--bg-surface-hover);
  color: var(--text-main);
}

.icon-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.progress-track {
  height: 2px;
  background: var(--border-subtle);
  flex-shrink: 0;
}

.progress-fill {
  height: 100%;
  background: var(--accent-primary);
  transition: width var(--dur-rise) var(--ease-out), background var(--dur-base) var(--ease-out);
}

.progress-fill.full {
  background: var(--emerald-primary);
}

.tabs {
  display: flex;
  gap: 2px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.tab {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: 0.75rem;
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out);
}

.tab:hover {
  color: var(--text-main);
  background: var(--bg-surface-hover);
}

.tab.active {
  color: var(--text-main);
  background: var(--bg-surface-elevated);
  font-weight: 600;
}

.tab-count {
  font-family: var(--font-mono);
  font-size: 0.65rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}

.tab.has-critical .tab-count.critical {
  color: var(--ruby-primary);
  font-weight: 700;
}

.tab.active .tab-count {
  color: var(--accent-hover);
}

.tab.active.has-critical .tab-count.critical {
  color: var(--ruby-primary);
}

.rows {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 8px 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.row {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px 9px;
  border-radius: var(--radius-md);
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-subtle);
  border-inline-start: 3px solid transparent;
  cursor: pointer;
  outline: none;
  transition: background var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}

.row:hover,
.row:focus-visible {
  background: var(--bg-surface-hover);
}

.row:focus-visible {
  box-shadow: var(--focus-ring);
}

.row.selected {
  background: var(--accent-subtle);
  border-color: var(--accent-primary);
}

.row.critical {
  border-inline-start-color: var(--ruby-primary);
  background: rgba(239, 68, 68, 0.07);
}

.row.critical:hover {
  background: rgba(239, 68, 68, 0.12);
}

.row.normal {
  border-inline-start-color: var(--border-medium);
}

.row.done {
  background: transparent;
  opacity: 0.72;
}

.row.done .word {
  color: var(--text-muted);
}

.row-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.row-bottom {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding-inline-start: 14px;
}

.mark {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.mark.critical {
  background: var(--ruby-primary);
  box-shadow: 0 0 6px rgba(239, 68, 68, 0.55);
}

.mark.normal {
  background: var(--text-muted);
}

.mark.done {
  background: var(--emerald-primary);
}

.word {
  flex: 1;
  min-width: 0;
  font-family: var(--font-quran);
  font-size: 1.2rem;
  line-height: 1.9;
  padding-block: 2px 4px;
  color: var(--text-main);
  overflow: visible;
  white-space: normal;
  word-break: break-word;
}

.word-missing {
  font-family: inherit;
  font-size: 0.82rem;
  font-weight: 600;
  line-height: 1.4;
  color: var(--ruby-primary);
}

.meta {
  font-family: var(--font-mono);
  font-size: 0.65rem;
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
  white-space: nowrap;
  flex-shrink: 0;
}

.reason {
  font-size: 0.64rem;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-pill);
  padding: 2px 7px;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: help;
}

.reason.critical:not(.done) {
  color: var(--ruby-primary);
  background: rgba(239, 68, 68, 0.14);
  border-color: rgba(239, 68, 68, 0.38);
}

.detail {
  flex: 1;
  min-width: 0;
  font-size: 0.66rem;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.check {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  flex-shrink: 0;
  border-radius: 50%;
  border: 1px solid var(--border-medium);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background var(--dur-fast) var(--ease-out), color var(--dur-fast) var(--ease-out), border-color var(--dur-fast) var(--ease-out);
}

.check:hover {
  border-color: var(--emerald-primary);
  color: var(--emerald-primary);
  background: var(--emerald-bg);
}

.check.checked {
  border-color: var(--emerald-primary);
  color: var(--emerald-primary);
  background: var(--emerald-bg);
}

.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 40px 12px;
  color: var(--text-muted);
  font-size: 0.8rem;
}

.empty svg {
  color: var(--emerald-primary);
  opacity: 0.7;
}
</style>
