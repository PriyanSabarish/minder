/**
 * Pure TypeScript domain contracts (zero DOM/browser/CSS imports).
 * Mirrors backend/app/schemas.py 1:1 for Expo-ready portability.
 */

// ---------------------------------------------------------------------------
// Verified Sarvam Model IDs & Limits
// ---------------------------------------------------------------------------

export const BULBUL_MODEL = 'bulbul:v4-pro' as const;
export const PRISM_MODEL = 'sarvam-prism' as const;
export const CHAT_MODEL = 'sarvam-105b-conversations' as const;
export const SAARAS_MODEL = 'saaras:v4' as const;
export const MAYURA_MODEL = 'mayura:v1' as const;

export const BULBUL_MAX_CHARS = 500;
export const WRITER_MAX_CHARS = 350;
export const BRIEFING_MAX_CHARS = 320;
export const MAYURA_MAX_CHARS = 1000;
export const SAARAS_MAX_KEYTERMS = 50;
export const SAARAS_MAX_DURATION_MS = 30_000;
export const DISTRESS_SAFETY_THRESHOLD = 0.35;
export const SUPPORT_LINE = 'If tonight feels heavy: Tele-MANAS 14416 · Lifeline 13 11 14.';

// ---------------------------------------------------------------------------
// Official Bulbul v4 Pro 12 Tags & Speaker Catalog
// ---------------------------------------------------------------------------

export const BULBUL_EMOTION_TAG_NAMES = [
  'happy',
  'sad',
  'angry',
  'fear',
  'confused',
  'lust',
  'whisper',
  'shout',
] as const;

export const BULBUL_SOUND_TAG_NAMES = ['LAUGH', 'CRY', 'SIGH', 'COUGH'] as const;

export type BulbulEmotionTagName = (typeof BULBUL_EMOTION_TAG_NAMES)[number];
export type BulbulSoundTagName = (typeof BULBUL_SOUND_TAG_NAMES)[number];

export type BulbulEmotionTag = `<${BulbulEmotionTagName}>`;
export type BulbulSoundTag = `[${BulbulSoundTagName}]`;
export type BulbulTag = BulbulEmotionTag | BulbulSoundTag;

export const BULBUL_EMOTION_TAGS: readonly BulbulEmotionTag[] = [
  '<happy>',
  '<sad>',
  '<angry>',
  '<fear>',
  '<confused>',
  '<lust>',
  '<whisper>',
  '<shout>',
] as const;

export const BULBUL_SOUND_TAGS: readonly BulbulSoundTag[] = [
  '[LAUGH]',
  '[CRY]',
  '[SIGH]',
  '[COUGH]',
] as const;

