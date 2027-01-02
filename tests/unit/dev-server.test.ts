// @vitest-environment node
// 開発サーバーの公開範囲の回帰テスト。
// `host: true` に戻ると、`npm run dev` の実行中は同じ LAN の端末から
// リポジトリ内の未コミットファイルまで無認証で読めてしまう。

import { beforeAll, describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { resolveConfig, type ResolvedConfig } from 'vite';

const ROOT = resolve(__dirname, '..', '..');

describe('vite.config.ts 開発サーバーの公開範囲', () => {
  let config: ResolvedConfig;

  beforeAll(async () => {
    config = await resolveConfig(
      { root: ROOT, configFile: resolve(ROOT, 'vite.config.ts'), logLevel: 'silent' },
      'serve',
    );
  });

  it('dev と preview は localhost だけで待ち受ける', () => {
    expect(config.server.host).toBe('localhost');
    expect(config.preview.host).toBe('localhost');
  });

  it('ホスト検査は無効化せず、Tunnel のドメインだけを許可する', () => {
    expect(config.server.allowedHosts).toEqual(['.trycloudflare.com']);
  });

  it('Vite 既定の拒否対象を残したまま、エージェントの個人設定も配信しない', () => {
    expect(config.server.fs.deny).toEqual(
      expect.arrayContaining(['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.claude/**']),
    );
  });
});
