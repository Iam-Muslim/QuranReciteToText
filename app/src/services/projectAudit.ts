/**
 * Project-wide Revise scan.
 *
 * `auditSurah` is intentionally per-surah. Dataset production needs one pass
 * over every surah so the reviewer can see where the remaining work is and walk
 * a single cross-surah queue. This module only reads the project.
 */

import type { AlignerProject, ConfidenceIssue, IssueType } from '../types/aligner';
import { auditSurah } from './auditorEngine';

const ISSUE_TYPES: IssueType[] = [
  'missing_word',
  'word_too_long',
  'phoneme_mismatch',
  'phoneme_gap',
  'extra_segment',
];

export interface SurahAuditSummary {
  surah_number: number;
  total: number;
  pending: number;
  by_type: Record<IssueType, number>;
}

export interface ProjectAudit {
  /** Timeline order: surah, then timestamp, so navigation is predictable. */
  issues: ConfidenceIssue[];
  by_surah: SurahAuditSummary[];
  total: number;
  pending: number;
}

function emptyTypeCounts(): Record<IssueType, number> {
  return {
    missing_word: 0,
    word_too_long: 0,
    phoneme_mismatch: 0,
    phoneme_gap: 0,
    extra_segment: 0,
  };
}

export function auditProject(project: AlignerProject, resolvedIds: Set<string>): ProjectAudit {
  const issues: ConfidenceIssue[] = [];
  const bySurah: SurahAuditSummary[] = [];

  for (const surah of project.surahs ?? []) {
    const surahIssues = auditSurah(surah, resolvedIds);
    issues.push(...surahIssues);

    const byType = emptyTypeCounts();
    for (const issue of surahIssues) byType[issue.type] += 1;

    bySurah.push({
      surah_number: surah.surah_number,
      total: surahIssues.length,
      pending: surahIssues.filter(issue => !issue.resolved).length,
      by_type: byType,
    });
  }

  const ordered = [...issues].sort((a, b) => {
    if (a.surah_number !== b.surah_number) return a.surah_number - b.surah_number;
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.location.localeCompare(b.location);
  });

  return {
    issues: ordered,
    by_surah: bySurah.sort((a, b) => a.surah_number - b.surah_number),
    total: ordered.length,
    pending: ordered.filter(issue => !issue.resolved).length,
  };
}

/** Compact, human-readable breakdown used as the scan button's title. */
export function describeAuditTypes(audit: ProjectAudit | null): string {
  if (!audit) return '';
  const labels: Record<IssueType, string> = {
    missing_word: 'missing',
    word_too_long: 'long',
    phoneme_mismatch: 'mismatch',
    phoneme_gap: 'gap',
    extra_segment: 'extra',
  };
  return ISSUE_TYPES
    .map(type => {
      const count = audit.issues.filter(issue => issue.type === type && !issue.resolved).length;
      return count > 0 ? `${count} ${labels[type]}` : '';
    })
    .filter(Boolean)
    .join(' · ');
}
