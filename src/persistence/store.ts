/**
 * Persistence adapter for the small versioned snapshot. Writes are debounced and only
 * happen after committed interactions (never on pointer move or price ticks). Any
 * storage failure (blocked, quota, corrupted JSON, unknown schema) degrades to memory.
 */
import { parseSnapshot, type TideSnapshot } from '../core/snapshot';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type LoadResult =
  | { status: 'ok'; snapshot: TideSnapshot; bytes: number }
  | { status: 'empty' }
  | { status: 'corrupted' | 'unavailable'; detail: string };

export class SnapshotStore {
  readonly key: string;
  private readonly storage: KeyValueStorage | null;
  lastBytes = 0;
  writes = 0;
  lastError: string | null = null;
  lastSavedAt: number | null = null;

  constructor(key: string, storage: KeyValueStorage | null | undefined) {
    this.key = key;
    this.storage = storage ?? safeLocalStorage();
  }

  get available(): boolean {
    return this.storage !== null;
  }

  load(): LoadResult {
    if (!this.storage) return { status: 'unavailable', detail: 'Хранилище недоступно — состояние только в памяти.' };
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.key);
    } catch (e) {
      return { status: 'unavailable', detail: `Чтение хранилища запрещено: ${(e as Error).message}` };
    }
    if (raw === null) return { status: 'empty' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'corrupted', detail: 'Сохранённое состояние повреждено (невалидный JSON) — используются значения по умолчанию.' };
    }
    const snap = parseSnapshot(parsed);
    if (!snap) return { status: 'corrupted', detail: 'Сохранённое состояние несовместимо (схема/версия) — используются значения по умолчанию.' };
    this.lastBytes = raw.length;
    return { status: 'ok', snapshot: snap, bytes: raw.length };
  }

  save(s: TideSnapshot): boolean {
    if (!this.storage) return false;
    try {
      const raw = JSON.stringify(s);
      this.storage.setItem(this.key, raw);
      this.lastBytes = raw.length;
      this.writes++;
      this.lastError = null;
      this.lastSavedAt = Date.now();
      return true;
    } catch (e) {
      this.lastError = (e as Error).message || 'quota';
      return false;
    }
  }

  clear(): void {
    try {
      this.storage?.removeItem(this.key);
    } catch {
      /* ignore */
    }
  }
}

function safeLocalStorage(): KeyValueStorage | null {
  try {
    const s = globalThis.localStorage;
    if (!s) return null;
    const probe = '__tide_probe__';
    s.setItem(probe, '1');
    s.removeItem(probe);
    return s;
  } catch {
    return null;
  }
}
