/**
 * Pointer / wheel gestures → semantic chart commands. Mouse, trackpad, pen and touch all go
 * through Pointer Events. One-finger drag pans horizontally (touch-action: pan-y keeps
 * vertical page scrolling), two-finger pinch zooms around the midpoint, a tap pins the
 * inspector. Trackpad pinch arrives as ctrl+wheel. All listeners are owned by the tracker.
 */
import type { ResourceTracker } from '../sdk/resources';

export interface GestureHandlers {
  hover(x: number, y: number): void;
  leave(): void;
  tap(x: number, y: number, pointerType: string): void;
  doubleTap(x: number, y: number): void;
  panBy(dxPx: number): void;
  zoomAt(factor: number, x: number): void;
  /** Interaction committed (drag released, wheel idle, pinch released). */
  commit(): void;
}

interface P {
  x: number;
  y: number;
  sx: number;
  sy: number;
  type: string;
}

export function attachGestures(el: HTMLElement, res: ResourceTracker, h: GestureHandlers): void {
  const pts = new Map<number, P>();
  let dragging = false;
  let pinchDist = 0;
  let pinchMid = 0;
  let lastTap = { t: 0, x: 0, y: 0 };
  let wheelTimer = -1;

  const local = (e: PointerEvent | WheelEvent) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  res.listen(el, 'pointerdown', (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const { x, y } = local(e);
    pts.set(e.pointerId, { x, y, sx: x, sy: y, type: e.pointerType });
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
      if (e.pointerType === 'mouse') h.hover(x, y);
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
    if (!dragging && Math.hypot(x - p.sx, y - p.sy) > (p.type === 'mouse' ? 3 : 8)) dragging = true;
    p.x = x;
    p.y = y;
    if (dragging) {
      h.panBy(dx);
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
      h.commit();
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
      const { x } = local(e);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      if (Math.abs(dx) > Math.abs(dy)) h.panBy(-dx);
      else h.zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0022)), x);
      res.clearTimeout(wheelTimer);
      wheelTimer = res.timeout(() => h.commit(), 300);
    },
    { passive: false },
  );
}
