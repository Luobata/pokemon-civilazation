// Guide chapters for the v28 mechanics (docs/design/civ-mechanics-v28.md). v28 is opt-in on the new-game menu (玩法版本); every rule
// here applies only to such games.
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
];
