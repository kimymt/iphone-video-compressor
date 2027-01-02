// Phase 3b worker: メインスレッド側ラッパ。
// Worker と 1 ジョブの message プロトコルを Promise ベースに包む。
//
// 使用例:
//   const worker = acquireWorker(); // V2.x: persistent pool
//   const result = await runTranscodeJob(worker, { id, inputPath, outputPath, preset,
//     onProgress: (...) => updateUi(),
//     signal: abortController.signal,
//   });
//   releaseWorker(worker); // V2.x: pool に戻す (terminate しない)
//
// V2.x (A1): runTranscodeJob は worker を terminate しない。呼び出し側 (queueStore)
// が pool で lifecycle を管理する。terminal 受信時に listener 解除のみ行う。
// CLAUDE.md「メイン側: cancelled 受信後に届く done/failed/progress は無視」を実装。

import type { Preset } from '../lib/types';
import type { PeekMeta, WorkerRequest, WorkerResponse } from './messages';
import { isTerminalResponse } from './messages';

export type TranscodeJobResult =
  | { kind: 'done'; outputSize: number; durationSec: number }
  | {
      kind: 'cancelled';
      /**
       * 中止に応答しないため打ち切った。Worker はまだ動いていて出力ファイルも開いたままなので、
       * 呼び出し側は pool に戻さず terminate する責任がある。
       */
      workerStuck?: true;
    }
  | { kind: 'failed'; error: string };

/**
 * 中止を送ってから Worker の応答を待つ時間。解析のループに入った Worker は中止を処理できず、
 * 期限がないと中止も削除もできない「処理中」の項目が残り続ける。
 * queueStore の削除待ち (10 秒) より短くすること。
 */
export const CANCEL_TIMEOUT_MS = 3_000;

export type TranscodeJobOptions = {
  /** ジョブの一意 ID。Worker と response の id 一致確認に使用。 */
  id: string;
  /** OPFS 上の入力ファイルパス (Phase 2 の writeInputToOpfs が返したパス)。 */
  inputPath: string;
  /** OPFS 上の出力ファイルパス (outputs/{id}.mp4 を想定)。 */
  outputPath: string;
  /** 圧縮プリセット。 */
  preset: Preset;
  /** Worker が transcode を開始した瞬間 (started メッセージ受信時)。 */
  onStarted?: () => void;
  /** 進捗。200ms スロットルされている (Worker 側で)。 */
  onProgress?: (
    percent: number,
    currentSec: number,
    totalSec: number,
    etaSec: number | null,
  ) => void;
  /**
   * 外部からのキャンセル。abort 時に worker.postMessage({type:'cancel', id}) する。
   * abort 後は worker からの cancelled or done レースに任せる
   * (Worker 側で terminalSent 保証されている)。
   * CANCEL_TIMEOUT_MS 以内に応答がなければ workerStuck 付きの cancelled で resolve する。
   */
  signal?: AbortSignal;
};

/**
 * デフォルトの Worker spawner。vite が `new URL(...)` の bundle / dev 解決を行う。
 *
 * Vite 5: `new Worker(new URL('./xxx.ts', import.meta.url), { type: 'module' })` を
 * モジュール Worker として扱う (vite.config.ts: worker.format = 'es')。
 */
export function spawnTranscodeWorker(): Worker {
  return new Worker(new URL('./compressor.worker.ts', import.meta.url), {
    type: 'module',
    name: 'compressor',
  });
}

/**
 * 1 つの Worker で 1 ジョブを走らせ、terminal メッセージ受信で Promise を resolve する。
 *
 * V2.x (A1): worker は terminate しない。listener 解除のみ行う。呼び出し側 (queueStore)
 * が `acquireWorker()` / `releaseWorker()` で pool lifecycle を管理する。
 * 同じ worker は次のジョブで再利用される (JobRunner が transcode 開始時に
 * terminalSent / currentJobId をリセットする)。
 *
 * 内部の状態:
 * - `resolved`: 既に terminal を受信した。以後の任意メッセージは無視する
 *   (CLAUDE.md「メイン側: cancelled 受信後に届く done/failed/progress は無視」)
 * - signal が abort されたら 'cancel' を post。実際のキャンセル成否は worker からの
 *   cancelled or done メッセージで決まる。
 */
