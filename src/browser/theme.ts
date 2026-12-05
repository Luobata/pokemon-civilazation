// ui-painted: the visual theme. `painted` (绘卷) is the illustrated map with the ornamental HUD (docs/design/ui-painted.md) and
// the default since docs/design/fullscreen-map.md; `pixel` is the original look (flat or 2.5D pixel map, chosen under 地图视角),
// kept working but frozen. `?theme=painted` (alias `atlas`) or `?theme=pixel` wins over the saved 菜单 → 画风 choice. The HUD styles live in painted.css, scoped under `html.theme-painted`.
import { setIconStyle } from './ui-icons.ts';

export type Theme = 'pixel' | 'painted';
export const THEME_KEY = 'pokeciv.theme';

export function requestedTheme(search: string, stored: string | null): Theme {
  const param = new URLSearchParams(search).get('theme');
  if (param === 'painted' || param === 'atlas') return 'painted';
  if (param === 'pixel') return 'pixel';
  return stored === 'pixel' ? 'pixel' : 'painted';
}
export function storedTheme(): string | null {
  try { return localStorage.getItem(THEME_KEY); } catch { return null; }
}
export function saveTheme(theme: Theme): void {
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* private mode: the choice lasts for this page */ }
}
/**
 * The map toolbar's 地块产出 toggle (Y): remembered once the player flips it. Until then it follows the theme — off on the 绘卷 map
 * (docs/design/art-gameplay-next.md phase 1: yields show for the selected city, settler or builder), on for the frozen pixel maps.
 */
export const YIELDS_KEY = 'pokeciv.mapYields';
export const defaultYields = (theme: Theme) => theme !== 'painted';
export function storedYields(): boolean | null {
  try { const value = localStorage.getItem(YIELDS_KEY); return value === '1' ? true : value === '0' ? false : null; } catch { return null; }
}
export function saveYields(on: boolean): void {
  try { localStorage.setItem(YIELDS_KEY, on ? '1' : '0'); } catch { /* private mode: the choice lasts for this page */ }
}
/** Marks the document so the theme's CSS applies (`html.theme-painted`). */
export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('theme-painted', theme === 'painted');
  document.documentElement.dataset.theme = theme;
  setIconStyle(theme === 'painted' ? 'vector' : 'pixel');
}

// ---------- Font roles (docs/design/fidelity/README.md) ----------
// Mirrored from the `--font-*` custom properties in src/styles.css for canvas text, which cannot read CSS variables. System fonts
// only (nothing is bundled or hotlinked): a CJK face comes first so Latin letters and numerals render from the same family as the
// Chinese around them instead of falling back to a different face; "UI Latin Marks" (an @font-face in styles.css) only narrows
// "·" and "×".
/** UI sans: PingFang (macOS / iOS), Microsoft YaHei (Windows), Noto Sans CJK / Source Han Sans (Linux, Android). */
export const FONT_UI = '"UI Latin Marks", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC", "WenQuanYi Micro Hei", system-ui, sans-serif';
/** Display role of the 绘卷 (painted) theme — titles, medallion numbers, map banners: a book serif for numerals, 楷书 for Chinese (base.css --font-brush). */
export const FONT_DISPLAY = '"UI Latin Marks", "Iowan Old Style", "Palatino", "Palatino Linotype", "Book Antiqua", "TeX Gyre Pagella", "URW Palladio L", "P052", "Kaiti SC", "STKaiti", "KaiTi", "KaiTi_GB2312", "AR PL UKai CN", "LXGW WenKai", "Noto Serif CJK SC", "Noto Serif SC", "Source Han Serif SC", "Songti SC", "STSong", serif';
