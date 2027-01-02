import { test, expect } from '@playwright/test';

// vite preview は public/_headers と同じヘッダを付ける (vite.config.ts)。
// 本番ビルドを本番の CSP で動かし、選択から削除までの操作が CSP に止められないことを確かめる。

// Service Worker 経由の応答は page.route で書き換えられないため、この試験では使わない。
test.use({ serviceWorkers: 'block', viewport: { width: 393, height: 852 } });

test('本番の CSP で、設定・圧縮・ダウンロード・削除が止められずに動く', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) violations.push(message.text());
  });
  // CI の Linux にはハードウェアエンコーダが無いので、ソフトウェアでの圧縮を許す。
  await page.route('**/assets/compressor.worker-*.js', async (route) => {
    const response = await route.fetch();
    const body = (await response.text()).replaceAll('"prefer-hardware"', '"no-preference"  ');
    await route.fulfill({ response, body });
  });
  await page.addInitScript(() => {
    localStorage.setItem('iVC.settings.v1', JSON.stringify({ preset: 'compat-h264', language: 'ja' }));
  });

  const response = await page.goto('/?dev=1');
  expect(response?.headers()['content-security-policy']).toContain("default-src 'self'");

  await page.getByTestId('open-settings').click();
  await expect(page.getByTestId('settings-sheet-panel')).toBeInViewport();
  await page.getByTestId('settings-sheet-close').click();

  await page.locator('input[type=file]').setInputFiles('tests/fixtures/landscape-1080p-baseline-h264-1s.mp4');
  const item = page.getByTestId('queue-item');
  await expect(item).toHaveAttribute('data-status', 'done', { timeout: 30_000 });

  const download = page.waitForEvent('download');
  await page.getByTestId('share-button').click();
  await (await download).path();
  await item.getByLabel(/削除/).click();
  await expect(page.getByTestId('empty-state')).toBeVisible();
  expect(violations).toEqual([]);

  // CSP がページと Worker の両方に効いていることも確かめる。効いていなければ、上の結果に意味が無い。
  const blocked = await page.evaluate(async () => {
    const image = new Image();
    const imageBlocked = new Promise((resolve) => {
      image.onload = () => resolve(false);
      image.onerror = () => resolve(true);
    });
    image.src = 'data:image/gif;base64,R0lGODlhAQABAAAAACwAAAAAAQABAAA=';
    const style = document.createElement('div');
    style.setAttribute('style', 'color: red');
    return { image: await imageBlocked, inlineStyle: style.style.color === '' };
  });
  expect(blocked).toEqual({ image: true, inlineStyle: true });
  const worker = page.workers().find((w) => w.url().includes('compressor.worker'));
  expect(await worker?.evaluate(() => fetch('data:,x').then(() => 'allowed', () => 'blocked'))).toBe('blocked');
});
