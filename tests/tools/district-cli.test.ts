import { expect, test } from 'vitest';
import { parseSimulationArgs } from '../../tools/simulate.ts';

test('headless CLI keeps default seeds and accepts explicit gameplay 30 only', () => {
  for (const version of ['27', '28', '29']) expect(() => parseSimulationArgs(['--gameplay', version])).toThrow();
  expect(parseSimulationArgs([])).toEqual({ seeds: 10 });
  expect(parseSimulationArgs(['--seeds', '2'])).toEqual({ seeds: 2 });
  expect(() => parseSimulationArgs(['--gameplay', '10', '--seeds', '1'])).toThrow();
  expect(parseSimulationArgs(['--gameplay', '30'])).toEqual({ seeds: 10, gameplayVersion: 30 });
  expect(() => parseSimulationArgs(['--gameplay', '31'])).toThrow('Expected --gameplay 30');
  expect(() => parseSimulationArgs(['--gameplay', '30', '--gameplay', '30'])).toThrow();
});
