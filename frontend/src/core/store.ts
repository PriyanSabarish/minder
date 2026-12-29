/**
 * Pure TypeScript Zustand store (zero DOM/browser/CSS imports).
 * Manages tasks, 6-state carousel cards, active voice pack/settings,
 * audio playback telemetry, Prism safety gate state, and live Insights.
 */

import { create } from 'zustand';

import { apiClient, type ApiClient } from './apiClient';
import {
  createInitialLivingCardContext,
  transitionLivingCard,
  type LivingCardContext,
  type LivingCardEvent,
} from './livingCardMachine';
import { parseIsoTimestamp, sortTasksByPriority } from './ordering';
import { stripBulbulTags } from './tagLinter';
import {
  BULBUL_PRO_SPEAKERS,
  DISTRESS_SAFETY_THRESHOLD,
  SUPPORT_LINE,
  type ActiveAudioClip,
  type AudioPlaybackStatus,
  type BriefingResponse,
  type CarouselScriptPair,
  type CarouselState,
  type FeedbackCreate,
  type FeedbackRecord,
  type HabitRecord,
  type HealthResponse,
  type InsightsSummary,
  type KeyValueStorage,
  type MomBannerPayload,
  type NumericRoastLevel,
  type OutcomeCreate,
  type PendingAudioUnlock,
  type PhoneView,
  type PrismEvaluateResponse,
  type TTSResponse,
  type TTSVoicesResponse,
  type TaskCreate,
  type TaskRecord,
  type TaskUpdate,
  type VoicePackId,
  type VoiceSettings,
  type WriterTelemetryMeta,
} from './types';
import {
  DEFAULT_VOICE_SETTINGS,
  GREETING_SCENARIOS,
  buildDemoSeedTasks,
  getVoicePack,
  migrateLegacyVoiceSettings,
} from './voicePacks';

export const DEFAULT_SANDBOX_SCRIPT =
  '<angry>Stats assignment... three snoozes! [SIGH]</angry> Just open question one.';

export const PREFERENCES_STORAGE_KEY = 'roast_reminder_preferences_v1';
export const HABITS_STORAGE_KEY = 'roast_reminder_habits_v1';

const DEFAULT_HABITS: HabitRecord[] = [
  { id: 'water', title: 'Water', count: 3, target: 8, unit: 'glasses' },
  { id: 'gym', title: 'Gym', count: 1, target: 3, unit: 'this week' },
];

let boundStorage: KeyValueStorage | null = null;
let boundClient: ApiClient = apiClient;

export function bindStoreDependencies(deps: {
  storage?: KeyValueStorage | null;
  client?: ApiClient;
}): void {
  if (deps.storage !== undefined) {
    boundStorage = deps.storage;
  }
  if (deps.client !== undefined) {
    boundClient = deps.client;
  }
}

function persistVoiceSettings(settings: VoiceSettings): void {
  if (!boundStorage) {
    return;
  }
  try {
    boundStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Non-fatal: storage quota or restricted environment.
  }
}

function persistHabits(habits: HabitRecord[]): void {
  if (!boundStorage) {
    return;
  }
  try {
    boundStorage.setItem(HABITS_STORAGE_KEY, JSON.stringify(habits));
  } catch {
    // Non-fatal: storage quota or restricted environment.
  }
}

function loadPersistedHabits(): HabitRecord[] | null {
  if (!boundStorage) {
    return null;
  }
  try {
    const raw = boundStorage.getItem(HABITS_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return null;
    }
    const countsById = new Map<string, number>();
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { id?: unknown }).id === 'string' &&
        typeof (item as { count?: unknown }).count === 'number'
      ) {
        countsById.set(
          (item as { id: string }).id,
          Math.max(0, Math.floor((item as { count: number }).count)),
        );
      }
    }
    if (countsById.size === 0) {
      return null;
    }
    return DEFAULT_HABITS.map((h) => ({
      ...h,
      count: Math.min(h.target, countsById.get(h.id) ?? h.count),
    }));
  } catch {
    return null;
  }
}

