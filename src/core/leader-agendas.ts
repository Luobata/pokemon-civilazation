// docs/design/art-gameplay-next.md phase 3: v28 leader agenda evaluation & small grievance nudges.
// Pure deterministic evaluation; consumes zero RNG; v27 games never execute this module.
import { AGENDA_RULES, LEADER_AGENDAS } from '../content/leader-agendas.ts';
import type { AgendaStanding } from '../content/leader-agendas.ts';
import type { LeaderId } from '../content/leaders.ts';
import { contentFor } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import { isMapUnit } from './model.ts';
import type { GameState, MapUnit } from './model.ts';
import { usesV28 } from './v28.ts';

export type AgendaViewEntry = { agendaId: LeaderId; standing: AgendaStanding; reason: string };

/** Evaluates how `targetId` stands against `leaderId`'s public agenda using only `targetId`'s own state (fog-safe when targetId === viewer). */
export function evaluateAgenda(state: GameState, leaderId: LeaderId, targetId: number, content: Content = contentFor(state.setup)): { standing: AgendaStanding; reason: string } {
  const player = state.players[targetId];
  if (!player || player.eliminated) return { standing: 'neutral', reason: '—' };
  const round = state.round;
  const ownCities = Object.values(state.cities).filter(city => city.ownerId === targetId);
  const ownCityIds = new Set(ownCities.map(city => city.id));
  const ownPokemon = Object.values(state.units).filter(isMapUnit)
    .filter((unit): unit is Extract<MapUnit, { kind: 'pokemon' }> => unit.ownerId === targetId && unit.kind === 'pokemon');
  const worldPlayer = state.expansion?.world.players[targetId];
  const improvements = Object.values(state.expansion?.improvements?.tiles ?? {}).filter(tile => tile.builtBy === targetId && !tile.damaged);
  const districts = Object.values(state.expansion?.districts?.tiles ?? {}).filter(tile => ownCityIds.has(tile.cityId));
  switch (leaderId) {
    case 'oak': {
      const documented = Object.values(worldPlayer?.pokedex ?? {}).filter(entry => entry.observed || entry.battled || entry.captured).length;
      if (documented >= 5) return { standing: 'satisfied', reason: `图鉴已记录 ${documented} 种` };
      if (round >= 15 && documented < 3) return { standing: 'violated', reason: `图鉴仅记录 ${documented} 种` };
      return { standing: 'neutral', reason: `图鉴记录 ${documented} 种` };
    }
    case 'lance': {
      const dragonOrFlying = ownPokemon.filter(unit => {
        const spec = content.species[unit.speciesId];
        return spec?.typeId === 'dragon' || spec?.typeId === 'flying' || spec?.secondaryTypeId === 'dragon' || spec?.secondaryTypeId === 'flying';
      }).length;
      if (dragonOrFlying >= 1 || ownPokemon.length >= 4) return { standing: 'satisfied', reason: dragonOrFlying ? `拥有 ${dragonOrFlying} 只龙／飞行系` : `战备 ${ownPokemon.length} 只` };
      if (round >= 15 && ownPokemon.length < 2) return { standing: 'violated', reason: `战备仅 ${ownPokemon.length} 只` };
      return { standing: 'neutral', reason: `战备 ${ownPokemon.length} 只` };
    }
    case 'jenny': {
      const wars = state.diplomacy.filter(pair => pair.status === 'war' && (pair.a === targetId || pair.b === targetId)).length;
      const totalGrievance = Object.entries(state.expansion?.grievances?.ledger ?? {})
        .filter(([pair]) => Number(pair.split(':')[1]) === targetId)
        .reduce((sum, [, entry]) => sum + entry.value, 0);
      if (wars > 0 || totalGrievance >= 30) return { standing: 'violated', reason: wars ? `正卷入 ${wars} 场战争` : `累计不满 ${totalGrievance}` };
      if (round >= 8 && wars === 0 && totalGrievance <= 10) return { standing: 'satisfied', reason: '维持和平秩序' };
      return { standing: 'neutral', reason: '局势平稳' };
    }
    case 'joy': {
      const sat = worldPlayer?.satisfaction ?? 50;
      const bigCity = ownCities.some(city => city.population >= 6);
      if (sat >= 60 || bigCity) return { standing: 'satisfied', reason: sat >= 60 ? `满意度 ${sat}` : '城邦兴旺' };
      if (sat < 40) return { standing: 'violated', reason: `满意度偏低（${sat}）` };
      return { standing: 'neutral', reason: `满意度 ${sat}` };
    }
    case 'brock': {
      const built = improvements.length + districts.length;
      if (built >= 4) return { standing: 'satisfied', reason: `已建成 ${built} 处设施` };
      if (round >= 15 && built < 2) return { standing: 'violated', reason: `仅建成 ${built} 处设施` };
      return { standing: 'neutral', reason: `已建成 ${built} 处设施` };
    }
    case 'misty': {
      const seaWorks = improvements.filter(tile => tile.kind === 'fishery' || tile.kind === 'pearlBed').length
        + districts.filter(tile => tile.kind === 'harborDistrict').length;
      const waterMons = ownPokemon.filter(unit => {
        const spec = content.species[unit.speciesId];
        return spec?.typeId === 'water' || spec?.secondaryTypeId === 'water';
      }).length;
      if (seaWorks >= 1 || waterMons >= 2) return { standing: 'satisfied', reason: seaWorks ? `水域设施 ${seaWorks} 处` : `水系主力 ${waterMons} 只` };
      if (round >= 20 && seaWorks === 0 && waterMons === 0) return { standing: 'violated', reason: '尚未涉足水域' };
      return { standing: 'neutral', reason: '水域开拓起步中' };
    }
    case 'steven': {
      const evolved = ownPokemon.filter(unit => (content.species[unit.speciesId]?.stage ?? 1) >= 2).length;
      const mines = improvements.filter(tile => tile.kind === 'mine' || tile.kind === 'stoneQuarry').length;
      if (evolved >= 1 || mines >= 2) return { standing: 'satisfied', reason: evolved ? `已进化宝可梦 ${evolved} 只` : `矿业设施 ${mines} 处` };
      if (round >= 20 && evolved === 0 && mines === 0) return { standing: 'violated', reason: '尚无进化体与矿场' };
      return { standing: 'neutral', reason: '石脉与培养进行中' };
    }
    case 'jasmine': {
      const routes = (state.expansion?.cityNetwork?.routes ?? []).filter(route => route.ownerId === targetId).length;
      const trades = Object.entries(state.expansion?.civilization.relations ?? {})
        .filter(([pair, rel]) => pair.split(':').map(Number).includes(targetId) && rel.tradeSinceRound !== null).length;
      if (routes >= 1 || trades >= 1 || player.gold >= 150) return { standing: 'satisfied', reason: routes ? `已通商路 ${routes} 条` : `国库 ${player.gold} 金` };
      if (round >= 20 && routes === 0 && trades === 0 && player.gold < 40) return { standing: 'violated', reason: '无商路且国库吃紧' };
      return { standing: 'neutral', reason: `国库 ${player.gold} 金` };
    }
    case 'giovanni': {
      const captured = Object.values(worldPlayer?.pokedex ?? {}).filter(entry => entry.captured).length;
      if (ownCities.length >= 3 || captured >= 4) return { standing: 'satisfied', reason: ownCities.length >= 3 ? `掌控 ${ownCities.length} 座城` : `已捕捉 ${captured} 种` };
      if (round >= 20 && ownCities.length <= 1) return { standing: 'violated', reason: '版图仍局限于孤城' };
      return { standing: 'neutral', reason: `城邦 ${ownCities.length} 座` };
    }
  }
}

