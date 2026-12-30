import { Buffer } from 'buffer';
import { Inflate } from 'pako';
import path from 'path-browserify';
import tar from 'tar-stream';

import { VirtualFileSystem } from '../VirtualFileSystem';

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
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } else if (body && Symbol.asyncIterator in body) {
    yield* (body as AsyncIterable<Uint8Array>);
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

async function inflate(response: Response, archive: tar.Extract) {
  const decoder = new Inflate();
  const output: Uint8Array[] = [];
  let complete = false;
  decoder.onData = (data) => {
    output.push(data instanceof Uint8Array ? data : new Uint8Array(data));
  };
  decoder.onEnd = (status) => {
    complete = status === 0;
  };

  try {
    for await (const chunk of readBody(response, archive)) {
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
    archive.end();
  } catch (error) {
    archive.destroy(error instanceof Error ? error : new Error(String(error)));
  }
}

/** 每次只暂存一个文件的内容，写入完成后再消费下一个条目。 */
export async function extractPackage(
  response: Response,
  vfs: VirtualFileSystem,
  directory: string
): Promise<void> {
  const archive = tar.extract();
  const batch = vfs.createWriteBatch();
  const producer = inflate(response, archive);
  try {
    for await (const entry of archive) {
      const { name, type } = entry.header;
      const relative = name.replace(/^package\//, '');
      if (
        path.isAbsolute(relative) ||
        relative.includes('\\') ||
        relative.split('/').includes('..')
      ) {
        throw new Error('压缩包包含无效路径');
      }
      if (type !== 'file' && type !== 'directory') {
        throw new Error(`不支持的压缩包条目类型: ${type}`);
      }

      const target = path.join(directory, relative);
      const chunks: Uint8Array[] = [];
      for await (const chunk of entry) chunks.push(chunk);
      if (type === 'directory') {
        await batch.mkdir(target);
      } else {
        const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        await batch.writeFile(target, data);
      }
    }
  } finally {
    archive.destroy();
    await producer;
  }
}