export const BULBUL_PRO_SPEAKER_GROUPS = {
  'Payment reminder and recovery': [
    'roopa_hi_recovery',
    'ratan_hi_recovery',
    'simran_hi_recovery',
    'shubh_en_recovery',
    'rohan_en_recovery',
    'dev_en_recovery',
    'simran_en_recovery',
  ],
  'Friendly companion': [
    'aparna_en_companion',
    'roopa_hi_companion',
    'suman_hi_companion',
    'shalini_hi_companion',
    'shubh_enhi_companion',
    'simran_en_therapist',
  ],
  'Soft and whisper-like': [
    'simran_hi_latenight',
    'ratan_hi_latenight_warm',
    'chandrika_en_stories',
    'ratan_hi_latenight',
    'roopa_hi_narration',
    'sanchita_enhi_companion',
    'neha_en_latenight',
  ],
  'Reels and social media': [
    'rehan_hi_social',
    'shalini_hi_social',
    'chirag_hi_social',
    'ritu_hi_social_lively',
    'sunny_hi_reels',
    'vipul_hi_social',
    'suhani_hi_social',
    'ojas_en_social',
  ],
  'Podcast and casual talk': [
    'ritu_hi_conversation',
    'simran_hi_conversation',
    'mohit_hi_conversational',
    'sarika_hi_conversation',
    'roopa_hi_conversational',
    'dev_en_conversational',
    'deven_en_conversation',
  ],
  'Horror and suspense': [
    'mukul_hi_suspense',
    'rustom_en_suspense',
    'aravind_ta_suspense',
    'varun_en_suspense',
    'bimal_bn_suspense',
    'shubh_hi_stories_mixed',
  ],
  'Romantic story': [
    'sanchita_hi_romantic',
    'ishita_enhi_companion',
    'chandrika_en_stories',
    'ratan_hi_latenight',
    'simran_hi_latenight',
    'neha_en_latenight',
  ],
  "Kids' stories and cartoons": [
    'chhavi_hi_kids',
    'kunal_hi_kids',
    'ashok_hi_character',
    'ritu_hi_kids',
    'advait_hi_character',
    'nupur_en_kids',
  ],
  'Mythology and devotional': [
    'girish_hi_devotional',
    'nachiket_hi_devotional',
    'ratan_hi_devotional',
    'mani_hi_devotional',
    'ishita_hi_devotional',
    'shubh_hi_devotional',
  ],
  Documentary: [
    'anand_hi_documentary',
    'mahesh_hi_documentary',
    'ratan_hi_documentary',
    'simran_hi_narration',
    'girish_en_documentary',
    'shubh_en_narration',
    'shubh_en_narration_gentle',
  ],
  'Ads and promos': [
    'ishita_hi_ads_informal',
    'shubh_hi_ads',
    'sunny_hi_ads',
    'ritu_hi_ads_informal',
    'sanchita_hi_ads_formal',
    'mukul_hi_ads',
    'varun_en_ads',
  ],
  'Celebrity-style host': [
    'aryaman_hi_ads',
    'ratan_hi_social',
    'nachiket_en_ads',
    'varun_en_ads',
    'ishita_hi_ads',
    'simran_en_ads',
  ],
  'News and anchors': [
    'ashok_hi_news',
    'shreya_hi_news',
    'anand_hi_news',
    'simran_hi_news',
    'simran_hi_news_breaking',
  ],
  'Sports commentary': [
    'ratan_hi_sports',
    'ashwin_en_sports_energetic',
    'ashwin_en_sports',
    'shubh_en_sports',
  ],
  'Teaching and e-learning': [
    'shruti_hi_edtech',
    'ishita_hi_edtech',
    'ritu_hi_edtech',
    'sanchita_hi_edtech',
    'payal_en_edtech',
    'shabana_en_edtech',
    'kalpit_en_edtech',
  ],
  'Customer care': [
    'ishita_enhi_customer_expressive',
    'aarti_hi_customer',
    'ratan_hi_customer_expressive',
    'aparna_hi_customer',
    'ritu_hi_customer_warm',
    'neha_en_customer',
    'simran_en_customer',
    'ishita_en_customer',
  ],
  'Banking and insurance': [
    'ishita_hi_banking',
    'shubh_enhi_banking',
    'simran_enhi_banking_expressive',
    'ritu_hi_banking',
    'sanchita_hi_banking',
    'ritu_hi_insurance',
    'sanchita_en_insurance',
  ],
  'Sales calls': [
    'tarun_hi_sales',
    'simran_hi_sales',
    'ritu_hi_sales',
    'simran_en_sales',
  ],
  'App assistant and phone menu': [
    'simran_hi_assistant',
    'sanchita_hi_assistant',
    'sanchita_hi_interview',
    'sanchita_hi_feedback',
  ],
  'Regional narration': [
    'mrunal_mr_narration',
    'mukul_mr_stories',
    'gokul_ta_narration',
    'kavitha_te_narration',
    'tarun_te_narration',
    'suchitra_kn_narration',
    'harpreet_pa_narration',
  ],
} as const;

export type BulbulProSpeakerGroup = keyof typeof BULBUL_PRO_SPEAKER_GROUPS;
export type BulbulProSpeaker = (typeof BULBUL_PRO_SPEAKER_GROUPS)[BulbulProSpeakerGroup][number];

export const BULBUL_PRO_SPEAKERS: ReadonlySet<string> = new Set<string>(
  Object.values(BULBUL_PRO_SPEAKER_GROUPS).flat(),
);

// ---------------------------------------------------------------------------
// Shared Literal Types (matching backend/app/schemas.py)
// ---------------------------------------------------------------------------

export type BulbulLanguageCode =
  | 'bn-IN'
  | 'en-IN'
  | 'gu-IN'
  | 'hi-IN'
  | 'kn-IN'
  | 'ml-IN'
  | 'mr-IN'
  | 'od-IN'
  | 'pa-IN'
  | 'ta-IN'
  | 'te-IN';

