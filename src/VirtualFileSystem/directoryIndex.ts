import type { VirtualFileSystem } from './index';

/** 仅用于单次操作。相同目录的并发查询共享一次读取，其他 I/O 错误原样上报。 */
export function createDirectoryIndex(vfs: VirtualFileSystem) {
  const directories = new Map<string, Promise<Set<string>>>();
  function entries(dir: string) {
    let pending = directories.get(dir);
    if (!pending) {
      pending = vfs.readdir(dir).then(names => new Set(names), error => {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return new Set<string>();
        throw error;
      });
      directories.set(dir, pending);
    }
    return pending;
  }
  return { entries, clear: () => directories.clear() };
}
