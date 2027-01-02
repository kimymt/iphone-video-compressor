import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runIfNoImport, withImportLock } from './importLock';
import { installMockLocks } from '../../tests/helpers/mock-locks';

describe('importLock', () => {
  beforeEach(() => installMockLocks());
  afterEach(() => installMockLocks(null));

  it('取り込みが無ければ清掃を実行する', async () => {
    const sweep = vi.fn(async () => {});
    await expect(runIfNoImport(sweep)).resolves.toBe(true);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it('取り込み中は待たずに清掃を諦め、終われば実行できる', async () => {
    const sweep = vi.fn(async () => {});
    await withImportLock(async () => {
      await expect(runIfNoImport(sweep)).resolves.toBe(false);
    });
    expect(sweep).not.toHaveBeenCalled();
    await expect(runIfNoImport(sweep)).resolves.toBe(true);
  });

  it('取り込み同士は互いに待たせない', async () => {
    await expect(withImportLock(() => withImportLock(async () => 'ok'))).resolves.toBe('ok');
  });

  it('取り込みや清掃が失敗してもロックを残さず、失敗を呼び出し元へ返す', async () => {
    const error = new Error('failed');
    await expect(withImportLock(() => Promise.reject(error))).rejects.toBe(error);
    await expect(runIfNoImport(() => Promise.reject(error))).rejects.toBe(error);
    await expect(runIfNoImport(async () => {})).resolves.toBe(true);
  });

  it('Web Locks 非対応なら取り込みは続け、安全を確かめられない清掃はしない', async () => {
    installMockLocks(null);
    const sweep = vi.fn(async () => {});
    await expect(withImportLock(async () => 'imported')).resolves.toBe('imported');
    await expect(runIfNoImport(sweep)).resolves.toBe(false);
    expect(sweep).not.toHaveBeenCalled();
  });
});
