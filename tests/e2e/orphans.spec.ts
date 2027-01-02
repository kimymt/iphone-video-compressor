import { test, expect, type Page } from '@playwright/test';

// 実ストレージと実ロックの検証は Chromium で行う (理由は deletion.spec.ts と同じ)。
test.use({ browserName: 'chromium' });

const ORPHAN = '22222222-2222-4222-8222-222222222222';

type Store = {
  initialized: boolean;
  add: (files: File[], preset: string) => Promise<{ ok: boolean }>;
};
type TestWindow = Window & { __movieCompresserStore?: Store; __releaseLock?: () => void };

async function open(page: Page): Promise<void> {
  await page.goto('/?dev=1');
  await page.waitForFunction(() => (window as TestWindow).__movieCompresserStore?.initialized === true);
  // 清掃は initialized の後に続く。同じロックを取れた時点で、清掃は終わったか見送られている。
  await page.evaluate(() => navigator.locks.request('ivc-import', { mode: 'shared' }, () => {}));
}

async function put(page: Page, dir: string, name: string): Promise<void> {
  await page.evaluate(async ([d, n]) => {
    const root = await navigator.storage.getDirectory();
    const handle = await (await root.getDirectoryHandle(d!, { create: true })).getFileHandle(n!, { create: true });
    const writable = await handle.createWritable();
    await writable.write('synthetic private video');
    await writable.close();
  }, [dir, name]);
}

function storedFiles(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const names: string[] = [];
    for (const d of ['inputs', 'outputs']) {
      const dir = await root.getDirectoryHandle(d, { create: true });
      for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(`${d}/${name}`);
    }
    return names.sort();
  });
}

test('起動時に、キューに無い動画だけを端末から消す', async ({ page }) => {
  await open(page);
  const added = await page.evaluate(() =>
    (window as TestWindow).__movieCompresserStore!.add([new File(['not a video'], 'kept.mov')], 'compat-h264'));
  expect(added.ok).toBe(true);
  await expect(page.getByTestId('queue-item')).toHaveAttribute('data-status', 'failed');
  const registered = await storedFiles(page);
  expect(registered).toHaveLength(1);
  await put(page, 'inputs', `${ORPHAN}.mov`);
  await put(page, 'outputs', `${ORPHAN}.mp4`);

  await open(page);
  expect(await storedFiles(page)).toEqual(registered);
  await expect(page.getByTestId('queue-item')).toContainText('kept.mov');
});

test('別タブが取り込んでいる間は消さず、終わった後の起動で消す', async ({ page, context }) => {
  await open(page);
  await page.evaluate(() => new Promise<void>((acquired) => {
    void navigator.locks.request('ivc-import', { mode: 'shared' }, () => {
      acquired();
      return new Promise<void>((resolve) => { (window as TestWindow).__releaseLock = resolve; });
    });
  }));
  await put(page, 'inputs', `${ORPHAN}.mov`);

  const other = await context.newPage();
  await open(other);
  expect(await storedFiles(other)).toEqual([`inputs/${ORPHAN}.mov`]);

  await page.evaluate(() => (window as TestWindow).__releaseLock!());
  await open(other);
  expect(await storedFiles(other)).toEqual([]);
});

test('容量不足で書き込みに失敗した動画を端末に残さない', async ({ page, context }) => {
  await open(page);
  // 事前の容量確認を通った後に、空きが減った状況を再現する。
  await page.evaluate(() => {
    navigator.storage.estimate = async () => ({ usage: 0, quota: 1e12 });
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: new URL(page.url()).origin, quotaSize: 2_000_000 });
  const added = await page.evaluate(() =>
    (window as TestWindow).__movieCompresserStore!.add([new File([new Uint8Array(8_000_000)], 'big.mov')], 'compat-h264'));
  expect(added.ok).toBe(false);
  expect(await storedFiles(page)).toEqual([]);
});
