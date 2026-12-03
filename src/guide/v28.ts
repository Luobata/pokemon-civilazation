// Guide chapters for the v28 mechanics (docs/design/civ-mechanics-v28.md). v28 is opt-in on the new-game menu (玩法版本); every rule
// here applies only to such games.
import { DISASTER_RULES, disasterEffectText } from '../core/disasters.ts';
import { ROAD_RULES } from '../core/roads.ts';
import { GOVERNOR_IDS, GOVERNOR_RULES, GOVERNORS, governorEffectText } from '../content/governors.ts';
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
      <li><strong>1 级道路</strong>过河仍加 1；铺路的文明进入第二世代后，回合结束时它的道路全部升为 <strong>2 级</strong>，过河不再加罚。</li>
      <li>交战时，敌方宝可梦站在对方领地内、没有完好改良的道路格上，可以「掠夺」拆掉这段道路，得 ${ROAD_RULES.pillageGold} 金币。</li>
      <li>道路是地图特征：自己的道路始终知道，别人的道路在视野里看得见，离开视野后按最后看见的样子记在纸上（墨线虚线）。移动范围和「前往」路线都按你知道的道路计算，AI 也一样。</li>
    </ul>` },
  { id: 'v28-disasters', group: '世界', title: '自然灾害', badge: 'v28 实验', html: `
    <p>v28 新游戏菜单的「自然灾害」可选关 / 低（每轮约 1/${DISASTER_RULES.chance.low} 的机会）/ 中（约 1/${DISASTER_RULES.chance.medium}），默认低。灾害由对局自己的随机数决定，重放一模一样。</p>
    <p>灾害总是<strong>提前一轮预告</strong>：地图上受灾格画红色斜线，中心有红色圆标（火 / 洪 / 雪 / 沙），通知写明在第几轮结束时发生。看得见受灾区、或受灾区碰到你领地时才会收到预告。</p>
    <ul>
      <li><strong>火山喷发</strong>：${disasterEffectText('eruption')}</li>
      <li><strong>河流泛滥</strong>：${disasterEffectText('flood')}</li>
      <li><strong>暴风雪 / 沙暴</strong>：${disasterEffectText('blizzard')}</li>
    </ul>
    <p>沃土是地块的长期特征（同一格最多食物 +${DISASTER_RULES.soilCap}），地图上画成细密的灰点（火山灰）或棕点（河泥）。灾害伤害不会击倒单位。AI 会在预告期内撤出受灾区，选址时也会看沃土、河流和火山。</p>` },
  { id: 'v28-governors', group: '文明发展', title: '馆主（总督）', badge: 'v28 实验', html: `
    <p>v28 对局里，五位道馆馆主可以派驻到你的城市坐镇。<strong>任命点</strong>：开局 ${GOVERNOR_RULES.startPoints} 点，每采纳一部规章 +1，每进入一个新世代 +1。第一次派驻（招募）花 ${GOVERNOR_RULES.recruitCost} 点，升一级花 ${GOVERNOR_RULES.promoteCost} 点（最高 ${GOVERNOR_RULES.maxLevel} 级）。</p>
    <p>一城一位。新任 ${GOVERNOR_RULES.newArrival} 轮到任；改派免费，路上要 ${GOVERNOR_RULES.moveBase} 轮再加每 ${GOVERNOR_RULES.travelTiles} 格 1 轮。到任后才生效，并让这座城的羁绊每轮 +${GOVERNOR_RULES.seatedBond}；城市易主时馆主回到待命。在城市面板「详情」里任命和升级；地图上城市旗帜右下角的红色印章就是馆主（半透明表示还在路上）。</p>
    <ul>${GOVERNOR_IDS.map(id => `<li><strong>${GOVERNORS[id].name}</strong>（${GOVERNORS[id].role}）：${GOVERNORS[id].levels.map((effect, k) => `${k === 0 ? '基础' : `${k} 级`} ${governorEffectText(effect)}`).join('；')}</li>`).join('')}</ul>
    <p>已到任的馆主对看得见这座城的人是公开的（攻城预览里写作「馆主坐镇」）；任命点和待命的馆主只有你自己知道。AI 会按前线、首都、产能、商路给城市派人。</p>` },
];