export function runTranscodeJob(
  worker: Worker,
  opts: TranscodeJobOptions,
): Promise<TranscodeJobResult> {
  return new Promise<TranscodeJobResult>((resolve) => {
    let resolved = false;
    let abortListener: (() => void) | null = null;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: TranscodeJobResult): void => {
      if (resolved) return;
      resolved = true;
      clearTimeout(cancelTimer);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      if (opts.signal && abortListener) {
        opts.signal.removeEventListener('abort', abortListener);
      }
      // V2.x (A1): worker.terminate() は呼ばない。pool に返却して次ジョブで再利用する
      // (queueStore.runJob の finally で releaseWorker() が呼ばれる)。
      resolve(result);
    };

    const onMessage = (event: MessageEvent<WorkerResponse>): void => {
      const msg = event.data;
      // ID 不一致は無視 (1 worker = 1 job 前提だが防御的)
      if (msg.id !== opts.id && msg.id !== 'unknown') return;
      if (resolved) return;

      switch (msg.type) {
        case 'started':
          opts.onStarted?.();
          break;
        case 'progress':
          opts.onProgress?.(msg.percent, msg.currentSec, msg.totalSec, msg.etaSec);
          break;
        case 'done':
          finish({ kind: 'done', outputSize: msg.outputSize, durationSec: msg.durationSec });
          break;
        case 'cancelled':
          finish({ kind: 'cancelled' });
          break;
        case 'failed':
          finish({ kind: 'failed', error: msg.error });
          break;
      }
      // 余分な protection: terminal なら明示的に finish (上の switch で既に呼ばれているはず)
      if (isTerminalResponse(msg) && !resolved) {
        /* 上で finish 済み。理論的にここには到達しない。 */
      }
    };

    const onError = (event: ErrorEvent): void => {
      finish({ kind: 'failed', error: event.message || 'worker error' });
    };

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const requestCancel = (): void => {
      const cancelMsg: WorkerRequest = { type: 'cancel', id: opts.id };
      worker.postMessage(cancelMsg);
      cancelTimer = setTimeout(
        () => finish({ kind: 'cancelled', workerStuck: true }),
        CANCEL_TIMEOUT_MS,
      );
    };

    // 外部 signal → 'cancel' post
    if (opts.signal) {
      if (opts.signal.aborted) {
        // 既に aborted な状態で渡された場合: transcode 開始前に cancel を予約
        // worker は started を post してから cancel を処理する
        // (cancel と transcode の send 順序を保証するため、transcode → cancel の順に送る)
        abortListener = () => {
          /* もう abort されているので listener は不要、no-op */
        };
      } else {
        abortListener = () => {
          if (!resolved) requestCancel();
        };
        opts.signal.addEventListener('abort', abortListener);
      }
    }

    // 起動 message を送る
    const transcodeMsg: WorkerRequest = {
      type: 'transcode',
      id: opts.id,
      inputPath: opts.inputPath,
      outputPath: opts.outputPath,
      preset: opts.preset,
    };
    worker.postMessage(transcodeMsg);

    // 既に aborted な signal の場合は transcode の直後に cancel を送る
    if (opts.signal?.aborted) requestCancel();
  });
}

// ---- V2.x (A2): 投機的 demux (peek) ----

export type PeekJobResult =
  | { kind: 'peeked'; meta: PeekMeta }
  | {
      kind: 'peekFailed';
      error: string;
      /** 期限内に終わらなかった。解析は Worker 内で動き続けているため、呼び出し側が止める。 */
      timedOut?: true;
    };

const PEEK_TIMEOUT_MS = 10_000;

function errorMessage(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message;
  }
  return String(error);
}

/**
 * Worker に `peek` を発行して、metadata 取得結果を Promise で返す。
 *
 * 使用例 (queueStore.add 内):
 *   const peekP = peekFile(peekWorker, id, file);
 *   const opfsPath = await writeInputToOpfs(file, id);
 *   // 先に item をキューへ追加し、peekP は待たずに結果だけ後から反映する。
 *   void peekP.then((peek) => updateDurationIfPeeked(id, peek));
 *
 * peek は transcode の lifecycle と独立しているため、`runTranscodeJob` と同じ
 * worker を共有しても問題ない (handlePeek 側で currentJobId / terminalSent を
 * 触らない設計)。ただし pool で「peek 専用 worker」を別に持つ実装にすると、
 * transcode 中の Worker JS thread を圧迫しない利点がある (queueStore 側で選択)。
 *
 * 失敗は致命的でない (transcode 時に同じエラーで failed になる) ので、呼び出し側は
 * `peekFailed` を silent drop してよい。
 */
export function peekFile(worker: Worker, id: string, file: File): Promise<PeekJobResult> {
  return new Promise<PeekJobResult>((resolve) => {
    let resolved = false;

    const cleanup = (): void => {
      globalThis.clearTimeout(timeoutId);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.removeEventListener('messageerror', onMessageError);
    };

    const finish = (result: PeekJobResult): void => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(result);
    };

    const onMessage = (event: MessageEvent<WorkerResponse>): void => {
      const msg = event.data;
      // 他ジョブの message は無視 (worker は peek + transcode 両方を受ける可能性がある)
      if (msg.id !== id) return;
      if (resolved) return;

      if (msg.type === 'peeked') {
        finish({ kind: 'peeked', meta: msg.meta });
      } else if (msg.type === 'peekFailed') {
        finish({ kind: 'peekFailed', error: msg.error });
      }
      // その他 (started / progress / done / failed / cancelled) は別ジョブ宛なので無視
    };

    const onError = (event: ErrorEvent): void => {
      finish({ kind: 'peekFailed', error: event.message || 'worker error' });
    };

    const onMessageError = (): void => {
      finish({ kind: 'peekFailed', error: 'worker message error' });
    };

    const timeoutId = globalThis.setTimeout(() => {
      finish({ kind: 'peekFailed', error: 'peek timed out', timedOut: true });
    }, PEEK_TIMEOUT_MS);

    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);
    worker.addEventListener('messageerror', onMessageError);
    const peekMsg: WorkerRequest = { type: 'peek', id, file };
    try {
      worker.postMessage(peekMsg);
    } catch (error) {
      finish({
        kind: 'peekFailed',
        error: errorMessage(error),
      });
    }
  });
}