export type BulbulCodec =
  | 'wav'
  | 'mp3'
  | 'aac'
  | 'flac'
  | 'opus'
  | 'linear16'
  | 'mulaw'
  | 'alaw';

export type BulbulRestSampleRate = 8000 | 16000 | 22050 | 24000 | 32000 | 44100 | 48000;
export type BulbulStreamSampleRate = 8000 | 16000 | 22050 | 24000;

export type ExcuseBucket = 'not_okay' | 'busy' | 'too_much' | 'later';
export type CarouselState = 'ask' | 'why' | 'later' | 'much' | 'busy' | 'gentle' | 'muted';
export type PrismRoutedState = 'gentle' | 'busy' | 'much' | 'later';
export type ToneMode = 'gentle' | 'calm' | 'tease' | 'roast';
export type RoastLevelName = 'gentle' | 'medium' | 'brutal';
export type NumericRoastLevel = 0 | 1 | 2 | 3;
export type VoicePackId = 'deadpan_en' | 'hinglish_drama' | 'tanglish_banter' | 'gentle_only';
export type TaskStatus = 'open' | 'done' | 'paused';
export type WriterSource = 'vercel' | 'sarvam' | 'fallback';
export type WriterOp = 'roast' | 'briefing' | 'nudge' | 'gentle_closer' | 'step';

export interface WriterTelemetryMeta {
  op: WriterOp;
  source: WriterSource;
  model: string;
  fallback_reason: string | null;
  latency_ms?: number;
  created_at: string;
}

export type SaarasMode = 'transcribe' | 'translate' | 'verbatim' | 'translit' | 'codemix';

export type MayuraSourceLanguage = 'auto' | BulbulLanguageCode;
export type MayuraTargetLanguage = BulbulLanguageCode;
export type MayuraMode =
  | 'formal'
  | 'modern-colloquial'
  | 'classic-colloquial'
  | 'code-mixed';
export type MayuraOutputScript = 'roman' | 'fully-native' | 'spoken-form-in-native';
export type MayuraNumeralsFormat = 'international' | 'native';

export type OutcomeEventType =
  | 'snooze'
  | 'excuse_reply'
  | 'done'
  | 'step_done'
  | 'reschedule'
  | 'pause'
  | 'gentle_pivot';

export type FeedbackVerdict =
  | 'nailed_it'
  | 'weak_emotion'
  | 'tag_read_aloud'
  | 'pronunciation_issue'
  | 'whisper_faded'
  | 'wrong_tone'
  | 'latency_spike'
  | 'other';

// ---------------------------------------------------------------------------
// Health & Catalog Contracts
// ---------------------------------------------------------------------------

export interface HealthResponse {
  status: 'ok';
  sarvam_key_configured: boolean;
  streaming_enabled: boolean;
  models: Record<string, string>;
}

export interface TTSVoicesResponse {
  speaker_groups: Record<string, string[]>;
  emotion_tags: string[];
  sound_tags: string[];
}

// ---------------------------------------------------------------------------
// Bulbul v4 Pro Contracts
// ---------------------------------------------------------------------------

export interface TagLintIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  token?: string | null;
}

export interface TagLintResult {
  valid: boolean;
  char_count: number;
  max_chars: number;
  spoken_text_present: boolean;
  emotion_tags_found: string[];
  sound_tags_found: string[];
  issues: TagLintIssue[];
  sanitized_text: string;
}

export interface BulbulBaseRequest {
  text: string;
  language_code?: BulbulLanguageCode;
  speaker?: BulbulProSpeaker | (string & {});
  pace?: number;
  pitch?: number;
  loudness?: number;
  dict_id?: string | null;
}

export interface TTSRequest extends BulbulBaseRequest {
  speech_sample_rate?: BulbulRestSampleRate;
  output_audio_codec?: BulbulCodec;
  force_new_take?: boolean;
}

export interface TTSStreamRequest extends BulbulBaseRequest {
  speech_sample_rate?: BulbulStreamSampleRate;
  output_audio_codec?: BulbulCodec;
}

export interface TTSTakesRequest extends TTSRequest {
  num_takes?: 2 | 3;
}

