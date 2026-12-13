/**
 * Application persistence for the small versioned snapshot (storage and clock are ports). Writes are debounced and only
 * happen after committed interactions (never on pointer move or price ticks). Any
 * storage failure (blocked, quota, corrupted JSON, unknown schema) degrades to memory.
 */
import { parseSnapshot, type TideSnapshot } from '../core/snapshot';
import type { KeyValueStorage } from '../data/source';

export type { KeyValueStorage };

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

  /**
   * @param storage key-value storage, or null when the platform has none (memory only).
   * @param now clock for `lastSavedAt` (injected: application code reads no global clock).
   */
  constructor(key: string, storage: KeyValueStorage | null, private readonly now: () => number) {
    this.key = key;
    this.storage = storage;
  }

  get available(): boolean {
    return this.storage !== null;
  }

  load(): LoadResult {
    if (!this.storage) return { status: 'unavailable', detail: 'Storage unavailable — state is kept in memory only.' };
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.key);
    } catch (e) {
      return { status: 'unavailable', detail: `Reading storage is not allowed: ${(e as Error).message}` };
    }
    if (raw === null) return { status: 'empty' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'corrupted', detail: 'Saved state is corrupted (invalid JSON) — defaults are used.' };
    }
    const snap = parseSnapshot(parsed);
    if (!snap) return { status: 'corrupted', detail: 'Saved state is incompatible (schema/version) — defaults are used.' };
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
      this.lastSavedAt = this.now();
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
