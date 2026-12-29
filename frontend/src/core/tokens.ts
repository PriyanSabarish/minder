/**
 * Editorial Dark Mode design tokens (pure TypeScript — zero CSS/DOM imports).
 * Matches docs/reference/roast-reminder-v1.md and docs/reference/Roast Reminder.html.
 */

import type { CarouselState } from './types';

export const COLORS = {
  /** Pure black phone canvas (#000000). */
  canvas: '#000000',
  /** Outer desktop stage backdrop (#0A0A0C). */
  stageBg: '#0A0A0C',
  /** Carousel card surface with subtle radial dot texture (#141414). */
  card: '#141414',
  /** Inset action trays and input bars (#0D0D0D). */
  tray: '#0D0D0D',
  /** Habit tiles and recessed wells (#0B0B0B). */
  tile: '#0B0B0B',
  /** Desktop harness primary surface (#121215). */
  panel: '#121215',
  /** Desktop harness elevated surface (#18181C). */
  panelElevated: '#18181C',
  /** Hairline dividers & subtle borders (#1F1F1F). */
  border: '#1F1F1F',
  /** Card & pill borders (#262626). */
  borderStrong: '#262626',
  /** Desktop harness panel borders (#232327). */
  borderStage: '#232327',
  /** Primary text (#F2F2F2). */
  textPrimary: '#F2F2F2',
  /** Secondary / muted copy (#8C8C8C). */
  textSecondary: '#8C8C8C',
  /** Tertiary badge / icon ink (#6E6E6E). */
  textTertiary: '#6E6E6E',
  /**
   * Sole accent color (#FF5A4F): avoided, overdue, or active roast ONLY.
   * Never used for group colors or done items; drops to --t: 0 in Gentle mode.
   */
  accentRed: '#FF5A4F',
  /** Loading indicators and Bulbul warning banners (#F5B041). */
  statusAmber: '#F5B041',
  /** Positive status / live health check (#4ADE80). */
  statusGreen: '#4ADE80',
  /** Accessible keyboard focus ring (#4C8DFF). */
  focusRing: '#4C8DFF',
  /** Frosted floating dock glass surface. */
  dockGlass: 'rgba(28, 28, 30, 0.68)',
  /** Primary button background / foreground. */
  buttonBg: '#F2F2F2',
  buttonFg: '#000000',
} as const;

/** Top-edge red gradient tint variable (`--t`) for carousel cards. */
export const CARD_RED_TINT = {
  roast: 0.45,
  gentle: 0,
} as const;

/**
 * Strict 8 / 16 / 24 / 32 spacing scale plus fixed Editorial layout metrics.
 */
export const SPACING = {
  s8: 8,
  s16: 16,
  s24: 24,
  s32: 32,
  /** Single 20px left/right alignment edge across phone screens. */
  edge: 20,
  /** Minimum accessible touch target size (44px). */
  touchMin: 44,
} as const;

export const RADII = {
  card: 28,
  tile: 20,
  tray: 16,
  chip: 20,
  input: 14,
  dock: 32,
  phoneScreen: 48,
  phoneBezel: 60,
  pill: 9999,
} as const;

export const TYPOGRAPHY = {
  /** Dot-matrix font strictly for standalone numbers/badges (03, 2D, 3×, 75%). */
  displayFamily: "'Doto', 'DotGothic16', monospace",
  /** Body & UI copy. */
  sansFamily: "'Inter', system-ui, -apple-system, 'Segoe UI', sans-serif",
  /** Telemetry, request IDs, and 12-tag script sandbox. */
  monoFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
  labelSize: 11,
  labelTracking: '0.18em',
  bodySize: 15,
  cardTitleSize: 20,
  greetingSize: 28,
} as const;

export const BREAKPOINTS = {
  /** Below 960px renders full-screen standalone PWA; >=960px adds desktop harness. */
  desktopHarnessMinWidth: 960,
  phoneWidth: 390,
  phoneHeight: 844,
  carouselCardWidth: 332,
} as const;

export const CAROUSEL_CARD_HEIGHTS: Record<CarouselState, number> = {
  ask: 210,
  why: 258,
  later: 180,
  much: 240,
  busy: 180,
  gentle: 206,
  muted: 0,
};

export const TOKENS = {
  colors: COLORS,
  cardRedTint: CARD_RED_TINT,
  spacing: SPACING,
  radii: RADII,
  typography: TYPOGRAPHY,
  breakpoints: BREAKPOINTS,
  carouselCardHeights: CAROUSEL_CARD_HEIGHTS,
} as const;