export interface TTSResponse {
  audio_base64: string;
  content_type: string;
  request_id: string;
  warnings: string[];
  latency_ms: number;
  cached: boolean;
  take_number: number;
  speaker: string;
  language_code: BulbulLanguageCode;
  model: typeof BULBUL_MODEL;
  lint: TagLintResult;
}

export interface TTSTakesResponse {
  takes: TTSResponse[];
  total_latency_ms: number;
  lint: TagLintResult;
}

export interface LintScriptRequest {
  text: string;
}

export interface TTSStreamResult {
  response: Response;
  stream: ReadableStream<Uint8Array> | null;
  contentType: string;
  warnings: string[];
  rawWarningsHeader: string | null;
  latencyMs: number;
}

// ---------------------------------------------------------------------------
// Sarvam Prism Contracts
// ---------------------------------------------------------------------------

export interface PrismEvaluateRequest {
  task: string;
  snooze_count?: number;
  excuse: string;
  recent_excuses?: string[];
  task_id?: string | null;
}

export interface PrismDistressAnswer {
  noul: number;
}

export interface PrismBucketAnswer {
  choice: ExcuseBucket;
  confidence: number;
  probabilities: Record<ExcuseBucket, number>;
}

export interface PrismReadinessAnswer {
  score: number;
  confidence: number;
  legend: Record<string, string>;
  probabilities: Record<string, number>;
}

export interface PrismUsage {
  input_tokens: number;
  output_tokens: number;
}

export interface PrismEvaluateResponse {
  model: typeof PRISM_MODEL;
  distress_floor: PrismDistressAnswer;
  excuse_bucket: PrismBucketAnswer;
  roast_readiness: PrismReadinessAnswer;
  usage: PrismUsage;
  latency_ms: number;
  safety_override_triggered: boolean;
  safety_override_reason: string | null;
  gentle_mode: boolean;
  roast_level: NumericRoastLevel;
  routed_state: PrismRoutedState;
  support_line: string | null;
  softer_fallback_applied: boolean;
}

// ---------------------------------------------------------------------------
// Sarvam 105B Conversational Writer & Parser Contracts
// ---------------------------------------------------------------------------

export interface RoastRequest {
  task: string;
  snooze_count?: number;
  tone_mode?: ToneMode;
  roast_level?: NumericRoastLevel;
  voice_pack?: VoicePackId;
  language_code?: BulbulLanguageCode;
  excuse?: string | null;
  excuse_bucket?: ExcuseBucket | null;
  recent_excuses?: string[];
  native_script?: boolean;
  late_night?: boolean;
}

export interface RoastResponse {
  script: string;
  script_ui?: string;
  model: string;
  source?: WriterSource;
  fallback_reason?: string | null;
  tone_mode: ToneMode;
  lint: TagLintResult;
  latency_ms: number;
  usage: Record<string, number>;
}

export interface CarouselScriptPair {
  tts: string;
  ui: string;
}

export interface BriefingHabit {
  name: string;
  done: number;
  target: number;
}

export interface BriefingCarouselTask {
  id: string;
  title: string;
  snooze_count: number;
  minutes_overdue: number;
  group_name: string;
  gentle_mode: boolean;
}

export interface BriefingRequest {
  voice_pack: VoicePackId;
  language_code: BulbulLanguageCode;
  native_script: boolean;
  local_hour: number;
  done_today: number;
  snoozes_today: number;
  top_excuse?: string | null;
  gentle_mode: boolean;
  habits?: BriefingHabit[];
  carousel_tasks: BriefingCarouselTask[];
}

export interface GreetingPair {
  lead: string;
  tail: string;
}

export interface BriefingResponse {
  greetings: GreetingPair[];
  spoken_briefing: string;
  spoken_briefing_ui: string;
  model: string;
  source?: WriterSource;
  fallback_reason?: string | null;
  lint: TagLintResult;
  latency_ms: number;
  usage: Record<string, number>;
}

export interface StepRequest {
  task: string;
  excuse?: string | null;
  voice_pack?: VoicePackId;
  language_code?: BulbulLanguageCode;
  native_script?: boolean;
}

