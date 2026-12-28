/** Hugging Face datasets: the public functions of `./cloud/`, where each file has one job. */
export { normalizeHfRepoInput, getHfRepo, setHfRepo, getHfToken, setHfToken } from './cloud/settings';
export { resolveTargetFolder } from './cloud/paths';
export { type RepoFileEntry } from './cloud/hubRequests';
export { buildCloudProjectsFromFilePaths, fetchCloudProjects } from './cloud/manifest';
export { normalizeRawAyahsToStudio } from './cloud/surahDocuments';
export { inspectProjectAudioReachability } from './cloud/audioFiles';
export { type UploadProgress, formatMegabytes } from './cloud/commitProgress';
export {
  type HfConnectionStatus,
  type VerifyHfConnectionOptions,
  verifyHfConnection,
} from './cloud/connection';
export {
  type UploadHfProjectOptions,
  type HfSyncPlanItem,
  type HfUploadPlan,
  type PreviewHfUploadOptions,
  previewHfUploadPlan,
} from './cloud/publishPlan';
export { type UploadCloudResult, uploadProjectToHfDataset } from './cloud/publish';
export { openAndImportHfProject } from './cloud/download';
export {
  type CloudSyncStrategy,
  type SyncHfProjectOptions,
  type SyncHfProjectResult,
  syncProjectFromHf,
} from './cloud/pull';
export {
  type DeleteCloudResult,
  type RenameCloudInput,
  type RenameCloudResult,
  deleteHfProject,
  renameHfProject,
} from './cloud/manage';
