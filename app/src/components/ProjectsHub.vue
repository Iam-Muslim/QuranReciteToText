<template>
  <div class="projects-container">
    <input 
      type="file" 
      ref="fileInputRef" 
      accept=".qproj,.json,application/json,*/*" 
      style="display: none" 
      @change="handleFileInputChange" 
    />

    <!-- 1. Sacred Ayah Banner on Top -->
    <div class="hub-hero-banner">
      <div v-if="loadError" class="error-banner anim-rise">
        <span>{{ loadError }}</span>
        <button v-if="failedCloudProject" class="error-retry" @click="retryCloudImport">Retry</button>
        <button class="error-dismiss" @click="loadError = ''; failedCloudProject = null">✕</button>
      </div>

      <div class="hero-inner">
        <div class="hero-calligraphy-frame">
          <h1 class="hero-title arabic-quran-text" dir="rtl">
            وما اسالكم عليه من اجر ان اجري الا على رب العالمين
          </h1>
        </div>
      </div>
    </div>

    <!-- 2. Modern Minimalist Toolbar UNDER the Ayah Banner -->
    <header class="hub-toolbar">
      <div class="toolbar-left">
        <!-- Segmented Workspace Source: Local vs Hugging Face -->
        <div class="workspace-tabs">
          <button 
            class="workspace-tab" 
            :class="{ 'active': activeViewMode === 'local' }"
            @click="switchViewMode('local')"
          >
            <HardDrive :size="13" />
            <span>Local</span>
            <span class="tab-badge">{{ projectsList.length }}</span>
          </button>
          <button 
            class="workspace-tab" 
            :class="{ 'active': activeViewMode === 'cloud', 'has-discovery-pill': showHfDiscoveryBadge }"
            @click="switchViewMode('cloud')"
          >
            <span style="font-size: 13px;">🤗</span>
            <span>Hugging Face</span>
            <span v-if="showHfDiscoveryBadge" class="tab-discovery-pill">New</span>
            <span v-else-if="cloudProjectsLoaded" class="tab-badge tab-badge-cloud">{{ cloudProjects.length }}</span>
          </button>
        </div>

        <!-- Quick Search -->
        <div class="search-wrap">
          <Search :size="13" class="search-icon" />
          <input 
            type="text" 
            v-model="searchQuery" 
            :placeholder="activeViewMode === 'local' ? 'Search local projects…' : 'Search Hugging Face datasets…'" 
            class="search-input"
            spellcheck="false"
          />
          <button v-if="searchQuery" class="clear-btn" @click="searchQuery = ''" title="Clear">✕</button>
        </div>

        <!-- Filter Segmented Tabs -->
        <div class="status-tabs">
          <button 
            class="tab-btn" 
            :class="{ 'active': activeStatusFilter === 'all' }"
            @click="activeStatusFilter = 'all'"
          >
            All <span class="tab-badge">{{ activeViewMode === 'local' ? projectsList.length : cloudProjects.length }}</span>
          </button>
          <button 
            class="tab-btn" 
            :class="{ 'active': activeStatusFilter === 'verified' }"
            @click="activeStatusFilter = 'verified'"
          >
            <span class="dot dot-green"></span>
            Verified
          </button>
          <button 
            class="tab-btn" 
            :class="{ 'active': activeStatusFilter === 'needs_review' }"
            @click="activeStatusFilter = 'needs_review'"
          >
            <span class="dot dot-amber"></span>
            Review
          </button>
        </div>
      </div>

      <div class="toolbar-right">
        <!-- Cloud Dataset Settings -->
        <button 
          v-if="activeViewMode === 'cloud'"
          class="btn-hf-settings" 
          @click="openHfSettingsModal"
          title="Configure Hugging Face Dataset"
        >
          <Settings2 :size="12" />
          <span>Dataset Config</span>
        </button>

        <!-- Sort Control (Local & Hugging Face) -->
        <div class="sort-select-wrap">
          <SlidersHorizontal :size="12" class="sort-icon" />
          <select v-model="sortKey" class="sort-select" :title="activeViewMode === 'local' ? 'Sort Local Projects' : 'Sort Hugging Face Projects'">
            <option value="updated">Recent</option>
            <option value="review">Needs Review First</option>
            <option value="surahs">Surah Count</option>
            <option value="name">Name (A-Z)</option>
          </select>
        </div>

        <!-- Refresh Button -->
        <button 
          class="btn-icon" 
          @click="activeViewMode === 'local' ? fetchProjects() : fetchCloudProjects()" 
          title="Refresh projects list"
        >
          <RefreshCw :size="13" :class="{ 'spin': isFetching || isFetchingCloud }" />
        </button>
      </div>
    </header>

    <!-- Main Workspace -->
    <main class="hub-main">
      <!-- Toast feedback -->
      <div v-if="toastMessage" class="toast-popup anim-rise">
        <Check :size="14" />
        <span>{{ toastMessage }}</span>
      </div>

      <!-- ═══════════ HUGGING FACE VIEW ═══════════ -->
      <div v-if="activeViewMode === 'cloud'" class="cloud-view-wrap">
        <!-- Loading State for Hugging Face -->
        <div v-if="isFetchingCloud && cloudProjects.length === 0" class="projects-grid">
          <div v-for="i in 4" :key="i" class="skeleton-card">
            <div class="skeleton-thumb shimmer"></div>
            <div class="skeleton-body">
              <div class="skeleton-line shimmer" style="width: 70%"></div>
              <div class="skeleton-line shimmer" style="width: 40%"></div>
            </div>
          </div>
        </div>

        <!-- Unconfigured Dataset State (No default dataset) -->
        <div v-else-if="!currentHfRepo" class="no-search-results anim-rise">
          <span style="font-size: 36px; margin-bottom: 10px;">🤗</span>
          <h3 class="empty-title">Configure Hugging Face Dataset</h3>
          <p class="empty-desc">Add your dataset username or repository link to browse, stream, and edit recitation projects.</p>
          <div style="display: flex; gap: 8px; justify-content: center; margin-top: 8px;">
            <button class="btn-primary" @click="openHfSettingsModal">
              <Settings2 :size="13" />
              <span>Dataset Config</span>
            </button>
            <button class="btn-secondary" @click="showGuideModal = true">
              <BookOpen :size="13" />
              <span>Dataset Guide</span>
            </button>
          </div>
        </div>

        <!-- Error State for Hugging Face -->
        <div v-else-if="cloudFetchError && cloudProjects.length === 0" class="no-search-results anim-rise">
          <span style="font-size: 32px; margin-bottom: 8px;">🤗</span>
          <h3 class="empty-title">Could not load Hugging Face projects</h3>
          <p class="empty-desc">{{ cloudFetchError }}</p>
          <div style="display: flex; gap: 8px; justify-content: center; margin-top: 8px;">
            <button class="btn-primary" @click="fetchCloudProjects()">
              <span>Retry</span>
            </button>
            <button class="btn-secondary" @click="openHfSettingsModal">
              <Settings2 :size="12" />
              <span>Dataset Config</span>
            </button>
          </div>
        </div>

        <!-- Empty Results after Search / Filter or Truly Empty Dataset -->
        <div v-else-if="filteredCloudProjects.length === 0" class="no-search-results anim-rise">
          <span style="font-size: 32px; margin-bottom: 8px;">🤗</span>
          <h3 class="empty-title">{{ cloudProjects.length > 0 ? 'No matching projects' : 'No recitation projects found' }}</h3>
          <p class="empty-desc" v-if="searchQuery">No projects matching "{{ searchQuery }}" in {{ currentHfRepo }}.</p>
          <p class="empty-desc" v-else-if="cloudProjects.length > 0 && activeStatusFilter !== 'all'">
            {{ cloudProjects.length }} project{{ cloudProjects.length === 1 ? '' : 's' }} available in {{ currentHfRepo }}, hidden by the active status filter.
          </p>
          <p class="empty-desc" v-else>No recitation projects found in {{ currentHfRepo }}.</p>
          <div style="display: flex; gap: 8px; justify-content: center; margin-top: 8px;">
            <button v-if="searchQuery || activeStatusFilter !== 'all'" class="btn-secondary" @click="searchQuery = ''; activeStatusFilter = 'all'">Show All Projects</button>
            <button v-else class="btn-secondary" @click="fetchCloudProjects()">
              <span>Retry</span>
            </button>
            <button class="btn-secondary" @click="openHfSettingsModal">
              <Settings2 :size="12" />
              <span>Dataset Config</span>
            </button>
            <button class="btn-secondary" @click="showGuideModal = true">
              <BookOpen :size="12" />
              <span>Dataset Guide</span>
            </button>
          </div>
        </div>

        <!-- Hugging Face Projects Grid (Minimal, Clean & Direct Open) -->
        <div v-else class="projects-grid stagger">
          <div 
            v-for="item in filteredCloudProjects" 
            :key="item.id"
            class="project-card cloud-card"
            :class="{ 'is-renaming': isRenamingCloud(item) }"
            @click="!isRenamingCloud(item) && handleOpenHfProject(item)"
          >
            <!-- Top Row: Dataset folder on Right -->
            <div class="card-header-row">
              <div class="cloud-card-tail">
                <span class="cloud-folder-pill" :title="`Dataset folder: ${item.folder || item.id}`">
                  <Folder :size="10" />
                  <span>{{ item.folder || item.id || 'dataset root' }}</span>
                </span>
                <div v-if="hfTokenPresent" class="card-actions-dock cloud-actions" @click.stop>
                  <button
                    class="btn-card-action btn-rename"
                    :class="{ 'is-active': isRenamingCloud(item) }"
                    @click="startCloudRename(item)"
                    :title="`Rename ${item.project_name} on Hugging Face`"
                    aria-label="Rename project"
                  >
                    <Edit3 :size="12" />
                  </button>
                  <button
                    class="btn-card-action btn-delete"
                    @click="requestCloudDelete(item)"
                    :title="`Delete ${item.project_name} from Hugging Face`"
                  >
                    <Trash2 :size="12" />
                  </button>
                </div>
              </div>
            </div>

            <!-- Card Body: Clear, Prominent Project Name -->
            <div class="card-body">
              <InlineRenameForm
                v-if="isRenamingCloud(item)"
                :project-name="item.project_name"
                :reciter-name="item.reciter"
                :show-reciter="Boolean(renamingCard?.showReciter)"
                :saving="isRenamingSave"
                :error="renameError"
                @save="confirmRename"
                @cancel="cancelRename"
              />
              <template v-else>
                <h3 class="card-name" :title="item.project_name" dir="auto">{{ item.project_name }}</h3>
                <p v-if="item.reciter && item.reciter !== item.project_name" class="card-reciter" :title="item.reciter">{{ item.reciter }}</p>
              </template>

              <div class="card-meta-line">
                <span class="meta-tag surah-count-pill">
                  <span>{{ surahCountLabel(item.available_surahs?.length || item.total_surahs || 0) }}</span>
                </span>

                <span v-if="item.riwayah" class="meta-tag riwayah-pill" :title="`Riwayah: ${item.riwayah}`">
                  <span>{{ item.riwayah }}</span>
                </span>

                <span v-if="isClonedLocally(item)" class="meta-tag cloned-pill" title="Already imported to your local projects">
                  <span>Cloned</span>
                </span>
              </div>
            </div>

            <!-- Card Footer: First Upload Date / Open Hint -->
            <div class="card-footer-row">
              <span class="time-text" :title="hfUploadDateTooltip(item)">{{ formatHfUploadDate(item) }}</span>
              <span class="open-hint">
                <RefreshCw v-if="openingProjectId === item.id" :size="11" class="spin" />
                <span v-if="openingProjectId === item.id">{{ openingProjectProgress || 'Opening…' }}</span>
                <button
                  v-if="openingProjectId === item.id"
                  class="import-cancel"
                  @click.stop="cancelCloudImport"
                >Cancel</button>
                <template v-else>
                  <span>Open &amp; Edit</span>
                  <ArrowRight :size="11" />
                </template>
              </span>
            </div>
            <div v-if="openingProjectId === item.id && importTotal > 0" class="import-progress-track">
              <div
                class="import-progress-fill"
                :style="{ width: `${Math.min(100, Math.round((importLoaded / importTotal) * 100))}%` }"
              ></div>
            </div>
          </div>
        </div>
      </div>

      <!-- ═══════════ LOCAL VIEW ═══════════ -->
      <div v-else>
        <!-- Loading Shimmer -->
        <div v-if="isFetching && projectsList.length === 0" class="projects-grid">
          <div v-for="i in 4" :key="i" class="skeleton-card">
            <div class="skeleton-thumb shimmer"></div>
            <div class="skeleton-body">
              <div class="skeleton-line shimmer" style="width: 70%"></div>
              <div class="skeleton-line shimmer" style="width: 40%"></div>
            </div>
          </div>
        </div>

        <!-- No search results state -->
        <div v-else-if="searchQuery && filteredProjects.length === 0" class="no-search-results anim-rise">
          <FolderKanban :size="28" class="empty-icon" />
          <h3 class="empty-title">No matching projects</h3>
          <p class="empty-desc">No project matching "{{ searchQuery }}".</p>
          <button class="btn-secondary" @click="searchQuery = ''">Clear Search</button>
        </div>

        <!-- Project Cards Grid -->
        <div v-else class="projects-grid stagger">
          <!-- The SAME Square New Project Tile -->
          <button class="create-tile" @click="showNewModal = true" title="Create New Recitation Project">
            <div class="create-orb">
              <Plus :size="22" />
            </div>
            <span class="create-label">New Project</span>
            <span class="create-sub">Start alignment workspace</span>
          </button>

          <!-- Modern Project Card -->
          <div 
            v-for="p in filteredProjects" 
            :key="p.file_name"
            class="project-card"
            :class="{ 'is-renaming': isRenamingLocal(p) }"
            @click="!isRenamingLocal(p) && openProject(p)"
          >
            <!-- Top Row: Status Chip on Left + Quick Actions Dock on Right -->
            <div class="card-header-row">
              <button
                class="card-status-chip"
                :class="[getStatusClass(p.status), { 'is-done': isVerified(p) }]"
                @click.stop="toggleReview(p)"
                :title="isVerified(p) ? 'Reviewed — click to mark needs review' : 'Click to mark reviewed'"
              >
                <CircleCheck :size="11" v-if="isVerified(p)" />
                <Circle :size="11" v-else />
                <span class="status-chip-label">{{ isVerified(p) ? 'Verified' : 'Review' }}</span>
              </button>

              <!-- Quick Action Icons -->
              <div class="card-actions-dock" @click.stop>
                <button
                  class="btn-card-action btn-rename"
                  :class="{ 'is-active': isRenamingLocal(p) }"
                  @click="startLocalRename(p)"
                  title="Rename"
                  aria-label="Rename project"
                >
                  <Edit3 :size="12" />
                </button>
                <button class="btn-card-action" @click="duplicateProject(p)" title="Duplicate">
                  <Copy :size="12" />
                </button>
                <button v-if="isTauriEnv" class="btn-card-action" @click="revealProjectInExplorer(p)" title="Open in Explorer">
                  <Folder :size="12" />
                </button>
                <button class="btn-card-action" @click="exportProject(p)" title="Download project (.json)">
                  <Download :size="12" />
                </button>
                <button
                  class="btn-card-action btn-delete"
                  @click="requestDelete(p)"
                  title="Delete Project"
                >
                  <Trash2 :size="12" />
                </button>
              </div>
            </div>

            <!-- Card Body: Clear, Prominent Project Name -->
            <div class="card-body">
              <InlineRenameForm
                v-if="isRenamingLocal(p)"
                :project-name="p.project_name"
                :reciter-name="p.reciter"
                :show-reciter="Boolean(renamingCard?.showReciter)"
                :saving="isRenamingSave"
                :error="renameError"
                @save="confirmRename"
                @cancel="cancelRename"
              />
              <template v-else>
                <h3 class="card-name" :title="p.project_name">{{ p.project_name }}</h3>
                <p v-if="p.reciter && p.reciter !== p.project_name" class="card-reciter" :title="p.reciter">{{ p.reciter }}</p>
              </template>

              <div class="card-meta-line">
                <span v-if="p.cloud_origin" class="meta-tag hf-origin-pill" title="Imported from Hugging Face dataset">
                  <span style="font-size: 11px;">🤗</span>
                  <span>Hugging Face</span>
                </span>

                <span v-if="p.surahs_count > 0" class="meta-tag surah-count-pill">
                  <span>{{ surahCountLabel(p.surahs_count) }}</span>
                </span>

                <span v-if="p.riwayah" class="meta-tag riwayah-pill" :title="`Riwayah: ${p.riwayah}`">
                  <span>{{ p.riwayah }}</span>
                </span>
              </div>
            </div>

            <!-- Card Footer: Relative date & Open hint on hover -->
            <div class="card-footer-row">
              <span v-if="p.created_at || p.updated_at" class="time-text">
                {{ p.cloud_origin ? 'Imported on' : 'Made on' }} {{ formatDateShort(p.created_at || p.updated_at) }}
              </span>
              <span class="open-hint">
                <span>Open</span>
                <ArrowRight :size="11" />
              </span>
            </div>
          </div>
        </div>
      </div>
    </main>

    <!-- Clean, Minimalist Create & Import Modal -->
    <div v-if="showNewModal" class="modal-backdrop" @click.self="showNewModal = false">
      <div class="modal-card glass-float anim-scale" @click.stop>
        <div class="modal-card-header">
          <h3 class="modal-heading">New Recitation Project</h3>
          <button class="btn-icon" @click="showNewModal = false" title="Close">✕</button>
        </div>

        <form @submit.prevent="handleCreateProject" class="modal-form">
          <div class="form-group">
            <label class="form-label">Project Name</label>
            <input 
              type="text" 
              v-model="newProjectName" 
              placeholder="e.g. مشاري راشد العفاسي / Mishary Rashid Alafasy" 
              required
              autofocus
              class="form-input"
            />
          </div>

          <div class="form-group">
            <label class="form-label">Reciter (optional)</label>
            <input 
              type="text" 
              v-model="newReciterName" 
              placeholder="Reciter Name" 
              class="form-input"
            />
          </div>

          <div class="form-group">
            <label class="form-label">Recitation Tradition (Riwayah)</label>
            <select v-model="newRiwayah" class="form-input form-select">
              <option value="" disabled>Select a riwayah…</option>
              <option value="Hafs">حفص عن عاصم — Hafs 'an 'Asim</option>
              <option value="Warsh">ورش عن نافع — Warsh 'an Nafi'</option>
              <option value="Qaloon">قالون عن نافع — Qalun 'an Nafi'</option>
              <option value="Shouba">شعبة عن عاصم — Shu'bah 'an 'Asim</option>
              <option value="Doori">الدوري عن أبي عمرو — Al-Duri</option>
              <option value="Soosi">السوسي عن أبي عمرو — Al-Susi</option>
              <option value="Bazzi">البزي عن ابن كثير — Al-Bazzi</option>
              <option value="Qumbul">قنبل عن ابن كثير — Qumbul</option>
            </select>
          </div>

          <div class="modal-card-footer">
            <button type="button" class="btn-secondary" @click="showNewModal = false">Cancel</button>
            <button 
              type="submit" 
              class="btn-primary" 
              :disabled="isCreating || !newProjectName.trim() || !newRiwayah"
            >
              <span>{{ isCreating ? 'Creating…' : 'Create Project' }}</span>
            </button>
          </div>
        </form>

        <!-- Seamless, Well-Aligned Import Options (QuranCaption pattern) -->
        <div class="modal-card-divider">
          <span>OR OPEN AN EXISTING PROJECT</span>
        </div>

        <div class="modal-import-grid">
          <button type="button" class="btn-import-card" @click="triggerFileInput(); showNewModal = false">
            <FolderOpen :size="16" class="import-icon" />
            <div class="import-info">
              <span class="import-title">Import</span>
              <span class="import-sub">Project (.qproj) or timings JSON</span>
            </div>
          </button>

          <button v-if="isTauriEnv" type="button" class="btn-import-card" @click="revealProjectsDirectory(); showNewModal = false">
            <Folder :size="16" class="import-icon" />
            <div class="import-info">
              <span class="import-title">Open Projects Folder</span>
              <span class="import-sub">Reveal projects directory in Explorer</span>
            </div>
          </button>
        </div>
      </div>
    </div>

    <!-- Approval / Delete Confirmation Dialog -->
    <div v-if="projectToDelete" class="modal-backdrop" @click.self="cancelDelete">
      <div class="modal-card modal-confirm glass-float anim-scale" @click.stop>
        <div class="confirm-content">
          <div class="confirm-icon-orb">
            <Trash2 :size="22" />
          </div>
          <div class="confirm-text">
            <h3 class="confirm-title">Delete Project?</h3>
            <p class="confirm-desc">
              Are you sure you want to delete <strong class="confirm-name">"{{ projectToDelete.project_name }}"</strong>?
            </p>
            <p class="confirm-sub">This action cannot be undone.</p>
          </div>
        </div>

        <div class="confirm-actions-row">
          <button type="button" class="btn-secondary" @click="cancelDelete" :disabled="isDeleting">
            Cancel
          </button>
          <button 
            type="button" 
            class="btn-confirm-delete" 
            @click="confirmAndExecuteDelete" 
            :disabled="isDeleting"
          >
            <span v-if="isDeleting">Deleting…</span>
            <span v-else>Delete Project</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Hugging Face Remote Delete Confirmation -->
    <div v-if="cloudProjectToDelete" class="modal-backdrop" @click.self="cancelCloudDelete">
      <div class="modal-card modal-confirm glass-float anim-scale" @click.stop>
        <div class="confirm-content">
          <div class="confirm-icon-orb">
            <Trash2 :size="22" />
          </div>
          <div class="confirm-text">
            <h3 class="confirm-title">Delete from Hugging Face?</h3>
            <p class="confirm-desc">
              Permanently delete <strong class="confirm-name">"{{ cloudProjectToDelete.project_name }}"</strong>
              and its folder <code>{{ cloudProjectToDelete.folder || cloudProjectToDelete.id || 'dataset root' }}</code>?
            </p>
            <p class="confirm-sub">Timings, audio files, and the manifest entry are removed from the dataset.</p>
            <p v-if="cloudDeleteError" class="confirm-error">{{ cloudDeleteError }}</p>
          </div>
        </div>

        <div class="confirm-actions-row">
          <button type="button" class="btn-secondary" @click="cancelCloudDelete" :disabled="isDeletingCloud">
            Cancel
          </button>
          <button
            type="button"
            class="btn-confirm-delete"
            @click="confirmCloudDelete"
            :disabled="isDeletingCloud"
          >
            <span v-if="isDeletingCloud">Deleting…</span>
            <span v-else>Delete from Hugging Face</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Hugging Face Dataset Configuration Modal -->
    <div v-if="showHfSettingsModal" class="modal-backdrop" @click.self="showHfSettingsModal = false">
      <div class="modal-card glass-float anim-scale" @click.stop style="max-width: 460px;">
        <div class="modal-card-header">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="font-size: 18px;">🤗</span>
            <h3 class="modal-heading">Dataset Configuration</h3>
          </div>
          <button class="btn-icon" @click="showHfSettingsModal = false" title="Close">✕</button>
        </div>

        <!-- Sleek Quick Access Dataset Guide Row -->
        <div class="config-guide-row">
          <div class="config-guide-lead">
            <BookOpen :size="14" style="color: var(--accent-primary);" />
            <span>Dataset folder &amp; manifest schema</span>
          </div>
          <button type="button" class="btn-guide-pill" @click="showGuideModal = true" title="View dataset file structure and templates">
            <span>Dataset Guide</span>
            <ArrowRight :size="11" />
          </button>
        </div>

        <form @submit.prevent="saveHfSettings" class="modal-form">
          <div class="form-group">
            <div class="form-label-row">
              <label class="form-label">Repository</label>
              <a 
                v-if="currentHfRepo" 
                :href="`https://huggingface.co/datasets/${currentHfRepo}`" 
                target="_blank" 
                rel="noopener" 
                class="config-repo-link"
                title="Open repository on Hugging Face"
              >
                <span>{{ currentHfRepo }}</span>
                <ExternalLink :size="10" />
              </a>
            </div>
            <input 
              type="text" 
              v-model="hfRepoInput" 
              placeholder="TheGreatQuran/Quran-recite2text" 
              required
              class="form-input"
              autocomplete="off"
              spellcheck="false"
            />
          </div>

          <div class="form-group">
            <div class="form-label-row">
              <label class="form-label">Write Access Token</label>
              <a 
                href="https://huggingface.co/settings/tokens" 
                target="_blank" 
                rel="noopener" 
                class="config-repo-link"
                title="Generate token on Hugging Face"
              >
                <span>Get Token</span>
                <ExternalLink :size="10" />
              </a>
            </div>
            <input 
              type="password" 
              v-model="hfTokenInput" 
              placeholder="hf_xxxxxxxxxxxxxxxxxxxx (optional for public reads)" 
              class="form-input"
              autocomplete="off"
            />
          </div>

          <div v-if="hfConfigError" class="config-error-alert anim-rise">
            <AlertTriangle :size="13" />
            <span>{{ hfConfigError }}</span>
          </div>

          <div
            v-if="hfTestMessage"
            class="config-error-alert anim-rise"
            :style="hfTestOk ? 'color:#10b981;border-color:rgba(16,185,129,.35);background:rgba(16,185,129,.12)' : ''"
          >
            <AlertTriangle v-if="!hfTestOk" :size="13" />
            <Check v-else :size="13" />
            <span>{{ hfTestMessage }}</span>
          </div>

          <div class="modal-card-footer">
            <button type="button" class="btn-secondary" :disabled="hfTesting" @click="testHfConnection">
              <span>{{ hfTesting ? 'Testing…' : 'Test Connection' }}</span>
            </button>
            <button type="button" class="btn-secondary" @click="showHfSettingsModal = false">Cancel</button>
            <button type="submit" class="btn-primary">
              <span>Save &amp; Connect</span>
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- Professional Quran Dataset Guide Modal -->
    <div v-if="showGuideModal" class="modal-backdrop guide-modal-backdrop" @click.self="showGuideModal = false">
      <div class="modal-card modal-guide glass-float anim-scale" @click.stop style="max-width: 620px; max-height: 85vh; overflow-y: auto;">
        <div class="modal-card-header">
          <div style="display: flex; align-items: center; gap: 8px;">
            <BookOpen :size="18" style="color: var(--accent-primary);" />
            <h3 class="modal-heading">How to Structure Your Quran Dataset</h3>
          </div>
          <button class="btn-icon" @click="showGuideModal = false" title="Close">✕</button>
        </div>

        <div class="modal-guide-body" style="font-size: 12.5px; line-height: 1.6; color: var(--text-muted); display: flex; flex-direction: column; gap: 16px; padding: 14px 0;">
          <div>
            <h4 style="font-size: 13.5px; font-weight: 600; color: var(--text-main); margin-bottom: 6px;">1. Standard Reciter Project Layout</h4>
            <p>Organize your dataset into reciter project folders with distinct <code>json/</code> for word boundaries and <code>audio/</code> for recitations:</p>
            <pre style="background: var(--bg-input); padding: 10px 14px; border-radius: var(--radius-md); font-family: monospace; font-size: 11px; border: 1px solid var(--border-subtle); color: var(--text-main); margin-top: 6px; overflow-x: auto;">