export interface StepResponse {
  smallest_step: string;
  spoken_script: string;
  estimated_seconds: number;
  model: typeof CHAT_MODEL;
  source?: WriterSource;
  fallback_reason?: string | null;
  lint: TagLintResult;
  latency_ms: number;
}

export interface ParseReminderRequest {
  text: string;
  reference_iso?: string | null;
  available_groups?: string[];
}

export interface ParseReminderResponse {
  understood?: boolean;
  title: string;
  due_at: string | null;
  group_name: string;
  important: boolean;
  roast_level: RoastLevelName;
  first_nudge_minutes?: number | null;
  nudge_count?: number | null;
  model: typeof CHAT_MODEL;
  latency_ms: number;
}

export type NudgeReplyAction = 'done' | 'reschedule' | 'excuse' | 'gentle' | 'unclear';

export interface NudgeReplyRequest {
  task_id: string;
  transcript: string;
  voice_pack: VoicePackId;
  native_script?: boolean;
  reference_iso: string;
}

export interface NudgeReplyResponse {
  action: NudgeReplyAction;
  verdict_label: string;
  new_due_iso: string | null;
  excuse_logged: string | null;
  closer_text: string;
  closer_ui: string;
  show_helpline: boolean;
  updated_task: TaskRecord | null;
  model?: string;
  source?: WriterSource;
  fallback_reason?: string | null;
}

export interface MomBannerPayload {
  taskId: string;
  eyebrow: string;
  title: string;
  teaser: string;
  tone?: 'reminder' | 'roast' | 'gentle';
}

// ---------------------------------------------------------------------------
// Saaras v4 STT & Mayura v1 3-Script Contracts
// ---------------------------------------------------------------------------

export interface STTRequestOptions {
  filename?: string;
  mode?: SaarasMode;
  language_code?: BulbulLanguageCode | null;
  keyterms?: string[];
  include_task_keyterms?: boolean;
}

export interface STTResponse {
  request_id: string;
  transcript: string;
  language_code: string;
  language_probability: number | null;
  mode: SaarasMode;
  model: typeof SAARAS_MODEL;
  keyterms_used: string[];
  latency_ms: number;
}

export interface ScriptCompareRequest {
  text: string;
  source_language_code?: MayuraSourceLanguage;
  target_language_code?: MayuraTargetLanguage;
  mode?: MayuraMode;
  speaker_gender?: 'Male' | 'Female' | null;
  numerals_format?: MayuraNumeralsFormat;
}

export interface ScriptVariantResult {
  output_script: MayuraOutputScript;
  translated_text: string;
  request_id: string;
  latency_ms: number;
}

export interface ScriptCompareResponse {
  model: typeof MAYURA_MODEL;
  source_text: string;
  source_language_code: MayuraSourceLanguage;
  target_language_code: MayuraTargetLanguage;
  mode: MayuraMode;
  variants: Record<MayuraOutputScript, ScriptVariantResult>;
  total_latency_ms: number;
}

// ---------------------------------------------------------------------------
// SQLite State, Insights & Beta Feedback Contracts
// ---------------------------------------------------------------------------

export interface TaskCreate {
  title: string;
  group_name?: string;
  due_at?: string | null;
  important?: boolean;
  roast_level?: RoastLevelName;
  snooze_count?: number;
  notes?: string | null;
  first_nudge_minutes?: number | null;
}

export interface TaskUpdate {
  title?: string | null;
  group_name?: string | null;
  due_at?: string | null;
  important?: boolean | null;
  roast_level?: RoastLevelName | null;
  snooze_count?: number | null;
  status?: TaskStatus | null;
  gentle_mode?: boolean | null;
  carousel_state?: CarouselState | null;
  smallest_step?: string | null;
  notes?: string | null;
  first_nudge_minutes?: number | null;
}

export interface TaskRecord {
  id: string;
  title: string;
  group_name: string;
  due_at: string | null;
  important: boolean;
  roast_level: RoastLevelName;
  snooze_count: number;
  status: TaskStatus;
  gentle_mode: boolean;
  carousel_state: CarouselState;
  smallest_step: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  last_pushed_at?: string | null;
  push_count?: number;
  first_nudge_minutes?: number | null;
}

export interface DeleteTaskResponse {
  deleted: boolean;
  id: string;
}

