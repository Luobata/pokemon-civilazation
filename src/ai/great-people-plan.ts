// docs/design/art-gameplay-next.md phase 4 (G5, v28): AI recruitment & activation for named Great People.
// Pure PlayerView reader; returns null outside v28 so v27 AI decisions remain byte-identical.
import { GREAT_PEOPLE_BY_ID, GREAT_PERSON_CATEGORIES } from '../content/great-people.ts';
import type { GreatPeopleAction } from '../core/great-people.ts';
import type { PlayerView } from '../core/model.ts';

export function planGreatPeopleAction(view: PlayerView): GreatPeopleAction | null {
  const gp = view.expansion?.greatPeople;
  if (!gp) return null;

  // 1. Activate any owned Great Person right away using the best owned city when needed.
  if (gp.owned.length > 0) {
    const personId = gp.owned[0];
    const def = GREAT_PEOPLE_BY_ID[personId];
    if (def) {
      if (def.needsCity) {
        const cities = [...view.economy.cities];
        if (cities.length > 0) {
          const picked = def.category === 'engineer'
            ? cities.sort((a, b) => Number(b.queue.length > 0) - Number(a.queue.length > 0) || b.yields.production - a.yields.production || a.id - b.id)[0]
            : cities.sort((a, b) => a.population - b.population || a.id - b.id)[0];
          return { type: 'ActivateGreatPerson', personId, cityId: picked.id };
        }
      } else {
        return { type: 'ActivateGreatPerson', personId };
      }
    }
  }

  // 2. Recruit the first affordable unclaimed Great Person in the global queue.
  for (const category of GREAT_PERSON_CATEGORIES) {
    const currentId = gp.current[category];
    if (!currentId || gp.passed[category] === currentId) continue;
    const def = GREAT_PEOPLE_BY_ID[currentId];
    if (def && (gp.points[category] ?? 0) >= def.cost) {
      return { type: 'RecruitGreatPerson', category };
    }
  }
  return null;
}
