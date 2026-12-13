/** Browser adapter for the KeyValueStorage port: localStorage if it is usable, otherwise null (memory only). */
import type { KeyValueStorage } from '../data/source';

export function safeLocalStorage(): KeyValueStorage | null {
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
