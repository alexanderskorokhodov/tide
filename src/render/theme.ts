/**
 * Theme bridge: semantic CSS custom properties (design tokens) → normalized values for
 * Canvas. Read once on mount / theme change, never per frame or per tick.
 */
export interface ThemeColors {
  surface: string;
  text: string;
  muted: string;
  border: string;
  grid: string;
  up: string;
  down: string;
  accent: string;
  series2: string;
  series3: string;
  focus: string;
  crosshair: string;
  provisional: string;
  gap: string;
  volume: string;
  event: string;
  anchor: string;
  font: string;
}

const TOKENS: Record<keyof Omit<ThemeColors, 'font'>, string> = {
  surface: '--tide-surface',
  text: '--tide-text',
  muted: '--tide-muted',
  border: '--tide-border',
  grid: '--tide-grid',
  up: '--tide-up',
  down: '--tide-down',
  accent: '--tide-accent',
  series2: '--tide-series-2',
  series3: '--tide-series-3',
  focus: '--tide-focus',
  crosshair: '--tide-crosshair',
  provisional: '--tide-provisional',
  gap: '--tide-gap',
  volume: '--tide-volume',
  event: '--tide-event',
  anchor: '--tide-anchor',
};

export function readTheme(el: Element): ThemeColors {
  const cs = getComputedStyle(el);
  const out = {} as ThemeColors;
  for (const [k, v] of Object.entries(TOKENS)) {
    (out as unknown as Record<string, string>)[k] = cs.getPropertyValue(v).trim() || '#888';
  }
  out.font = cs.getPropertyValue('--tide-font-numeric').trim() || 'ui-monospace, SFMono-Regular, Menlo, monospace';
  return out;
}
