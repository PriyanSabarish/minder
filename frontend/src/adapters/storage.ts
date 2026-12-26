/**
 * Safe browser localStorage adapter for persisted UI & voice preferences.
 * Degrades gracefully to an in-memory Map in private browsing or restricted contexts.
 */

import {
  PREFERENCES_STORAGE_KEY,
  bindStoreDependencies,
} from '../core/store';
import type { KeyValueStorage, VoiceSettings } from '../core/types';

class SafeBrowserStorage implements KeyValueStorage {
  private readonly fallback = new Map<string, string>();

  private getNativeStorage(): Storage | null {
    if (typeof window === 'undefined') {
      return null;
    }
    try {
      const storage = window.localStorage;
      const probeKey = '__roast_reminder_probe__';
      storage.setItem(probeKey, '1');
      storage.removeItem(probeKey);
      return storage;
    } catch {
      return null;
    }
  }

  getItem(key: string): string | null {
    const storage = this.getNativeStorage();
    if (storage) {
      try {
        return storage.getItem(key);
      } catch {
        // Fall through to in-memory fallback.
      }
    }
    return this.fallback.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.fallback.set(key, value);
    const storage = this.getNativeStorage();
    if (storage) {
      try {
        storage.setItem(key, value);
      } catch {
        // Ignore quota / security errors; fallback still retains value for session.
      }
    }
  }

  removeItem(key: string): void {
    this.fallback.delete(key);
    const storage = this.getNativeStorage();
    if (storage) {
      try {
        storage.removeItem(key);
      } catch {
        // Ignore security errors.
      }
    }
  }

  getJson<T>(key: string): T | null {
    const raw = this.getItem(key);
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  setJson<T>(key: string, value: T): void {
    try {
      this.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore serialization errors.
    }
  }
}

export const browserStorage = new SafeBrowserStorage();

export function loadVoicePreferences(): Partial<VoiceSettings> | null {
  return browserStorage.getJson<Partial<VoiceSettings>>(PREFERENCES_STORAGE_KEY);
}

export function saveVoicePreferences(settings: VoiceSettings): void {
  browserStorage.setJson(PREFERENCES_STORAGE_KEY, settings);
}

export function clearVoicePreferences(): void {
  browserStorage.removeItem(PREFERENCES_STORAGE_KEY);
}

export function bindBrowserStorageToStore(): void {
  bindStoreDependencies({ storage: browserStorage });
}
