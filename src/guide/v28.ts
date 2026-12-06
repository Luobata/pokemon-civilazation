// Guide chapters for the v28 mechanics (docs/design/civ-mechanics-v28.md). v28 is opt-in on the new-game menu (玩法版本); every rule
// here applies only to such games.
import { DISASTER_RULES, disasterEffectText } from '../core/disasters.ts';
import { ROAD_RULES } from '../core/roads.ts';
import { GRIEVANCE_RULES, WEARINESS_RULES } from '../core/grievances.ts';
import { GOVERNOR_IDS, GOVERNOR_RULES, GOVERNORS, governorEffectText } from '../content/governors.ts';
import { GREAT_PEOPLE_RULES, GREAT_PERSON_CATEGORIES, GREAT_PERSON_CATEGORY_INFO } from '../content/great-people.ts';
import { AGENDA_RULES, LEADER_AGENDAS } from '../content/leader-agendas.ts';
import { LEADER_IDS, LEADERS } from '../content/leaders.ts';
import { NEST_GROWTH_RULES, NEST_TIER_NAMES } from '../core/nest-growth.ts';
import { STANCE_RULES } from '../core/stances.ts';
import type { GuideSection } from './sections.ts';

const percent = (permille: number) => Math.round((1000 / permille - 1) * 100);

