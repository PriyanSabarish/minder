/**
 * Pure TypeScript API client (zero DOM/browser/CSS imports).
 * Covers all Phase 1 FastAPI routes with structured error handling (Retry-After)
 * and streaming /api/tts/stream support (x-tts-warnings header parsing).
 */

import type {
  ApiErrorPayload,
  BriefingRequest,
  BriefingResponse,
  DeleteTaskResponse,
  FeedbackCreate,
  FeedbackRecord,
  HealthResponse,
  InsightsSummary,
  LintScriptRequest,
  NudgeReplyRequest,
  NudgeReplyResponse,
  OutcomeCreate,
  OutcomeRecord,
  ParseReminderRequest,
  ParseReminderResponse,
  PrismEvaluateRequest,
  PrismEvaluateResponse,
  RoastRequest,
  RoastResponse,
  STTRequestOptions,
  STTResponse,
  ScriptCompareRequest,
  ScriptCompareResponse,
  StepRequest,
  StepResponse,
  TTSRequest,
  TTSResponse,
  TTSStreamRequest,
  TTSStreamResult,
  TTSTakesRequest,
  TTSTakesResponse,
  TTSVoicesResponse,
  TagLintResult,
  TaskCreate,
  TaskRecord,
  TaskStatus,
  TaskUpdate,
} from './types';

export type AudioUploadInput =
  | Blob
  | {
      uri: string;
      name: string;
      type: string;
    };

export interface ApiErrorOptions {
  status: number;
  code: string;
  message: string;
  requestId?: string;
  param?: string;
  retryAfter?: string;
  retryAfterSeconds?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly param?: string;
  readonly retryAfter?: string;
  readonly retryAfterSeconds?: number;

  constructor(options: ApiErrorOptions) {
    super(options.message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.param = options.param;
    this.retryAfter = options.retryAfter;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isRetryable(): boolean {
    return this.status === 429 || this.status === 503 || this.status === 504;
  }
}

export const DEFAULT_TIMEOUTS_MS = {
  standard: 30_000,
  stt: 45_000,
  mayura: 45_000,
  prism: 60_000,
  bulbul: 90_000,
} as const;

export function parseRetryAfterSeconds(header: string | null | undefined): number | undefined {
  if (!header) {
    return undefined;
  }
  const trimmed = header.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    return Number.isFinite(secs) && secs >= 0 ? secs : undefined;
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const deltaSecs = Math.ceil((parsedDate - Date.now()) / 1000);
    return deltaSecs > 0 ? deltaSecs : 0;
  }
  return undefined;
}

export function parseTtsWarningsHeader(rawHeader: string | null): string[] {
  if (!rawHeader || !rawHeader.trim()) {
    return [];
  }
  const trimmed = rawHeader.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item)).filter(Boolean);
    }
    if (typeof parsed === 'string' && parsed.trim()) {
      return [parsed.trim()];
    }
  } catch {
    // Non-JSON header value — return verbatim as a single warning.
  }
  return [trimmed];
}

export function resolveApiBaseUrl(override?: string): string {
  const envBase =
    override ??
    (typeof import.meta !== 'undefined'
      ? (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE_URL
      : undefined);

  const raw = (envBase ?? '/api').trim();
  if (!raw) {
    return '/api';
  }
  return raw.replace(/\/+$/, '');
}

function defaultCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return 'invalid_request_error';
    case 402:
      return 'insufficient_quota_error';
    case 403:
      return 'invalid_api_key_error';
    case 404:
      return 'not_found_error';
    case 422:
      return 'validation_error';
    case 429:
      return 'rate_limit_exceeded_error';
    case 500:
      return 'internal_server_error';
    case 502:
      return 'model_call_failed';
    case 503:
      return 'model_overloaded';
    case 504:
      return 'upstream_timeout';
    default:
      return 'api_error';
  }
}

async function buildApiError(response: Response): Promise<ApiError> {
  const retryHeader = response.headers.get('retry-after') ?? undefined;
  let bodyText = '';
  try {
    bodyText = await response.text();
  } catch {
    bodyText = '';
  }

  let parsed: unknown = null;
  if (bodyText.trim()) {
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object') {
    const maybeErr = (parsed as Partial<ApiErrorPayload>).error;
    if (maybeErr && typeof maybeErr === 'object') {
      const retryAfter = maybeErr.retry_after ?? retryHeader;
      return new ApiError({
        status: response.status,
        code: maybeErr.code || defaultCodeForStatus(response.status),
        message: maybeErr.message || `Request failed with HTTP ${response.status}.`,
        requestId: maybeErr.request_id,
        param: maybeErr.param,
        retryAfter,
        retryAfterSeconds: parseRetryAfterSeconds(retryAfter),
      });
    }

    const detail = (parsed as { detail?: unknown }).detail;
    if (typeof detail === 'string' && detail.trim()) {
      return new ApiError({
        status: response.status,
        code: defaultCodeForStatus(response.status),
        message: detail.trim(),
        retryAfter: retryHeader,
        retryAfterSeconds: parseRetryAfterSeconds(retryHeader),
      });
    }
    if (Array.isArray(detail) && detail.length > 0) {
      const first = detail[0] as { msg?: string; loc?: Array<string | number> };
      const loc = Array.isArray(first?.loc) ? first.loc.join('.') : undefined;
      const msg =
        typeof first?.msg === 'string'
          ? loc
            ? `${loc}: ${first.msg}`
            : first.msg
          : `Validation failed with HTTP ${response.status}.`;
      return new ApiError({
        status: response.status,
        code: defaultCodeForStatus(response.status),
        message: msg,
        param: loc,
        retryAfter: retryHeader,
        retryAfterSeconds: parseRetryAfterSeconds(retryHeader),
      });
    }
  }

  return new ApiError({
    status: response.status,
    code: defaultCodeForStatus(response.status),
    message: bodyText.trim() || `Request failed with HTTP ${response.status}.`,
    retryAfter: retryHeader,
    retryAfterSeconds: parseRetryAfterSeconds(retryHeader),
  });
}

function createTimedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export interface ApiClientConfig {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config?: ApiClientConfig) {
    this.baseUrl = resolveApiBaseUrl(config?.baseUrl);
    this.fetchImpl = config?.fetchImpl ?? ((...args) => fetch(...args));
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  private url(path: string): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl}${normalizedPath}`;
  }

  private async requestRaw(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const { signal, cleanup, didTimeout } = createTimedSignal(timeoutMs, externalSignal);
    try {
      const response = await this.fetchImpl(this.url(path), {
        ...init,
        signal,
      });
      if (!response.ok) {
        throw await buildApiError(response);
      }
      return response;
    } catch (err) {
      if (err instanceof ApiError) {
        throw err;
      }
      if (didTimeout()) {
        throw new ApiError({
          status: 504,
          code: 'upstream_timeout',
          message: `Request to ${path} timed out after ${Math.round(timeoutMs / 1000)}s.`,
        });
      }
      if (externalSignal?.aborted) {
        throw new ApiError({
          status: 0,
          code: 'aborted',
          message: 'Request was cancelled.',
        });
      }
      throw new ApiError({
        status: 0,
        code: 'network_error',
        message: err instanceof Error ? err.message : 'Network request failed.',
      });
    } finally {
      cleanup();
    }
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs: number = DEFAULT_TIMEOUTS_MS.standard,
    signal?: AbortSignal,
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await this.requestRaw(path, { ...init, headers }, timeoutMs, signal);
    return (await response.json()) as T;
  }

  // -- Health ---------------------------------------------------------------

  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return this.requestJson<HealthResponse>(
      '/health',
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  // -- Bulbul v4 Pro TTS ----------------------------------------------------

  synthesizeTTS(payload: TTSRequest, signal?: AbortSignal): Promise<TTSResponse> {
    return this.requestJson<TTSResponse>(
      '/tts',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.bulbul,
      signal,
    );
  }

  async streamTTS(payload: TTSStreamRequest, signal?: AbortSignal): Promise<TTSStreamResult> {
    const startedAt = Date.now();
    const response = await this.requestRaw(
      '/tts/stream',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      DEFAULT_TIMEOUTS_MS.bulbul,
      signal,
    );
    const rawWarningsHeader = response.headers.get('x-tts-warnings');
    const contentType = response.headers.get('content-type') || 'audio/mpeg';
    return {
      response,
      stream: response.body,
      contentType,
      warnings: parseTtsWarningsHeader(rawWarningsHeader),
      rawWarningsHeader,
      latencyMs: Date.now() - startedAt,
    };
  }

  synthesizeTakes(payload: TTSTakesRequest, signal?: AbortSignal): Promise<TTSTakesResponse> {
    return this.requestJson<TTSTakesResponse>(
      '/tts/takes',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.bulbul,
      signal,
    );
  }

  lintScript(text: string, signal?: AbortSignal): Promise<TagLintResult> {
    const payload: LintScriptRequest = { text };
    return this.requestJson<TagLintResult>(
      '/tts/lint',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  getVoices(signal?: AbortSignal): Promise<TTSVoicesResponse> {
    return this.requestJson<TTSVoicesResponse>(
      '/tts/voices',
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  // -- Sarvam Prism ---------------------------------------------------------

  evaluatePrism(
    payload: PrismEvaluateRequest,
    signal?: AbortSignal,
  ): Promise<PrismEvaluateResponse> {
    return this.requestJson<PrismEvaluateResponse>(
      '/prism/evaluate',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.prism,
      signal,
    );
  }

  // -- Sarvam 105B Conversational -------------------------------------------

  generateRoast(payload: RoastRequest, signal?: AbortSignal): Promise<RoastResponse> {
    return this.requestJson<RoastResponse>(
      '/roast',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  generateBriefing(
    payload: BriefingRequest,
    signal?: AbortSignal,
  ): Promise<BriefingResponse> {
    return this.requestJson<BriefingResponse>(
      '/briefing',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  generateStep(payload: StepRequest, signal?: AbortSignal): Promise<StepResponse> {
    return this.requestJson<StepResponse>(
      '/step',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  parseReminder(
    payload: ParseReminderRequest,
    signal?: AbortSignal,
  ): Promise<ParseReminderResponse> {
    return this.requestJson<ParseReminderResponse>(
      '/parse',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  sendNudgeReply(
    payload: NudgeReplyRequest,
    signal?: AbortSignal,
  ): Promise<NudgeReplyResponse> {
    return this.requestJson<NudgeReplyResponse>(
      '/nudge-reply',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.prism,
      signal,
    );
  }

  // -- Saaras v4 STT & Mayura v1 3-Script -----------------------------------

  transcribeAudio(
    audio: AudioUploadInput,
    options: STTRequestOptions = {},
    signal?: AbortSignal,
  ): Promise<STTResponse> {
    const form = new FormData();
    const filename =
      options.filename ??
      ('name' in audio && typeof audio.name === 'string' ? audio.name : 'recording.webm');

    if (audio instanceof Blob) {
      form.append('file', audio, filename);
    } else {
      // React Native / Expo FormData accepts { uri, name, type }
      form.append('file', audio as unknown as Blob, filename);
    }

    form.append('mode', options.mode ?? 'codemix');
    if (options.language_code) {
      form.append('language_code', options.language_code);
    }
    if (options.keyterms && options.keyterms.length > 0) {
      form.append('keyterms', JSON.stringify(options.keyterms));
    }
    form.append(
      'include_task_keyterms',
      String(options.include_task_keyterms ?? true),
    );

    return this.requestJson<STTResponse>(
      '/stt',
      { method: 'POST', body: form },
      DEFAULT_TIMEOUTS_MS.stt,
      signal,
    );
  }

  compareScripts(
    payload: ScriptCompareRequest,
    signal?: AbortSignal,
  ): Promise<ScriptCompareResponse> {
    return this.requestJson<ScriptCompareResponse>(
      '/script/compare',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.mayura,
      signal,
    );
  }

  // -- SQLite Tasks, Outcomes, Insights & Beta Feedback ---------------------

  listTasks(
    params?: { status?: TaskStatus; ordered?: boolean },
    signal?: AbortSignal,
  ): Promise<TaskRecord[]> {
    const search = new URLSearchParams();
    if (params?.status) {
      search.set('status', params.status);
    }
    if (params?.ordered !== undefined) {
      search.set('ordered', String(params.ordered));
    }
    const qs = search.toString();
    return this.requestJson<TaskRecord[]>(
      qs ? `/tasks?${qs}` : '/tasks',
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  createTask(payload: TaskCreate, signal?: AbortSignal): Promise<TaskRecord> {
    return this.requestJson<TaskRecord>(
      '/tasks',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  resetDemoTasks(signal?: AbortSignal): Promise<TaskRecord[]> {
    return this.requestJson<TaskRecord[]>(
      '/tasks/reset',
      { method: 'POST' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  getTask(taskId: string, signal?: AbortSignal): Promise<TaskRecord> {
    return this.requestJson<TaskRecord>(
      `/tasks/${encodeURIComponent(taskId)}`,
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  updateTask(taskId: string, patch: TaskUpdate, signal?: AbortSignal): Promise<TaskRecord> {
    return this.requestJson<TaskRecord>(
      `/tasks/${encodeURIComponent(taskId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  deleteTask(taskId: string, signal?: AbortSignal): Promise<DeleteTaskResponse> {
    return this.requestJson<DeleteTaskResponse>(
      `/tasks/${encodeURIComponent(taskId)}`,
      { method: 'DELETE' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  logOutcome(payload: OutcomeCreate, signal?: AbortSignal): Promise<OutcomeRecord> {
    return this.requestJson<OutcomeRecord>(
      '/outcomes',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  listOutcomes(limit = 50, signal?: AbortSignal): Promise<OutcomeRecord[]> {
    const clamped = Math.max(1, Math.min(500, Math.round(limit)));
    return this.requestJson<OutcomeRecord[]>(
      `/outcomes?limit=${clamped}`,
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  getInsights(signal?: AbortSignal): Promise<InsightsSummary> {
    return this.requestJson<InsightsSummary>(
      '/insights',
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  createFeedback(payload: FeedbackCreate, signal?: AbortSignal): Promise<FeedbackRecord> {
    return this.requestJson<FeedbackRecord>(
      '/feedback',
      { method: 'POST', body: JSON.stringify(payload) },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  listFeedback(signal?: AbortSignal): Promise<FeedbackRecord[]> {
    return this.requestJson<FeedbackRecord[]>(
      '/feedback',
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
  }

  async exportFeedbackMarkdown(signal?: AbortSignal): Promise<string> {
    const response = await this.requestRaw(
      '/feedback/export',
      { method: 'GET' },
      DEFAULT_TIMEOUTS_MS.standard,
      signal,
    );
    return response.text();
  }
}

export const apiClient = new ApiClient();