function sanitizePersistedSettings(raw: Partial<VoiceSettings>): Partial<VoiceSettings> {
  const next: Partial<VoiceSettings> = {};
  if (
    raw.packId === 'deadpan_en' ||
    raw.packId === 'hinglish_drama' ||
    raw.packId === 'tanglish_banter' ||
    raw.packId === 'gentle_only'
  ) {
    next.packId = raw.packId;
  }
  if (typeof raw.speaker === 'string' && BULBUL_PRO_SPEAKERS.has(raw.speaker)) {
    next.speaker = raw.speaker as VoiceSettings['speaker'];
  }
  if (typeof raw.pace === 'number' && Number.isFinite(raw.pace)) {
    next.pace = Math.max(0.5, Math.min(2.0, raw.pace));
  }
  if (typeof raw.pitch === 'number' && Number.isFinite(raw.pitch)) {
    next.pitch = Math.max(-0.5, Math.min(0.5, raw.pitch));
  }
  if (typeof raw.loudness === 'number' && Number.isFinite(raw.loudness)) {
    next.loudness = Math.max(0.1, Math.min(2.5, raw.loudness));
  }
  if (typeof raw.nativeScript === 'boolean') {
    next.nativeScript = raw.nativeScript;
  }
  if (typeof raw.autoSwapGentleSpeaker === 'boolean') {
    next.autoSwapGentleSpeaker = raw.autoSwapGentleSpeaker;
  }
  if (
    raw.defaultRoastLevel === 'gentle' ||
    raw.defaultRoastLevel === 'medium' ||
    raw.defaultRoastLevel === 'brutal'
  ) {
    next.defaultRoastLevel = raw.defaultRoastLevel;
  }
  if (typeof raw.streamingPreferred === 'boolean') {
    next.streamingPreferred = raw.streamingPreferred;
  }
  if (typeof raw.handsFreeReply === 'boolean') {
    next.handsFreeReply = raw.handsFreeReply;
  }
  return next;
}

/**
 * Defense-in-depth client mirror of the mandatory Prism 0.35 distress safety floor.
 * Ensures UI never shows roast accents (--t: 0) or enables roasting when distress >= 0.35.
 */
