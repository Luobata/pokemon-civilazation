import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLeaderId, LEADER_IDS } from '../../src/content/leaders.ts';
import type { LeaderId } from '../../src/content/leaders.ts';
import { stableSeed } from '../../src/content/stable-seed.ts';
import { STARTER_IDS } from '../../src/content/units.ts';
import type { StarterId } from '../../src/content/units.ts';
import type { AiPersonality } from '../../src/core/model.ts';
import type { ArenaStyleConfig, ArenaStyleId, SeatSpec } from './types.ts';

export const ARENA_STYLE_IDS: readonly ArenaStyleId[] = ['conquest', 'science', 'faith', 'economy', 'diplomacy'];
const PERSONALITIES: readonly AiPersonality[] = ['expansion', 'aggressive', 'conservative'];
const STYLES_DIR = join(dirname(fileURLToPath(import.meta.url)), 'styles');

const cache = new Map<ArenaStyleId, ArenaStyleConfig>();

export function isArenaStyleId(value: string): value is ArenaStyleId {
  return (ARENA_STYLE_IDS as readonly string[]).includes(value);
}

export function styleFilePath(id: ArenaStyleId): string {
  return join(STYLES_DIR, `${id}.json`);
}

export function loadStyle(id: ArenaStyleId): ArenaStyleConfig {
  const existing = cache.get(id);
  if (existing) return existing;
  const parsed = JSON.parse(readFileSync(styleFilePath(id), 'utf8')) as ArenaStyleConfig;
  if (parsed.id !== id) throw new Error(`Style file ${id}.json has mismatched id "${parsed.id}".`);
  cache.set(id, parsed);
  return parsed;
}

export function loadAllStyles(): Record<ArenaStyleId, ArenaStyleConfig> {
  return Object.fromEntries(ARENA_STYLE_IDS.map(id => [id, loadStyle(id)])) as Record<ArenaStyleId, ArenaStyleConfig>;
}

/**
 * Parse a comma-separated seat specification list.
 * Formats:
 * - agent[:style[:leaderId[:starterId]]]
 * - ai[:personality[:leaderId]]
 * Examples:
 * - "agent:conquest,agent:science"
 * - "agent:faith:joy:bulbasaur,ai:aggressive:lance,ai:expansion"
 *
 * S12: When `leaderId` (or `starterId`) is omitted, defaults are chosen solely from
 * `(seed, seatId)` independent of `style` so opponents cannot infer a seat's style from its public leader.
 */
export function parseSeatSpecs(specText: string, options: { seed?: number } = {}): SeatSpec[] {
  const items = specText.split(',').map(part => part.trim()).filter(Boolean);
  if (items.length < 2 || items.length > 4) {
    throw new Error(`Expected 2–4 seats in --seats, got ${items.length} ("${specText}").`);
  }
  const usedLeaders = new Set<LeaderId>();
  const pickUnusedLeader = (offset: number): LeaderId => {
    for (let i = 0; i < LEADER_IDS.length; i++) {
      const candidate = LEADER_IDS[(offset + i) % LEADER_IDS.length]!;
      if (!usedLeaders.has(candidate)) {
        usedLeaders.add(candidate);
        return candidate;
      }
    }
    return LEADER_IDS[offset % LEADER_IDS.length]!;
  };
  const leaderOffsetFor = (seatId: number): number => (
    options.seed !== undefined
      ? Math.abs(stableSeed(options.seed, seatId, 'arena-leader')) % LEADER_IDS.length
      : seatId
  );
  const starterFor = (seatId: number): StarterId => (
    STARTER_IDS[(
      options.seed !== undefined
        ? Math.abs(stableSeed(options.seed, seatId, 'arena-starter'))
        : seatId
    ) % STARTER_IDS.length]!
  );

  // Reserve explicitly specified leaders first so auto-assigned earlier seats never collide with later explicit picks.
  for (const raw of items) {
    const explicitLeader = raw.split(':')[2]?.trim();
    if (explicitLeader && isLeaderId(explicitLeader)) usedLeaders.add(explicitLeader);
  }

  return items.map((raw, seatId): SeatSpec => {
    const parts = raw.split(':').map(part => part.trim());
    const kind = parts[0];
    if (kind === 'agent') {
      const styleRaw = parts[1] || '';
      let style: ArenaStyleId | null = null;
      if (styleRaw) {
        if (!isArenaStyleId(styleRaw)) {
          throw new Error(`Seat ${seatId}: unknown style "${styleRaw}". Valid styles: ${ARENA_STYLE_IDS.join(', ')}.`);
        }
        style = styleRaw;
      }
      let leaderId: LeaderId;
      if (parts[2]) {
        if (!isLeaderId(parts[2])) {
          throw new Error(`Seat ${seatId}: unknown leader "${parts[2]}". Valid leaders: ${LEADER_IDS.join(', ')}.`);
        }
        leaderId = parts[2];
        usedLeaders.add(leaderId);
      } else {
        leaderId = pickUnusedLeader(leaderOffsetFor(seatId));
      }
      let starterId: StarterId;
      if (parts[3]) {
        if (!(STARTER_IDS as readonly string[]).includes(parts[3])) {
          throw new Error(`Seat ${seatId}: unknown starter "${parts[3]}". Valid starters: ${STARTER_IDS.join(', ')}.`);
        }
        starterId = parts[3] as StarterId;
      } else {
        starterId = starterFor(seatId);
      }
      const name = `Agent-${seatId}`;
      return { seatId, controller: 'agent', name, style, leaderId, starterId };
    }
    if (kind === 'ai') {
      const personalityRaw = parts[1] || PERSONALITIES[seatId % PERSONALITIES.length];
      if (!(PERSONALITIES as readonly string[]).includes(personalityRaw)) {
        throw new Error(`Seat ${seatId}: unknown AI personality "${personalityRaw}". Valid: ${PERSONALITIES.join(', ')}.`);
      }
      const personality = personalityRaw as AiPersonality;
      let leaderId: LeaderId;
      if (parts[2]) {
        if (!isLeaderId(parts[2])) {
          throw new Error(`Seat ${seatId}: unknown leader "${parts[2]}". Valid leaders: ${LEADER_IDS.join(', ')}.`);
        }
        leaderId = parts[2];
        usedLeaders.add(leaderId);
      } else {
        leaderId = pickUnusedLeader(leaderOffsetFor(seatId));
      }
      return { seatId, controller: 'ai', name: `AI-${seatId}`, style: null, personality, leaderId };
    }
    throw new Error(`Seat ${seatId}: expected "agent..." or "ai...", got "${raw}".`);
  });
}
