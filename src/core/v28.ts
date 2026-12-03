// docs/design/civ-mechanics-v28.md: the v28 mechanics (fortify / alert / sleep, roads, natural disasters, gym-leader governors,
// grievances and war weariness) exist only in games whose setup asks for gameplay v28. v27 games, logs and replays never reach them.
import type { GameplayVersion } from '../content/eras.ts';

type Versioned = { setup?: { gameplayVersion?: GameplayVersion }; gameplayVersion?: GameplayVersion };
/** True for a v28 game (a GameState via `setup`, or a PlayerView via its own `gameplayVersion`). */
export function usesV28(source: Versioned): boolean {
  return (source.setup?.gameplayVersion ?? source.gameplayVersion) === 28;
}
