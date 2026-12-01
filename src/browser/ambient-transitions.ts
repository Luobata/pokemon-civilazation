// V11 (review 3-audio-visual): day / night and weather no longer switch instantly. The game loop shows this tracker
// each PlayerView it draws; when night or a weather field changes from one view to the next, it returns non-blocking
// fade tracks. A jump (new game, load, replay: round not advancing by at most one) is adopted without a fade.
// docs/design/fullscreen-map.md phase 3: likewise tiles that come into sight from memory or are explored fade in (`reveal`;
// the 绘卷 map draws it), instead of the cloud or the parchment vanishing in one frame.
import type { PlayerView } from '../core/model.ts';
import { nightTrack, revealTrack, weatherFadeTrack } from './render/animation.ts';
import type { Track } from './render/animation.ts';
import { sceneWeather } from './render/scene.ts';
import type { SceneWeather } from './render/scene.ts';

export class AmbientTransitions {
  private last: { round: number; seq: number; night: boolean; weather: Map<string, SceneWeather>; player: number;
    tiles: PlayerView['map']['tiles']; visible: ReadonlySet<number> } | null = null;
  private serial = 0;

  reset(): void { this.last = null; }

  /**
   * Fade tracks for what changed since the previous view (none on the first view or after a jump). `reveal`: also fade in the
   * tiles that came into sight or were explored (off where the renderer does not draw it).
   */
  update(view: PlayerView, reveal = false): Track[] {
    // Night, weather and sight only change with a command: most frames return at once.
    if (this.last && this.last.seq === view.commandSeq && this.last.round === view.round) return [];
    const night = view.expansion?.eraAbilities?.night ?? false;
    const weather = new Map(sceneWeather(view).map(field => [field.key, field]));
    const visible = new Set(view.visibleTileIds);
    const last = this.last;
    this.last = { round: view.round, seq: view.commandSeq, night, weather, player: view.playerId, tiles: view.map.tiles, visible };
    if (!last || view.commandSeq < last.seq || view.round < last.round || view.round > last.round + 1) return [];
    const tracks: Track[] = [];
    if (night !== last.night) tracks.push(nightTrack(night ? 0 : 1, night ? 1 : 0));
    if (reveal && last.player === view.playerId && last.tiles.length === view.map.tiles.length) {
      const explored: number[] = [], seen: number[] = [];
      for (let index = 0; index < view.map.tiles.length; index++) if (!last.tiles[index] && view.map.tiles[index]) explored.push(index);
      for (const index of view.visibleTileIds) if (!last.visible.has(index) && last.tiles[index]) seen.push(index);
      if (explored.length || seen.length) tracks.push(revealTrack(this.serial++, explored, seen));
    }
    for (const key of weather.keys()) if (!last.weather.has(key)) tracks.push(weatherFadeTrack(key, 'in'));
    for (const [key, field] of last.weather) if (!weather.has(key)) tracks.push(weatherFadeTrack(key, 'out', field));
    return tracks;
  }
}
