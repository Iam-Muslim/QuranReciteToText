/** Follows the open project while a request runs. */
import type { AlignerProject } from '../../types/aligner';

/**
 * The store keeps one project object and refills it when another project is
 * opened. Uploads and syncs take minutes and run in the background, so they
 * must check that the project they started with is still the open one.
 */
export function trackOpenProject(project: AlignerProject) {
  const id = project.id;
  const fileName = project.file_name;
  return {
    fileName,
    isStillOpen: () => (!id || project.id === id) && (!fileName || project.file_name === fileName),
  };
}

export const PROJECT_SWITCHED_MESSAGE = 'Another project was opened meanwhile, so nothing was changed. Open this project again and retry.';
