// docs/design/art-gameplay-next.md phase 3 (G4): read-only illustrated chronicle across all versions.
// Tracks city founding, first contact, first battle, wonders, era transitions, lost & recaptured cities.
// Renders inside #screen-log, triggers an era-review modal on live era transitions, and renders the full timeline on gameover.
import { eraDefinitions, eraState } from '../content/eras.ts';
import { ERA_AGES } from '../content/era-honors.ts';
import { LEADERS } from '../content/leaders.ts';
import { LEGEND_WONDERS } from '../content/legend-wonders.ts';
import { contentFor, contentForView, unitDefinition } from '../content/units.ts';
import type { Content } from '../content/units.ts';
import { createGame } from '../core/game.ts';
import { hexToIndex, neighbors } from '../core/hex.ts';
import { isMapUnit } from '../core/model.ts';
import type { Command, GameEvent, GameState, PlayerView, VisibleEvent } from '../core/model.ts';
import { step } from '../core/step.ts';
import { observe, projectEvents, visibleTiles } from '../core/vision.ts';
import { replayContent, type ReplayStepObserver } from '../app/save.ts';
import type { CommandLog } from '../app/session.ts';
import { chronicleArtUrl } from './chronicle-art.ts';
import type { ChronicleKind } from './chronicle-art.ts';
import { CIV_SEAT_COLORS, civName } from './civ-names.ts';
import { cityName, escapeHtml } from './city-names.ts';

// Snapshot visible terrain at founding, so later exploration never rewrites the postcard.
function cityLandscape(view: PlayerView, id: number): string {
  const city = view.economy.cities.find(item => item.id === id);
  if (!city) return '';
  return [city.position, ...neighbors(city.position, view.map)].map(hex => view.map.tiles[hexToIndex(hex, view.map)!] ?? '').join(',');
}

export type ChronicleEntry = {
  id: number;
  round: number;
  eraIndex: number;
  eraName: string;
  kind: ChronicleKind;
  title: string;
  detail: string;
  variant?: string;
};

const KIND_BADGE: Record<ChronicleKind, string> = {
  cityFounded: '建城',
  firstContact: '初逢',
  firstBattle: '首战',
  wonder: '奇观',
  eraAdvance: '世代',
  cityLost: '失城',
  cityRecaptured: '光复',
  deficit: '赤字',
};

function isChronicleRelevantEvent(event: GameEvent, humanId: number, hadFirstBattle: boolean): boolean {
  const p = event.payload;
  if (p.type === 'CityFounded') return p.playerId === humanId;
  if (p.type === 'LegendWonderCompleted') return p.playerId === humanId;
  if (p.type === 'EraAgeBegan') return p.playerId === humanId;
  if (p.type === 'CityDefected') return p.playerId === humanId;
  if (p.type === 'GoldDeficit' || p.type === 'UnitRemoved') return p.playerId === humanId;
  if (p.type === 'BattleResolved') return !hadFirstBattle || p.capturedCity;
  return false;
}

function hasNewVisibleForeignCiv(state: GameState, humanId: number, content: Content, metCivs: ReadonlySet<number>): boolean {
  let hasUnmet = false;
  for (const player of Object.values(state.players)) {
    if (player.id !== humanId && !player.eliminated && !metCivs.has(player.id)) {
      hasUnmet = true;
      break;
    }
  }
  if (!hasUnmet) return false;
  const knowledge = state.knowledge[humanId];
  if (knowledge) {
    for (const city of Object.values(knowledge.lastKnownCities)) {
      if (city.ownerId !== null && city.ownerId !== humanId && !metCivs.has(city.ownerId) && !state.players[city.ownerId]?.eliminated) {
        return true;
      }
    }
  }
  const visible = visibleTiles(state, humanId, content);
  for (const unit of Object.values(state.units)) {
    if (!isMapUnit(unit) || unit.ownerId === null || unit.ownerId === humanId || metCivs.has(unit.ownerId)) continue;
    if (state.players[unit.ownerId]?.eliminated) continue;
    const idx = hexToIndex(unit.position, state.map);
    if (idx !== null && visible.has(idx)) return true;
  }
  for (const city of Object.values(state.cities)) {
    if (city.ownerId === null || city.ownerId === humanId || metCivs.has(city.ownerId)) continue;
    if (state.players[city.ownerId]?.eliminated) continue;
    const idx = hexToIndex(city.position, state.map);
    if (idx !== null && visible.has(idx)) return true;
  }
  return false;
}

