// @vitest-environment node
// demux.test.ts は mediabunny をモックするので、受け付ける形式だけは本物で確かめる。
import { readFile } from 'node:fs/promises';
import { ALL_FORMATS, BlobSource, Input } from 'mediabunny';
import { describe, expect, it } from 'vitest';
import { demuxInput } from '../../src/pipeline/demux';

/** 形式の判定に使われる先頭部分だけを持つファイル。 */
const webm = new Uint8Array(64);
webm.set([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, ...new TextEncoder().encode('webm')]);
const mpegTs = Uint8Array.from({ length: 188 * 16 }, (_, i) => (i % 188 === 0 ? 0x47 : 0));

describe('受け付ける動画形式', () => {
  it.each([
    ['landscape-1080p-baseline-h264-1s.mp4', 'MP4'],
    ['landscape-hevc-hdr-1s.mov', 'QuickTime File Format'],
  ])('%s を読める', async (file, format) => {
    const result = await demuxInput(new Blob([await readFile(`tests/fixtures/${file}`)]));
    expect((await result.input.getFormat()).name).toBe(format);
    expect(result.durationSec).toBeGreaterThan(0.5);
    result.input.dispose();
  });

  it.each([
    ['WebM', webm],
    ['MPEG Transport Stream', mpegTs],
  ])('%s は、ライブラリが対応していても受け付けない', async (format, data) => {
    const file = new Blob([data]);
    const permissive = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
    expect((await permissive.getFormat()).name).toBe(format);
    permissive.dispose();
    await expect(demuxInput(file)).rejects.toThrow('対応していないコンテナ形式');
  });
});
