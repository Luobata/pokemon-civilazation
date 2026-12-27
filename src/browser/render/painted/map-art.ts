// Painted-only provider. A failed or missing piece falls back to procedural drawing.
import { blenderArt, releaseAtlas, requestAtlas } from './atlas.ts';
import type { LandmarkId } from '../../../content/terrain.ts';
import type { BiomeId } from '../../../content/rules.ts';

/** A baked prop: (ox, oy) is the tile centre inside the canvas, as in terrain.ts. */
export type ArtProp = { canvas: HTMLCanvasElement; ox: number; oy: number } | null;
export type ArtTown = { town: HTMLCanvasElement; lights: HTMLCanvasElement };
export type TownEra = 'early' | 'middle' | 'late';
export type ArtTownLook = { color: string; population: number; capital: boolean; wonders: number; era?: TownEra; damage?: number };
/**
 * What a tile's props depend on. `variant` (0–3) and `alt` (0–1) are stable per-tile hashes of the tile index; `woods` bit d is set when
 * the neighbour in HEX_DIRECTIONS d is wooded (forest edges).
 */
export type ArtTile = { biome: BiomeId; variant: number; alt: number; hill: boolean; peak: boolean; lake: boolean; landmark: LandmarkId | null; woods: number; coast?: boolean };
/** How a coast edge ends at each corner: the third tile there is land (a bay), water (a cape), or unknown. */
export type CoastEnd = 'bay' | 'cape' | 'open';
export type Shore = 'sand' | 'snow' | 'volcanic' | 'rock';
export type MapArt = {
  id: string;
  /** Cache-key fragment of a tile (only the fields the art reads), or null when the art does not cover it. */
  propKey?(tile: ArtTile): string | null;
  /** Props of a tile at device-pixel radius bucket R and squash sq (canvas centre convention of terrain.ts's propSprite). */
  prop?(tile: ArtTile, R: number, sq: number): ArtProp | undefined;
  /** The same props drawn in the fog's brown ink on parchment (fog.ts); undefined falls back to the procedural ink glyph. */
  inked?(tile: ArtTile, R: number, sq: number): ArtProp | undefined;
  /** True when the art draws landmarks itself (terrain.ts then adds only the small glyph disc). */
  landmarks?: boolean;
  /** A town on a canvas of R × TOWN size (tokens.ts), tile centre at (TOWN.ox, TOWN.oy) × R. */
  town?(look: ArtTownLook, R: number, sq: number): ArtTown | undefined;
  /**
   * One coast edge: called with the context translated to the edge midpoint and rotated so +x runs along the edge from the `ends[0]`
   * corner to the `ends[1]` corner (length `radius`, CSS units) and +y points out to sea; squash is already applied. False falls back.
   */
  coastEdge?(g: CanvasRenderingContext2D, radius: number, R: number, shore: Shore, ends: readonly [CoastEnd, CoastEnd]): boolean;
};

let current: MapArt | null = null, version = 0, loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
/** The installed art set, if any. */
export const mapArt = (): MapArt | null => current;
/** Bumped whenever the art set changes or finishes loading; part of every cache key that holds art. */
export const mapArtVersion = (): number => version;
export function setMapArt(art: MapArt | null): void { current = art; version++; for (const listener of listeners) listener(); }
/** A cache-key fragment for the current art set. */
export const mapArtKey = (): string => current ? `${current.id}.${version}` : '-';
/** Calls `listener` whenever the art set changes (main.ts redraws the map). */
export function onMapArtChange(listener: () => void): () => void { listeners.add(listener); return () => listeners.delete(listener); }

export type Style = 'svg' | 'proc' | 'blender';
const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
export let style: Style = params.get('mapart') === 'svg' ? 'svg' : /^proc(edural)?$/.test(params.get('mapart') ?? '') ? 'proc' : 'blender';
export const usesAtlas = () => current?.id === 'blender';
export function requestSiteArt(name: Parameters<typeof requestAtlas>[0]) {
  const token = epoch;
  requestAtlas(name, () => {
    if (token === epoch && usesAtlas()) setMapArt(current);
  });
}
export const miniWanted = () => params.has('city') ? params.get('city') !== 'original' : style !== 'proc';
let epoch = 0;
let original: MapArt | undefined, originalRequest: Promise<MapArt> | undefined;
export async function originalTowns() {
  if (style !== 'blender' || original) return;
  const svg = await import('./map-art-svg.ts');
  const result = await (originalRequest ??= svg.loadSvgArt(true).catch(error => { originalRequest = undefined; throw error; }));
  if (original) return;
  original = result;
  if (usesAtlas()) {
    current!.town = original.town;
    for (const listener of listeners) listener();
  }
}
export function chooseArt(next: Style) {
  style = next;
  const token = ++epoch;
  return loading = (async () => {
    let art: MapArt | null = null;
    try {
      if (next === 'svg') art = await (await import('./map-art-svg.ts')).loadSvgArt();
      if (next === 'blender') art = Object.assign(await blenderArt(() => token === epoch), { town: original?.town });
    } catch (error) { console.warn('Map art failed to load', error); }
    if (token !== epoch) return;
    if (next !== 'blender') releaseAtlas();
    setMapArt(art);
  })();
}
export function loadMapArt(): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  return loading ?? chooseArt(style);
}
