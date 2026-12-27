/**
 * Pure TypeScript Zustand store (zero DOM/browser/CSS imports).
 * Manages tasks, 6-state carousel cards, active voice pack/settings,
 * audio playback telemetry, Prism safety gate state, and live Insights.
 */

import { create } from 'zustand';

import { apiClient, type ApiClient } from './apiClient';
import { sortTasksByPriority } from './ordering';
import {
  BULBUL_PRO_SPEAKERS,
  DISTRESS_SAFETY_THRESHOLD,
  SUPPORT_LINE,
  type ActiveAudioClip,
  type AudioPlaybackStatus,
  type CarouselState,
  type FeedbackCreate,
  type FeedbackRecord,
  type HabitRecord,
  type HealthResponse,
  type InsightsSummary,
  type KeyValueStorage,
  type NumericRoastLevel,
  type OutcomeCreate,
  type PhoneView,
  type PrismEvaluateResponse,
  type TTSResponse,
  type TTSVoicesResponse,
  type TaskCreate,
  type TaskRecord,
  type TaskUpdate,
  type VoicePackId,
  type VoiceSettings,
} from './types';
import {
  DEFAULT_VOICE_SETTINGS,
  GREETING_SCENARIOS,
  buildDemoSeedTasks,
  getVoicePack,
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
  tasksError: string | null;
  habits: HabitRecord[];

  // 6-state carousel state
  carouselStates: Record<string, CarouselState>;
  carouselIndex: number;
  promotedTaskId: string | null;
  excuseDrafts: Record<string, string>;
  recentExcusesByTask: Record<string, string[]>;
  carouselScripts: Record<string, string>;

  // Active voice pack & Bulbul settings
  voiceSettings: VoiceSettings;
  lateNightMode: boolean;
  greetingScenarioIndex: number | null;
  greetingReplayNonce: number;

  // Tag sandbox shared script
  sandboxScript: string;
  sandboxSourceLabel: string | null;

  // Audio playback & Bulbul telemetry
  audioStatus: AudioPlaybackStatus;
  activeClipId: string | null;
  audioError: string | null;
  lastClip: ActiveAudioClip | null;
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

  // Carousel 6-state controls & Prism excuse routing
  setCarouselState: (taskId: string, state: CarouselState) => void;
  setCarouselIndex: (index: number) => void;
  setExcuseDraft: (taskId: string, draft: string) => void;
  setCarouselScript: (taskId: string, script: string) => void;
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
  setSandboxScript: (script: string, sourceLabel?: string | null) => void;
  resetDemoState: () => Promise<void>;

  // Audio playback state & telemetry
  setAudioState: (
    status: AudioPlaybackStatus,
    activeClipId?: string | null,
    error?: string | null,
  ) => void;
  recordAudioClip: (clip: ActiveAudioClip) => void;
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
    next[task.id] = task.gentle_mode
      ? 'gentle'
      : existing[task.id] ?? task.carousel_state ?? 'ask';
  }
  return next;
}

export const useRoastStore = create<RoastStore>((set, get) => ({
  // -- Initial state --------------------------------------------------------
  health: null,
  voiceCatalog: null,

  tasks: [],
  tasksLoading: false,
  tasksError: null,
  habits: DEFAULT_HABITS,

  carouselStates: {},
  carouselIndex: 0,
  promotedTaskId: null,
  excuseDrafts: {},
  recentExcusesByTask: {},
  carouselScripts: {},

  voiceSettings: { ...DEFAULT_VOICE_SETTINGS },
  lateNightMode: false,
  greetingScenarioIndex: null,
  greetingReplayNonce: 0,

  sandboxScript: DEFAULT_SANDBOX_SCRIPT,
  sandboxSourceLabel: null,

  audioStatus: 'idle',
  activeClipId: null,
  audioError: null,
  lastClip: null,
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
    set((state) => ({
      voiceSettings: { ...state.voiceSettings, ...clean },
    }));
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
        carouselStates: syncCarouselStates(tasks, state.carouselStates),
      }));
      return tasks;
    } catch (err) {
      set({ tasksLoading: false, tasksError: errorMessage(err) });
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
      const nextCarouselState: CarouselState = updated.gentle_mode
        ? 'gentle'
        : patch.carousel_state ?? updated.carousel_state;
      return {
        tasks,
        carouselStates: {
          ...state.carouselStates,
          [taskId]: nextCarouselState,
        },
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

  setExcuseDraft: (taskId, draft) => {
    set((state) => ({
      excuseDrafts: { ...state.excuseDrafts, [taskId]: draft },
    }));
  },

  setCarouselScript: (taskId, script) => {
    set((state) => ({
      carouselScripts: { ...state.carouselScripts, [taskId]: script },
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
          smallestStep = stepRes.smallest_step;
          get().setCarouselScript(taskId, stepRes.spoken_script);
        } catch {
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

  setSandboxScript: (script, sourceLabel = null) => {
    set({ sandboxScript: script, sandboxSourceLabel: sourceLabel });
  },

  resetDemoState: async () => {
    const existing = await boundClient.listTasks({ ordered: false });
    if (existing.length > 0) {
      await Promise.allSettled(existing.map((t) => boundClient.deleteTask(t.id)));
    }
    const seedPayloads = buildDemoSeedTasks(new Date());
    const created: TaskRecord[] = [];
    for (const payload of seedPayloads) {
      const task = await boundClient.createTask(payload);
      created.push(task);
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
      excuseDrafts: {},
      recentExcusesByTask: {},
      carouselScripts: {},
      lastPrism: null,
      lastPrismInput: null,
      prismError: null,
      greetingScenarioIndex: null,
      lateNightMode: false,
      greetingReplayNonce: state.greetingReplayNonce + 1,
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

  recordAudioClip: (clip) => {
    set({ lastClip: clip });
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