export const V28_SECTIONS: readonly GuideSection[] = [
  { id: 'v28-stances', group: '宝可梦与战斗', title: '驻守、警戒与休眠', badge: 'v28 实验', html: `
    <p>新游戏菜单「玩法版本」选 v28 后可用。选中自己的单位，在单位操作条里下达长期命令：</p>
    <ul>
      <li><strong>驻守</strong>（<kbd>H</kbd>，只有宝可梦）：原地驻守，结束本回合。下回合起被攻击时防御约 +${percent(STANCE_RULES.fortifyFirstPermille)}%，第 2 回合起约 +${percent(STANCE_RULES.fortifyFullPermille)}%（战斗预览里写作「驻守」）。反击时不计。</li>
      <li><strong>警戒</strong>（<kbd>V</kbd>）：不再排进待命单位；视野里出现交战方单位或暴走宝可梦时，回合结束自动醒来。</li>
      <li><strong>休眠</strong>（<kbd>Z</kbd>）：不再排进待命单位，直到你选中它按「唤醒」。</li>
    </ul>
    <p>对单位下任何其他命令（移动、攻击、改良……）都会取消它的长期命令。地图上单位徽章顶部的小标记：盾牌（圆点是驻守了几回合）、眼睛、Zz。AI 也会让守城和守山地森林的宝可梦驻守。</p>` },
  { id: 'v28-roads', group: '世界', title: '道路', badge: 'v28 实验', html: `
    <p>v28 对局里，<strong>商队</strong>走过的陆地格会留下道路；开通商路时，两座城市之间最省力的陆路会整条铺上道路。道路属于铺路的文明，城市格本身也算道路。</p>
    <ul>
      <li>从道路（或城市）走到相邻的道路（或城市），地形消耗减半，向下取整，至少 1：森林、山地、雪地 2 → 1，丘陵森林 3 → 1。草原和沙漠本来就是 1，幽灵系处处都是 1，不受影响。</li>
      <li><strong>1 级道路</strong>过河仍加 1；铺路的文明进入第三世代后，回合结束时它的道路全部升为 <strong>2 级</strong>，过河不再加罚。</li>
      <li>交战时，敌方宝可梦站在对方领地内、没有完好改良的道路格上，可以「掠夺」拆掉这段道路，得 ${ROAD_RULES.pillageGold} 金币。</li>
      <li>道路是地图特征：自己的道路始终知道，别人的道路在视野里看得见，离开视野后按最后看见的样子记在纸上（墨线虚线）。移动范围和「前往」路线都按你知道的道路计算，AI 也一样。</li>
    </ul>` },
  { id: 'v28-disasters', group: '世界', title: '自然灾害', badge: 'v28 实验', html: `
    <p>v28 新游戏菜单的「自然灾害」可选关 / 低（每轮约 1/${DISASTER_RULES.chance.low} 的机会）/ 中（约 1/${DISASTER_RULES.chance.medium}），默认低。灾害由对局自己的随机数决定，重放一模一样。</p>
    <p>灾害总是<strong>提前一轮预告</strong>：受灾区外缘画柔和警示轮廓、中心有警示标（火 / 洪 / 雪 / 沙）与画面预兆，通知写明在第几轮结束时发生。看得见受灾区、或受灾区碰到你领地时才会收到预告。</p>
    <ul>
      <li><strong>火山喷发</strong>：${disasterEffectText('eruption')}</li>
      <li><strong>河流泛滥</strong>：${disasterEffectText('flood')}</li>
      <li><strong>暴风雪 / 沙暴</strong>：${disasterEffectText('blizzard')}</li>
    </ul>
    <p>沃土是地块的长期特征（同一格最多食物 +${DISASTER_RULES.soilCap}），地图上画成细密的灰点（火山灰）或棕点（河泥）。灾害伤害不会击倒单位。AI 会在预告期内撤出受灾区，选址时也会看沃土、河流和火山。</p>` },
  { id: 'v28-governors', group: '文明发展', title: '馆主（总督）', badge: 'v28 实验', html: `
    <p>v28 对局里，五位道馆馆主可以派驻到你的城市坐镇。<strong>任命点</strong>：开局 ${GOVERNOR_RULES.startPoints} 点，每采纳一部规章 +1，每进入一个新世代 +1。第一次派驻（招募）花 ${GOVERNOR_RULES.recruitCost} 点，升到 1 级花 ${GOVERNOR_RULES.promoteCost[1]} 点，升到 2 级、3 级各花 ${GOVERNOR_RULES.promoteCost[2]} 点（最高 ${GOVERNOR_RULES.maxLevel} 级）。</p>
    <p>一城一位。新任 ${GOVERNOR_RULES.newArrival} 轮到任；改派免费，路上要 ${GOVERNOR_RULES.moveBase} 轮再加每 ${GOVERNOR_RULES.travelTiles} 格 1 轮。到任后才生效，并让这座城的羁绊每轮 +${GOVERNOR_RULES.seatedBond}；城市易主时馆主回到待命。在城市面板「详情」里任命和升级；地图上城市旗帜右下角的红色印章就是馆主（半透明表示还在路上）。</p>
    <ul>${GOVERNOR_IDS.map(id => `<li><strong>${GOVERNORS[id].name}</strong>（${GOVERNORS[id].role}）：${GOVERNORS[id].levels.map((effect, k) => `${k === 0 ? '基础' : `${k} 级`} ${governorEffectText(effect)}`).join('；')}</li>`).join('')}</ul>
    <p>已到任的馆主对看得见这座城的人是公开的（攻城预览里写作「馆主坐镇」）；任命点和待命的馆主只有你自己知道。AI 会按前线、首都、产能、商路给城市派人。</p>` },
  { id: 'v28-grievances', group: '文明发展', title: '不满值、宣战理由与厌战', badge: 'v28 实验', html: `
    <p><strong>不满值</strong>：伤害别人的行为会让受害方对你积累不满，其他文明也会记一半。每轮结束每条不满 −${GRIEVANCE_RULES.decay}。外交面板每一行写着对方对你、你对对方的不满，鼠标悬停可以看来源。</p>
    <ul>
      <li>宣战：突袭 +${GRIEVANCE_RULES.declare.surprise}；先<strong>谴责</strong>、满 ${GRIEVANCE_RULES.denounceWait} 轮后再宣战算正式宣战 +${GRIEVANCE_RULES.declare.formal}；对方占着你的失城（夺回失城）或正在和你的盟友交战（保护盟友）+${GRIEVANCE_RULES.declare.reclaim}。宣战按钮上会写明这次算哪一种。</li>
      <li>占领城市 +${GRIEVANCE_RULES.capture}；背弃同盟 +${GRIEVANCE_RULES.betrayal}；谴责让被谴责方 +${GRIEVANCE_RULES.denounce}（同一个对象 ${GRIEVANCE_RULES.denounceCooldown} 轮内只能谴责一次，谴责是公开的）。</li>
    </ul>
    <p><strong>厌战</strong>：每场进行中的战争每轮 +${WEARINESS_RULES.perWar}，交战中自己的单位被击倒 +${WEARINESS_RULES.knockdown}，丢一座城 +${WEARINESS_RULES.cityLost}；完全和平时每轮 −${WEARINESS_RULES.peaceRecovery}。每 ${WEARINESS_RULES.satisfactionStep} 点厌战让满意度每轮多掉 1（最多 ${WEARINESS_RULES.satisfactionMax}）；厌战最高 ${WEARINESS_RULES.max}。</p>
    <p>停战时任一方厌战 ≥ ${WEARINESS_RULES.truceAt}，算作厌战停战：此后 ${WEARINESS_RULES.truceRounds} 轮内这两个文明不能互相宣战（外交面板里显示为冷却）。</p>
    <p>AI 会先谴责再宣战；厌战到 ${WEARINESS_RULES.aiPeace} 时即使没丢城也愿意停战；对某个文明不满很深时，更愿意和它的敌人结盟。你只看得到和自己有关的不满；别人之间的不满看不到。</p>
    <p><strong>领袖议程与外交会面</strong>：每位领袖都有一项公开议程，从第 ${AGENDA_RULES.startRound} 轮起每 ${AGENDA_RULES.intervalRounds} 轮检视一次——违背会令该 AI 领袖对你的不满 +${AGENDA_RULES.violatedGrievance}，满足则缓和 ${AGENDA_RULES.satisfiedRelief} 点。初次会面、宣战、谴责、停战与结盟时，领袖会出场对话并按关系展现友好 / 冷淡 / 愤怒神态（可在菜单关闭）。此外，v28 允许在城市面板里为己方城市<strong>改名</strong>。</p>
    <ul>${LEADER_IDS.map(id => `<li><strong>${LEADERS[id].name} · ${LEADER_AGENDAS[id].name}</strong>：${LEADER_AGENDAS[id].summary}</li>`).join('')}</ul>` },
  { id: 'v28-nests', group: '世界', title: '巢穴成长与分巢', badge: 'v28 实验', html: `
    <p>v28 对局里的暴走巢穴不再停在原地不变：它们会随回合累积成长、派出侦察单位，并按三档外观和威胁度演化：</p>
    <ul>
      <li><strong>1 级 · ${NEST_TIER_NAMES[1]}</strong>（HP ${NEST_GROWTH_RULES.tierHp[1]}）：初始状态；清剿奖励 ${NEST_GROWTH_RULES.clearReward[1].gold} 金 + ${NEST_GROWTH_RULES.clearReward[1].satisfaction} 满意度 + ${NEST_GROWTH_RULES.clearReward[1].xp} 经验。</li>
      <li><strong>2 级 · ${NEST_TIER_NAMES[2]}</strong>（成长满 ${NEST_GROWTH_RULES.tier2Growth}，HP ${NEST_GROWTH_RULES.tierHp[2]}）：刷出的暴走宝可梦进化且更耐打，并开始向周围 ${NEST_GROWTH_RULES.spreadMinDist}–${NEST_GROWTH_RULES.spreadMaxDist} 格空地分出新巢（全图上限 ${NEST_GROWTH_RULES.maxMapNests} 座）；清剿奖励 ${NEST_GROWTH_RULES.clearReward[2].gold} 金 + ${NEST_GROWTH_RULES.clearReward[2].satisfaction} 满意度 + ${NEST_GROWTH_RULES.clearReward[2].xp} 经验。</li>
      <li><strong>3 级 · ${NEST_TIER_NAMES[3]}</strong>（成长满 ${NEST_GROWTH_RULES.tier3Growth}，HP ${NEST_GROWTH_RULES.tierHp[3]}）：可同时维持最多 ${NEST_GROWTH_RULES.maxActiveByTier[3]} 只满血高阶暴走宝可梦；清剿奖励 ${NEST_GROWTH_RULES.clearReward[3].gold} 金 + ${NEST_GROWTH_RULES.clearReward[3].satisfaction} 满意度 + ${NEST_GROWTH_RULES.clearReward[3].xp} 经验。</li>
    </ul>
    <p>巢穴派出的侦察宝可梦若逼近任一文明城市 ${NEST_GROWTH_RULES.scoutCityRadius} 格内，会加快母巢成长（每轮额外 +${NEST_GROWTH_RULES.scoutGrowthBonus}）。AI 也会主动派宝可梦清剿家门口的成长巢穴。</p>` },
  { id: 'v28-great-people', group: '文明发展', title: '具名伟人竞争池', badge: 'v28 实验', html: `
    <p>v28 用五类<strong>具名伟人竞争池</strong>取代「每类幻影各一次」。每类 4 位原创伟人，各自拥有独特的一次性效果；<strong>先到先得</strong>，被其他文明招走后便退出竞争池，由下一位候补顶上。</p>
    <ul>${GREAT_PERSON_CATEGORIES.map(cat => `<li><strong>${GREAT_PERSON_CATEGORY_INFO[cat].name}</strong>：${GREAT_PERSON_CATEGORY_INFO[cat].sourceHint}。</li>`).join('')}</ul>
    <p>控制圣所后，在世界页供奉食物或金币除获得供奉点外，还会令全五类伟人点各 +${GREAT_PEOPLE_RULES.offeringBonusPoints}。点数达到要求后可「招募」进入待命再随时「发动」，或点击「略过」留待下一位人选。AI 也会按点数竞争招募并发动伟人。</p>` },
];
