export type ViewMode = 'explore' | 'cards';
export type UploadImageRole = 'result_image' | 'reference_image';
export type UiLanguage = 'zh_hant' | 'zh_hans' | 'en';
export type TitleSuggestionProvider = 'openai_codex_oauth_native' | 'xai_grok_oauth';
export interface PromptRecord { id: string; item_id: string; created_at?: string; language: string; text: string; is_primary: boolean; is_original?: boolean; provenance?: Record<string, unknown> }
export interface ImageRecord { id: string; item_id: string; file_sha256?: string | null; original_path: string; thumb_path?: string; preview_path?: string; width?: number; height?: number; generation_provider?: string | null; generation_model?: string | null; generation_job_id?: string | null; generation_prompt_text?: string | null; role?: UploadImageRole; sort_order?: number }
export interface GenerationDraftContext { promptText: string; promptLanguage: string; returnLanguage?: string; referenceImage?: ImageRecord; previewImage?: ImageRecord }
export interface ItemImageUpdate { id: string; role: UploadImageRole }
export interface ClusterRecord { id: string; name: string; names?: Partial<Record<UiLanguage, string>>; description?: string; count: number; preview_images: string[]; preview_item_ids?: string[] }
export interface TagRecord { id: string; name: string; kind: string; count: number }
export interface AppConfig { version: string; library_path: string; database_path: string; preferred_prompt_language?: string; features?: { camelot?: { percival?: boolean } } }
export interface AppUpdateStatus { current_version: string; latest_version?: string | null; update_available: boolean; release_url?: string | null; update_command?: string | null; checked_at: string; error?: string | null; update_capability: 'in_app' | 'command_only' | 'source' | string; update_reason?: string | null; service_mode: string; active_generation_jobs: { running: number; queued: number; paid_running?: number }; can_restart: boolean; requires_manual_restart: boolean }
export interface AppUpdateRequest { request_id: string; target_version?: string | null; cancel_active_generation_jobs: boolean }
export interface AppUpdateResult { job_id: string; status: 'accepted'; target_version: string; cancelled_generation_jobs: number; restart_mode: string; requires_manual_restart: boolean; message: string }
export interface AppUpdateProgress { version: string; job: { id: string; target_version: string; phase: string } | null }
export interface CleanupFileRecord { path: string; bytes: number; reason: string }
export interface CleanupImageRecord { image_id: string; item_id: string; path?: string | null; reason: string }
export interface CleanupPreview { broken_image_records: CleanupImageRecord[]; unreferenced_files: CleanupFileRecord[]; total_bytes: number; preview_token: string }
export interface GenerationProviderFeatures { text_to_image?: boolean; text_reference_to_image?: boolean; image_edit?: boolean; manual_result_upload?: boolean; title_suggestion?: boolean }
export interface GenerationProviderStatus { provider: string; display_name: string; auth_mode?: string; optional: boolean; configured: boolean; authenticated: boolean; available: boolean; state: string; status?: 'ready' | 'unavailable' | 'login_required' | 'auth_error'; message?: string | null; can_generate?: boolean; reason?: string | null; features: GenerationProviderFeatures; max_input_images?: number; token_present?: boolean; account_id?: string | null; auth_store_path?: string; image_models?: string[]; default_image_model?: string }
export interface ProviderDeviceAuthStart { device_auth_id?: string; device_code?: string; user_code: string; verification_url: string; verification_uri?: string; verification_uri_complete?: string; expires_in?: number; interval?: number }
export type CodexNativeAuthStart = ProviderDeviceAuthStart
export interface CodexNativeAuthPending { provider: string; auth_mode?: string; status: 'pending' }
export type CodexNativeAuthPollResponse = GenerationProviderStatus | CodexNativeAuthPending
export interface CodexNativeAuthPollRequest { device_auth_id: string; user_code: string }
export interface GrokOAuthPollRequest { device_code: string }
export interface TitleSuggestionRequest { prompt_text: string }
export interface TitleSuggestionResponse { title: string; provider: TitleSuggestionProvider }
export interface GenerationJobCreate { source_item_id?: string; mode?: string; provider: string; model?: string | null; prompt_language?: string | null; prompt_text: string; edited_prompt_text?: string | null; reference_image_ids?: string[]; parameters?: Record<string, unknown> }
export type GenerationSetCount = 1 | 3 | 5 | 10
export interface GenerationJobSetCreate { job: GenerationJobCreate; count: GenerationSetCount }
export interface GenerationJobRecord extends GenerationJobCreate { id: string; status: string; generation_group_id?: string | null; generation_group_index?: number | null; generation_group_size?: number | null; result_path?: string | null; result_width?: number | null; result_height?: number | null; result_sha256?: string | null; metadata?: Record<string, unknown>; error?: string | null; accepted_image_id?: string | null; accepted_destination?: { id: string; title: string; created_as_new: boolean } | null; created_at: string; updated_at: string; started_at?: string | null; completed_at?: string | null; accepted_at?: string | null; discarded_at?: string | null; cancelled_at?: string | null }
export interface GenerationJobSetRecord { generation_group_id: string; provider: string; created_at: string; total: number; queued: number; running: number; succeeded: number; failed: number; accepted: number; discarded: number; cancelled: number; cancelled_now?: number | null; completed: number; remaining: number; jobs: GenerationJobRecord[] }
export interface GenerationProviderQueueState { provider: string; paused: boolean; paused_until?: string | null; retry_after_seconds: number; backoff_seconds: number }
export interface GenerationJobStatusCounts { queued: number; running: number; succeeded: number; failed: number; accepted: number; discarded: number; cancelled: number }
export interface GenerationJobList { jobs: GenerationJobRecord[]; total: number; limit: number; offset: number; status_counts?: GenerationJobStatusCounts; pending_cleanup_count?: number; generation_sets?: GenerationJobSetRecord[]; provider_queue_states?: GenerationProviderQueueState[] }
export interface GenerationJobAcceptAsNewItemPayload { include_reference_images?: boolean; title?: string; cluster_name?: string; tags?: string[]; prompts?: Array<{language: string; text: string; is_primary?: boolean; is_original?: boolean; provenance?: Record<string, unknown>}>; model?: string; source_name?: string; source_url?: string; author?: string; notes?: string }
export interface GenerationJobAcceptResult { job: GenerationJobRecord; item: ItemDetail }
export interface GenerationJobRetryResult { discarded_job: GenerationJobRecord; retry_job: GenerationJobRecord }
export interface ItemSummary { id: string; title: string; demo_titles?: Partial<Record<UiLanguage, string>>; slug: string; model: string; source_name?: string; source_url?: string; cluster?: ClusterRecord; tags: TagRecord[]; prompts: PromptRecord[]; prompt_snippet?: string; first_image?: ImageRecord; rating: number; favorite: boolean; archived: boolean; updated_at: string; created_at: string }
export interface ItemDetail extends ItemSummary { images: ImageRecord[]; notes?: string; author?: string; etag?: string }
export interface ItemList { items: ItemSummary[]; total: number; limit: number; offset: number }
export type ItemBatchAction = 'delete' | 'archive' | 'unarchive' | 'favorite' | 'unfavorite' | 'add_tags' | 'remove_tags' | 'move_collection'
export interface ItemBatchRequest { item_ids: string[]; expected_updated_at?: Record<string, string>; action: ItemBatchAction; tags?: string[]; cluster_id?: string; cluster_name?: string }
export interface ItemBatchResult { requested: number; changed: number; skipped: number; failed: number; item_ids: string[]; errors: Record<string, string> }
export type ItemSortMode = 'updated_desc' | 'created_desc' | 'created_asc' | 'title_asc' | 'title_desc' | 'source_asc' | 'model_asc'
export interface ItemCreate { title: string; cluster_name?: string; tags?: string[]; prompts: Array<{language: string; text: string; is_primary?: boolean; is_original?: boolean; provenance?: Record<string, unknown>}>; model?: string; source_name?: string; source_url?: string; author?: string; notes?: string; favorite?: boolean }
export interface ItemUpdate extends Partial<Omit<ItemCreate, 'cluster_name' | 'author' | 'source_url' | 'notes'>> {
  cluster_name?: string | null;
  author?: string | null;
  source_url?: string | null;
  notes?: string | null;
  archived?: boolean;
  images?: ItemImageUpdate[];
}
