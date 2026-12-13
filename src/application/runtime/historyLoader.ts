/**
 * application/runtime: history request loader shared by every chart instance of one DataSource.
 *
 * - Coalescing: identical in-flight requests (same symbol/interval/range/limit) share one call.
 * - Cancellation by consumers: each caller passes its own AbortSignal; the upstream request is
 *   aborted only when every consumer has aborted (one widget switching symbol never cancels a
 *   page another widget still waits for).
 * - Concurrency bound: at most `maxConcurrent` upstream calls; the rest wait in FIFO order and
 *   are dropped from the queue if all their consumers abort before they start.
 * The loader has no notion of generations: callers tag requests with their context generation
 * and discard late answers themselves (ADR-0009); the loader only makes cancelling cheap.
 */
import { DataError, abortError, type DataSource, type HistoryRequest, type HistoryResponse } from '../../data/source';

export interface HistoryLoaderStats {
  started: number;
  coalesced: number;
  aborted: number;
  inFlight: number;
  queued: number;
  maxConcurrent: number;
}

interface Pending {
  key: string;
  req: HistoryRequest;
  controller: AbortController;
  consumers: number;
  started: boolean;
  promise: Promise<HistoryResponse>;
  resolve(r: HistoryResponse): void;
  reject(e: unknown): void;
}

export function historyRequestKey(r: HistoryRequest): string {
  return [r.symbol, r.interval, r.limit, r.endBefore ?? '', r.range ? `${r.range.from}-${r.range.to}` : ''].join('|');
}

export class HistoryLoader {
  private readonly pending = new Map<string, Pending>();
  private readonly queue: Pending[] = [];
  private running = 0;
  private started = 0;
  private coalesced = 0;
  private aborted = 0;

  constructor(
    private readonly source: DataSource,
    readonly maxConcurrent = 4,
  ) {}

  load(req: HistoryRequest, signal: AbortSignal): Promise<HistoryResponse> {
    if (signal.aborted) return Promise.reject(abortError());
    const key = historyRequestKey(req);
    let p = this.pending.get(key);
    if (p) this.coalesced++;
    else {
      let resolve!: (r: HistoryResponse) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<HistoryResponse>((a, b) => {
        resolve = a;
        reject = b;
      });
      p = { key, req, controller: new AbortController(), consumers: 0, started: false, promise, resolve, reject };
      this.pending.set(key, p);
      this.queue.push(p);
      this.pump();
    }
    const entry = p;
    entry.consumers++;
    return new Promise<HistoryResponse>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(abortError());
        this.release(entry);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (r) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(r);
        },
        (e) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          reject(e);
        },
      );
    });
  }

  stats(): HistoryLoaderStats {
    return {
      started: this.started,
      coalesced: this.coalesced,
      aborted: this.aborted,
      inFlight: this.running,
      queued: this.queue.length,
      maxConcurrent: this.maxConcurrent,
    };
  }

  /** One consumer gave up; abort upstream (or drop from the queue) when nobody is left. */
  private release(p: Pending): void {
    p.consumers--;
    if (p.consumers > 0) return;
    this.aborted++;
    if (this.pending.get(p.key) === p) this.pending.delete(p.key);
    if (!p.started) {
      const i = this.queue.indexOf(p);
      if (i >= 0) this.queue.splice(i, 1);
      p.reject(abortError());
      return;
    }
    p.controller.abort();
  }

  private pump(): void {
    while (this.running < this.maxConcurrent && this.queue.length) {
      const p = this.queue.shift()!;
      p.started = true;
      this.running++;
      this.started++;
      this.source
        .loadHistory(p.req, p.controller.signal)
        .then(p.resolve, (e) => p.reject(p.controller.signal.aborted && !(e instanceof DataError) ? abortError() : e))
        .finally(() => {
          this.running--;
          if (this.pending.get(p.key) === p) this.pending.delete(p.key);
          this.pump();
        });
    }
  }
}