my-quran-dataset/
├── projects.json                      (Dataset manifest at repository root)
└── reciters/
    └── Mishary_Alafasy/               (Reciter Project folder)
        ├── json/                      (Word & Ayah alignment timings)
        │   ├── 001.json               (Surah 1 with precomputed peaks)
        │   └── 002.json
        └── audio/                     (Streamable recitation audio files)
            ├── 001.mp3
            └── 002.mp3</pre>
          </div>

          <div>
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
              <h4 style="font-size: 13.5px; font-weight: 600; color: var(--text-main); margin: 0;">2. Root Manifest (projects.json)</h4>
              <button type="button" class="btn-secondary" style="font-size: 11px; padding: 2px 8px; cursor: pointer;" @click="copyManifestTemplate">
                <Copy :size="11" />
                <span>{{ copiedManifest ? 'Copied!' : 'Copy projects.json' }}</span>
              </button>
            </div>
            <p>Describes reciters, recitation tradition (Riwayah), verification status, and folder pointers:</p>
            <pre style="background: var(--bg-input); padding: 10px 14px; border-radius: var(--radius-md); font-family: monospace; font-size: 11px; border: 1px solid var(--border-subtle); color: var(--text-main); margin-top: 6px; overflow-x: auto;">
[
  {
    "id": "mishary_alafasy_hafs",
    "project_name": "مشاري راشد العفاسي",
    "reciter": "مشاري راشد العفاسي",
    "reciter_english": "Mishary Rashid Alafasy",
    "riwayah": "Hafs",
    "status": "verified",
    "folder": "reciters/Mishary_Alafasy",
    "audio_format": "mp3",
    "available_surahs": [1, 2, 36, 67, 112, 113, 114],
    "description": "Murattal recitation aligned with  Uthmani script."
  }
]</pre>
          </div>

          <div>
            <div style="display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;">
              <h4 style="font-size: 13.5px; font-weight: 600; color: var(--text-main); margin: 0;">3. Surah Timing File (json/001.json)</h4>
              <button type="button" class="btn-secondary" style="font-size: 11px; padding: 2px 8px; cursor: pointer;" @click="copySurahJsonTemplate">
                <Copy :size="11" />
                <span>{{ copiedSurahJson ? 'Copied!' : 'Copy 001.json' }}</span>
              </button>
            </div>
            <p>Word boundaries strictly indexed by canonical Mushaf position <code>w</code> with  Uthmani <code>text</code> and precomputed waveform <code>peaks</code>:</p>
            <pre style="background: var(--bg-input); padding: 10px 14px; border-radius: var(--radius-md); font-family: monospace; font-size: 11px; border: 1px solid var(--border-subtle); color: var(--text-main); margin-top: 6px; overflow-x: auto;">
{
  "surah": 1,
  "surah_name_arabic": "الفاتحة",
  "surah_name_english": "Al-Faatiha",
  "duration": 42.5,
  "status": "verified",
  "peaks": [0.02, 0.15, 0.45, 0.88, 0.54, 0.22, 0.05],
  "ayahs": [
    {
      "ayah": 1,
      "start": 0.0,
      "end": 3.85,
      "words": [
        { "w": 1, "text": "بِسْمِ", "start": 0.0, "end": 0.58 },
        { "w": 2, "text": "ٱللَّهِ", "start": 0.58, "end": 1.35 },
        { "w": 3, "text": "ٱلرَّحْمَٰنِ", "start": 1.35, "end": 2.52 },
        { "w": 4, "text": "ٱلرَّحِيمِ", "start": 2.52, "end": 3.85 }
      ]
    }
  ]
}</pre>
          </div>

          <div>
            <h4 style="font-size: 13.5px; font-weight: 600; color: var(--text-main); margin-bottom: 6px;">4. Audio Optimization</h4>
            <ul style="padding-left: 18px; margin: 0; display: flex; flex-direction: column; gap: 4px;">
              <li><strong>Codec:</strong> Constant Bitrate (CBR) MP3 or AAC 64 kbps to 96 kbps.</li>
              <li><strong>Fast Seeking:</strong> Encode with faststart headers (<code>ffmpeg -i ... -movflags +faststart</code>) for precision HTTP Range seeking.</li>
            </ul>
          </div>
        </div>

        <div class="modal-card-footer">
          <button type="button" class="btn-primary" @click="showGuideModal = false">
            <span>Got it</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from 'vue';
