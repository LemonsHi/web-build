import { Buffer } from 'buffer';
import { Inflate } from 'pako';
import path from 'path-browserify';
import tar from 'tar-stream';

import { VirtualFileSystem } from '../VirtualFileSystem';
import { createIntegrityCheck } from './integrity';

const MiB = 1024 * 1024;
const defaults = {
  maxCompressedBytes: 64 * MiB,
  maxUncompressedBytes: 256 * MiB, // 包括 tar 头、额外元数据及填充。
  maxFileBytes: 64 * MiB,
  maxEntries: 20_000,
  maxPathLength: 1024,
  maxDepth: 64,
};
export type ArchiveLimits = typeof defaults;

function cancelBody(body: Response['body']) {
  if (body?.cancel) void body.cancel().catch(() => undefined);
  else if (body && 'destroy' in body && typeof body.destroy === 'function') {
    body.destroy();
  }
}

/** 兼容浏览器的 ReadableStream、Node 测试环境及没有流式响应的 fetch 实现。 */
async function* readBody(response: Response, archive: tar.Extract) {
  const body = response.body;
  if (body?.getReader) {
    const reader = body.getReader();
    // 写盘错误可能发生在等待读取下个网络分片时。
    const cancel = () => void reader.cancel().catch(() => undefined);
    archive.once('close', cancel);
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        yield value;
      }
    } finally {
      archive.removeListener('close', cancel);
      cancel();
      reader.releaseLock();
    }
  } else if (body && Symbol.asyncIterator in body) {
    const cancel = () => cancelBody(body);
    archive.once('close', cancel);
    try {
      yield* (body as AsyncIterable<Uint8Array>);
    } finally {
      archive.removeListener('close', cancel);
    }
  } else {
    yield new Uint8Array(await response.arrayBuffer());
  }
}

/** tar-stream 使用 streamx。写端达到高水位时等待读端消费或关闭。 */
function waitForDrain(archive: tar.Extract): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      archive.removeListener('drain', done);
      archive.removeListener('close', done);
      resolve();
    };
    archive.once('drain', done);
    archive.once('close', done);
  });
}

async function inflate(
  response: Response,
  archive: tar.Extract,
  limits: ArchiveLimits,
  check: ReturnType<typeof createIntegrityCheck>
) {
  const decoder = new Inflate({
    chunkSize: Math.min(64 * 1024, limits.maxUncompressedBytes + 1),
  });
  const output: Uint8Array[] = [];
  let compressed = 0;
  let uncompressed = 0;
  let complete = false;
  decoder.onData = (data) => {
    uncompressed += data.byteLength;
    if (uncompressed > limits.maxUncompressedBytes) {
      throw new Error('解压数据超出大小上限');
    }
    output.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  };
  decoder.onEnd = (status) => {
    complete = status === 0;
  };

  for await (const chunk of readBody(response, archive)) {
    compressed += chunk.byteLength;
    if (compressed > limits.maxCompressedBytes) {
      throw new Error('压缩包超出大小上限');
    }
    check?.update(chunk);
    // pako.push 同步产出数据。限制每次输入大小，避免高压缩率的包一次展开全部内容。
    const step = 4096;
    for (let offset = 0; offset < chunk.length; offset += step) {
      if (archive.destroyed) return;
      if (!decoder.push(chunk.subarray(offset, offset + step))) {
        throw new Error('gzip 数据无效');
      }
      for (const data of output) {
        if (archive.destroyed) return;
        if (!archive.write(data)) await waitForDrain(archive);
      }
      output.length = 0;
    }
  }
  if (!complete) throw new Error('gzip 数据不完整');
  check?.verify();
  archive.end();
}

function entryPath(name: string, limits: ArchiveLimits) {
  const relative = name.replace(/^(?:\.\/)*(?:package\/)?/, '');
  if (relative.length > limits.maxPathLength) {
    throw new Error('压缩包路径长度超出上限');
  }
  const parts = relative.split('/').filter((part) => part && part !== '.');
  if (
    path.isAbsolute(relative) ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    parts.includes('..')
  ) {
    throw new Error('压缩包包含无效路径');
  }
  if (parts.length > limits.maxDepth) throw new Error('压缩包路径深度超出上限');
  return parts.join('/');
}

/** 每次只暂存一个文件的内容，全部校验成功后才返回用于安装缓存的文件清单。 */
export async function extractPackage(
  response: Response,
  vfs: VirtualFileSystem,
  directory: string,
  integrity?: string,
  overrides: Partial<ArchiveLimits> = {}
): Promise<Array<[string, number]>> {
  const limits = { ...defaults, ...overrides };
  let check: ReturnType<typeof createIntegrityCheck>;
  try {
    if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 0)) {
      throw new Error('压缩包资源上限无效');
    }
    if (Number(response.headers?.get('content-length')) > limits.maxCompressedBytes) {
      throw new Error('压缩包超出大小上限');
    }
    check = createIntegrityCheck(integrity);
  } catch (error) {
    cancelBody(response.body);
    throw error;
  }

  const archive = tar.extract();
  const batch = vfs.createWriteBatch();
  const files = new Map<string, number>();
  let entries = 0;
  let failure: Error | undefined;
  const producer = inflate(response, archive, limits, check).catch((error) => {
    failure = error instanceof Error ? error : new Error(String(error));
    archive.destroy(failure);
  });
  try {
    for await (const entry of archive) {
      if (++entries > limits.maxEntries) throw new Error('压缩包条目数超出上限');
      const { name, type, size = 0 } = entry.header;
      if (type !== 'file' && type !== 'directory') {
        throw new Error(`不支持的压缩包条目类型: ${type}`);
      }
      if (!Number.isSafeInteger(size) || size < 0 || size > limits.maxFileBytes) {
        throw new Error('压缩包条目大小无效或超出单文件上限');
      }
      const relative = entryPath(name, limits);
      if (type === 'file' && !relative) throw new Error('压缩包包含无效路径');
      const target = path.join(directory, relative);
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of entry) {
        bytes += chunk.byteLength;
        if (bytes > size) throw new Error('压缩包条目大小不一致');
        chunks.push(chunk);
      }
      if (bytes !== size) throw new Error('压缩包条目大小不一致');
      if (type === 'directory') {
        await batch.mkdir(target);
      } else {
        const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        await batch.writeFile(target, data);
        files.set(relative, bytes);
      }
    }
  } finally {
    archive.destroy();
    await producer;
  }
  if (failure) throw failure;
  return Array.from(files);
}
