/* Throwaway audit shim: just enough DOM for TideChart to construct in node. */
export const domStats = { rafLive: new Set<number>(), rafTotal: 0, roLive: 0, winListeners: 0, docListeners: 0 };

const noop = () => {};
function ctxProxy(): unknown {
  const grad = { addColorStop: noop };
  const base: Record<string, unknown> = {
    measureText: (s: string) => ({ width: String(s).length * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 }),
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    createPattern: () => null,
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    getLineDash: () => [],
    getTransform: () => ({ a: 1, d: 1, e: 0, f: 0 }),
    isPointInPath: () => false,
  };
  return new Proxy(base, {
    get(t, p) {
      if (p in t) return t[p as string];
      return noop;
    },
    set(t, p, v) {
      t[p as string] = v;
      return true;
    },
  });
}

class FakeEventTarget {
  private _l = new Map<string, Set<unknown>>();
  addEventListener(type: string, fn: unknown) {
    if (!this._l.has(type)) this._l.set(type, new Set());
    this._l.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: unknown) {
    this._l.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string }) {
    for (const f of this._l.get(ev.type) ?? []) (f as (e: unknown) => void)(ev);
    return true;
  }
  listenerCount() {
    let n = 0;
    for (const s of this._l.values()) n += s.size;
    return n;
  }
}

class FakeNode extends FakeEventTarget {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  nodeType = 1;
  _text = '';
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get parentElement() {
    return this.parentNode;
  }
  get children() {
    return this.childNodes.filter((c) => c.nodeType === 1);
  }
  get isConnected(): boolean {
    let n: FakeNode | null = this;
    while (n) {
      if (n === (globalThis as any).document.body) return true;
      n = n.parentNode;
    }
    return false;
  }
  get textContent(): string {
    return this._text + this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    this._text = String(v ?? '');
  }
  append(...cs: unknown[]) {
    for (const c of cs) this.appendChild(typeof c === 'string' ? (globalThis as any).document.createTextNode(c) : (c as FakeNode));
  }
  prepend(...cs: unknown[]) {
    for (const c of cs.reverse()) this.insertBefore(typeof c === 'string' ? (globalThis as any).document.createTextNode(c) : (c as FakeNode), this.firstChild);
  }
  appendChild(c: FakeNode) {
    if ((c as any)._fragment) {
      for (const k of [...c.childNodes]) this.appendChild(k);
      return c;
    }
    c.remove();
    c.parentNode = this;
    this.childNodes.push(c);
    return c;
  }
  insertBefore(c: FakeNode, ref: FakeNode | null) {
    c.remove();
    c.parentNode = this;
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(c);
    else this.childNodes.splice(i, 0, c);
    return c;
  }
  removeChild(c: FakeNode) {
    const i = this.childNodes.indexOf(c);
    if (i >= 0) this.childNodes.splice(i, 1);
    c.parentNode = null;
    return c;
  }
  replaceChildren(...cs: unknown[]) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...cs);
  }
  replaceWith(...cs: unknown[]) {
    const p = this.parentNode;
    if (!p) return;
    const i = p.childNodes.indexOf(this);
    this.remove();
    for (const c of cs) {
      const n = typeof c === 'string' ? (globalThis as any).document.createTextNode(c) : (c as FakeNode);
      n.remove();
      n.parentNode = p;
      p.childNodes.splice(i, 0, n);
    }
  }
  before(...cs: unknown[]) {
    const p = this.parentNode;
    if (p) for (const c of cs) p.insertBefore(c as FakeNode, this);
  }
  after(...cs: unknown[]) {
    const p = this.parentNode;
    if (!p) return;
    const i = p.childNodes.indexOf(this);
    p.childNodes.splice(i + 1, 0, ...(cs as FakeNode[]).map((c) => ((c.parentNode = p), c)));
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(n: FakeNode | null): boolean {
    while (n) {
      if (n === this) return true;
      n = n.parentNode;
    }
    return false;
  }
  cloneNode() {
    return (globalThis as any).document.createElement('div');
  }
}

class ClassList {
  s = new Set<string>();
  constructor(_el: FakeElement) {}
  add(...c: string[]) {
    c.forEach((x) => this.s.add(x));
  }
  remove(...c: string[]) {
    c.forEach((x) => this.s.delete(x));
  }
  toggle(c: string, force?: boolean) {
    const on = force ?? !this.s.has(c);
    if (on) this.s.add(c);
    else this.s.delete(c);
    return on;
  }
  contains(c: string) {
    return this.s.has(c);
  }
  replace(a: string, b: string) {
    this.s.delete(a);
    this.s.add(b);
  }
}

