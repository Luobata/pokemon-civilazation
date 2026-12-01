import { expect, test } from 'vitest';
import { GameSession } from '../../src/app/session.ts';
import type { GameSetup, PlayerView } from '../../src/core/model.ts';
import { AmbientTransitions } from '../../src/browser/ambient-transitions.ts';
import { REVEAL_FADE_MS } from '../../src/browser/render/animation.ts';
import type { AnimationFrame, Track } from '../../src/browser/render/animation.ts';

// docs/design/fullscreen-map.md: the pure parts of the desktop map's readability and memory work, on a real game's PlayerView.
const setup: GameSetup = { seed: 3, width: 24, height: 16, roundLimit: 100, expansionVersion: 1, eraProgression: 'simple-v1', gameplayVersion: 27,
  players: [{ id: 0, controller: 'human', starterId: 'bulbasaur', leaderId: 'oak' }, { id: 1, controller: 'ai', personality: 'expansion', leaderId: 'lance' }] };
const sample = (track: Track, elapsed: number) => {
  const frame: AnimationFrame = { poses: [], effects: [] };
  track.sample(elapsed, { unitPosition: () => undefined }, frame);
  return frame;
};

test('phase 3: tiles explored or come back into sight between two views fade in (only when the renderer draws it, never on a jump)', () => {
  const view = new GameSession(setup).getView();
  const unknown = view.map.tiles.findIndex(biome => biome === null), visible = view.visibleTileIds[0];
  expect(unknown).toBeGreaterThanOrEqual(0);
  // Before: one visible tile was remembered only; after: it is in sight again and an unknown tile has been explored.
  const before = { ...view, visibleTileIds: view.visibleTileIds.filter(index => index !== visible) } as PlayerView;
  const tiles = [...view.map.tiles]; tiles[unknown] = 'grassland';
  const after = { ...view, commandSeq: view.commandSeq + 1, map: { ...view.map, tiles } } as PlayerView;
  const ambient = new AmbientTransitions();
  expect(ambient.update(before, true)).toEqual([]);
  const tracks = ambient.update(after, true);
  expect(tracks).toHaveLength(1);
  const [reveal] = tracks;
  expect(reveal.blocking).toBe(false);
  expect(reveal.duration).toBe(REVEAL_FADE_MS);
  expect(REVEAL_FADE_MS).toBeGreaterThanOrEqual(200);
  expect(REVEAL_FADE_MS).toBeLessThanOrEqual(300);
  expect(sample(reveal, 0).reveal).toEqual([{ explored: [unknown], visible: [visible], alpha: 1 }]);
  const middle = sample(reveal, REVEAL_FADE_MS / 2).reveal![0].alpha;
  expect(middle).toBeGreaterThan(0); expect(middle).toBeLessThan(.5);
  expect(sample(reveal, REVEAL_FADE_MS).reveal![0].alpha).toBe(0);
  // The same change with the reveal off (pixel renderers): no track. A jump (load: commandSeq going back): none either.
  const off = new AmbientTransitions();
  off.update(before, false);
  expect(off.update(after, false)).toEqual([]);
  const jump = new AmbientTransitions();
  jump.update(after, true);
  expect(jump.update({ ...before, commandSeq: before.commandSeq - 1 } as PlayerView, true)).toEqual([]);
  // Nothing changed in sight: no reveal.
  const still = new AmbientTransitions();
  still.update(view, true);
  expect(still.update({ ...view, commandSeq: view.commandSeq + 1 } as PlayerView, true)).toEqual([]);
});