/** Round end (v28 only): every 5 rounds starting at round 10, AI leaders nudge their grievance toward other civs based on their public agenda. */
export function resolveAgendaRound(state: GameState, content: Content = contentFor(state.setup)): void {
  const ledger = state.expansion?.grievances;
  if (!usesV28(state) || !ledger) return;
  if (state.round < AGENDA_RULES.startRound || state.round % AGENDA_RULES.intervalRounds !== 0) return;
  const alive = [...state.turnOrder].sort((a, b) => a - b).filter(id => !state.players[id].eliminated);
  for (const holder of alive) {
    const holderPlayer = state.players[holder];
    if (holderPlayer.controller !== 'ai' || !holderPlayer.leaderId) continue;
    const agenda = LEADER_AGENDAS[holderPlayer.leaderId];
    for (const target of alive) {
      if (target === holder) continue;
      const { standing } = evaluateAgenda(state, holderPlayer.leaderId, target, content);
      const pairKey = `${holder}:${target}`;
      if (standing === 'violated') {
        const entry = ledger.ledger[pairKey] ??= { value: 0, sources: [] };
        entry.value += AGENDA_RULES.violatedGrievance;
        entry.sources = [...entry.sources, { label: `议程（${agenda.name}）`, amount: AGENDA_RULES.violatedGrievance, round: state.round }].slice(-6);
      } else if (standing === 'satisfied') {
        const entry = ledger.ledger[pairKey];
        if (entry) {
          entry.value -= AGENDA_RULES.satisfiedRelief;
          if (entry.value <= 0) delete ledger.ledger[pairKey];
        }
      }
    }
  }
}

/** Fog-safe agenda standing of each living other leader toward `playerId` (depends only on `playerId`'s own state and each leader's public id). */
export function observeAgendas(state: GameState, playerId: number, content: Content = contentFor(state.setup)): Record<number, AgendaViewEntry> {
  const out: Record<number, AgendaViewEntry> = {};
  for (const player of Object.values(state.players)) {
    if (player.id === playerId || player.eliminated || !player.leaderId) continue;
    const { standing, reason } = evaluateAgenda(state, player.leaderId, playerId, content);
    out[player.id] = { agendaId: player.leaderId, standing, reason };
  }
  return out;
}
