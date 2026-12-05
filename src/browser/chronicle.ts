// docs/design/art-gameplay-next.md phase 3 (G4): read-only illustrated chronicle across all versions.
// Tracks city founding, first contact, first battle, wonders, disasters, era transitions, lost & recaptured cities.
// Renders inside #screen-log, triggers an era-review modal on live era transitions, and renders the full timeline on gameover.
import { eraDefinitions, eraState } from '../content/eras.ts';
import { ERA_AGES } from '../content/era-honors.ts';
import { LEADERS } from '../content/leaders.ts';
import { LEGEND_WONDERS } from '../content/legend-wonders.ts';
import { DISASTER_NAMES } from '../core/disasters.ts';
import type { PlayerView, VisibleEvent } from '../core/model.ts';
import { chronicleArtUrl } from './chronicle-art.ts';
import type { ChronicleKind } from './chronicle-art.ts';
import { CIV_SEAT_COLORS, civName } from './civ-names.ts';
import { cityName, escapeHtml } from './city-names.ts';
import { visibleForeignCivIds } from './diplomacy-scene.ts';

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
  disaster: '天灾',
  eraAdvance: '世代',
  cityLost: '失城',
  cityRecaptured: '光复',
};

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
    const leaderName = leaderId ? LEADERS[leaderId].name : `文明 ${view.playerId + 1}`;
    const firstEra = eraDefinitions(view.eraProgression ?? 'simple-v1')[0];
    this.push(1, { index: 0, name: firstEra.name }, 'cityFounded', `建都「${cityName(view, hqId, view.playerId)}」`, `${leaderName}于原野立邦，开启文明新篇。`);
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
        record('cityFounded', `建立「${name}」`, `开拓队在原野扎根，${name}正式并入版图。`);
      } else if (p.type === 'LegendWonderCompleted' && p.playerId === me) {
        const wonder = LEGEND_WONDERS[p.legendId];
        const builtCityId = after.expansion?.legends?.wonders.find(item => item.legendId === p.legendId)?.cityId;
        const where = builtCityId !== undefined ? `在${cityName(after, builtCityId, me)}` : '';
        record('wonder', `奇观落成：${wonder.wonderName}`, `传说「${wonder.name}」的奇观${where}巍然耸立。`);
      } else if (p.type === 'DisasterStruck') {
        record('disaster', `天灾降临：${DISASTER_NAMES[p.kind]}`,
          `${DISASTER_NAMES[p.kind]}席卷大地，改良受损 ${p.damagedImprovements} 处，单位受伤 ${p.hurtUnitIds.length} 只。`, p.kind);
      } else if (p.type === 'EraAgeBegan' && p.playerId === me) {
        eraRecordedFromEvent = true;
        ageLabel = p.heroic ? '英雄时代' : ERA_AGES[p.age].name;
        record('eraAdvance', `步入${afterEra.name}（${ageLabel}）`, `上个世代收获 ${p.previousScore} 时代分，文明掀开新的篇章。`);
      } else if (p.type === 'CityDefected' && p.playerId === me) {
        this.lostCityIds.add(p.cityId);
        record('cityLost', `${cityName(before, p.cityId, me)}脱离`, '城市羁绊耗尽，脱离版图成为中立营地。');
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
            const wasLost = this.lostCityIds.has(cid) || before.expansion?.grievances?.lostCities[cid] !== undefined;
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
        <header class="era-review-head">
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
    root.querySelector('[data-era-review-close]')?.addEventListener('click', close);
  }
}