export interface OutcomeCreate {
  task_id: string;
  task_title?: string | null;
  event_type: OutcomeEventType;
  excuse_text?: string | null;
  excuse_bucket?: ExcuseBucket | null;
  action_taken?: string | null;
  distress_score?: number | null;
  gentle_mode?: boolean;
  roast_level?: NumericRoastLevel | null;
}

export interface OutcomeRecord extends OutcomeCreate {
  id: string;
  task_title?: string | null;
  gentle_mode: boolean;
  created_at: string;
  note?: string | null;
  rescheduled_to?: string | null;
}

export interface InsightsBucketConversion {
  bucket: ExcuseBucket;
  total_replies: number;
  acted_within_24h: number;
  conversion_rate: number;
}

export interface InsightsVoiceReplies {
  done: number;
  rescheduled: number;
  excused: number;
  gentle: number;
}

export interface InsightsMostDodgedTask {
  title: string;
  snooze_count: number;
}

export interface InsightsSummary {
  total_tasks: number;
  open_tasks: number;
  done_tasks: number;
  dodged_tasks: number;
  total_snoozes: number;
  total_answered: number;
  action_rate_24h: number;
  bucket_conversions: InsightsBucketConversion[];
  recent_events: OutcomeRecord[];
  done_count?: number;
  first_try_count?: number;
  snooze_count?: number;
  voice_replies?: InsightsVoiceReplies;
  top_excuse?: string | null;
  most_dodged_task?: InsightsMostDodgedTask | null;
  gentle_active?: boolean;
}

export interface FeedbackCreate {
  request_id: string;
  speaker: BulbulProSpeaker | (string & {});
  language_code?: BulbulLanguageCode;
  script: string;
  tags_used?: string[];
  verdict: FeedbackVerdict;
  rating?: number | null;
  take_number?: number;
  latency_ms?: number | null;
  warnings?: string[];
  notes?: string;
  scenario?: string;
}

export interface FeedbackRecord extends FeedbackCreate {
  id: string;
  language_code: BulbulLanguageCode;
  tags_used: string[];
  take_number: number;
  warnings: string[];
  notes: string;
  scenario: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// API Error Payload Contract (backend/app/errors.py)
// ---------------------------------------------------------------------------

export interface ApiErrorDetail {
  code: string;
  message: string;
  request_id?: string;
  param?: string;
  retry_after?: string;
}

export interface ApiErrorPayload {
  error: ApiErrorDetail;
}

// ---------------------------------------------------------------------------
// Pure Client State Contracts (Expo-Ready UI/Store Models)
// ---------------------------------------------------------------------------

export type AudioPlaybackStatus = 'idle' | 'loading' | 'playing' | 'error';

export interface ActiveAudioClip {
  clipId: string;
  script: string;
  speaker: string;
  language_code: BulbulLanguageCode;
  tone_mode: ToneMode;
  request_id: string;
  warnings: string[];
  latency_ms: number;
  cached: boolean;
  take_number: number;
  streamed: boolean;
  audio_base64?: string;
  content_type?: string;
  pace?: number;
  pitch?: number;
  loudness?: number;
  scenario?: string;
  created_at: string;
}

export interface GreetingScenario {
  id: string;
  label: string;
  line1: string;
  bold: string;
  grey: string;
  tone: ToneMode;
  lateNight: boolean;
  tts: string;
}

export interface VoiceSettings {
  packId: VoicePackId;
  speaker: BulbulProSpeaker;
  pace: number;
  pitch: number;
  loudness: number;
  nativeScript: boolean;
  autoSwapGentleSpeaker: boolean;
  defaultRoastLevel: RoastLevelName;
  streamingPreferred: boolean;
  handsFreeReply: boolean;
}

export interface HabitRecord {
  id: string;
  title: string;
  count: number;
  target: number;
  unit?: string;
}

export type PhoneView = 'today' | 'insights' | 'settings' | 'all' | 'group';

export interface PendingAudioUnlock {
  taskId: string;
  clipId: string;
  text: string;
  toneMode: ToneMode;
  gentle: boolean;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** @deprecated Temporary scaffold type kept until Slice 2B replaces App.tsx. */
export interface ReminderPlaceholder {
  id: string;
  title: string;
  snoozeCount: number;
  toneMode: ToneMode;
}