function currentEraMeta(view: PlayerView): { index: number; name: string } {
  const era = eraState(view.economy.player, view.eraProgression ?? 'simple-v1');
  return { index: era.index, name: era.current.name };
}

export class ChronicleLog {
  private list: ChronicleEntry[] = [];
  private serial = 0;
  private metCivs = new Set<number>();
  private lostCityIds = new Set<number>();
  private hadFirstBattle = false;
  private accent = '#3a7a62';
  private pendingEraReview: { eraName: string; ageLabel?: string; prevEraIndex: number; prevEraName: string; round: number } | null = null;

  reset(view: PlayerView): void {
    this.list = [];
    this.serial = 0;
    this.metCivs = new Set(visibleForeignCivIds(view));
    this.lostCityIds.clear();
    this.hadFirstBattle = false;
    this.pendingEraReview = null;
    this.accent = CIV_SEAT_COLORS[view.playerId % CIV_SEAT_COLORS.length] ?? '#3a7a62';
    // Seed founding capital entry so the chronicle always opens with the civ's beginning.
    const hqId = view.economy.player.headquartersCityId;
    const leaderId = view.economy.player.leaderId;
    const leaderName = leaderId ? LEADERS[leaderId].name : civName(view, view.playerId);
    const firstEra = eraDefinitions(view.eraProgression ?? 'simple-v1')[0];
    this.push(1, { index: 0, name: firstEra.name }, 'cityFounded', `建都「${cityName(view, hqId, view.playerId)}」`, `${leaderName}于原野立邦，开启文明新篇。`, cityLandscape(view, hqId));
  }

  private push(round: number, era: { index: number; name: string }, kind: ChronicleKind, title: string, detail: string, variant?: string): ChronicleEntry {
    const entry: ChronicleEntry = { id: ++this.serial, round, eraIndex: era.index, eraName: era.name, kind, title, detail, ...(variant ? { variant } : {}) };
    this.list.push(entry);
    return entry;
  }

