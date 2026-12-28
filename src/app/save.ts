import { isGameplayVersion } from '../content/eras.ts';
import { gameVersions } from '../core/versions.ts';
import { createGame } from '../core/game.ts';
import type { CombatContent } from '../core/unit-classes.ts';
import { step } from '../core/step.ts';
import { GAME_CONTENT, contentFor } from '../content/units.ts';
import { isLeaderId } from '../content/leaders.ts';
import type { Content } from '../content/units.ts';
import type { Command, GameEvent, GameState } from '../core/model.ts';
import { canonicalSerialize } from '../core/snapshot.ts';
import { observe } from '../core/vision.ts';
import { hexToIndex } from '../core/hex.ts';
import type { CommandLog } from './session.ts';

export type ReplayStepObserver = {
  onStart?: (initialState: GameState, content: Content) => void;
  onStep?: (before: GameState, after: GameState, command: Command, events: readonly GameEvent[], index: number, total: number, content: Content) => void;
};

export type SaveFile = {
  formatVersion: 1; schemaVersion: GameState['schemaVersion']; rulesVersion: GameState['rulesVersion']; contentVersion: string;
  state: GameState; log: CommandLog;
};
export function serializeSave(state: GameState, log: CommandLog): string {
  return JSON.stringify({ formatVersion: 1, schemaVersion: state.schemaVersion, rulesVersion: state.rulesVersion,
    contentVersion: state.contentVersion, state, log } satisfies SaveFile, null, 2);
}
export const UNSUPPORTED_SAVE_MESSAGE = '存档版本不匹配，仅支持 v30 存档。旧版存档无法导入或迁移，请重新开局。';
export function supportsSaveRules(save: SaveFile): boolean {
  return isGameplayVersion(save?.state?.setup?.gameplayVersion) && isGameplayVersion(save?.log?.setup?.gameplayVersion);
}
/** The verified pre-fix prefix keeps its original battle results, including wild attacks at round end.
 * This option is never applied to live commands or a new branch after rewinding. */
export function replayContent(log: CommandLog, index: number, content: Content): CombatContent {
  return index < (log.legacyClassCommands ?? 0) ? { ...content, legacyClassCounters: true } : content;
}

export function deserializeSave(text: string, content?: Content, observer?: ReplayStepObserver): SaveFile {
  const save = JSON.parse(text) as SaveFile;
  if (!supportsSaveRules(save)) throw new Error(UNSUPPORTED_SAVE_MESSAGE);
  let derived: Content | undefined;
  try { derived = save?.state?.setup ? contentFor(save.state.setup) : undefined; } catch { derived = undefined; }
  const activeContent = content ?? (derived?.version === save?.contentVersion ? derived : GAME_CONTENT);
  const versions = gameVersions();
  if (save?.formatVersion !== 1 || save.schemaVersion !== versions.schemaVersion || save.rulesVersion !== versions.rulesVersion || save.contentVersion !== activeContent.version
    || save.state?.schemaVersion !== save.schemaVersion || save.state.rulesVersion !== save.rulesVersion || save.state.contentVersion !== save.contentVersion
    || save.log?.version !== 1 || save.log.schemaVersion !== save.schemaVersion || save.log.rulesVersion !== save.rulesVersion || save.log.contentVersion !== save.contentVersion) {
    throw new Error('存档版本不匹配；当前版本不支持迁移。');
  }
  const state = save.state;
  if (!Array.isArray(save.log.commands) || !Number.isSafeInteger(state.commandSeq) || state.commandSeq < 0 || state.commandSeq > save.log.commands.length
    || canonicalSerialize(state.setup) !== canonicalSerialize(save.log.setup)) throw new Error('存档状态与命令日志不匹配。');
  if (state.setup.expansionVersion !== 1 || state.expansion?.version !== 1 || save.log.commands.length > 100_000) throw new Error('扩展规则版本或日志大小无效。');
  // Earlier v30 saves had no city names. Recover them at their original founding commands,
  // before any transfers. Never accept a supplied name in place of the replayed one.
  const unnamed = Object.values(state.cities).every(city => !Object.hasOwn(city, 'name'));
  if (unnamed) save.log.legacyClassCommands = save.log.commands.length;
  const legacy = save.log.legacyClassCommands ?? 0;
  if (!Number.isSafeInteger(legacy) || legacy < 0 || legacy > save.log.commands.length) throw new Error('存档战斗日志长度无效。');
  let verified = createGame(save.log.setup, activeContent);
  observer?.onStart?.(verified, activeContent);
  const limit = state.commandSeq;
  for (let i = 0; i < limit; i++) {
    const command = save.log.commands[i]!;
    const before = verified;
    const result = step(before, command, replayContent(save.log, i, activeContent));
    if (!result.ok) throw new Error('扩展存档命令无法重放。');
    verified = result.state;
    observer?.onStep?.(before, verified, command, result.events, i, limit, activeContent);
  }
  if (unnamed) for (const [key, city] of Object.entries(state.cities)) {
    const id = Number(key);
    state.cities[id] = { ...city, name: verified.cities[id]?.name };
  }
  if (canonicalSerialize(verified) !== canonicalSerialize(state)) throw new Error('扩展存档与权威重放不匹配。');
  const memory = save.log.aiRejectedCitySites;
  if (memory !== undefined && (!Array.isArray(memory) || memory.some(site => !site || typeof site !== 'object'
    || !Number.isSafeInteger(site.playerId) || !Object.hasOwn(state.players, site.playerId)
    || !site.position || !Number.isSafeInteger(site.position.q) || !Number.isSafeInteger(site.position.r)
    || hexToIndex(site.position, state.map) === null || !Number.isSafeInteger(site.seq) || site.seq < 0))) {
    throw new Error('存档 AI 建城拒绝记忆无效：需要玩家、地图内整数坐标和非负整数命令序号。');
  }
  try {
    const human = state.setup.players.find(player => player.controller === 'human');
    if (!human) throw new Error('Missing human player');
    if (state.setup.players.some(player => (player.leaderId !== undefined && !isLeaderId(player.leaderId))
      || !state.players[player.id] || state.players[player.id].leaderId !== player.leaderId)) {
      throw new Error('Invalid or mismatched leader.');
    }
    observe(state, human.id, activeContent);
  } catch { throw new Error('存档状态不完整。'); }
  return save;
}
