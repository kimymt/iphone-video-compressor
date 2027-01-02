// In-memory Web Locks mock for Vitest. JSDOM には navigator.locks が無いため自前で実装。
// src/platform/importLock.ts が使う shared / exclusive + ifAvailable だけを扱い、待機は再現しない。

export class MockLocks {
  private shared = 0;
  private exclusive = false;

  async request<T>(
    name: string,
    options: LockOptions,
    callback: (lock: Lock | null) => Promise<T>,
  ): Promise<T> {
    const mode = options.mode ?? 'exclusive';
    if (this.exclusive || (mode === 'exclusive' && this.shared > 0)) {
      if (!options.ifAvailable) throw new Error('MockLocks はロックの待機に対応していない');
      return callback(null);
    }
    if (mode === 'shared') this.shared++;
    else this.exclusive = true;
    try {
      return await callback({ name, mode });
    } finally {
      if (mode === 'shared') this.shared--;
      else this.exclusive = false;
    }
  }
}

/** navigator.locks を差し替える。null を渡すと非対応環境になる。 */
export function installMockLocks(locks: MockLocks | null = new MockLocks()): void {
  Object.defineProperty(globalThis.navigator, 'locks', { value: locks ?? undefined, configurable: true });
}
