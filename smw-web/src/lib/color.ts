/**
 * 颜色值工具：标签配色统一使用 6 位十六进制（`#rrggbb`），空串表示「未设置」。
 * 纯函数，不依赖 DOM，方便在表单校验和单测里复用。
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

/** h ∈ [0,360)，s / v ∈ [0,1]。 */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 把 `#abc` / `abc` / `#aabbcc` 统一成小写 `#rrggbb`；非法值返回 null。 */
export function normalizeHex(input: string | null | undefined): string | null {
  const raw = input?.trim().replace(/^#/, "");
  if (!raw) return null;
  if (/^[0-9a-f]{3}$/i.test(raw)) {
    return `#${raw
      .split("")
      .map((char) => char + char)
      .join("")
      .toLowerCase()}`;
  }
  return /^[0-9a-f]{6}$/i.test(raw) ? `#${raw.toLowerCase()}` : null;
}

export function hexToRgb(hex: string): Rgb | null {
  const normalized = normalizeHex(hex);
  if (!normalized) return null;
  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16),
  };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const byte = (value: number) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

export function rgbToHsv(rgb: Rgb): Hsv {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : delta / max, v: max };
}

export function hexToHsv(hex: string): Hsv | null {
  const rgb = hexToRgb(hex);
  return rgb ? rgbToHsv(rgb) : null;
}

export function hsvToHex({ h, s, v }: Hsv): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const val = clamp(v, 0, 1);
  const chroma = val * sat;
  const secondary = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
  const offset = val - chroma;
  let rgb: Rgb;
  if (hue < 60) rgb = { r: chroma, g: secondary, b: 0 };
  else if (hue < 120) rgb = { r: secondary, g: chroma, b: 0 };
  else if (hue < 180) rgb = { r: 0, g: chroma, b: secondary };
  else if (hue < 240) rgb = { r: 0, g: secondary, b: chroma };
  else if (hue < 300) rgb = { r: secondary, g: 0, b: chroma };
  else rgb = { r: chroma, g: 0, b: secondary };
  return rgbToHex({ r: (rgb.r + offset) * 255, g: (rgb.g + offset) * 255, b: (rgb.b + offset) * 255 });
}

/** WCAG 相对亮度。 */
function relativeLuminance(hex: string): number | null {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

/** WCAG 对比度，范围 1 ~ 21。任一色值非法时返回 null。 */
export function contrastRatio(a: string, b: string): number | null {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  if (la === null || lb === null) return null;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** 在给定底色上选白字还是深色字，保证小字号也看得清。 */
export function readableTextColor(background: string): string {
  const white = contrastRatio(background, "#ffffff") ?? 0;
  const dark = contrastRatio(background, "#191c21") ?? 0;
  return white >= dark ? "#ffffff" : "#191c21";
}

/** 预设色板：按行从灰阶到红橙黄绿青蓝紫，便于快速找到语义色。 */
export const PRESET_COLORS: readonly string[] = [
  "#ffffff", "#e6e8eb", "#c9ced6", "#9aa3ad", "#6b7280", "#4a505a", "#2b3038", "#111418",
  "#fde8e6", "#f9c3be", "#f08b80", "#e35446", "#c0392b", "#96271d", "#6f1a14", "#45100c",
  "#fff1d9", "#fbd9a3", "#f6b95c", "#e59328", "#b97511", "#8c560b", "#5f3a08", "#3d2506",
  "#eaf7d9", "#c8e9a9", "#9bd36d", "#63b943", "#3f8f2f", "#2c6b24", "#1f4e1b", "#153613",
  "#e3f7ef", "#b9e8d6", "#7ed2b5", "#40b893", "#23876b", "#17634f", "#124638", "#0d3027",
  "#e4f0ff", "#bcd7ff", "#86b3f7", "#4c86e8", "#2a5bd7", "#1f4f9e", "#173873", "#102649",
  "#f1eaff", "#d9c8ff", "#b69cf5", "#8e6ee0", "#6947bd", "#4d308f", "#372168", "#261547",
  "#fdeaf4", "#f8c9de", "#ef97bd", "#dc5c93", "#b3376e", "#8a2556", "#611a3d", "#3c1026",
];
