import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

import { ArchiveLimits, extractPackage } from '../src/PackageManager/archive';
import { VirtualFileSystem } from '../src/VirtualFileSystem';
import { packageTarball } from './fixtures/package';

const sri = (algorithm: string, input: Buffer) =>
  `${algorithm}-${createHash(algorithm).update(input).digest('base64')}`;

function streamed(data: Buffer, close = true) {
  const cancel = jest.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < data.length; offset += 19) {
        controller.enqueue(data.subarray(offset, offset + 19));
      }
      if (close) controller.close();
    },
    cancel,
  });
  return { response: { body } as Response, cancel };
}

describe('npm tarball extraction', () => {
  let vfs: VirtualFileSystem;
  let archive: Buffer;

  beforeAll(async () => {
    archive = await packageTarball('demo', '1.0.0', {
      'empty/': '',
      './src//data.txt': '示例',
      'lib/model.wasm': Buffer.alloc(96 * 1024, 0xff),
      'empty.data': '',
    });
  });

  beforeEach(async () => {
    vfs = await VirtualFileSystem.init({ fs: 'InMemory' });
  });

  it.each(['sha256', 'sha384', 'sha512'])(
    'checks %s over streamed gzip bytes and returns normalized file sizes',
    async (algorithm) => {
      const { response } = streamed(archive);
      const files = await extractPackage(response, vfs, '/stage', sri(algorithm, archive));
      expect(files).toEqual([
        ['package.json', Buffer.byteLength('{"name":"demo","version":"1.0.0"}')],
        ['src/data.txt', 6],
        ['lib/model.wasm', 96 * 1024],
        ['empty.data', 0],
      ]);
      expect(await vfs.readFile('/stage/src/data.txt')).toBe('示例');
    }
  );

  it('checks the compressed representation even when file contents are identical', async () => {
    const repacked = gzipSync(gunzipSync(archive), { level: 0 });
    await expect(
      extractPackage(new Response(repacked), vfs, '/stage', sri('sha512', archive))
    ).rejects.toThrow(/integrity 校验失败/);
  });

  it('accepts any matching digest of the strongest supported algorithm only', async () => {
    const weak = sri('sha256', archive);
    const wrong = sri('sha512', Buffer.from('different'));
    const strong = sri('sha512', archive);
    for (const value of [`${weak} ${wrong}`, `${wrong} ${weak}`]) {
      await expect(
        extractPackage(new Response(archive), vfs, '/stage', value)
      ).rejects.toThrow(/integrity 校验失败/);
    }
    await expect(
      extractPackage(new Response(archive), vfs, '/stage', `${wrong}\n${weak} ${strong}`)
    ).resolves.toHaveLength(4);
  });

  it('accepts missing integrity and inclusive size limits', async () => {
    const files = await extractPackage(new Response(archive), vfs, '/stage', undefined, {
      maxCompressedBytes: archive.length,
      maxUncompressedBytes: gunzipSync(archive).length,
      maxFileBytes: 96 * 1024,
      maxEntries: 5,
      maxDepth: 2,
      maxPathLength: './src//data.txt'.length,
    });
    expect(files).toHaveLength(4);
  });

  it.each(['', '   ', 'sha1-abc', 'sha256-abc', 'sha512-@@@@', 'not-an-integrity'])(
    'rejects invalid or unsupported metadata %p and cancels the response',
    async (value) => {
      const { response, cancel } = streamed(archive, false);
      await expect(extractPackage(response, vfs, '/stage', value)).rejects.toThrow(
        /integrity 无效/
      );
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(await vfs.exists('/stage')).toBe(false);
    }
  );

  it('does not fall back to a valid weaker digest when a stronger one is malformed', async () => {
    const malformed = `${sri('sha256', archive)} sha512-abc`;
    await expect(
      extractPackage(new Response(archive), vfs, '/stage', malformed)
    ).rejects.toThrow(/integrity 无效/);
  });

  it('rejects a known oversized response before reading its body', async () => {
    const { response, cancel } = streamed(archive, false);
    Object.assign(response, { headers: { get: () => String(archive.length) } });
    const getReader = jest.spyOn(response.body!, 'getReader');
    await expect(
      extractPackage(response, vfs, '/stage', undefined, { maxCompressedBytes: 48 })
    ).rejects.toThrow(/压缩包超出大小上限/);
    expect(getReader).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  const limits: [Partial<ArchiveLimits>, RegExp][] = [
    [{ maxCompressedBytes: 48 }, /压缩包超出大小上限/],
    [{ maxUncompressedBytes: 4096 }, /解压数据超出大小上限/],
    [{ maxFileBytes: 64 }, /单文件上限/],
    [{ maxEntries: 2 }, /条目数超出上限/],
    [{ maxDepth: 1 }, /路径深度超出上限/],
    [{ maxPathLength: 12 }, /路径长度超出上限/],
  ];
  it.each(limits)('cancels an unfinished download when exceeding %j', async (limit, error) => {
    const { response, cancel } = streamed(archive, false);
    await expect(extractPackage(response, vfs, '/stage', undefined, limit)).rejects.toThrow(error);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await vfs.exists('/stage/lib/model.wasm')).toBe(false);
  });
});
