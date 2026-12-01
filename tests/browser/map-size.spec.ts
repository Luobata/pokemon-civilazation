import { expect, test } from '@playwright/test';
import { openScreen, startNewGame } from './ui.ts';

const sizes = [
  { option: '24x16', width: 24, height: 16, label: '小地图' },
  { option: '30x20', width: 30, height: 20, label: '标准地图' },
  { option: '40x26', width: 40, height: 26, label: '大地图' },
] as const;

for (const size of sizes) {
  test(`${size.label} applies setup, fit camera, zoom bounds and frame metrics`, async ({ page }) => {
    await page.goto('/?seed=12345');
    await openScreen(page, 'menu');
    await page.locator('#map-size').selectOption(size.option);
    await openScreen(page, 'menu');
    await page.locator('#ai-count').selectOption('1');
    await startNewGame(page);
    await expect(page.locator('#map-size-label')).toHaveText(`${size.label} · ${size.width} × ${size.height}`);
    const opening = await page.evaluate(async () => {
      const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
      const { session, camera } = await import(mainPath);
      const { hexToWorld, toScreen } = await import(cameraPath);
      const view = session.getView();
      const city = view.economy.cities.find((item: { id: number }) => item.id === view.economy.player.headquartersCityId);
      const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
      return { zoom: camera.zoom, center: toScreen(hexToWorld(city.position), camera), width: canvas.clientWidth, height: canvas.clientHeight };
    });
    expect(opening.zoom).toBeGreaterThanOrEqual(1.5);
    expect(opening.center.x).toBeCloseTo(opening.width / 2, 6);
    expect(opening.center.y).toBeCloseTo(opening.height / 2, 6);
    await page.locator('#fit').click();
    const initial = await page.evaluate(async () => {
      const mainPath = '/src/browser/main.ts', cameraPath = '/src/browser/camera.ts';
      const { session, camera, developerAdapter } = await import(mainPath);
      const { fitCamera } = await import(cameraPath);
      const canvas = document.querySelector<HTMLCanvasElement>('#map')!;
      return { map: session.getView().map, camera, expected: fitCamera(session.getView().map, canvas.clientWidth, canvas.clientHeight),
        metrics: developerAdapter.getFrameMetrics(), digest: JSON.stringify(developerAdapter.getState()) };
    });
    expect(initial.map.width).toBe(size.width);
    expect(initial.map.height).toBe(size.height);
    expect(initial.map.tiles).toHaveLength(size.width * size.height);
    expect(initial.camera.x).toBeCloseTo(initial.expected.x, 6);
    expect(initial.camera.y).toBeCloseTo(initial.expected.y, 6);
    expect(initial.camera.zoom).toBeCloseTo(initial.expected.zoom, 6);
    expect(initial.camera.zoom).toBeGreaterThan(0);
    expect(initial.metrics.samples).toBeGreaterThan(0);
    await expect(page.locator('#frame-metrics')).toContainText('p95');

    await page.locator('#map').focus();
    for (let i = 0; i < 30; i++) await page.keyboard.press('+');
    await expect.poll(async () => page.evaluate(async () => {
      const mainPath = '/src/browser/main.ts'; return (await import(mainPath)).camera.zoom;
    })).toBe(4);
    for (let i = 0; i < 40; i++) await page.keyboard.press('-');
    // The floor is one turn of the wrapping map across the canvas (docs/design/fullscreen-map.md: no land seen twice).
    const floor = await page.evaluate(async () => {
      const { session } = await import('/src/browser/main.ts' as string), { minZoom } = await import('/src/browser/camera.ts' as string);
      return minZoom(session.getView().map, document.querySelector<HTMLCanvasElement>('#map')!.clientWidth) as number;
    });
    expect(floor).toBeGreaterThan(.25);
    await expect.poll(async () => page.evaluate(async () => {
      const mainPath = '/src/browser/main.ts'; return (await import(mainPath)).camera.zoom;
    })).toBeCloseTo(floor, 6);
    const finalDigest = await page.evaluate(async () => {
      const mainPath = '/src/browser/main.ts'; return JSON.stringify((await import(mainPath)).developerAdapter.getState());
    });
    expect(finalDigest).toBe(initial.digest);
  });
}
