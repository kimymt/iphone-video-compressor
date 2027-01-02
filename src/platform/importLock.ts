// 動画の取り込みと、起動時の残存ファイル清掃をタブ間で排他する (Web Locks API)。
//
// 取り込みは「OPFS へ書く → IndexedDB に登録する」の 2 段階なので、その途中のファイルは
// どの項目からも参照されていない。別タブの清掃がそれを残存ファイルと誤認して消さないようにする。

const IMPORT_LOCK = 'ivc-import';

function getLocks(): LockManager | null {
  return typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null;
}

/** 取り込み中であることを示しながら task を実行する。タブ同士の取り込みは妨げない。 */
export function withImportLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = getLocks();
  return locks ? locks.request(IMPORT_LOCK, { mode: 'shared' }, task) : task();
}

/**
 * どのタブも取り込んでいないときだけ task を実行する。待たずに諦めるので起動を遅らせない。
 * 安全を確かめられない環境 (Web Locks 非対応) でも実行しない。
 *
 * @returns task を実行したら true。
 */
export async function runIfNoImport(task: () => Promise<void>): Promise<boolean> {
  const locks = getLocks();
  if (!locks) return false;
  return locks.request(IMPORT_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await task();
    return true;
  });
}
