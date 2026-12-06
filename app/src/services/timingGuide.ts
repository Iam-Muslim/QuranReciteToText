import guideMarkdown from '../data/TIMING_JSON_FORMAT.md?raw';

/**
 * Single source of truth for the shareable format guide. The same Markdown is
 * shown in the export dialog, downloadable as a `.md` file, and written at the
 * root of every dataset ZIP.
 */
export const TIMING_GUIDE_FILENAME = 'TIMING_JSON_FORMAT.md';
export const TIMING_GUIDE_MD = guideMarkdown;
