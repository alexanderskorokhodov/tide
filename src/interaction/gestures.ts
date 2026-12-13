/**
 * Pointer / wheel gestures → semantic chart commands. Mouse, trackpad, pen and touch all go
 * through Pointer Events. One-finger drag pans horizontally (touch-action: pan-y keeps
 * vertical page scrolling), two-finger pinch zooms around the midpoint, a tap pins the
 * inspector. Trackpad pinch arrives as ctrl+wheel. All listeners are owned by the tracker.
 */

/** What gestures need from the owner of listeners and timers (the SDK's ResourceTracker fits). */
export interface GestureResources {
  listen<K extends keyof HTMLElementEventMap>(target: HTMLElement, type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions | boolean): () => void;
  timeout(fn: () => void, ms: number): number;
  clearTimeout(id: number | null): void;
}

export interface GestureHandlers {
  hover(x: number, y: number): void;
  leave(): void;
  tap(x: number, y: number, pointerType: string): void;
  doubleTap(x: number, y: number): void;
  panBy(dxPx: number): void;
  zoomAt(factor: number, x: number): void;
  /** Interaction committed (drag released, wheel idle, pinch released). */
  commit(): void;
  /**
   * Price scale (optional). `hitTest` decides what a press at (x, y) grabs: the plot (pan) or the
   * price axis (vertical drag / wheel scales prices, TradingView-like). `scalePrice` gets a factor
   * (> 1 stretches, < 1 compresses) and the pointer y; `panPrice` gets vertical pixels of a plot
   * drag (the owner ignores it while the price scale is automatic).
   */
  hitTest?(x: number, y: number): 'plot' | 'price-axis';
  scalePrice?(factor: number, y: number): void;
  panPrice?(dyPx: number): void;
}

/** Pixels of vertical axis drag per e-fold of price span. */
const AXIS_DRAG_PX = 200;

interface P {
  x: number;
  y: number;
  sx: number;
  sy: number;
  type: string;
}

export function attachGestures(el: HTMLElement, res: GestureResources, h: GestureHandlers): void {
  const pts = new Map<number, P>();
  let dragging = false;
  let pinchDist = 0;
  let pinchMid = 0;
  let lastTap = { t: 0, x: 0, y: 0 };
  let wheelTimer = -1;
  /** What the current single-pointer drag grabbed. */
  let grab: 'plot' | 'price-axis' = 'plot';
  const hit = (x: number, y: number) => h.hitTest?.(x, y) ?? 'plot';

  const local = (e: PointerEvent | WheelEvent) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  res.listen(el, 'pointerdown', (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const { x, y } = local(e);
    pts.set(e.pointerId, { x, y, sx: x, sy: y, type: e.pointerType });
    if (pts.size === 1) grab = hit(x, y);
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinchMid = (a.x + b.x) / 2;
      dragging = true;
    }
  });

  res.listen(el, 'pointermove', (e: PointerEvent) => {
    const { x, y } = local(e);
    const p = pts.get(e.pointerId);
    if (!p) {
      if (e.pointerType === 'mouse') {
        el.style.cursor = hit(x, y) === 'price-axis' ? 'ns-resize' : '';
        h.hover(x, y);
      }
      return;
    }
    if (pts.size >= 2) {
      p.x = x;
      p.y = y;
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = (a.x + b.x) / 2;
      if (pinchDist > 0 && d > 0) h.zoomAt(d / pinchDist, mid);
      h.panBy(mid - pinchMid);
      pinchDist = d;
      pinchMid = mid;
      e.preventDefault();
      return;
    }
    const dx = x - p.x;
    const dy = y - p.y;
    if (!dragging && Math.hypot(x - p.sx, y - p.sy) > (p.type === 'mouse' ? 3 : 8)) dragging = true;
    p.x = x;
    p.y = y;
    if (dragging) {
      if (grab === 'price-axis') h.scalePrice?.(Math.exp(-dy / AXIS_DRAG_PX), p.sy);
      else {
        h.panBy(dx);
        if (dy) h.panPrice?.(dy);
      }
      e.preventDefault();
    } else if (p.type === 'mouse') h.hover(x, y);
  });

  const end = (e: PointerEvent, cancelled: boolean) => {
    const p = pts.get(e.pointerId);
    if (!p) return;
    pts.delete(e.pointerId);
    if (pts.size > 0) {
      // pinch → one finger left: restart its reference point
      for (const q of pts.values()) {
        q.sx = q.x;
        q.sy = q.y;
      }
      return;
    }
    if (dragging) {
      dragging = false;
      // a price-axis drag changes only the vertical scale: not a view to go back to or to persist
      if (grab !== 'price-axis') h.commit();
      return;
    }
    if (cancelled) return;
    const now = performance.now();
    if (now - lastTap.t < 320 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 16) {
      lastTap = { t: 0, x: 0, y: 0 };
      h.doubleTap(p.x, p.y);
      return;
    }
    lastTap = { t: now, x: p.x, y: p.y };
    h.tap(p.x, p.y, p.type);
  };
  res.listen(el, 'pointerup', (e: PointerEvent) => end(e, false));
  res.listen(el, 'pointercancel', (e: PointerEvent) => end(e, true));
  res.listen(el, 'pointerleave', (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && !pts.has(e.pointerId)) h.leave();
  });

  res.listen(
    el,
    'wheel',
    (e: WheelEvent) => {
      e.preventDefault();
      const { x, y } = local(e);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      if (h.scalePrice && hit(x, y) === 'price-axis') {
        if (dy) h.scalePrice(Math.exp(-dy * 0.0022), y);
        return;
      } else if (Math.abs(dx) > Math.abs(dy)) h.panBy(-dx);
      else h.zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0022)), x);
      res.clearTimeout(wheelTimer);
      wheelTimer = res.timeout(() => h.commit(), 300);
    },
    { passive: false },
  );
}