import { projectStore } from '../services/projectStore';
import { listProjects, loadProject, revealInExplorer, isTauriEnvironment, saveFileToPath } from '../services/api';
import { vaultList, vaultLoad } from '../services/projectVault';
import type { ProjectSummary, CloudReciterProject } from '../types/aligner';
import InlineRenameForm from './projects/InlineRenameForm.vue';
import { 
  FolderKanban,
  FolderOpen, 
  Folder, 
  Plus, 
  Copy,
  Download, 
  Trash2,
  Edit3,
  Search,
  RefreshCw,
  Circle,
  CircleCheck,
  SlidersHorizontal,
  ArrowRight,
  HardDrive,
  Settings2,
  ExternalLink,
  Check,
  BookOpen,
  AlertTriangle
} from 'lucide-vue-next';
import { 
  fetchCloudProjects as apiFetchCloudProjects, 
  openAndImportHfProject,
  deleteHfProject,
  renameHfProject,
  getHfRepo, 
  setHfRepo, 
  getHfToken, 
  setHfToken, 
  normalizeHfRepoInput,
  verifyHfConnection
} from '../services/cloudDataset';
import { getProjectFileName, normalizeProjectSummary } from '../services/projectSummary';

const CACHE_KEY = 'quran_studio_projects_cache';
const CLOUD_CACHE_KEY_PREFIX = 'quran_studio_cloud_projects_cache::';
const CLONED_HF_KEY = 'quran_cloned_hf_projects';
const HF_TAB_SEEN_KEY = 'quran_studio_hf_tab_seen';

