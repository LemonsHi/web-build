import { sha256 } from '@noble/hashes/sha2';
import { Buffer } from 'buffer';
import type { OutputFile } from 'esbuild-wasm';
import path from 'path-browserify';
import type { VirtualFileSystem } from '../VirtualFileSystem';

interface OutputStamp {
  hash: string;
  size: number;
  mtime: number;
  digest: Buffer;
}

// 仅清理本进程生成且未被用户改动的文件，绝不从项目文件读取待删除路径。
type ProjectOutputs = Map<string, Map<string, OutputStamp>>;
const generated = new WeakMap<VirtualFileSystem, ProjectOutputs>();

async function statFile(vfs: VirtualFileSystem, file: string) {
  try {
    return await vfs.stats(file);
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
}

function unchanged(stats: Awaited<ReturnType<typeof statFile>>, stamp: OutputStamp) {
  return stats?.isFile() && stats.size === stamp.size &&
    stats.mtime.getTime() === stamp.mtime;
}

/** 先暂存所有变更，再提交替换和删除。BrowserFS 仅保证单次 rename 的原子性。 */
export async function publishOutputs(vfs: VirtualFileSystem, root: string, files: OutputFile[]) {
  if (!files.length) throw new Error('构建未生成任何产物');
  let projects = generated.get(vfs);
  if (!projects) {
    projects = new Map();
    generated.set(vfs, projects);
  }
  const previous = projects.get(root);
  const next = new Map<string, OutputStamp>();
  const writes = new Map<string, OutputFile>();
  const obsolete: string[] = [];
  for (const output of files) {
    const file = output.path;
    const old = previous?.get(file);
    if (old && old.hash === output.hash && unchanged(await statFile(vfs, file), old)) {
      next.set(file, old);
    } else {
      writes.set(file, output);
    }
  }
  if (previous) {
    for (const file of previous.keys()) {
      if (!next.has(file) && !writes.has(file)) obsolete.push(file);
    }
  }
  if (!writes.size && !obsolete.length) {
    projects.set(root, next);
    return;
  }

  const work = await vfs.createTempDirectory(root);
  const staged = (file: string) => path.join(work, 'new', path.resolve('/', file));
  const batch = vfs.createWriteBatch();
  const undo: Array<() => Promise<void>> = [];
  let keepBackup = false;
  try {
    for (const [file, { contents }] of writes) {
      await batch.writeFile(staged(file), contents);
      const expected = Buffer.from(contents.buffer, contents.byteOffset, contents.byteLength);
      if (!(await vfs.readFile(staged(file), null)).equals(expected)) {
        throw new Error(`暂存产物校验失败：${file}`);
      }
      await batch.mkdir(path.dirname(file));
    }

    for (const file of [...writes.keys(), ...obsolete]) {
      const existing = await statFile(vfs, file);
      const output = writes.get(file);
      // 暂存期间用户仍可能编辑旧产物，移除前再核对。
      const old = previous?.get(file);
      if (!output) {
        if (!old || !unchanged(existing, old)) continue;
        // IndexedDB 时间戳的分辨率有限，同一毫秒内的等长编辑也要保留。
        const current = await vfs.readFile(file, null);
        if (!old.digest.equals(Buffer.from(sha256(current)))) continue;
      }
      if (existing) {
        if (!existing.isFile()) throw new Error(`产物路径不是文件：${file}`);
        const backup = path.join(work, 'old', path.resolve('/', file));
        await batch.mkdir(path.dirname(backup));
        await vfs.rename(file, backup);
        undo.push(() => vfs.rename(backup, file));
      }
      if (!output) continue;
      await vfs.rename(staged(file), file);
      if (!existing) undo.push(() => vfs.deleteFile(file));
      const stats = await vfs.stats(file);
      if (!stats?.isFile() || stats.size !== output.contents.byteLength) {
        throw new Error(`无法确认构建产物：${file}`);
      }
      next.set(file, {
        hash: output.hash,
        size: stats.size,
        mtime: stats.mtime.getTime(),
        digest: Buffer.from(sha256(output.contents)),
      });
    }
    projects.set(root, next);
  } catch (error) {
    const failures: unknown[] = [];
    for (const restore of undo.reverse()) {
      try {
        await restore();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) {
      keepBackup = true;
      throw new Error(`${error}。回滚失败，已保留备份目录 ${work}：${failures.join('，')}`);
    }
    throw error;
  } finally {
    if (!keepBackup) {
      await vfs.removeDirectory(work).catch((error) =>
        console.warn(`无法清理构建暂存目录 ${work}`, error)
      );
    }
  }
}