export class FakeElement extends FakeNode {
  tagName: string;
  attrs = new Map<string, string>();
  style: Record<string, unknown> = { setProperty: noop, removeProperty: noop, getPropertyValue: () => '' };
  classList = new ClassList(this);
  dataset: Record<string, string> = {};
  width = 0;
  height = 0;
  value = '';
  checked = false;
  disabled = false;
  hidden = false;
  tabIndex = 0;
  scrollTop = 0;
  scrollLeft = 0;
  isContentEditable = false;
  constructor(tag: string) {
    super();
    this.tagName = tag.toUpperCase();
  }
  get className() {
    return [...this.classList.s].join(' ');
  }
  set className(v: string) {
    this.classList.s = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get id() {
    return this.attrs.get('id') ?? '';
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  toggleAttribute(k: string, f?: boolean) {
    const on = f ?? !this.attrs.has(k);
    if (on) this.attrs.set(k, '');
    else this.attrs.delete(k);
    return on;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 400, width: 800, height: 400, x: 0, y: 0 };
  }
  get clientWidth() {
    return 800;
  }
  get clientHeight() {
    return 400;
  }
  get offsetWidth() {
    return 800;
  }
  get offsetHeight() {
    return 400;
  }
  get scrollWidth() {
    return 800;
  }
  get scrollHeight() {
    return 400;
  }
  querySelector(): null {
    return null;
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
  closest(): null {
    return null;
  }
  matches() {
    return false;
  }
  focus = noop;
  blur = noop;
  click = noop;
  scrollIntoView = noop;
  setPointerCapture = noop;
  releasePointerCapture = noop;
  hasPointerCapture = () => false;
  showPopover = noop;
  hidePopover = noop;
  animate = () => ({ cancel: noop, finished: Promise.resolve() });
  getContext() {
    return ctxProxy();
  }
  get options() {
    return this.children;
  }
  selectedIndex = 0;
  get innerHTML() {
    return '';
  }
  set innerHTML(_v: string) {
    this.childNodes = [];
  }
}

class FakeText extends FakeNode {
  constructor(t: string) {
    super();
    this.nodeType = 3;
    this._text = t;
  }
}

export function installFakeDom(): void {
  const g = globalThis as any;
  if (g.__fakeDom) return;
  g.__fakeDom = true;
  const body = new FakeElement('body');
  const docTarget = new FakeEventTarget();
  const doc: any = {
    body,
    documentElement: new FakeElement('html'),
    visibilityState: 'visible',
    fonts: { ready: Promise.resolve() },
    createElement: (t: string) => new FakeElement(t),
    createElementNS: (_ns: string, t: string) => new FakeElement(t),
    createTextNode: (t: string) => new FakeText(t),
    createDocumentFragment: () => Object.assign(new FakeElement('#fragment'), { _fragment: true }),
    addEventListener: (t: string, f: unknown) => {
      domStats.docListeners++;
      docTarget.addEventListener(t, f);
    },
    removeEventListener: (t: string, f: unknown) => {
      domStats.docListeners--;
      docTarget.removeEventListener(t, f);
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
    head: new FakeElement('head'),
  };
  g.document = doc;
  const winTarget = new FakeEventTarget();
  const win: any = {
    devicePixelRatio: 1,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }),
    addEventListener: (t: string, f: unknown) => {
      domStats.winListeners++;
      winTarget.addEventListener(t, f);
    },
    removeEventListener: (t: string, f: unknown) => {
      domStats.winListeners--;
      winTarget.removeEventListener(t, f);
    },
    getComputedStyle: () => ({ getPropertyValue: () => '', fontFamily: 'sans-serif', fontSize: '12px' }),
    location: { href: 'http://localhost/', search: '' },
  };
  win.window = win;
  g.window = win;
  g.getComputedStyle = win.getComputedStyle;
  g.matchMedia = win.matchMedia;
  g.HTMLElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.HTMLCanvasElement = FakeElement;
  g.HTMLInputElement = FakeElement;
  let rafSeq = 0;
  const rafTimers = new Map<number, ReturnType<typeof setTimeout>>();
  g.requestAnimationFrame = (fn: (t: number) => void) => {
    const id = ++rafSeq;
    domStats.rafTotal++;
    domStats.rafLive.add(id);
    rafTimers.set(
      id,
      setTimeout(() => {
        domStats.rafLive.delete(id);
        rafTimers.delete(id);
        fn(performance.now());
      }, 16),
    );
    return id;
  };
  g.cancelAnimationFrame = (id: number) => {
    domStats.rafLive.delete(id);
    const t = rafTimers.get(id);
    if (t) clearTimeout(t);
    rafTimers.delete(id);
  };
  g.ResizeObserver = class {
    constructor(_cb: unknown) {
      domStats.roLive++;
    }
    observe = noop;
    unobserve = noop;
    disconnect() {
      domStats.roLive--;
    }
  };
  g.IntersectionObserver = g.ResizeObserver;
  g.MutationObserver = class {
    observe = noop;
    disconnect = noop;
    takeRecords = () => [];
  };
  try {
    Object.defineProperty(g, 'navigator', { value: { languages: ['en'], language: 'en', userAgent: 'node' }, configurable: true });
  } catch {
    /* ignore */
  }
}