function hasSeenHfTab(): boolean {
  if (typeof localStorage === 'undefined') return true;
  try {
    return localStorage.getItem(HF_TAB_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

const showHfDiscoveryBadge = ref(!hasSeenHfTab());

function readCloudCache(repo: string): CloudReciterProject[] | null {
  if (!repo) return null;
  try {
    const raw = localStorage.getItem(`${CLOUD_CACHE_KEY_PREFIX}${repo}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeCloudCache(repo: string, items: CloudReciterProject[]) {
  if (!repo) return;
  try {
    localStorage.setItem(`${CLOUD_CACHE_KEY_PREFIX}${repo}`, JSON.stringify(items));
  } catch {
    // ignore storage quota errors
  }
}

function readClonedHfKeys(): Set<string> {
  try {
    const raw = localStorage.getItem(CLONED_HF_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return new Set(Array.isArray(parsed) ? parsed.filter((v: any) => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeClonedHfKeys(keys: Set<string>) {
  try {
    localStorage.setItem(CLONED_HF_KEY, JSON.stringify([...keys]));
  } catch {
    // ignore
  }
}

function hfCloneKey(item: any): string {
  return `${String(currentHfRepo.value || '').trim()}::${String(item?.project_id || item?.id || item?.folder || '').trim()}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const activeViewMode = ref<'local' | 'cloud'>('local');
const cloudProjects = ref<CloudReciterProject[]>([]);
const cloudProjectsLoaded = ref(false);
const cloudFetchError = ref('');
let cloudFetchGeneration = 0;
const isFetchingCloud = ref(false);
const openingProjectId = ref<string | null>(null);
const openingProjectProgress = ref('');
const importLoaded = ref(0);
const importTotal = ref(0);
const activeCloudImport = ref<AbortController | null>(null);
const failedCloudProject = ref<CloudReciterProject | null>(null);
const showHfSettingsModal = ref(false);
const showGuideModal = ref(false);
const currentHfRepo = ref(getHfRepo());
const hfRepoInput = ref(getHfRepo());
const hfTokenInput = ref(getHfToken());
const hfConfigError = ref('');
const hfTokenPresent = ref(getHfToken().trim().length > 0);
const hfTesting = ref(false);
const hfTestMessage = ref('');
const hfTestOk = ref(false);
const cloudProjectToDelete = ref<CloudReciterProject | null>(null);
const isDeletingCloud = ref(false);
const cloudDeleteError = ref('');

type RenameTarget =
  | { kind: 'local'; key: string; project: ProjectSummary; showReciter: boolean }
  | { kind: 'cloud'; key: string; project: CloudReciterProject; showReciter: boolean };

const renamingCard = ref<RenameTarget | null>(null);
const isRenamingSave = ref(false);
const renameError = ref('');
const toastMessage = ref('');
const copiedManifest = ref(false);
const copiedSurahJson = ref(false);

const searchQuery = ref('');
const activeStatusFilter = ref<'all' | 'verified' | 'needs_review'>('all');
const sortKey = ref<'updated' | 'review' | 'surahs' | 'name'>('updated');

const showNewModal = ref(false);
const newProjectName = ref('');
const newReciterName = ref('');
const newRiwayah = ref('Hafs');
const isCreating = ref(false);
const isFetching = ref(false);
const projectsList = ref<ProjectSummary[]>([]);
const clonedHfKeys = ref<Set<string>>(readClonedHfKeys());
const fileInputRef = ref<HTMLInputElement | null>(null);

/** Desktop app vs shared-link/browser mode (vault storage, no folder reveal). */
const isTauriEnv = isTauriEnvironment();

const projectToDelete = ref<ProjectSummary | null>(null);
const isDeleting = ref(false);
const loadError = ref('');

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let errorTimer: ReturnType<typeof setTimeout> | undefined;

function showToast(msg: string) {
  toastMessage.value = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastMessage.value = ''; }, 3500);
}

/** A newer message restarts the clock, so it is never cut short by an older one. */
function showError(msg: string, durationMs: number) {
  loadError.value = msg;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => { loadError.value = ''; }, durationMs);
}

function requestDelete(p: ProjectSummary) {
  projectToDelete.value = p;
}

function cancelDelete() {
  projectToDelete.value = null;
}

async function confirmAndExecuteDelete() {
  if (!projectToDelete.value) return;
  const target = projectToDelete.value;
  isDeleting.value = true;
  try {
    await deleteProject(target);
    projectToDelete.value = null;
  } catch (err) {
    showError(`Failed to delete project: ${errorMessage(err)}`, 4000);
  } finally {
    isDeleting.value = false;
  }
}

function refreshHfTokenState() {
  hfTokenPresent.value = getHfToken().trim().length > 0;
}

function switchViewMode(mode: 'local' | 'cloud') {
  if (activeViewMode.value !== mode) {
    cancelRename();
    activeViewMode.value = mode;
    // Reset status/search filters across Local <-> Hugging Face so a filter like
    // Verified on Local never hides unverified Hugging Face projects as "not found".
    activeStatusFilter.value = 'all';
    searchQuery.value = '';
  }
  if (mode === 'cloud') {
    if (showHfDiscoveryBadge.value) {
      showHfDiscoveryBadge.value = false;
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(HF_TAB_SEEN_KEY, '1');
        } catch {
          // ignore storage quota errors
        }
      }
    }
    const repo = getHfRepo();
    currentHfRepo.value = repo;
    if (cloudProjects.value.length === 0 && repo) {
      const cached = readCloudCache(repo);
      if (cached && cached.length > 0) {
        cloudProjects.value = cached;
        cloudProjectsLoaded.value = true;
      }
    }
    fetchCloudProjects();
  }
}

async function fetchCloudProjects() {
  const gen = ++cloudFetchGeneration;
  currentHfRepo.value = getHfRepo();
  refreshHfTokenState();
  cloudFetchError.value = '';
  if (!currentHfRepo.value) {
    cloudProjects.value = [];
    cloudProjectsLoaded.value = false;
    isFetchingCloud.value = false;
    return;
  }
  if (cloudProjects.value.length === 0) {
    const cached = readCloudCache(currentHfRepo.value);
    if (cached && cached.length > 0) {
      cloudProjects.value = cached;
      cloudProjectsLoaded.value = true;
    }
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    isFetchingCloud.value = false;
    const offlineMsg = 'Offline — connect to the internet to browse Hugging Face datasets.';
    if (cloudProjects.value.length === 0) {
      cloudFetchError.value = offlineMsg;
    }
    if (activeViewMode.value === 'cloud') {
      showError(offlineMsg, 4000);
    }
    return;
  }
  isFetchingCloud.value = true;
  try {
    const items = await apiFetchCloudProjects();
    if (gen !== cloudFetchGeneration) return;
    cloudProjects.value = items;
    cloudProjectsLoaded.value = true;
    cloudFetchError.value = '';
    writeCloudCache(currentHfRepo.value, items);
  } catch (err) {
    if (gen !== cloudFetchGeneration) return;
    const msg = `Failed to fetch Hugging Face dataset: ${errorMessage(err)}`;
    cloudFetchError.value = msg;
    if (activeViewMode.value === 'cloud') {
      showError(msg, 4000);
    }
  } finally {
    if (gen === cloudFetchGeneration) {
      isFetchingCloud.value = false;
    }
  }
}

async function handleOpenHfProject(item: CloudReciterProject) {
  if (openingProjectId.value) return;
  const controller = new AbortController();
  activeCloudImport.value = controller;
  failedCloudProject.value = null;
  openingProjectId.value = item.id;
  openingProjectProgress.value = '';
  importLoaded.value = 0;
  importTotal.value = 0;
  try {
    const ok = await openAndImportHfProject(item, (loaded, total) => {
      importLoaded.value = loaded;
      importTotal.value = total;
      openingProjectProgress.value = `Loading ${loaded}/${total}…`;
    }, controller.signal);
    if (ok) {
      clonedHfKeys.value.add(hfCloneKey(item));
      writeClonedHfKeys(clonedHfKeys.value);
      showToast(`"${item.project_name}" imported from Hugging Face to Local Projects!`);
      await fetchProjects();
    } else {
      failedCloudProject.value = item;
      showError(`Failed to open "${item.project_name}" from Hugging Face.`, 3500);
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      showToast('Import cancelled.');
    } else {
      failedCloudProject.value = item;
      showError(`Failed to open "${item.project_name}": ${errorMessage(err)}`, 5000);
    }
  } finally {
    if (activeCloudImport.value === controller) activeCloudImport.value = null;
    openingProjectId.value = null;
    openingProjectProgress.value = '';
    importLoaded.value = 0;
    importTotal.value = 0;
  }
}

function cancelCloudImport() {
  if (!activeCloudImport.value) return;
  openingProjectProgress.value = 'Cancelling…';
  activeCloudImport.value.abort();
}

function retryCloudImport() {
  const target = failedCloudProject.value;
  if (!target) return;
  failedCloudProject.value = null;
  loadError.value = '';
  void handleOpenHfProject(target);
}

function requestCloudDelete(item: CloudReciterProject) {
  if (!hfTokenPresent.value) return;
  cloudDeleteError.value = '';
  cloudProjectToDelete.value = item;
}

function cancelCloudDelete() {
  if (isDeletingCloud.value) return;
  cloudProjectToDelete.value = null;
  cloudDeleteError.value = '';
}

async function confirmCloudDelete() {
  const target = cloudProjectToDelete.value;
  if (!target || isDeletingCloud.value) return;
  isDeletingCloud.value = true;
  cloudDeleteError.value = '';
  try {
    const result = await deleteHfProject(target);
    if (result.success) {
      const matches = (item: CloudReciterProject) =>
        item.folder === target.folder && item.id === target.id;
      cloudProjects.value = cloudProjects.value.filter(item => !matches(item));
      if (currentHfRepo.value) writeCloudCache(currentHfRepo.value, cloudProjects.value);
      cloudProjectToDelete.value = null;
      showToast(`Deleted "${target.project_name}" from Hugging Face.`);
    } else {
      cloudDeleteError.value = result.error || 'Could not delete this project.';
    }
  } catch (err) {
    cloudDeleteError.value = errorMessage(err);
  } finally {
    isDeletingCloud.value = false;
  }
}

function cloudCardKey(item: CloudReciterProject): string {
  return `${item.folder || ''}::${item.id}`;
}

function hasVisibleReciter(projectName?: string, reciter?: string): boolean {
  const r = String(reciter || '').trim();
  const n = String(projectName || '').trim();
  return r.length > 0 && r !== n;
}

function isRenamingLocal(p: ProjectSummary): boolean {
  return renamingCard.value?.kind === 'local' && renamingCard.value.key === getProjectFileName(p);
}

function isRenamingCloud(item: CloudReciterProject): boolean {
  return renamingCard.value?.kind === 'cloud' && renamingCard.value.key === cloudCardKey(item);
}

function startLocalRename(p: ProjectSummary) {
  if (isRenamingSave.value) return;
  const key = getProjectFileName(p);
  if (!key) return;
  if (renamingCard.value?.kind === 'local' && renamingCard.value.key === key) {
    cancelRename();
    return;
  }
  renameError.value = '';
  renamingCard.value = {
    kind: 'local',
    key,
    project: p,
    showReciter: hasVisibleReciter(p.project_name, p.reciter),
  };
}

function startCloudRename(item: CloudReciterProject) {
  if (!hfTokenPresent.value || isRenamingSave.value) return;
  const key = cloudCardKey(item);
  if (renamingCard.value?.kind === 'cloud' && renamingCard.value.key === key) {
    cancelRename();
    return;
  }
  renameError.value = '';
  renamingCard.value = {
    kind: 'cloud',
    key,
    project: item,
    showReciter: hasVisibleReciter(item.project_name, item.reciter),
  };
}

function cancelRename() {
  if (isRenamingSave.value) return;
  renamingCard.value = null;
  renameError.value = '';
}

async function confirmRename(payload: { projectName: string; reciterName?: string }) {
  const target = renamingCard.value;
  if (!target || isRenamingSave.value) return;

  const unchangedName = payload.projectName === String(target.project.project_name || '').trim();
  const unchangedReciter = !target.showReciter
    || (payload.reciterName ?? '').trim() === String(target.project.reciter || '').trim();
  if (unchangedName && unchangedReciter) {
    renamingCard.value = null;
    renameError.value = '';
    return;
  }

  isRenamingSave.value = true;
  renameError.value = '';
  try {
    if (target.kind === 'local') {
      const result = await projectStore.renameLocalProject(target.key, {
        projectName: payload.projectName,
        ...(target.showReciter ? { reciter: payload.reciterName ?? '' } : {}),
      });
      if (!result.success) {
        renameError.value = result.error || 'Could not rename project.';
        return;
      }
      target.project.project_name = result.project_name ?? payload.projectName;
      if (result.reciter !== undefined) target.project.reciter = result.reciter;
      if (result.updated_at) target.project.updated_at = result.updated_at;
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(projectsList.value));
      } catch (error) {
        console.warn('Could not cache project list:', error);
      }
      renamingCard.value = null;
      showToast(`Renamed to "${target.project.project_name}".`);
    } else {
      const result = await renameHfProject(target.project, {
        projectName: payload.projectName,
        ...(target.showReciter ? { reciter: payload.reciterName ?? '' } : {}),
      });
      if (!result.success || !result.project) {
        renameError.value = result.error || 'Could not rename project on Hugging Face.';
        return;
      }
      const updated = result.project;
      cloudProjects.value = cloudProjects.value.map(entry =>
        cloudCardKey(entry) === target.key ? { ...entry, ...updated } : entry);
      if (currentHfRepo.value) writeCloudCache(currentHfRepo.value, cloudProjects.value);
      renamingCard.value = null;
      showToast(`Renamed "${updated.project_name}" on Hugging Face.`);
      // Refresh the list so an open linked local project shows its new name.
      void fetchProjects();
    }
  } catch (err) {
    renameError.value = errorMessage(err);
  } finally {
    isRenamingSave.value = false;
  }
}

