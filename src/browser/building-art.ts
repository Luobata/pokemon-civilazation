import { artUrl } from './render/painted/registry.ts';
import type { BuildingId } from '../content/economy.ts';

export const buildingArtPath = (id: BuildingId) => {
  const path = `/buildings/${id}.svg`;
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'painted' ? artUrl(`/buildings/painted/${id}.webp`) : path;
};
