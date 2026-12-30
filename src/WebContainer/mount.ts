import { Buffer } from 'buffer';
import path from 'path-browserify';
import type { VirtualFileSystem } from '../VirtualFileSystem';
import { createDirectoryIndex } from '../VirtualFileSystem/directoryIndex';
import type { IFile } from './index';

const READ_LIMIT = 8;
const BATCH_BYTES = 2 * 1024 * 1024;

export async function mountFiles(fs: VirtualFileSystem, files: IFile, directory: string) {
  const batch = fs.createWriteBatch();
  const pending = new Map<string, string | Uint8Array>();
  const directories = createDirectoryIndex(fs);
  const misses = new Set<string>();
  let bytes = 0;

  async function unchanged(file: string, content: string | Uint8Array) {
    const dir = path.dirname(file);
    // 只有遇到缺失文件后才加载目录清单，避免重复挂载时额外遍历大目录。
    if (misses.has(dir)) {
      const names = await directories.entries(dir);
      const name = path.basename(file);
      if (!names.has(name)) {
        // 本批次将创建此文件。同一路径的下一次比对在写入完成后才会开始。
        names.add(name);
        return false;
      }
    }
    try {
      const data = await fs.readFile(file, null);
      const expected = typeof content === 'string' ? Buffer.from(content) :
        Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      return data.equals(expected);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      misses.add(dir);
      return false;
    }
  }

  // 批内只并发读取，按原顺序写入。遇到目录或同一路径的下一次挂载时先提交。
  async function flush() {
    if (!pending.size) return;
    const entries = Array.from(pending);
    const results = await Promise.allSettled(entries.map(([file, content]) => unchanged(file, content)));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      if (!result.value) await batch.writeFile(...entries[index]);
    }
    pending.clear();
    bytes = 0;
  }

  async function visit(tree: IFile, dir: string) {
    for (const [name, item] of Object.entries(tree)) {
      const file = path.resolve('/', path.join(dir, name));
      if (item.fileType === 'directory') {
        await flush();
        await batch.mkdir(file);
        if (item.children) await visit(item.children, file);
      } else {
        const content = item.content ?? '';
        const size = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength;
        // 按传入内容的字节数分批，大资源单独比对。
        if (pending.size === READ_LIMIT || pending.has(file) || bytes + size > BATCH_BYTES) {
          await flush();
        }
        pending.set(file, content);
        bytes += size;
      }
    }
  }

  await visit(files, directory);
  await flush();
}