function openHfSettingsModal() {
  hfConfigError.value = '';
  hfTestMessage.value = '';
  hfRepoInput.value = getHfRepo();
  hfTokenInput.value = getHfToken();
  refreshHfTokenState();
  showHfSettingsModal.value = true;
}

async function testHfConnection() {
  if (hfTesting.value) return;
  hfConfigError.value = '';
  hfTestMessage.value = '';
  const raw = hfRepoInput.value.trim();
  if (!raw) {
    hfConfigError.value = 'Please provide a Hugging Face repository name.';
    return;
  }

  let normalized: string;
  try {
    normalized = normalizeHfRepoInput(raw);
  } catch (err) {
    hfTestOk.value = false;
    hfTestMessage.value = errorMessage(err);
    return;
  }
  if (!normalized.includes('/')) {
    hfTestOk.value = false;
    hfTestMessage.value = 'Repository format must be "username/repository-name".';
    return;
  }

  hfTesting.value = true;
  try {
    const token = hfTokenInput.value.trim();
    // Test exactly the repository typed above. A missing token only means
    // "public read probe"; the token check is skipped, not failed.
    const status = await verifyHfConnection(
      normalized,
      token,
      undefined,
      { requireToken: false },
    );
    const target = status.repo || normalized;
    if (!status.ok) {
      hfTestOk.value = false;
      hfTestMessage.value = status.error ?? 'Connection failed.';
      return;
    }
    if (!status.repoExists) {
      hfTestOk.value = false;
      hfTestMessage.value = token
        ? `Connected as ${status.user || 'your account'}, but dataset "${target}" does not exist yet. It will be created on first publish.`
        : `Dataset "${target}" was not found, or it is private. Add a write token to create or access it.`;
      return;
    }
    hfTestOk.value = true;
    hfTestMessage.value = token
      ? `Connected as ${status.user || 'your account'} — dataset "${target}" found.`
      : `Dataset "${target}" is public and reachable. No token is needed to browse it; add a write token before publishing.`;
  } catch (err) {
    hfTestOk.value = false;
    hfTestMessage.value = errorMessage(err);
  } finally {
    hfTesting.value = false;
  }
}

