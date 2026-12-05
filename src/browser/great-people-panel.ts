// docs/design/art-gameplay-next.md phase 4 (G5, v28): Named Great People world-screen UI.
// Renders the 5-category competitive Great People pool with original procedural 绘卷 cards,
// recruit / pass / activate controls, race standings and global Hall of Fame.
import { GREAT_PEOPLE_BY_ID, GREAT_PEOPLE_RULES, GREAT_PERSON_CATEGORIES, GREAT_PERSON_CATEGORY_INFO } from '../content/great-people.ts';
import type { Command, PlayerView } from '../core/model.ts';
import { civOrYou } from './civ-names.ts';
import { cityName, escapeHtml } from './city-names.ts';
import { greatPersonCardArt } from './great-people-art.ts';

export function greatPeopleCardMarkup(
  view: PlayerView,
  selectedCityId: number | null,
  button: (label: string, action: Command['action'], available?: boolean, title?: string) => string,
  card: (id: string, title: string, body: string) => string,
): string {
  const gp = view.expansion?.greatPeople;
  if (!gp) return '';
  const player = view.economy.player;
  const city = view.economy.cities.find(c => c.id === selectedCityId) ?? view.economy.cities[0];
  const civ = view.expansion!.civilization;
  const faith = civ.player;
  const canOffer = Boolean(city && !faith.offeredThisRoundByCity[city.id] && civ.sanctuaries.some(site => site.ownerId === player.id));

  const offeringBar = `<div class="gp-offering-bar">
    <span>供奉点 <b>${faith.offeringPoints}</b> · 每次供奉额外令全五类伟人点 +${GREAT_PEOPLE_RULES.offeringBonusPoints}</span>
    ${city ? button('供奉食物', { type: 'MakeOffering', cityId: city.id, resource: 'food' }, canOffer && city.food >= 10)
      + button('供奉金币', { type: 'MakeOffering', cityId: city.id, resource: 'gold' }, canOffer && player.gold >= 20) : ''}
  </div>`;

  const ownedHtml = gp.owned.length
    ? `<div class="gp-owned-section"><h4>已招募 · 待发动（${gp.owned.length}）</h4><div class="gp-grid">${gp.owned.map(id => {
      const person = GREAT_PEOPLE_BY_ID[id];
      if (!person) return '';
      const cat = GREAT_PERSON_CATEGORY_INFO[person.category];
      const targetLabel = person.needsCity && city ? `发动于 ${cityName(view, city.id)}` : '立即发动';
      const action: Command['action'] = person.needsCity && city
        ? { type: 'ActivateGreatPerson', personId: person.id, cityId: city.id }
        : { type: 'ActivateGreatPerson', personId: person.id };
      return `<article class="gp-card is-owned" data-gp-owned="${person.id}" style="--gp-accent:${person.accent}">
        <figure class="gp-art"><img src="${greatPersonCardArt(person)}" width="280" height="160" alt="${escapeHtml(person.name)}绘卷卡面"></figure>
        <div class="gp-body">
          <div class="gp-head"><span class="gp-cat">${cat.name}</span><strong>${escapeHtml(person.name)}</strong><small>${escapeHtml(person.title)}</small></div>
          <p class="gp-bio">${escapeHtml(person.bio)}</p>
          <p class="gp-effect">${escapeHtml(person.effectText)}</p>
          <div class="gp-actions">${button(targetLabel, action, !person.needsCity || Boolean(city))}</div>
        </div>
      </article>`;
    }).join('')}</div></div>`
    : '';

  const raceHtml = `<div class="gp-grid" id="great-people-grid">${GREAT_PERSON_CATEGORIES.map(category => {
    const cat = GREAT_PERSON_CATEGORY_INFO[category];
    const currentId = gp.current[category];
    const pts = gp.points[category] ?? 0;
    const rate = gp.rates[category] ?? 0;
    const standings = (gp.standings[category] ?? [])
      .map(entry => `<span class="${entry.playerId === view.playerId ? 'is-me' : ''}">${escapeHtml(civOrYou(view, entry.playerId))} ${entry.points}</span>`)
      .join('');
    if (!currentId) {
      return `<article class="gp-card is-exhausted" data-gp-category="${category}" style="--gp-accent:${cat.color}">
        <div class="gp-body"><div class="gp-head"><span class="gp-cat">${cat.name}</span><strong>已全部招募</strong></div>
        <p class="gp-bio">本类别全部 4 位伟人已归属诸邦。</p></div></article>`;
    }
    const person = GREAT_PEOPLE_BY_ID[currentId]!;
    const passed = gp.passed[category] === currentId;
    const ready = !passed && pts >= person.cost;
    const pct = Math.min(100, Math.round(pts * 100 / Math.max(1, person.cost)));
    const hasNext = person.order < 3;
    return `<article class="gp-card${ready ? ' is-ready' : ''}" data-gp-category="${category}" data-gp-id="${person.id}" style="--gp-accent:${person.accent}">
      <figure class="gp-art"><img src="${greatPersonCardArt(person)}" width="280" height="160" alt="${escapeHtml(person.name)}绘卷卡面"></figure>
      <div class="gp-body">
        <div class="gp-head"><span class="gp-cat">${cat.name}</span><strong>${escapeHtml(person.name)}</strong><small>${escapeHtml(person.title)}</small></div>
        <p class="gp-bio">${escapeHtml(person.bio)}</p>
        <p class="gp-effect">${escapeHtml(person.effectText)}</p>
        <div class="gp-meter" title="${cat.sourceHint}">
          <div class="gp-meter-bar"><span style="width:${pct}%"></span></div>
          <small><b>${pts}/${person.cost}</b>（+${rate}/轮）</small>
        </div>
        <div class="gp-standings" aria-label="各文明竞争进度">${standings}</div>
        <div class="gp-actions">
          ${button(passed ? '已略过' : `招募 ${person.name}`, { type: 'RecruitGreatPerson', category }, ready)}
          ${hasNext ? button('略过', { type: 'PassGreatPerson', category }, ready, '保留点数，等待下一位伟人登场') : ''}
        </div>
      </div>
    </article>`;
  }).join('')}</div>`;

  const hallHtml = gp.claimed.length
    ? `<details class="gp-hall"><summary>伟人名人堂（${gp.claimed.length}）</summary><ul>${[...gp.claimed].reverse().map(entry => {
      const person = GREAT_PEOPLE_BY_ID[entry.personId];
      return `<li>第 ${entry.round} 轮 · ${escapeHtml(civOrYou(view, entry.playerId))} 招募了 <b>${escapeHtml(person?.name ?? entry.personId)}</b>（${escapeHtml(person?.title ?? '')}）${entry.activatedRound !== null ? ` · 第 ${entry.activatedRound} 轮发动` : ' · 待命'}</li>`;
    }).join('')}</ul></details>`
    : '';

  return card('s23-great-people', '具名伟人竞争池（v28）',
    `<p>五类具名伟人先到先得：点数来自城市建筑、设施区、商路、大赛馆与供奉。招募后进入待命，点击即可发动独特效果。</p>${offeringBar}${ownedHtml}${raceHtml}${hallHtml}`);
}
