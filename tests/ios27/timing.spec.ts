import { readFile } from 'node:fs/promises';
import { test, expect, type Page } from '@playwright/test';
import {
  BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource,
  Input, MP4, Mp4OutputFormat, Output, QTFF,
} from 'mediabunny';

// 出力の時刻を、実際の圧縮で確かめる。映像が 0 秒より後に始まると、muxer が先頭に空の区間を入れ、
// iOS のサムネイルが真っ白になる (CLAUDE.md ハマりどころ 33)。

const NUMBERED = 'tests/fixtures/ios27/sdr-bframes.mp4'; // 30 fps、60 コマ。音声は 1024 サンプル前から
const IPHONE = 'tests/fixtures/portrait-rotation-1s.mov'; // 音声は 2112 サンプル前から、約 148 kbps

type Source = { file: string; offsetSec: number };

/** 映像と音声を、それぞれ指定した時刻だけずらして 1 本にする。負の時刻は「切り取って隠した部分」になる。 */
async function remux(video: Source, audio: Source | null): Promise<Buffer> {
  const open = async (file: string) =>
    new Input({ source: new BlobSource(new Blob([await readFile(file)])), formats: [MP4, QTFF] });
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const videoTrack = (await (await open(video.file)).getPrimaryVideoTrack())!;
  const videoSource = new EncodedVideoPacketSource((await videoTrack.getCodec())!);
  output.addVideoTrack(videoSource);
  const audioTrack = audio ? (await (await open(audio.file)).getPrimaryAudioTrack())! : null;
  const audioSource = new EncodedAudioPacketSource('aac');
  if (audioTrack) output.addAudioTrack(audioSource);
  await output.start();

  const videoConfig = (await videoTrack.getDecoderConfig())!;
  const copyVideo = async () => {
    for await (const packet of new EncodedPacketSink(videoTrack).packets()) {
      await videoSource.add(packet.clone({ timestamp: packet.timestamp + video.offsetSec }), { decoderConfig: videoConfig });
    }
    videoSource.close();
  };
  const copyAudio = async () => {
    if (!audioTrack || !audio) return;
    const decoderConfig = (await audioTrack.getDecoderConfig())!;
    for await (const packet of new EncodedPacketSink(audioTrack).packets()) {
      await audioSource.add(packet.clone({ timestamp: packet.timestamp + audio.offsetSec }), { decoderConfig });
    }
    audioSource.close();
  };
  await Promise.all([copyVideo(), copyAudio()]);
  await output.finalize();
  return Buffer.from(target.buffer!);
}

type Stats = {
  frames: number;
  firstTimestampUs: number;
  lastTimestampUs: number;
  videoRange: { startSec: number };
  audioRange: { startSec: number } | null;
};

async function compress(page: Page, buffer: Buffer): Promise<{ input: Stats; output: Stats }> {
  await page.goto('/tests/ios27.html');
  await page.locator('#file').setInputFiles({ name: 'input.mp4', mimeType: 'video/mp4', buffer });
  await page.locator('#inspect').click();
  await expect(page.locator('#status')).toHaveText('完了', { timeout: 30_000 });
  return JSON.parse(await page.locator('#report').innerText());
}

test.beforeEach(async ({ page }) => {
  // ingest.spec.ts と同じく、headless Chromium に無いハードウェアエンコーダの指定だけを外す。
  await page.addInitScript(() => {
    const Original = window.VideoEncoder;
    window.VideoEncoder = class extends Original {
      configure(config: VideoEncoderConfig) { super.configure({ ...config, hardwareAcceleration: 'prefer-software' }); }
    };
  });
});

test('音声が 0 秒より前から始まっても映像は 0 秒から始まり、音声の時刻も変わらない', async ({ page }) => {
  const { input, output } = await compress(page, await readFile(NUMBERED));
  expect(input.audioRange!.startSec).toBeCloseTo(-1024 / 48_000, 4);
  expect(output.videoRange.startSec).toBe(0);
  expect(output.firstTimestampUs).toBe(0);
  expect(output.frames).toBe(60);
  expect(output.audioRange!.startSec).toBeCloseTo(input.audioRange!.startSec, 4);
});

test('切り取って隠された冒頭を書き出さない', async ({ page }) => {
  const { output } = await compress(page, await remux({ file: NUMBERED, offsetSec: -0.5 }, { file: NUMBERED, offsetSec: -0.5 }));
  expect(output.videoRange.startSec).toBe(0);
  expect(output.frames).toBe(45); // 60 コマのうち先頭 15 コマが隠されている
  expect(output.lastTimestampUs).toBeCloseTo(1_466_667, -1);
  // 復号の助走に要る分だけ残る
  expect(output.audioRange!.startSec).toBeLessThan(0);
  expect(output.audioRange!.startSec).toBeGreaterThan(-0.08);
});

test('映像が遅れて始まる動画は、最初のコマを 0 秒から表示する', async ({ page }) => {
  const { output } = await compress(page, await remux({ file: NUMBERED, offsetSec: 0.2 }, { file: NUMBERED, offsetSec: 0 }));
  expect(output.videoRange.startSec).toBe(0);
  expect(output.frames).toBe(60);
  expect(output.lastTimestampUs).toBeCloseTo(2_166_667, -1); // 2 コマ目以降の時刻は変えない
});

test('音声を再圧縮するときも映像は 0 秒から始まり、エンコーダに負の時刻を渡さない', async ({ page }) => {
  // Linux の Chromium に AAC エンコーダは無い。1024 サンプルごとに、入力の時刻のまま返す代役を使う。
  await page.addInitScript(() => {
    const received: number[] = [];
    (window as unknown as { __audioTimestamps: number[] }).__audioTimestamps = received;
    window.AudioEncoder = class {
      state = 'unconfigured';
      private config: AudioEncoderConfig | null = null;
      private startUs: number | null = null;
      private samples = 0;
      private emitted = 0;
      constructor(private init: AudioEncoderInit) {}
      configure(config: AudioEncoderConfig) { this.config = config; this.state = 'configured'; }
      encode(data: AudioData) {
        received.push(data.timestamp);
        this.startUs ??= data.timestamp;
        this.samples += data.numberOfFrames;
        for (; this.emitted + 1024 <= this.samples; this.emitted += 1024) {
          const { sampleRate, numberOfChannels } = this.config!;
          const chunk = new EncodedAudioChunk({
            type: 'key', timestamp: this.startUs + (this.emitted / sampleRate) * 1e6,
            duration: (1024 / sampleRate) * 1e6, data: new Uint8Array(16),
          });
          const description = new Uint8Array([0x11, 0x80 | (numberOfChannels << 3)]);
          this.init.output(chunk, { decoderConfig: { codec: 'mp4a.40.2', sampleRate, numberOfChannels, description } });
        }
      }
      async flush() {}
      close() { this.state = 'closed'; }
    } as unknown as typeof AudioEncoder;
  });
  const { input, output } = await compress(page, await remux({ file: NUMBERED, offsetSec: 0 }, { file: IPHONE, offsetSec: 0 }));
  expect(input.audioRange!.startSec).toBeCloseTo(-2112 / 48_000, 4);
  expect(output.videoRange.startSec).toBe(0);
  const received = await page.evaluate(() => (window as unknown as { __audioTimestamps: number[] }).__audioTimestamps);
  expect(received.length).toBeGreaterThan(10);
  expect(Math.min(...received)).toBe(0);
  // 0 秒を含む音声から圧縮し、書き出すときに元の時刻へ戻す
  expect(output.audioRange!.startSec).toBeCloseTo((2048 - 2112) / 48_000, 4);
});