export function enforcePrismSafetyFloor(
  result: PrismEvaluateResponse,
): PrismEvaluateResponse {
  const distressScore = result.distress_floor.noul;
  const notOkayProb = result.excuse_bucket.probabilities.not_okay ?? 0;
  const mustOverride =
    result.safety_override_triggered ||
    distressScore >= DISTRESS_SAFETY_THRESHOLD ||
    notOkayProb >= DISTRESS_SAFETY_THRESHOLD;

  if (!mustOverride) {
    return result;
  }

  return {
    ...result,
    safety_override_triggered: true,
    safety_override_reason:
      result.safety_override_reason ??
      `Distress safety floor reached (noul=${distressScore.toFixed(2)}, not_okay=${notOkayProb.toFixed(2)}).`,
    gentle_mode: true,
    roast_level: 0,
    routed_state: 'gentle',
    support_line: result.support_line ?? SUPPORT_LINE,
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

export interface RoastStoreState {
  // Backend health & voice catalog
  health: HealthResponse | null;
  voiceCatalog: TTSVoicesResponse | null;

  // Tasks & habits
  tasks: TaskRecord[];
  tasksLoading: boolean;
  tasksLoaded: boolean;
  tasksError: string | null;
  habits: HabitRecord[];

  // 6-state carousel & unified Living Roast Card state
  carouselStates: Record<string, CarouselState>;
  carouselIndex: number;
  promotedTaskId: string | null;
  excuseDrafts: Record<string, string>;
  recentExcusesByTask: Record<string, string[]>;
  carouselScripts: Record<string, CarouselScriptPair>;
  livingCard: LivingCardContext;
  momBanner: MomBannerPayload | null;

  // Active voice pack & Bulbul settings
  voiceSettings: VoiceSettings;
  lateNightMode: boolean;
  greetingScenarioIndex: number | null;
  greetingReplayNonce: number;

  // Hybrid flatmate greeting deck & app-open briefing session state
  briefingCache: Record<string, BriefingResponse>;
  briefingAutoplayAttempted: boolean;
  briefingUnlockPending: boolean;

  // Tag sandbox shared script
  sandboxScript: string;
  sandboxSourceLabel: string | null;

  // Audio playback & Bulbul telemetry
  audioStatus: AudioPlaybackStatus;
  activeClipId: string | null;
  audioError: string | null;
  pendingAudioUnlock: PendingAudioUnlock | null;
  lastClip: ActiveAudioClip | null;
  lastWriterMeta: WriterTelemetryMeta | null;
  lastTakes: TTSResponse[];
  takeCounters: Record<string, number>;

  // Prism telemetry
  lastPrism: PrismEvaluateResponse | null;
  lastPrismInput: string | null;
  prismLoading: boolean;
  prismError: string | null;

  // Live Insights & Beta Feedback
  insights: InsightsSummary | null;
  insightsLoading: boolean;
  feedbackEntries: FeedbackRecord[];

  // Navigation & view state (pure values, no DOM)
  activeView: PhoneView;
  selectedGroup: string | null;
  sortByTime: boolean;
  addSheetOpen: boolean;
  toastMessage: string | null;
}

export interface RoastStoreActions {
  // Hydration & bootstrap
  hydratePreferences: (raw?: Partial<VoiceSettings> | null) => void;
  bootstrapApp: () => Promise<void>;
  loadHealth: () => Promise<HealthResponse | null>;
  loadVoiceCatalog: () => Promise<TTSVoicesResponse | null>;

  // Tasks CRUD & escalation
  loadTasks: () => Promise<TaskRecord[]>;
  createTask: (payload: TaskCreate) => Promise<TaskRecord>;
  updateTask: (taskId: string, patch: TaskUpdate) => Promise<TaskRecord>;
  deleteTask: (taskId: string) => Promise<void>;
  toggleTaskDone: (taskId: string) => Promise<TaskRecord | null>;
  snoozeTask: (taskId: string) => Promise<TaskRecord | null>;

  // Carousel 6-state controls, Living Card machine & Mom Banner
  setCarouselState: (taskId: string, state: CarouselState) => void;
  setCarouselIndex: (index: number) => void;
  promoteTaskToCarousel: (taskId: string) => void;
  clearPromotedTask: (taskId?: string | null) => void;
  spotlightNudgeTask: (taskId: string) => void;
  dispatchLivingCard: (event: LivingCardEvent) => LivingCardContext;
  commitDeferredDoneTask: () => void;
  syncTaskFromServer: (updated: TaskRecord) => void;
  showMomBanner: (payload: MomBannerPayload) => void;
  dismissMomBanner: () => void;
  setExcuseDraft: (taskId: string, draft: string) => void;
  setCarouselScript: (
    taskId: string,
    script: string | CarouselScriptPair,
  ) => void;
  evaluateTaskExcuse: (
    taskId: string,
    excuse: string,
  ) => Promise<PrismEvaluateResponse>;
  recordOutcome: (payload: OutcomeCreate) => Promise<void>;

  // Voice pack & Bulbul settings
  selectVoicePack: (packId: VoicePackId) => void;
  updateVoiceSettings: (patch: Partial<VoiceSettings>) => void;
  setLateNightMode: (enabled: boolean) => void;
  triggerGreetingScenario: (index: number | null) => void;
  setCachedBriefing: (cacheKey: string, briefing: BriefingResponse) => void;
  markBriefingAutoplayAttempted: () => void;
  setBriefingUnlockPending: (pending: boolean) => void;
  setSandboxScript: (script: string, sourceLabel?: string | null) => void;
  resetDemoState: () => Promise<void>;

  // Audio playback state & telemetry
  setAudioState: (
    status: AudioPlaybackStatus,
    activeClipId?: string | null,
    error?: string | null,
  ) => void;
  setPendingAudioUnlock: (unlock: PendingAudioUnlock | null) => void;
  clearPendingAudioUnlock: () => void;
  recordAudioClip: (clip: ActiveAudioClip) => void;
  recordWriterMeta: (meta: WriterTelemetryMeta) => void;
  setLastTakes: (takes: TTSResponse[]) => void;
  nextTakeNumber: (cacheKey: string, forceNewTake: boolean) => number;

  // Prism telemetry direct setter (for harness preset tests)
  setPrismTelemetry: (input: string, result: PrismEvaluateResponse) => void;

  // Insights & Beta Feedback
  loadInsights: () => Promise<InsightsSummary | null>;
  loadFeedback: () => Promise<FeedbackRecord[]>;
  submitFeedback: (payload: FeedbackCreate) => Promise<FeedbackRecord>;

  // Habits & view controls
  incrementHabit: (habitId: string) => void;
  setActiveView: (view: PhoneView, groupName?: string | null) => void;
  setSortByTime: (byTime: boolean) => void;
  setAddSheetOpen: (open: boolean) => void;
  setToast: (message: string | null) => void;
}

export type RoastStore = RoastStoreState & RoastStoreActions;

function syncCarouselStates(
  tasks: readonly TaskRecord[],
  existing: Record<string, CarouselState>,
): Record<string, CarouselState> {
  const next: Record<string, CarouselState> = {};
  for (const task of tasks) {
    if (task.carousel_state === 'muted') {
      next[task.id] = 'muted';
    } else if (task.gentle_mode) {
      next[task.id] = 'gentle';
    } else {
      next[task.id] = existing[task.id] ?? task.carousel_state ?? 'ask';
    }
  }
  return next;
}

export const useRoastStore = create<RoastStore>((set, get) => ({
  // -- Initial state --------------------------------------------------------
  health: null,
  voiceCatalog: null,

  tasks: [],
  tasksLoading: false,
  tasksLoaded: false,
  tasksError: null,
  habits: DEFAULT_HABITS,

  carouselStates: {},
  carouselIndex: 0,
  promotedTaskId: null,
  excuseDrafts: {},
  recentExcusesByTask: {},
  carouselScripts: {},
  livingCard: createInitialLivingCardContext(),
  momBanner: null,

  voiceSettings: { ...DEFAULT_VOICE_SETTINGS },
  lateNightMode: false,
  greetingScenarioIndex: null,
  greetingReplayNonce: 0,

  briefingCache: {},
  briefingAutoplayAttempted: false,
  briefingUnlockPending: false,

  sandboxScript: DEFAULT_SANDBOX_SCRIPT,
  sandboxSourceLabel: null,

  audioStatus: 'idle',
  activeClipId: null,
  audioError: null,
  pendingAudioUnlock: null,
  lastClip: null,
  lastWriterMeta: null,
  lastTakes: [],
  takeCounters: {},

  lastPrism: null,
  lastPrismInput: null,
  prismLoading: false,
  prismError: null,

  insights: null,
  insightsLoading: false,
  feedbackEntries: [],

  activeView: 'today',
  selectedGroup: null,
  sortByTime: false,
  addSheetOpen: false,
  toastMessage: null,

  // -- Hydration & bootstrap ------------------------------------------------

  hydratePreferences: (raw) => {
    let parsed: Partial<VoiceSettings> | null = raw ?? null;
    if (!parsed && boundStorage) {
      try {
        const stored = boundStorage.getItem(PREFERENCES_STORAGE_KEY);
        if (stored) {
          parsed = JSON.parse(stored) as Partial<VoiceSettings>;
        }
      } catch {
        parsed = null;
      }
    }
    const savedHabits = loadPersistedHabits();
    if (savedHabits) {
      set({ habits: savedHabits });
    }
    if (!parsed) {
      return;
    }
    const clean = sanitizePersistedSettings(parsed);
    const migrated = migrateLegacyVoiceSettings(clean);
    set((state) => {
      const nextSettings: VoiceSettings = { ...state.voiceSettings, ...migrated };
      if (migrated !== clean) {
        persistVoiceSettings(nextSettings);
      }
      return { voiceSettings: nextSettings };
    });
  },

  bootstrapApp: async () => {
    get().hydratePreferences();
    await Promise.allSettled([
      get().loadHealth(),
      get().loadTasks(),
      get().loadInsights(),
      get().loadVoiceCatalog(),
      get().loadFeedback(),
    ]);
  },

  loadHealth: async () => {
    try {
      const health = await boundClient.getHealth();
      set({ health });
      return health;
    } catch {
      return null;
    }
  },

  loadVoiceCatalog: async () => {
    try {
      const voiceCatalog = await boundClient.getVoices();
      set({ voiceCatalog });
      return voiceCatalog;
    } catch {
      return null;
    }
  },

  // -- Tasks CRUD & Snooze Escalation ---------------------------------------

  loadTasks: async () => {
    set({ tasksLoading: true, tasksError: null });
    try {
      const rawTasks = await boundClient.listTasks({ ordered: true });
      const tasks = sortTasksByPriority(rawTasks);
      set((state) => ({
        tasks,
        tasksLoading: false,
        tasksLoaded: true,
        carouselStates: syncCarouselStates(tasks, state.carouselStates),
      }));
      return tasks;
    } catch (err) {
      set({ tasksLoading: false, tasksLoaded: true, tasksError: errorMessage(err) });
      return get().tasks;
    }
  },

  createTask: async (payload) => {
    const created = await boundClient.createTask(payload);
    set((state) => {
      const tasks = sortTasksByPriority([...state.tasks, created]);
      return {
        tasks,
        carouselStates: {
          ...state.carouselStates,
          [created.id]: created.carousel_state,
        },
      };
    });
    void get().loadInsights();
    return created;
  },

  updateTask: async (taskId, patch) => {
    const updated = await boundClient.updateTask(taskId, patch);
    set((state) => {
      const tasks = sortTasksByPriority(
        state.tasks.map((t) => (t.id === taskId ? updated : t)),
      );
      const nextCarouselState: CarouselState =
        updated.carousel_state === 'muted'
          ? 'muted'
          : updated.gentle_mode
            ? 'gentle'
            : patch.carousel_state ?? updated.carousel_state;
      const dueMs = parseIsoTimestamp(updated.due_at);
      const shouldClearPromoted =
        state.promotedTaskId === taskId &&
        (updated.status !== 'open' ||
          updated.carousel_state === 'muted' ||
          (dueMs !== null && dueMs > Date.now()));
      return {
        tasks,
        carouselStates: {
          ...state.carouselStates,
          [taskId]: nextCarouselState,
        },
        ...(shouldClearPromoted ? { promotedTaskId: null } : {}),
      };
    });
    return updated;
  },

  deleteTask: async (taskId) => {
    await boundClient.deleteTask(taskId);
    set((state) => {
      const tasks = state.tasks.filter((t) => t.id !== taskId);
      const nextCarouselStates = { ...state.carouselStates };
      delete nextCarouselStates[taskId];
      return { tasks, carouselStates: nextCarouselStates };
    });
    void get().loadInsights();
  },

  toggleTaskDone: async (taskId) => {
    const existing = get().tasks.find((t) => t.id === taskId);
    if (!existing) {
      return null;
    }
    const nextStatus = existing.status === 'done' ? 'open' : 'done';
    const updated = await get().updateTask(taskId, { status: nextStatus });
    if (nextStatus === 'done') {
      await get().recordOutcome({
        task_id: taskId,
        event_type: 'done',
        action_taken: 'marked_done',
        gentle_mode: updated.gentle_mode,
      });
    } else {
      void get().loadInsights();
    }
    return updated;
  },

  snoozeTask: async (taskId) => {
    const existing = get().tasks.find((t) => t.id === taskId);
    if (!existing) {
      return null;
    }
    const nextCount = Math.min(99, existing.snooze_count + 1);
    const roastLevel: NumericRoastLevel = existing.gentle_mode
      ? 0
      : nextCount >= 3
        ? 3
        : nextCount === 2
          ? 2
          : 1;
    const updated = await get().updateTask(taskId, {
      snooze_count: nextCount,
      carousel_state: existing.gentle_mode ? 'gentle' : 'ask',
    });
    if (nextCount >= 3) {
      set({ promotedTaskId: taskId, carouselIndex: 0 });
    }
    await get().recordOutcome({
      task_id: taskId,
      event_type: 'snooze',
      action_taken: `snooze_${nextCount}`,
      gentle_mode: updated.gentle_mode,
      roast_level: roastLevel,
    });
    return updated;
  },

  // -- 6-State Carousel & Prism Excuse Evaluation ---------------------------

  setCarouselState: (taskId, nextState) => {
    set((state) => ({
      carouselStates: { ...state.carouselStates, [taskId]: nextState },
    }));
  },

  setCarouselIndex: (index) => {
    set({ carouselIndex: Math.max(0, index) });
  },

  promoteTaskToCarousel: (taskId) => {
    set((state) => {
      const target = state.tasks.find((t) => t.id === taskId);
      if (!target || target.status !== 'open' || target.carousel_state === 'muted') {
        return {};
      }
      return {
        promotedTaskId: taskId,
        carouselIndex: 0,
        carouselStates: {
          ...state.carouselStates,
          [taskId]: target.gentle_mode
            ? ('gentle' as const)
            : state.carouselStates[taskId] ?? target.carousel_state ?? 'ask',
        },
      };
    });
  },

  clearPromotedTask: (taskId = null) => {
    set((state) => {
      if (taskId === null || state.promotedTaskId === taskId) {
        return { promotedTaskId: null };
      }
      return {};
    });
  },

  spotlightNudgeTask: (taskId) => {
    set((state) => {
      const target = state.tasks.find((t) => t.id === taskId);
      const nextCarouselStates = target
        ? {
            ...state.carouselStates,
            [taskId]:
              target.carousel_state === 'muted'
                ? ('muted' as const)
                : target.gentle_mode
                  ? ('gentle' as const)
                  : state.carouselStates[taskId] ?? target.carousel_state ?? 'ask',
          }
        : state.carouselStates;
      return {
        promotedTaskId: taskId,
        carouselIndex: 0,
        activeView: 'today',
        selectedGroup: null,
        carouselStates: nextCarouselStates,
      };
    });
  },

  dispatchLivingCard: (event) => {
    const prev = get().livingCard;
    const next = transitionLivingCard(prev, event);
    const deferred = prev.deferredDoneTask;
    const settledToIdle = prev.state !== 'IDLE' && next.state === 'IDLE';

    set((state) => {
      let nextTasks = state.tasks;
      if (settledToIdle && deferred) {
        nextTasks = sortTasksByPriority(
          state.tasks.map((t) => (t.id === deferred.id ? deferred : t)),
        );
      }
      const nextCarouselStates =
        next.state === 'GENTLE' && next.activeTaskId
          ? { ...state.carouselStates, [next.activeTaskId]: 'gentle' as const }
          : state.carouselStates;

      const clearPromotedOnSettle =
        settledToIdle &&
        prev.activeTaskId !== null &&
        state.promotedTaskId === prev.activeTaskId;

      return {
        livingCard: next,
        tasks: nextTasks,
        carouselStates: nextCarouselStates,
        ...(clearPromotedOnSettle ? { promotedTaskId: null } : {}),
        ...(next.state === 'IDLE' ? { pendingAudioUnlock: null } : {}),
      };
    });

    if (settledToIdle && deferred) {
      void get().loadInsights();
    }

    return next;
  },

  commitDeferredDoneTask: () => {
    const deferred = get().livingCard.deferredDoneTask;
    if (!deferred) {
      return;
    }
    set((state) => ({
      tasks: sortTasksByPriority(
        state.tasks.map((t) => (t.id === deferred.id ? deferred : t)),
      ),
      livingCard: { ...state.livingCard, deferredDoneTask: null },
    }));
    void get().loadInsights();
  },

  syncTaskFromServer: (updated) => {
    set((state) => {
      const dueMs = parseIsoTimestamp(updated.due_at);
      const shouldClearPromoted =
        state.promotedTaskId === updated.id &&
        (updated.status !== 'open' ||
          updated.carousel_state === 'muted' ||
          (dueMs !== null && dueMs > Date.now()));
      return {
        tasks: sortTasksByPriority(
          state.tasks.map((t) => (t.id === updated.id ? updated : t)),
        ),
        carouselStates: {
          ...state.carouselStates,
          [updated.id]:
            updated.carousel_state === 'muted'
              ? ('muted' as const)
              : updated.gentle_mode
                ? ('gentle' as const)
                : updated.carousel_state ?? state.carouselStates[updated.id] ?? 'ask',
        },
        ...(shouldClearPromoted ? { promotedTaskId: null } : {}),
      };
    });
  },

  showMomBanner: (payload) => {
    set({ momBanner: payload });
  },

  dismissMomBanner: () => {
    set({ momBanner: null });
  },

  setExcuseDraft: (taskId, draft) => {
    set((state) => ({
      excuseDrafts: { ...state.excuseDrafts, [taskId]: draft },
    }));
  },

  setCarouselScript: (taskId, script) => {
    const pair: CarouselScriptPair =
      typeof script === 'string'
        ? { tts: script, ui: stripBulbulTags(script) }
        : {
            tts: script.tts,
            ui: script.ui || stripBulbulTags(script.tts),
          };
    set((state) => ({
      carouselScripts: { ...state.carouselScripts, [taskId]: pair },
    }));
  },

  evaluateTaskExcuse: async (taskId, excuse) => {
    const task = get().tasks.find((t) => t.id === taskId);
    const trimmedExcuse = excuse.trim();
    const recentExcuses = get().recentExcusesByTask[taskId] ?? [];

    set({ prismLoading: true, prismError: null, lastPrismInput: trimmedExcuse });
    try {
      const rawResult = await boundClient.evaluatePrism({
        task: task?.title ?? taskId,
        snooze_count: task?.snooze_count ?? 0,
        excuse: trimmedExcuse,
        recent_excuses: recentExcuses,
        task_id: taskId,
      });

      const result = enforcePrismSafetyFloor(rawResult);
      const nextHistory = [trimmedExcuse, ...recentExcuses].slice(0, 10);

      set((state) => ({
        prismLoading: false,
        lastPrism: result,
        carouselStates: {
          ...state.carouselStates,
          [taskId]: result.routed_state,
        },
        excuseDrafts: {
          ...state.excuseDrafts,
          [taskId]: '',
        },
        recentExcusesByTask: {
          ...state.recentExcusesByTask,
          [taskId]: nextHistory,
        },
      }));

      // Persist updated carousel_state & gentle_mode on the task if it exists in SQLite
      let smallestStep: string | undefined;
      if (result.routed_state === 'much' && task && !result.gentle_mode) {
        try {
          const settings = get().voiceSettings;
          const pack = getVoicePack(settings.packId);
          const stepRes = await boundClient.generateStep({
            task: task.title,
            excuse: trimmedExcuse,
            voice_pack: settings.packId,
            language_code: pack.languageCode,
            native_script: settings.nativeScript,
          });
          get().recordWriterMeta({
            op: 'step',
            source: stepRes.source ?? 'sarvam',
            model: stepRes.model,
            fallback_reason: stepRes.fallback_reason ?? null,
            latency_ms: stepRes.latency_ms,
            created_at: new Date().toISOString(),
          });
          smallestStep = stepRes.smallest_step;
          get().setCarouselScript(taskId, {
            tts: stepRes.spoken_script,
            ui: stepRes.smallest_step,
          });
        } catch {
          get().recordWriterMeta({
            op: 'step',
            source: 'fallback',
            model: 'local-fallback',
            fallback_reason: 'client_http_error',
            created_at: new Date().toISOString(),
          });
          // Non-fatal: keep fallback smallest step if 105B is temporarily unavailable
        }
      }

      if (task) {
        await get().updateTask(taskId, {
          gentle_mode: result.gentle_mode,
          carousel_state: result.routed_state,
          ...(smallestStep ? { smallest_step: smallestStep } : {}),
        });
      }

      await get().recordOutcome({
        task_id: taskId,
        event_type: 'excuse_reply',
        excuse_text: trimmedExcuse,
        excuse_bucket: result.gentle_mode ? 'not_okay' : result.excuse_bucket.choice,
        action_taken: `routed_${result.routed_state}`,
        distress_score: result.distress_floor.noul,
        gentle_mode: result.gentle_mode,
        roast_level: result.roast_level,
      });

      if (result.gentle_mode) {
        await get().recordOutcome({
          task_id: taskId,
          event_type: 'gentle_pivot',
          excuse_text: trimmedExcuse,
          excuse_bucket: 'not_okay',
          action_taken: 'forced_gentle_mode',
          distress_score: result.distress_floor.noul,
          gentle_mode: true,
          roast_level: 0,
        });
      }

      return result;
    } catch (err) {
      set({ prismLoading: false, prismError: errorMessage(err) });
      throw err;
    }
  },

  recordOutcome: async (payload) => {
    try {
      await boundClient.logOutcome(payload);
      await get().loadInsights();
    } catch {
      // Insights refresh failure should not block primary user interaction
    }
  },

  // -- Voice Pack & Bulbul Settings -----------------------------------------

  selectVoicePack: (packId) => {
    const pack = getVoicePack(packId);
    set((state) => {
      const next: VoiceSettings = {
        ...state.voiceSettings,
        packId,
        speaker: pack.primarySpeaker,
        pace: pack.defaultPace,
        loudness: pack.defaultLoudness,
      };
      persistVoiceSettings(next);
      return { voiceSettings: next };
    });
  },

  updateVoiceSettings: (patch) => {
    const clean = sanitizePersistedSettings(patch);
    set((state) => {
      const next: VoiceSettings = { ...state.voiceSettings, ...clean };
      persistVoiceSettings(next);
      return { voiceSettings: next };
    });
  },

  setLateNightMode: (enabled) => {
    set({ lateNightMode: enabled });
  },

  triggerGreetingScenario: (index) => {
    if (index === null) {
      set((state) => ({
        greetingScenarioIndex: null,
        lateNightMode: false,
        greetingReplayNonce: state.greetingReplayNonce + 1,
      }));
      return;
    }
    const clamped = Math.max(0, Math.min(GREETING_SCENARIOS.length - 1, index));
    const scenario = GREETING_SCENARIOS[clamped];
    set((state) => ({
      greetingScenarioIndex: clamped,
      lateNightMode: scenario.lateNight,
      greetingReplayNonce: state.greetingReplayNonce + 1,
    }));
  },

  setCachedBriefing: (cacheKey, briefing) => {
    set((state) => ({
      briefingCache: {
        ...state.briefingCache,
        [cacheKey]: briefing,
      },
    }));
  },

  markBriefingAutoplayAttempted: () => {
    set({ briefingAutoplayAttempted: true });
  },

  setBriefingUnlockPending: (pending) => {
    set({ briefingUnlockPending: pending });
  },

  setSandboxScript: (script, sourceLabel = null) => {
    set({ sandboxScript: script, sandboxSourceLabel: sourceLabel });
  },

  resetDemoState: async () => {
    let created: TaskRecord[];
    try {
      created = await boundClient.resetDemoTasks();
    } catch {
      const existing = await boundClient.listTasks({ ordered: false });
      if (existing.length > 0) {
        await Promise.allSettled(existing.map((t) => boundClient.deleteTask(t.id)));
      }
      const seedPayloads = buildDemoSeedTasks(new Date());
      created = [];
      for (const payload of seedPayloads) {
        const task = await boundClient.createTask(payload);
        created.push(task);
      }
    }
    const sorted = sortTasksByPriority(created);
    const resetHabits = DEFAULT_HABITS.map((h) => ({ ...h }));
    persistHabits(resetHabits);

    set((state) => ({
      tasks: sorted,
      habits: resetHabits,
      carouselStates: syncCarouselStates(sorted, {}),
      carouselIndex: 0,
      promotedTaskId: null,
      pendingAudioUnlock: null,
      livingCard: createInitialLivingCardContext(),
      momBanner: null,
      excuseDrafts: {},
      recentExcusesByTask: {},
      carouselScripts: {},
      lastPrism: null,
      lastPrismInput: null,
      prismError: null,
      lastWriterMeta: null,
      greetingScenarioIndex: null,
      lateNightMode: false,
      greetingReplayNonce: state.greetingReplayNonce + 1,
      briefingCache: {},
      briefingUnlockPending: false,
      activeView: 'today',
      selectedGroup: null,
      sandboxScript: DEFAULT_SANDBOX_SCRIPT,
      sandboxSourceLabel: null,
    }));
    await get().loadInsights();
  },

  // -- Audio Playback & Telemetry -------------------------------------------

  setAudioState: (status, activeClipId = null, error = null) => {
    set({
      audioStatus: status,
      activeClipId: status === 'idle' ? null : activeClipId,
      audioError: error,
    });
  },

  setPendingAudioUnlock: (unlock) => {
    set({ pendingAudioUnlock: unlock });
  },

  clearPendingAudioUnlock: () => {
    set({ pendingAudioUnlock: null });
  },

  recordAudioClip: (clip) => {
    set({ lastClip: clip });
  },

  recordWriterMeta: (meta) => {
    set({ lastWriterMeta: meta });
  },

  setLastTakes: (takes) => {
    set({ lastTakes: takes });
  },

  nextTakeNumber: (cacheKey, forceNewTake) => {
    const current = get().takeCounters[cacheKey] ?? 0;
    const next = forceNewTake ? current + 1 : Math.max(1, current);
    set((state) => ({
      takeCounters: { ...state.takeCounters, [cacheKey]: next },
    }));
    return next;
  },

  setPrismTelemetry: (input, result) => {
    set({
      lastPrismInput: input,
      lastPrism: enforcePrismSafetyFloor(result),
      prismError: null,
    });
  },

  // -- Live Insights & Beta Feedback ----------------------------------------

  loadInsights: async () => {
    set({ insightsLoading: true });
    try {
      const insights = await boundClient.getInsights();
      set({ insights, insightsLoading: false });
      return insights;
    } catch {
      set({ insightsLoading: false });
      return get().insights;
    }
  },

  loadFeedback: async () => {
    try {
      const feedbackEntries = await boundClient.listFeedback();
      set({ feedbackEntries });
      return feedbackEntries;
    } catch {
      return get().feedbackEntries;
    }
  },

  submitFeedback: async (payload) => {
    const created = await boundClient.createFeedback(payload);
    set((state) => ({
      feedbackEntries: [created, ...state.feedbackEntries],
    }));
    return created;
  },

  // -- Habits & View Controls -----------------------------------------------

  incrementHabit: (habitId) => {
    set((state) => {
      const nextHabits = state.habits.map((h) =>
        h.id === habitId && h.count < h.target ? { ...h, count: h.count + 1 } : h,
      );
      persistHabits(nextHabits);
      return { habits: nextHabits };
    });
  },

  setActiveView: (view, groupName = null) => {
    set({ activeView: view, selectedGroup: groupName });
  },

  setSortByTime: (byTime) => {
    set({ sortByTime: byTime });
  },

  setAddSheetOpen: (open) => {
    set({ addSheetOpen: open });
  },

  setToast: (message) => {
    set({ toastMessage: message });
  },
}));