function saveHfSettings() {
  hfConfigError.value = '';
  const raw = hfRepoInput.value.trim();
  if (!raw) {
    hfConfigError.value = 'Please provide a Hugging Face repository name.';
    return;
  }
  let normalized: string;
  try {
    normalized = normalizeHfRepoInput(raw);
  } catch (err) {
    hfConfigError.value = errorMessage(err);
    return;
  }
  if (!normalized.includes('/')) {
    hfConfigError.value = 'Repository format must be "username/repository-name".';
    return;
  }
  const token = hfTokenInput.value.trim();
  if (token && !token.startsWith('hf_')) {
    hfConfigError.value = 'Hugging Face tokens must start with "hf_".';
    return;
  }
  setHfRepo(normalized);
  setHfToken(token);
  currentHfRepo.value = getHfRepo();
  // Drop the previous dataset's cards before loading the new repository.
  // Otherwise a missing/empty dataset can look like it still contains the
  // old default dataset's projects.
  cloudProjects.value = [];
  cloudProjectsLoaded.value = false;
  cloudFetchError.value = '';
  showHfSettingsModal.value = false;
  showToast('Dataset configuration updated!');
  fetchCloudProjects();
}

function copyManifestTemplate() {
  const template = `[
  {
    "id": "mishary_alafasy_hafs",
    "project_name": "مشاري راشد العفاسي",
    "reciter": "مشاري راشد العفاسي",
    "reciter_english": "Mishary Rashid Alafasy",
    "riwayah": "Hafs",
    "status": "verified",
    "folder": "reciters/Mishary_Alafasy",
    "audio_format": "mp3",
    "available_surahs": [1, 2, 36, 67, 112, 113, 114],
    "description": "Murattal recitation aligned with  Uthmani script."
  }
]`;
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    navigator.clipboard.writeText(template).then(() => {
      copiedManifest.value = true;
      setTimeout(() => { copiedManifest.value = false; }, 2500);
    });
  }
}

function copySurahJsonTemplate() {
  const template = `{
  "surah": 1,
  "surah_name_arabic": "الفاتحة",
  "surah_name_english": "Al-Faatiha",
  "duration": 42.5,
  "status": "verified",
  "peaks": [0.02, 0.15, 0.45, 0.88, 0.54, 0.22, 0.05],
  "ayahs": [
    {
      "ayah": 1,
      "start": 0.0,
      "end": 3.85,
      "words": [
        { "w": 1, "text": "بِسْمِ", "start": 0.0, "end": 0.58 },
        { "w": 2, "text": "ٱللَّهِ", "start": 0.58, "end": 1.35 },
        { "w": 3, "text": "ٱلرَّحْمَٰنِ", "start": 1.35, "end": 2.52 },
        { "w": 4, "text": "ٱلرَّحِيمِ", "start": 2.52, "end": 3.85 }
      ]
    }
  ]
}`;
  if (typeof navigator !== 'undefined' && navigator.clipboard) {
    navigator.clipboard.writeText(template).then(() => {
      copiedSurahJson.value = true;
      setTimeout(() => { copiedSurahJson.value = false; }, 2500);
    });
  }
}

const filteredCloudProjects = computed(() => {
  let list = cloudProjects.value;
  const q = searchQuery.value.trim().toLowerCase();
  if (q) {
    list = list.filter(p => {
      const matchName = String(p.project_name || '').toLowerCase().includes(q);
      const matchReciter = p.reciter && String(p.reciter).toLowerCase().includes(q);
      const matchReciterEn = p.reciter_english && String(p.reciter_english).toLowerCase().includes(q);
      const matchRiwayah = p.riwayah && String(p.riwayah).toLowerCase().includes(q);
      const matchFolder = p.folder && String(p.folder).toLowerCase().includes(q);
      return matchName || matchReciter || matchReciterEn || matchRiwayah || matchFolder;
    });
  }

  if (activeStatusFilter.value !== 'all') {
    list = list.filter(p => {
      const st = String(p.status || '').toLowerCase();
      if (activeStatusFilter.value === 'verified') return st === 'verified';
      if (activeStatusFilter.value === 'needs_review') return st === 'needs_review' || st === 'aligned';
      return true;
    });
  }

  // Apply sorting matching sortKey (without mutating reactive array)
  return [...list].sort((a, b) => {
    if (sortKey.value === 'name') {
      return (a.project_name || '').localeCompare(b.project_name || '');
    }
    if (sortKey.value === 'surahs') {
      const countA = a.available_surahs?.length || a.total_surahs || 0;
      const countB = b.available_surahs?.length || b.total_surahs || 0;
      return countB - countA;
    }
    if (sortKey.value === 'review') {
      const isReviewA = a.status !== 'verified' ? 1 : 0;
      const isReviewB = b.status !== 'verified' ? 1 : 0;
      return isReviewB - isReviewA;
    }
    if (sortKey.value === 'updated') {
      const ta = new Date(a.created_at || a.updated_at || 0).getTime() || 0;
      const tb = new Date(b.created_at || b.updated_at || 0).getTime() || 0;
      return tb - ta;
    }
    return 0;
  });
});

