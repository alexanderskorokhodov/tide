/**
 * Per-instance resource ownership. Every listener, timer, animation frame, observer,
 * abort controller and subscription an instance creates goes through this tracker, so
 * destroy() can release all of them and diagnostics can prove the count is zero.
 */
export interface ResourceCounts {
  listeners: number;
  timeouts: number;
  intervals: number;
  frames: number;
  observers: number;
  requests: number;
  subscriptions: number;
}

export class ResourceTracker {
  private disposed = false;
  private listeners = new Set<() => void>();
  private timeouts = new Map<number, ReturnType<typeof setTimeout>>();
  private intervals = new Map<number, ReturnType<typeof setInterval>>();
  private frames = new Set<number>();
  private observers = new Set<{ disconnect(): void }>();
  private requests = new Set<AbortController>();
  private subscriptions = new Set<() => void>();
  private seq = 0;

  get isDisposed(): boolean {
    return this.disposed;
  }

  listen<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    fn: (e: HTMLElementEventMap[K]) => void,
    opts?: AddEventListenerOptions | boolean,
  ): () => void;
  listen(target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions | boolean): () => void;
  listen(target: EventTarget, type: string, fn: (e: never) => void, opts?: AddEventListenerOptions | boolean): () => void {
    if (this.disposed) return () => {};
    const handler = fn as unknown as EventListener;
    target.addEventListener(type, handler, opts);
    const off = () => {
      if (!this.listeners.delete(off)) return;
      target.removeEventListener(type, handler, opts);
    };
    this.listeners.add(off);
    return off;
  }

  timeout(fn: () => void, ms: number): number {
    if (this.disposed) return -1;
    const id = ++this.seq;
    this.timeouts.set(
      id,
      setTimeout(() => {
        this.timeouts.delete(id);
        fn();
      }, ms),
    );
    return id;
  }

  clearTimeout(id: number): void {
    const h = this.timeouts.get(id);
    if (h !== undefined) clearTimeout(h);
    this.timeouts.delete(id);
  }

  interval(fn: () => void, ms: number): number {
    if (this.disposed) return -1;
    const id = ++this.seq;
    this.intervals.set(id, setInterval(fn, ms));
    return id;
  }

  clearInterval(id: number): void {
    const h = this.intervals.get(id);
    if (h !== undefined) clearInterval(h);
    this.intervals.delete(id);
  }

  frame(fn: (t: number) => void): number {
    if (this.disposed) return -1;
    const id = requestAnimationFrame((t) => {
      this.frames.delete(id);
      fn(t);
    });
    this.frames.add(id);
    return id;
  }

  observe<T extends { disconnect(): void }>(obs: T): T {
    if (this.disposed) {
      obs.disconnect();
      return obs;
    }
    this.observers.add(obs);
    return obs;
  }

  request(): AbortController {
    const ac = new AbortController();
    if (this.disposed) {
      ac.abort();
      return ac;
    }
    this.requests.add(ac);
    ac.signal.addEventListener('abort', () => this.requests.delete(ac), { once: true });
    return ac;
  }

  /** Mark a request as finished (keeps the count honest without aborting). */
  done(ac: AbortController): void {
    this.requests.delete(ac);
  }

  subscription(unsubscribe: () => void): () => void {
    if (this.disposed) {
      unsubscribe();
      return () => {};
    }
    let active = true;
    const off = () => {
      if (!active) return;
      active = false;
      this.subscriptions.delete(off);
      unsubscribe();
    };
    this.subscriptions.add(off);
    return off;
  }

  counts(): ResourceCounts {
    return {
      listeners: this.listeners.size,
      timeouts: this.timeouts.size,
      intervals: this.intervals.size,
      frames: this.frames.size,
      observers: this.observers.size,
      requests: this.requests.size,
      subscriptions: this.subscriptions.size,
    };
  }

  /** Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of [...this.subscriptions]) off();
    for (const ac of [...this.requests]) ac.abort();
    this.requests.clear();
    for (const o of this.observers) o.disconnect();
    this.observers.clear();
    for (const f of this.frames) cancelAnimationFrame(f);
    this.frames.clear();
    for (const h of this.timeouts.values()) clearTimeout(h);
    this.timeouts.clear();
    for (const h of this.intervals.values()) clearInterval(h);
    this.intervals.clear();
    for (const off of [...this.listeners]) off();
    this.listeners.clear();
  }
}
