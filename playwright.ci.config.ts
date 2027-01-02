import { defineConfig, devices } from '@playwright/test';

// CI 用。画面・Worker・オフラインの試験を Chromium でまとめて実行する (npm run test:e2e:ci)。
// 本来の対象は WebKit だが、CI の Linux 版 WebKit は OPFS や WebCodecs の挙動が iOS と異なるため、
// WebKit での確認は従来どおり手元の `npm run test:e2e` で行う。
//
// channel: 'chromium' は、H.264 エンコーダを持つ通常版を使うための指定。
// 既定の headless shell では動画を圧縮する試験が動かない。
const DEV_URL = 'http://localhost:5173';
const PREVIEW_URL = 'http://localhost:4173';
const { defaultBrowserType: _webkit, ...iPhone } = devices['iPhone 15'];

export default defineConfig({
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 2,
  reporter: 'list',
  use: { channel: 'chromium', locale: 'ja-JP', trace: 'on-first-retry' },
  projects: [
    { name: 'ui', testDir: './tests/e2e', use: { ...iPhone, browserName: 'chromium', baseURL: DEV_URL } },
    {
      name: 'worker',
      testDir: './tests/ios27',
      // 同じオリジンの OPFS とロックを共有する試験があるため、順番に実行する。
      fullyParallel: false,
      use: { ...devices['Desktop Chrome'], baseURL: DEV_URL },
    },
    {
      name: 'preview',
      testDir: './tests/e2e-preview',
      // cache.spec.ts は WebKit のキャッシュ内容だけを見る試験。
      testIgnore: '**/cache.spec.ts',
      use: { ...devices['Desktop Chrome'], baseURL: PREVIEW_URL },
    },
  ],
  webServer: [
    { command: 'npm run dev', url: DEV_URL, reuseExistingServer: !process.env.CI, timeout: 60_000 },
    {
      command: 'npm run build && npx vite preview --port 4173 --strictPort',
      url: PREVIEW_URL,
      reuseExistingServer: !process.env.CI,
      timeout: 120_000,
    },
  ],
});