  /** Records milestones from a live transition (`before` -> `after` + visible events). Never mutates game state. */
  observe(before: PlayerView, after: PlayerView, events: readonly VisibleEvent[], options: { live?: boolean } = {}): ChronicleEntry[] {
    const added: ChronicleEntry[] = [];
    const me = after.playerId;
    const beforeEra = currentEraMeta(before);
    const afterEra = currentEraMeta(after);
    const beforeOwnCities = new Set(before.economy.cities.map(c => c.id));
    const afterOwnCities = new Set(after.economy.cities.map(c => c.id));
    const record = (kind: ChronicleKind, title: string, detail: string, variant?: string) => {
      added.push(this.push(after.round, afterEra, kind, title, detail, variant));
    };

    // 1. First contact with foreign civilizations
    for (const civId of visibleForeignCivIds(after)) {
      if (this.metCivs.has(civId)) continue;
      this.metCivs.add(civId);
      record('firstContact', `初逢${civName(after, civId)}`, `在第 ${after.round} 轮首次在地图上与${civName(after, civId)}相遇。`);
    }

    // 2. Event-driven milestones
    let eraRecordedFromEvent = false;
    let ageLabel: string | undefined;
    for (const event of events) {
      const p = event.payload;
      if (p.type === 'CityFounded' && p.playerId === me) {
        const name = cityName(after, p.cityId, me);
        record('cityFounded', `建立「${name}」`, `开拓队在原野扎根，${name}正式并入版图。`, cityLandscape(after, p.cityId));
      } else if (p.type === 'LegendWonderCompleted' && p.playerId === me) {
        const wonder = LEGEND_WONDERS[p.legendId];
        const builtCityId = after.expansion?.legends?.wonders.find(item => item.legendId === p.legendId)?.cityId;
        const where = builtCityId !== undefined ? `在${cityName(after, builtCityId, me)}` : '';
        record('wonder', `奇观落成：${wonder.wonderName}`, `传说「${wonder.name}」的奇观${where}巍然耸立。`);
      } else if (p.type === 'EraAgeBegan' && p.playerId === me) {
        eraRecordedFromEvent = true;
        ageLabel = p.heroic ? '英雄时代' : ERA_AGES[p.age].name;
        record('eraAdvance', `步入${afterEra.name}（${ageLabel}）`, `上个世代收获 ${p.previousScore} 时代分，文明掀开新的篇章。`);
      } else if (p.type === 'CityDefected' && p.playerId === me) {
        this.lostCityIds.add(p.cityId);
        record('cityLost', `${cityName(before, p.cityId, me)}脱离`, '城市羁绊耗尽，脱离版图成为中立营地。');
      } else if (p.type === 'GoldDeficit' && p.playerId === me) {
        record('deficit', `国库赤字（第 ${p.deficitRounds} 轮）`, `国库降至 ${p.gold} 金，进入破产状态，无法新训宝可梦。`);
      } else if (p.type === 'UnitRemoved' && p.playerId === me && p.reason === 'deficitDisbanded') {
        const gone = before.units.find(u => u.id === p.unitId) ?? before.recoveringUnits.find(u => u.id === p.unitId);
        const label = gone ? unitDefinition(gone, contentForView(before)).name : `单位 #${p.unitId}`;
        record('deficit', `赤字遣散：${label}`, `因国库持续赤字无法支付维护费，${label}被遣散。`);
      } else if (p.type === 'BattleResolved') {
        const attacker = before.units.find(u => u.id === p.attackerId) ?? after.units.find(u => u.id === p.attackerId);
        const defenderUnit = p.target.kind === 'unit' ? (before.units.find(u => u.id === p.target.id) ?? after.units.find(u => u.id === p.target.id)) : null;
        const involvesMe = attacker?.ownerId === me
          || defenderUnit?.ownerId === me
          || (p.target.kind === 'city' && (beforeOwnCities.has(p.target.id) || afterOwnCities.has(p.target.id)));
        if (involvesMe && !this.hadFirstBattle) {
          this.hadFirstBattle = true;
          record('firstBattle', '初启战端', `第 ${after.round} 轮迎来本局首场交锋，造成 ${p.damage} 点伤害。`);
        }
        if (p.target.kind === 'city' && p.capturedCity) {
          const cid = p.target.id;
          if (beforeOwnCities.has(cid) && !afterOwnCities.has(cid)) {
            this.lostCityIds.add(cid);
            record('cityLost', `${cityName(before, cid, me)}失守`, `城防告破，${cityName(before, cid, me)}落入他人之手。`);
          } else if (!beforeOwnCities.has(cid) && afterOwnCities.has(cid)) {
            const wasLost = this.lostCityIds.has(cid);
            if (wasLost) {
              this.lostCityIds.delete(cid);
              record('cityRecaptured', `光复「${cityName(after, cid, me)}」`, `大军重夺故土，${cityName(after, cid, me)}重归麾下。`);
            }
          }
        }
      }
    }

    // 3. ReclaimCity (peaceful recapture of a lost neutral city)
    for (const cid of [...this.lostCityIds]) {
      if (!beforeOwnCities.has(cid) && afterOwnCities.has(cid)) {
        this.lostCityIds.delete(cid);
        record('cityRecaptured', `光复「${cityName(after, cid, me)}」`, `${cityName(after, cid, me)}重归版图。`);
      }
    }

    // 4. Era index increase even when EraAgeBegan isn't emitted
    if (!eraRecordedFromEvent && afterEra.index > beforeEra.index) {
      record('eraAdvance', `步入${afterEra.name}`, `第 ${after.round} 轮，文明从${beforeEra.name}迈入${afterEra.name}。`);
    }

    if (options.live && (eraRecordedFromEvent || afterEra.index > beforeEra.index)) {
      this.pendingEraReview = { eraName: afterEra.name, ageLabel, prevEraIndex: beforeEra.index, prevEraName: beforeEra.name, round: after.round };
    }
    return added;
  }

