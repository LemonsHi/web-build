import path from 'path-browserify';
import type { VirtualFileSystem } from '../../VirtualFileSystem';
import { createDirectoryIndex } from '../../VirtualFileSystem/directoryIndex';

// 开头的 # 可以是 alias 或 paths 前缀，只有路径之后的 # 才表示片段。
export function splitSpecifier(request: string) {
  const suffix = request.slice(1).match(/[?#].*$/)?.[0] || '';
  return { id: request.slice(0, request.length - suffix.length), suffix };
}

/** 一次构建内共享目录清单和文件类型检查，包含仍在进行的并发请求。 */
export function createFileResolver(
  vfs: VirtualFileSystem,
  extensions = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.css']
) {
  const files = new Map<string, ReturnType<typeof vfs.isFile>>();
  const directories = createDirectoryIndex(vfs);

  function isFile(file: string) {
    let pending = files.get(file);
    if (!pending) {
      pending = vfs.isFile(file);
      files.set(file, pending);
    }
    return pending;
  }

  async function withExtension(base: string, names: Set<string>) {
    const name = path.basename(base);
    for (const ext of extensions) {
      if (!names.has(name + ext)) continue;
      if (await isFile(base + ext)) return base + ext;
    }
    return null;
  }

  async function localFile(base: string) {
    // 已写明后缀的路径通常只需一次检查，无需读取整个父目录。
    if (!extensions.length) return (await isFile(base)) ? base : null;
    if (path.extname(base) && await isFile(base)) return base;
    const names = await directories.entries(path.dirname(base));
    const present = base === '/' || names.has(path.basename(base));
    if (present && await isFile(base)) return base;
    // 目录清单只排除缺失项，命中仍需区分文件和同名目录。
    const file = await withExtension(base, names);
    if (file || !present) return file;
    return withExtension(path.join(base, 'index'), await directories.entries(base));
  }

  function clear() {
    files.clear();
    directories.clear();
  }

  return { isFile, localFile, clear };
}
