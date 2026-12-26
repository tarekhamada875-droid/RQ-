export const DEVICE_SESSION_STORAGE_KEY = 'rq_device_session';
export const CANONICAL_SESSION_ID_STORAGE_KEY = 'rq_canonical_session_id';
export const LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY = 'rq_garage_device_id';
export const LEGACY_APP_SESSION_ID_STORAGE_KEY = 'app_session_id';
export const APP_VERSION_STORAGE_KEY = 'app_version';
export const APP_VIEW_STORAGE_KEY = 'app_view';
export const APP_SYSTEM_CONFIG_CACHE_KEY = 'app_system_config';
export const APP_ADMIN_TAB_STORAGE_KEY = 'app_admin_tab';
export const APP_GARAGE_STORAGE_KEY = 'app_garage';
export const APP_DELEGATE_STORAGE_KEY = 'app_delegate';
export const APP_SELECTED_GARAGE_DETAILS_STORAGE_KEY = 'app_selected_garage_details';
export const APP_SELECTED_DELEGATE_DETAILS_STORAGE_KEY = 'app_selected_delegate_details';

// App UI preference
export const THEME_STORAGE_KEY = 'theme';

// Subscriber add/edit form drafts (garage phone, local-only convenience)
export const SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY = 'sub_plate';
export const SUBSCRIBER_DRAFT_NAME_STORAGE_KEY = 'sub_name';
export const SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY = 'sub_phone';
export const SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY = 'sub_show_modal';

// Notebook/offline storage identifiers
export const NOTEBOOK_EVER_BOOTSTRAP_FLAG = 'rq_notebook_ever_bootstrapped';
export const NOTEBOOK_DB_NAME = 'rq_notebook';

// Garage local backup reminders (GarageBackupView)
export const BACKUP_LAST_AT_STORAGE_KEY = 'rq-last-backup-at';
export const BACKUP_LAST_HASH_STORAGE_KEY = 'rq-last-backup-hash';
export const BACKUP_LAST_RESTORED_HASH_STORAGE_KEY = 'rq-last-restored-hash';

// Stale-chunk reload guards (sessionStorage; survive one page lifetime only)
export const CHUNK_RELOAD_RETRY_FLAG = 'chunk_reload_retry';
export const LAST_CHUNK_RELOAD_AT_KEY = 'last_chunk_reload';

// In-memory debug recorder (DebugHud / debugRecorder)
export const DEBUG_RECORDER_STORAGE_KEY = 'rq_debug_recorder_v1';