  /**
   * Creates a single-pass replay observer that attaches to `deserializeSave` / `replay` with zero extra `step()`
   * work and only calls `observe()` on boundaries where a chronicle milestone or first contact actually happens.
   */
  createReplayObserver(): ReplayStepObserver {
    let humanId = 0;
    let initialized = false;
    let batchStartState: GameState | null = null;
    let batchStartView: PlayerView | null = null;
    let lastEraIndex = 0;
    let batchRawSteps: Array<{ before: GameState; after: GameState; events: readonly GameEvent[] }> = [];

    const ensureInit = (state: GameState, content: Content) => {
      if (initialized) return;
      initialized = true;
      batchStartState = state;
      batchStartView = observe(state, humanId, content);
      this.reset(batchStartView);
      lastEraIndex = eraState(state.players[humanId]!, state.setup.eraProgression ?? 'simple-v1').index;
    };

    return {
      onStart: (initialState, content) => {
        humanId = initialState.setup.players.find(player => player.controller === 'human')?.id ?? initialState.setup.players[0]?.id ?? 0;
        initialized = false;
        batchStartState = null;
        batchStartView = null;
        batchRawSteps = [];
        if (initialState.activePlayerId === humanId || initialState.outcome) {
          ensureInit(initialState, content);
        }
      },
      onStep: (before, after, command: Command, events, index, total, content) => {
        if (!initialized) {
          if (after.activePlayerId === humanId || after.outcome || index === total - 1) {
            ensureInit(after, content);
          }
          return;
        }
        if (events.some(event => isChronicleRelevantEvent(event, humanId, this.hadFirstBattle))) {
          batchRawSteps.push({ before, after, events });
        }
        const isHumanAction = command.actorId === humanId && command.action.type !== 'EndTurn';
        const returnedToHuman = after.activePlayerId === humanId && before.activePlayerId !== humanId;
        const humanTurnRolled = command.actorId === humanId && command.action.type === 'EndTurn' && after.activePlayerId === humanId;
        const isLast = index === total - 1;
        if (!isHumanAction && !returnedToHuman && !humanTurnRolled && !isLast) return;

        const nextEraIndex = eraState(after.players[humanId]!, after.setup.eraProgression ?? 'simple-v1').index;
        const eraChanged = nextEraIndex > lastEraIndex;
        const maybeReclaimed = this.lostCityIds.size > 0 && [...this.lostCityIds].some(cid => after.cities[cid]?.ownerId === humanId);
        const newContact = hasNewVisibleForeignCiv(after, humanId, content, this.metCivs);

        if (batchRawSteps.length > 0 || eraChanged || maybeReclaimed || newContact) {
          const prevView = batchStartView ?? observe(batchStartState!, humanId, content);
          const afterView = observe(after, humanId, content);
          const projected: VisibleEvent[] = [];
          for (const item of batchRawSteps) {
            const p = projectEvents(item.before, item.after, item.events, humanId, content);
            if (p.length) projected.push(...p);
          }
          this.observe(prevView, afterView, projected, { live: false });
          batchStartView = afterView;
        } else {
          batchStartView = null;
        }
        batchStartState = after;
        lastEraIndex = nextEraIndex;
        batchRawSteps = [];
      },
    };
  }

  /** Replaces this chronicle's state with a staged instance (used after `deserializeSave` succeeds). */
  adopt(other: ChronicleLog): void {
    this.list = [...other.list];
    this.serial = other.serial;
    this.metCivs = new Set(other.metCivs);
    this.lostCityIds = new Set(other.lostCityIds);
    this.hadFirstBattle = other.hadFirstBattle;
    this.accent = other.accent;
    this.pendingEraReview = other.pendingEraReview;
  }

  /**
   * Reconstructs chronicle milestones and met-civilization history by replaying `log` up to `through`
   * at the same human-turn boundaries as live play. Backward-compatible with all existing save files.
   */
  rebuildFromLog(log: CommandLog, through = log.commands.length, content: Content = contentFor(log.setup)): { metCivs: Set<number> } {
    const limit = Math.max(0, Math.min(through, log.commands.length));
    const observer = this.createReplayObserver();
    let state = createGame(log.setup, content);
    observer.onStart?.(state, content);
    for (let i = 0; i < limit; i += 1) {
      const command = log.commands[i]!;
      const prevState = state;
      const result = step(prevState, command, replayContent(log, i, content));
      if (!result.ok) break;
      state = result.state;
      observer.onStep?.(prevState, state, command, result.events, i, limit, content);
    }
    return { metCivs: new Set(this.metCivs) };
  }

  metCivIds(): ReadonlySet<number> {
    return this.metCivs;
  }

  entries(): readonly ChronicleEntry[] {
    return this.list;
  }