onMounted(() => {
  try {
    const cached = localStorage.getItem(CACHE_KEY);
    if (cached) {
      projectsList.value = JSON.parse(cached);
    }
  } catch (error) {
    console.warn('Could not read project cache:', error);
  }

  if (currentHfRepo.value) {
    const cachedCloud = readCloudCache(currentHfRepo.value);
    if (cachedCloud && cachedCloud.length > 0) {
      cloudProjects.value = cachedCloud;
      cloudProjectsLoaded.value = true;
    }
  }

  fetchProjects();

  const handleGlobalKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (projectToDelete.value) {
        projectToDelete.value = null;
      } else if (cloudProjectToDelete.value) {
        cancelCloudDelete();
      } else if (renamingCard.value) {
        cancelRename();
      } else if (showGuideModal.value) {
        showGuideModal.value = false;
      } else if (showNewModal.value) {
        showNewModal.value = false;
      } else if (showHfSettingsModal.value) {
        showHfSettingsModal.value = false;
      }
    }
  };
  window.addEventListener('keydown', handleGlobalKey);

  const handleOpenDatasetConfig = () => {
    activeViewMode.value = 'cloud';
    openHfSettingsModal();
  };
  window.addEventListener('open-dataset-config', handleOpenDatasetConfig);

  onUnmounted(() => {
    window.removeEventListener('keydown', handleGlobalKey);
    window.removeEventListener('open-dataset-config', handleOpenDatasetConfig);
  });
});

watch(() => projectStore.currentTab.value, (newTab) => {
  if (newTab === 'projects') {
    fetchProjects();
    if (activeViewMode.value === 'cloud') {
      fetchCloudProjects();
    }
  }
});

const filteredProjects = computed(() => {
  let list = projectsList.value;

  const q = searchQuery.value.trim().toLowerCase();
  if (q) {
    list = list.filter(p => {
      const matchName = String(p.project_name || '').toLowerCase().includes(q);
      const matchReciter = p.reciter && String(p.reciter).toLowerCase().includes(q);
      const matchRiwayah = p.riwayah && String(p.riwayah).toLowerCase().includes(q);
      const matchSurahAr = p.primary_surah?.surah_name_arabic && p.primary_surah.surah_name_arabic.includes(q);
      const matchSurahEn = p.primary_surah?.surah_name_english && p.primary_surah.surah_name_english.toLowerCase().includes(q);
      return matchName || matchReciter || matchRiwayah || matchSurahAr || matchSurahEn;
    });
  }

  if (activeStatusFilter.value !== 'all') {
    list = list.filter(p => {
      const st = String(p.status || '').toLowerCase();
      if (activeStatusFilter.value === 'verified') return st === 'verified';
      if (activeStatusFilter.value === 'needs_review') return st === 'needs_review' || st === 'aligned';
      return true;
    });
  }

  const byRecent = (a: ProjectSummary, b: ProjectSummary) => {
    const ta = new Date(a.updated_at || a.created_at || 0).getTime() || 0;
    const tb = new Date(b.updated_at || b.created_at || 0).getTime() || 0;
    return tb - ta;
  };

  return [...list].sort((a, b) => {
    if (sortKey.value === 'name') {
      return String(a.project_name || '').localeCompare(String(b.project_name || ''));
    } else if (sortKey.value === 'surahs') {
      return (Number(b.surahs_count) || 0) - (Number(a.surahs_count) || 0) || byRecent(a, b);
    } else if (sortKey.value === 'review') {
      return (isVerified(a) ? 1 : 0) - (isVerified(b) ? 1 : 0) || byRecent(a, b);
    } else {
      return byRecent(a, b);
    }
  });
});

async function fetchProjects(retries?: number | Event) {
  const retryCount = typeof retries === 'number' ? retries : 3;
  isFetching.value = true;
  try {
    let rawList: any[] = [];
    if (!isTauriEnvironment()) {
      rawList = await vaultList();
    } else {
      const data = await listProjects();
      rawList = data.projects || [];
    }

    let list = rawList.map(normalizeProjectSummary);

    // CRITICAL: Ensure currently active project in store is represented,
    // including brand new projects with 0 surahs or unsaved in-memory changes:
    if (projectStore.project && projectStore.project.project_name) {
      const activeFileName = getProjectFileName(projectStore.project);
      const isActualProject = Boolean(projectStore.project.file_name) || 
        (projectStore.project.surahs && projectStore.project.surahs.length > 0) || 
        projectStore.isDirty.value;

      if (isActualProject) {
        // Projects may share a display name, so the name only identifies one
        // that has no file yet.
        let existingIdx = list.findIndex(p => getProjectFileName(p) === activeFileName);
        if (existingIdx === -1 && !projectStore.project.file_name) {
          existingIdx = list.findIndex(p => p.project_name === projectStore.project.project_name);
        }
        if (existingIdx === -1) {
          list.unshift(normalizeProjectSummary({
            ...projectStore.project,
            file_name: activeFileName,
          }));
          // Trigger immediate disk write if not yet saved
          projectStore.saveActiveProject().catch(() => {});
        } else {
          // If in-memory copy has more surahs or newer updates, upgrade it:
          const activeSurahs = projectStore.project.surahs || [];
          if (activeSurahs.length >= (list[existingIdx].surahs_count || 0)) {
            list[existingIdx] = normalizeProjectSummary({
              ...projectStore.project,
              file_name: activeFileName,
            });
          }
        }
      }
    }

    projectsList.value = list;

    // Reconcile the "cloned from Hugging Face" flags with the local project list
    // so a deleted local project no longer shows as cloned, while surviving a
    // refresh/restart even when cloud metadata is sparse.
    try {
      const nextKeys = new Set<string>();
      for (const key of clonedHfKeys.value) {
        const parts = key.split('::');
        const repo = parts[0] || '';
        const id = parts.slice(1).join('::');
        const stillExists = (list || []).some((p: any) => {
          const localRepo = String(p?.cloud_repo || p?.settings?.cloud_repo || '').trim();
          if (repo && localRepo && localRepo !== repo) return false;
          const localId = String(
            p?.cloud_project_id || p?.settings?.cloud_project_id ||
            p?.cloud_id || p?.settings?.cloud_id ||
            p?.cloud_folder || p?.settings?.cloud_folder ||
            p?.project_name || ''
          ).trim();
          if (!id) return false;
          return localId === id ||
            normalizeCloudFolder(localId) === normalizeCloudFolder(id) ||
            String(p?.project_name || '').trim().toLowerCase() === String(id).trim().toLowerCase();
        });
        if (stillExists) nextKeys.add(key);
      }
      for (const p of (list || []) as any[]) {
        const repo = String(p?.cloud_repo || p?.settings?.cloud_repo || currentHfRepo.value || '').trim();
        const ids = [
          p?.cloud_project_id || p?.settings?.cloud_project_id,
          p?.cloud_id || p?.settings?.cloud_id,
          p?.cloud_folder || p?.settings?.cloud_folder,
          p?.project_name,
        ].filter((v: any) => typeof v === 'string' && v.trim().length > 0);
        for (const id of ids) nextKeys.add(`${repo}::${String(id).trim()}`);
      }
      clonedHfKeys.value = nextKeys;
      writeClonedHfKeys(nextKeys);
    } catch {
      // ignore
    }

    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify(list));
    } catch (error) {
      console.warn('Could not cache project list:', error);
    }
  } catch (err) {
    if (retryCount > 0) {
      await new Promise(r => setTimeout(r, 600));
      return fetchProjects(retryCount - 1);
    }
    console.warn('Could not fetch projects:', err);
  } finally {
    isFetching.value = false;
  }
}

async function handleCreateProject() {
  if (!newProjectName.value.trim() || !newRiwayah.value) return;
  isCreating.value = true;
  try {
    const ok = await projectStore.createNewProject(
      newProjectName.value.trim(), 
      newReciterName.value.trim(),
      newRiwayah.value.trim()
    );
    if (ok) {
      showNewModal.value = false;
      newProjectName.value = '';
      newReciterName.value = '';
      newRiwayah.value = 'Hafs';
      await fetchProjects();
    } else {
      showError('Could not create the project. Check the name and try again.', 4000);
    }
  } catch (err) {
    console.warn('Could not create project:', err);
    showError(`Failed to create project: ${errorMessage(err)}`, 4000);
  } finally {
    isCreating.value = false;
  }
}

function surahCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'Surah' : 'Surahs'}`;
}

function triggerFileInput() {
  fileInputRef.value?.click();
}

function handleFileInputChange(e: Event) {
  const input = e.target as HTMLInputElement;
  if (input.files && input.files[0]) {
    loadFile(input.files[0]);
  }
  input.value = '';
}

function loadFile(file: File) {
  const reader = new FileReader();
  reader.onload = async (event) => {
    try {
      const content = String(event.target?.result ?? '');
      const parsed = JSON.parse(content);

      // A real project document carries its own settings; anything else that
      // holds word timings is imported as a new project.
      const isProject = parsed && typeof parsed === 'object'
        && typeof parsed.project_name === 'string'
        && parsed.settings
        && Array.isArray(parsed.surahs);

      if (isProject) {
        await projectStore.settlePendingEdits();
        // An exported project still names the stored file it came from. Saving
        // the opened copy there would overwrite newer work with an old backup.
        delete parsed.file_name;
        projectStore.loadProject(parsed);
        projectStore.currentTab.value = 'studio';
        // Shared-link mode: keep the opened project (and its audio) in the vault
        if (!isTauriEnvironment()) {
          try {
            await projectStore.saveActiveProject();
          } catch (error) {
            console.warn('Vault unavailable; project stays for this session:', error);
          }
        }
        return;
      }

      const name = file.name.replace(/\.(json|qproj)$/i, '');
      const result = await projectStore.openTimingsDocument(name, parsed);
      if (!result) throw new Error('No usable surah timings were found in this file.');
      for (const warning of result.warnings) console.warn('Timings import:', warning);
      showToast(`Imported ${result.surahs.length} surah(s) from ${file.name}.`);
      // Timings alone are silent — ask for the recitation audio right away.
      projectStore.promptForMissingAudio(file.name, result.surahs.map(s => s.surah_number));
    } catch (err) {
      showError(`Failed to load: ${errorMessage(err)}`, 5000);
    }
  };
  reader.readAsText(file);
}

async function openProject(p: ProjectSummary) {
  const fname = getProjectFileName(p);
  if (fname) {
    const ok = await projectStore.openProjectByFileName(fname);
    if (!ok) {
      showError(`Unable to open "${p.project_name}".`, 4000);
    }
  }
}

/** Mirrors the sidebar's ✓ toggle: one click marks the whole project reviewed. */
function isVerified(p: ProjectSummary): boolean {
  return String(p.status || '').toLowerCase() === 'verified';
}

async function toggleReview(p: ProjectSummary) {
  const fname = getProjectFileName(p);
  if (!fname) return;
  const nowVerified = await projectStore.toggleProjectReview(fname);
  const targetStatus = nowVerified ? 'verified' : 'needs_review';
  p.status = targetStatus;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(projectsList.value));
  } catch (error) {
    console.warn('Could not cache project list:', error);
  }
}

async function deleteProject(p: ProjectSummary) {
  const fname = getProjectFileName(p);
  if (!fname) return;
  const ok = await projectStore.deleteProjectFile(fname);
  if (!ok) throw new Error('The project file could not be deleted.');
  projectsList.value = projectsList.value.filter(item => getProjectFileName(item) !== fname);
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(projectsList.value));
  } catch (error) {
    console.warn('Could not cache project list:', error);
  }
  await fetchProjects();
}

async function duplicateProject(p: ProjectSummary) {
  const fname = getProjectFileName(p);
  if (!fname) return;
  const ok = await projectStore.duplicateProjectFile(fname);
  if (ok) {
    await fetchProjects();
  }
}

async function exportProject(p: ProjectSummary) {
  const fname = getProjectFileName(p);
  if (!fname) return;
  try {
    // The file on disk may be a moment behind the open project.
    if (projectStore.project.file_name === fname) await projectStore.settlePendingEdits();
    let data: any = null;
    if (isTauriEnvironment()) {
      try {
        data = await loadProject(fname);
      } catch (error) {
        console.warn('Could not load project:', error);
        data = null;
      }
    }
    if (!data) {
      const vaultData = await vaultLoad(fname);
      data = vaultData?.project;
    }
    if (!data && projectStore.project && (projectStore.project.file_name === fname || projectStore.project.project_name === p.project_name)) {
      data = projectStore.buildPersistentSnapshot();
    }
    if (!data) {
      showError(`Unable to export project "${p.project_name}".`, 3000);
      return;
    }

    const content = JSON.stringify(data, null, 2);
    const defaultExportName = `${fname.replace(/\.(qproj|json)$/i, '')}.json`;

    if (isTauriEnvironment()) {
      try {
        const { save } = await import('@tauri-apps/plugin-dialog');
        const selectedPath = await save({
          defaultPath: defaultExportName,
          filters: [
            { name: 'Quran Recitation JSON (*.json)', extensions: ['json', 'qproj'] },
            { name: 'All Files', extensions: ['*'] }
          ]
        });
        if (selectedPath) {
          await saveFileToPath(selectedPath, content);
          return;
        } else {
          return; // User cancelled
        }
      } catch (dialogErr) {
        console.warn('Native save dialog failed or unavailable, using browser download:', dialogErr);
      }
    }

    const blob = new Blob([content], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = defaultExportName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  } catch (err) {
    console.error('Failed to export:', err);
    showError(`Export failed: ${errorMessage(err)}`, 3000);
  }
}

async function revealProjectInExplorer(p: ProjectSummary) {
  const fname = getProjectFileName(p);
  try {
    await revealInExplorer(fname || p.project_name);
  } catch (err) {
    console.error('Failed to reveal:', err);
  }
}

async function revealProjectsDirectory() {
  try {
    await revealInExplorer('projects');
  } catch (err) {
    console.error('Failed to reveal folder:', err);
  }
}

function getStatusClass(status?: string): string {
  const st = (status || '').toLowerCase();
  if (st === 'verified') return 'status-verified';
  return 'status-review';
}

function normalizeCloudFolder(value?: string): string {
  return String(value || '').trim().replace(/^\/+|\/+$/g, '');
}

function isClonedLocally(item: any): boolean {
  if (clonedHfKeys.value.has(hfCloneKey(item))) return true;
  const itemFolder = normalizeCloudFolder(item?.folder || item?.id || '');
  const itemId = String(item?.project_id || item?.id || '').trim();
  return (projectsList.value || []).some((p: any) => {
    const cloudOrigin = Boolean(p?.cloud_origin || p?.settings?.cloud_origin);
    const cloudRepo = p?.cloud_repo || p?.settings?.cloud_repo || '';
    if (cloudRepo && currentHfRepo.value && cloudRepo !== currentHfRepo.value) return false;

    const localFolder = normalizeCloudFolder(p?.cloud_folder || p?.settings?.cloud_folder);
    if (itemFolder && localFolder && localFolder === itemFolder) return true;

    const localProjectId = String(p?.cloud_project_id || p?.settings?.cloud_project_id || p?.cloud_id || p?.settings?.cloud_id || '').trim();
    if (itemId && localProjectId && localProjectId === itemId) return true;

    // Fallback for projects whose cloud metadata did not survive a refresh:
    // match by project name (and reciter when available).
    const localName = String(p?.project_name || '').trim().toLowerCase();
    const itemName = String(item?.project_name || '').trim().toLowerCase();
    if (itemName && localName && localName === itemName) {
      const localReciter = String(p?.reciter || p?.settings?.reciter_name || p?.settings?.reciter || '').trim().toLowerCase();
      const itemReciter = String(item?.reciter || item?.reciter_english || '').trim().toLowerCase();
      if (!itemReciter || !localReciter || localReciter === itemReciter) return true;
    }

    // If the project is cloud-originated at all, also accept a matching reciter
    // folder derived from the reciter name.
    if (cloudOrigin) {
      const localReciter = String(p?.reciter || p?.settings?.reciter_name || '').trim().toLowerCase();
      const itemReciter = String(item?.reciter || item?.reciter_english || '').trim().toLowerCase();
      if (itemReciter && localReciter && localReciter === itemReciter && itemName === localName) return true;
    }

    return false;
  });
}

function formatHfUploadDate(item: CloudReciterProject): string {
  const raw = item.created_at || item.updated_at;
  if (!raw) return 'Hugging Face';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return 'Hugging Face';
  return `Uploaded ${parsed.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })}`;
}

function hfUploadDateTooltip(item: CloudReciterProject): string {
  const raw = item.created_at || item.updated_at;
  if (!raw) return 'Hugging Face dataset project';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return 'Hugging Face dataset project';
  return `First uploaded: ${parsed.toLocaleString()}`;
}

function formatDateShort(dateStr: string): string {
  try {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch (error) {
    console.warn('Could not format date:', error);
    return dateStr;
  }
}

</script>

<style scoped src="./projects/projectsHub.css"></style>