  entriesForEra(eraIndex: number): readonly ChronicleEntry[] {
    return this.list.filter(entry => entry.eraIndex === eraIndex);
  }

  hasEraReview(): boolean {
    return this.pendingEraReview !== null;
  }

  dismissEraReview(): void {
    this.pendingEraReview = null;
    this.renderEraReview();
  }

  /** Renders timeline cards HTML (reused in #screen-log, era review modal and gameover dialog). */
  timelineMarkup(items: readonly ChronicleEntry[] = this.list, compact = false): string {
    if (!items.length) return '<p class="chronicle-empty">尚无大事记。</p>';
    return `<ol class="chronicle-list${compact ? ' is-compact' : ''}">${items.map(entry => {
      const art = chronicleArtUrl(entry.kind, entry.variant ?? '', this.accent);
      return `<li class="chronicle-item kind-${entry.kind}" data-chronicle-kind="${entry.kind}">
        <figure class="chronicle-thumb"><img src="${art}" width="144" height="90" alt="${escapeHtml(entry.title)}插画"></figure>
        <div class="chronicle-copy">
          <div class="chronicle-head"><span class="chronicle-badge">${KIND_BADGE[entry.kind]}</span><span class="chronicle-round">第 ${entry.round} 轮 · ${escapeHtml(entry.eraName)}</span></div>
          <strong>${escapeHtml(entry.title)}</strong>
          <p>${escapeHtml(entry.detail)}</p>
        </div>
      </li>`;
    }).join('')}</ol>`;
  }

  /** Renders the chronicle subpanel inside #screen-log. */
  renderLogPanel(): void {
    const root = document.querySelector<HTMLElement>('#chronicle-panel');
    if (!root) return;
    const latestFirst = [...this.list].reverse();
    root.innerHTML = `<div class="subpanel-head"><strong>文明编年史</strong><span>共 ${this.list.length} 笔大事</span></div>${this.timelineMarkup(latestFirst)}`;
  }

  /** Renders the era-transition review overlay in #era-review-root when pending. */
  renderEraReview(onClose?: () => void): void {
    const root = document.querySelector<HTMLElement>('#era-review-root');
    if (!root) return;
    const review = this.pendingEraReview;
    if (!review) { root.innerHTML = ''; return; }
    const highlights = this.entriesForEra(review.prevEraIndex);
    const items = highlights.length ? highlights : this.list.slice(-4);
    root.innerHTML = `<div class="era-review-overlay" id="era-review" role="dialog" aria-modal="true" aria-labelledby="era-review-title">
      <div class="era-review-backdrop" data-era-review-close></div>
      <article class="era-review-card">
        <header class="era-review-head"><button type="button" class="panel-dismiss" data-era-review-close aria-label="关闭世代回顾">×</button>
          <p class="eyebrow">世代更替 · 第 ${review.round} 轮</p>
          <h2 id="era-review-title">步入${escapeHtml(review.eraName)}${review.ageLabel ? ` · ${escapeHtml(review.ageLabel)}` : ''}</h2>
          <p class="era-review-sub">回望「${escapeHtml(review.prevEraName)}」留下的足迹：</p>
        </header>
        <div class="era-review-body">${this.timelineMarkup(items, true)}</div>
        <footer class="era-review-actions"><button type="button" id="era-review-close" class="primary">继续征程</button></footer>
      </article>
    </div>`;
    const close = () => { this.dismissEraReview(); onClose?.(); };
    root.querySelector('#era-review-close')?.addEventListener('click', close);
    root.querySelectorAll('[data-era-review-close]').forEach(el => el.addEventListener('click', close));
  }
}

function visibleForeignCivIds(view: PlayerView): number[] {
  const seen = new Set<number>();
  for (const unit of view.units) if (unit.ownerId !== null && unit.ownerId !== view.playerId) seen.add(unit.ownerId);
  for (const city of view.cities) if (city.ownerId !== null && city.ownerId !== view.playerId) seen.add(city.ownerId);
  for (const city of Object.values(view.knowledge.lastKnownCities)) if (city.ownerId !== null && city.ownerId !== view.playerId) seen.add(city.ownerId);
  return [...seen].filter(id => {
    const civ = view.civilizations.find(item => item.id === id);
    return civ !== undefined && !civ.eliminated;
  }).sort((a, b) => a - b);
}
