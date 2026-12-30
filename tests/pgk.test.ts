import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import { installedVersionMatches, PackageManager } from '../src/PackageManager';
import { VirtualFileSystem } from '../src/VirtualFileSystem';
import { packageTarball } from './fixtures/package';

const registry = 'https://registry.test';
const v1: [string, string, string] = ['demo', '1.0.0', `${registry}/demo-1.tgz`];
const v2: [string, string, string] = ['demo', '2.0.0', `${registry}/demo-2.tgz`];

describe('PackageManager', () => {
  let vfs: VirtualFileSystem;
  let manager: PackageManager;
  let request: jest.SpiedFunction<typeof fetch>;

  beforeEach(async () => {
    vfs = await VirtualFileSystem.init({ fs: 'InMemory', options: {} });
    manager = new PackageManager(vfs);
    request = jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('Unexpected URL'));
  });

  afterEach(() => jest.restoreAllMocks());

  it('extracts files and explicit directories into the package directory', async () => {
    const archive = await packageTarball('demo', '1.0.0', {
      'lib/index.js': 'export default "示例";',
      'empty/': '',
    });
    request.mockResolvedValueOnce(new Response(archive));

    await manager.installPackage('/app', v1);
    expect(request).toHaveBeenCalledWith(v1[2]);
    expect(await vfs.readFile('/app/node_modules/demo/lib/index.js')).toBe(
      'export default "示例";'
    );
    expect(await vfs.isDirectory('/app/node_modules/demo/empty')).toBe(true);
  });

  it('streams a gzip response and preserves arbitrary binary assets', async () => {
    const data = Buffer.alloc(256 * 1024);
    for (let index = 0; index < data.length; index++) {
      data[index] = (index * index + (index >>> 8)) & 255;
    }
    const archive = await packageTarball('demo', '1.0.0', {
      'assets/model.wasm': data,
      'assets/empty.dat': Buffer.alloc(0),
    });
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= archive.length) return controller.close();
        controller.enqueue(archive.subarray(offset, offset + 1024));
        offset += 1024;
      },
    });
    // 没有 arrayBuffer 方法，确保走分块读取逻辑。
    request.mockResolvedValueOnce({ ok: true, body } as Response);
    await manager.installPackage('/app', v1);
    const assets = '/app/node_modules/demo/assets';
    expect((await vfs.readFile(`${assets}/model.wasm`, null)).equals(data)).toBe(true);
    expect(await vfs.readFile(`${assets}/empty.dat`, null)).toHaveLength(0);
  });

  it('discards incomplete responses and invalid paths without modifying installed files', async () => {
    const modules = '/app/node_modules';
    await vfs.writeFile(`${modules}/demo/index.js`, 'old');
    await vfs.writeFile(`${modules}/other/index.js`, 'keep');
    const archive = await packageTarball('demo', '2.0.0', {
      'index.js': 'new'.repeat(50000),
    });
    request
      .mockResolvedValueOnce(new Response(archive.subarray(0, -4)))
      .mockResolvedValueOnce(new Response(await packageTarball('demo', '2.0.0', {
        '../../other/index.js': 'invalid',
      })));
    await expect(manager.installPackage('/app', v2)).rejects.toThrow(/gzip/);
    await expect(manager.installPackage('/app', v2)).rejects.toThrow(/无效路径/);
    expect((await vfs.readdir(modules)).sort()).toEqual(['demo', 'other']);
    expect(await vfs.readFile(`${modules}/demo/index.js`)).toBe('old');
    expect(await vfs.readFile(`${modules}/other/index.js`)).toBe('keep');
  });

  it('cancels an unfinished download when a streamed write fails', async () => {
    const archive = await packageTarball('demo', '1.0.0', {
      'lib/index.js': 'x'.repeat(128 * 1024),
    });
    const cancel = jest.fn();
    const body = new ReadableStream<Uint8Array>({
      // 故意不结束响应。只有提前写入第一个文件，才会触发本次失败。
      start(controller) {
        controller.enqueue(archive.subarray(0, -8));
      },
      cancel,
    });
    request.mockResolvedValueOnce({ ok: true, body } as Response);
    jest.spyOn(vfs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    await expect(manager.installPackage('/app', v1)).rejects.toThrow('disk full');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(await vfs.readdir('/app/node_modules')).toEqual([]);
  });

  it('rolls back failed writes and renames before retrying an upgrade', async () => {
    const target = '/app/node_modules/demo/index.js';
    await vfs.writeFile(target, 'old');
    const next = await packageTarball('demo', '2.0.0', { 'index.js': 'new' });
    request.mockImplementation(async () => new Response(next));
    jest.spyOn(vfs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    await expect(manager.installPackage('/app', v2)).rejects.toThrow('disk full');
    expect(await vfs.readFile(target)).toBe('old');
    const rename = vfs.rename.bind(vfs);
    jest.spyOn(vfs, 'rename')
      .mockImplementationOnce(rename)
      .mockRejectedValueOnce(new Error('rename failed'));
    await expect(manager.installPackage('/app', v2)).rejects.toThrow('rename failed');
    expect(await vfs.readFile(target)).toBe('old');
    expect(await vfs.readdir('/app/node_modules')).toEqual(['demo']);
    await manager.installPackage('/app', v2);
    expect(await vfs.readFile(target)).toBe('new');
    manager.clearInstallCache();
    await manager.installPackage('/app', v2);
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('shares pending downloads and retries after a failed download', async () => {
    request.mockResolvedValueOnce(new Response('', { status: 503 }));
    const results = await Promise.allSettled([
      manager.installPackage('/app', v1),
      manager.installPackage('/app', v1),
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: { message: expect.stringMatching(/demo@1\.0\.0.*503/) },
      });
    }
    expect(await vfs.exists('/app/node_modules/demo')).toBe(false);

    request.mockResolvedValueOnce(
      new Response(await packageTarball('demo', '1.0.0'))
    );
    await manager.installPackage('/app', v1);
    await manager.installPackage('/app', v1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await vfs.isFile('/app/node_modules/demo/package.json')).toBe(true);
  });

  it('does not cache a failed write', async () => {
    const archive = await packageTarball('demo', '1.0.0');
    request.mockImplementation(async () => new Response(archive));
    jest.spyOn(vfs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    await expect(manager.installPackage('/app', v1)).rejects.toThrow('disk full');
    await manager.installPackage('/app', v1);
    expect(await vfs.isFile('/app/node_modules/demo/package.json')).toBe(true);
  });

  it('rejects a mismatched archive without replacing the working version', async () => {
    const first = await packageTarball('demo', '1.0.0');
    const second = await packageTarball('demo', '2.0.0');
    request
      .mockResolvedValueOnce(new Response(first))
      .mockResolvedValueOnce(new Response(first))
      .mockResolvedValueOnce(new Response(second));
    const manifest = '/app/node_modules/demo/package.json';
    await manager.installPackage('/app', v1);
    await expect(manager.installPackage('/app', v2)).rejects.toThrow('不一致');
    expect(JSON.parse(String(await vfs.readFile(manifest))).version).toBe('1.0.0');
    await manager.installPackage('/app', v2);
    expect(JSON.parse(String(await vfs.readFile(manifest))).version).toBe('2.0.0');
  });

  it('reinstalls when another operation replaced the cached files', async () => {
    const first = await packageTarball('demo', '1.0.0');
    request.mockImplementation(async () => new Response(first));
    await manager.installPackage('/app', v1);
    const path = '/app/node_modules/demo/package.json';
    await vfs.writeFile(path, JSON.stringify({ name: 'demo', version: '2.0.0' }));
    await manager.installPackage('/app', v1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(await vfs.readFile(path))).version).toBe('1.0.0');
  });

  it('checks the manifest byte length even when the package name and version still match', async () => {
    const file = '/app/node_modules/demo/package.json';
    const data = JSON.stringify({ name: 'demo', version: '1.0.0', description: '中文' });
    const check = () => installedVersionMatches(vfs, '/app', v1, [['package.json', Buffer.byteLength(data)]]);
    await vfs.writeFile(file, data);
    expect(await check()).toBe(true);
    await vfs.writeFile(file, data + '\n');
    expect(await check()).toBe(false);
  });

  it('repairs a truncated main and missing internal assets without rereading source files', async () => {
    const tar = pack();
    const manifest = { name: 'demo', version: '1.0.0', main: './lib/main.cjs' };
    tar.entry({ name: 'package/package.json' }, JSON.stringify(manifest));
    tar.entry({ name: 'package/lib/main.cjs' }, 'module.exports = "你好"');
    tar.entry({ name: 'package/lib/data.bin' }, Buffer.from([0, 255, 1]));
    tar.finalize();
    const chunks: Buffer[] = [];
    for await (const chunk of tar) chunks.push(chunk);
    const bytes = gzipSync(Buffer.concat(chunks));
    request.mockImplementation(async () => new Response(bytes));

    const install = () => manager.installPackage('/app', v1);
    const main = '/app/node_modules/demo/lib/main.cjs';
    const asset = '/app/node_modules/demo/lib/data.bin';
    await install();
    const reads = jest.spyOn(vfs, 'readFile');
    await install();
    expect(reads.mock.calls.map(([file]) => file)).toEqual(['/app/node_modules/demo/package.json']);
    expect(request).toHaveBeenCalledTimes(1);

    await vfs.writeFile(main, 'module');
    await install();
    expect(await vfs.readFile(main)).toBe('module.exports = "你好"');
    await vfs.deleteFile(asset);
    await install();
    expect(await vfs.readFile(asset, null)).toEqual(Buffer.from([0, 255, 1]));
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('uses the registry integrity when no tarball is supplied and distinguishes a changed digest', async () => {
    const good = await packageTarball('demo', '1.0.0', { 'index.js': 'good' });
    const wrong = await packageTarball('demo', '1.0.0', { 'index.js': 'oops' });
    const sri = (bytes: Buffer) => 'sha384-' + createHash('sha384').update(bytes).digest('base64');
    const metadata = { versions: {
      [v1[1]]: { dist: { tarball: v1[2], integrity: sri(good) } },
    } };
    request
      .mockResolvedValueOnce(new Response(JSON.stringify(metadata)))
      .mockResolvedValueOnce(new Response(wrong))
      .mockResolvedValueOnce(new Response(good))
      .mockResolvedValueOnce(new Response(wrong));
    await expect(manager.installPackage('/app', ['demo', '1', ''])).rejects.toThrow(/integrity/);
    expect(await vfs.exists('/app/node_modules/demo')).toBe(false);
    await manager.installPackage('/app', [...v1, sri(good)]);
    await manager.installPackage('/app', [...v1, sri(wrong)]);
    expect(await vfs.readFile('/app/node_modules/demo/index.js')).toBe('oops');
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('distinguishes roots, upgrades, downgrades and registry changes', async () => {
    const first = await packageTarball('demo', '1.0.0');
    const second = await packageTarball('demo', '2.0.0');
    request.mockImplementation(
      async (url) => new Response(url === v1[2] ? first : second)
    );
    const manifest = async (root: string) =>
      JSON.parse(
        (await vfs.readFile(`${root}/node_modules/demo/package.json`)) as string
      );

    await manager.installPackage('/a', v1);
    await manager.installPackage('/b', v1);
    await manager.installPackage('/a', v2);
    expect((await manifest('/a')).version).toBe('2.0.0');
    expect((await manifest('/b')).version).toBe('1.0.0');

    await manager.installPackage('/a', v1);
    expect((await manifest('/a')).version).toBe('1.0.0');
    await manager.installPackage('/a', v1, { registry });
    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['latest', v1],
    ['next', v2],
    ['^1.0.0', v1],
    ['>=1.0.0', v2],
  ] as const)('resolves %s and returns the selected dependencies', async (spec, expected) => {
    const metadata = {
      'dist-tags': { latest: v1[1], next: v2[1] },
      versions: {
        [v1[1]]: { dist: { tarball: v1[2] }, dependencies: { child: '^1' } },
        [v2[1]]: { dist: { tarball: v2[2] } },
      },
    };
    request.mockResolvedValueOnce(new Response(JSON.stringify(metadata)));
    const result = await manager.dependenciesAnylysis(['demo', spec], { registry });
    expect(request).toHaveBeenCalledWith(`${registry}/demo`, {
      headers: { Accept: expect.stringContaining('application/vnd.npm.install-v1+json') },
    });
    expect(result).toEqual({
      currentNpmInfo: expected,
      dependencies: expected === v1 ? [['child', '^1']] : [],
    });
  });

  it('resolves the version before installing without a tarball URL', async () => {
    const metadata = {
      'dist-tags': { latest: v1[1] },
      versions: { [v1[1]]: { dist: { tarball: v1[2] } } },
    };
    request
      .mockResolvedValueOnce(new Response(JSON.stringify(metadata)))
      .mockResolvedValueOnce(new Response(await packageTarball('demo', v1[1])));

    await manager.installPackage('/app', ['demo', 'latest', ''], { registry });
    expect(request).toHaveBeenNthCalledWith(1, `${registry}/demo`, {
      headers: { Accept: expect.stringContaining('application/vnd.npm.install-v1+json') },
    });
    expect(request).toHaveBeenNthCalledWith(2, v1[2]);
    expect(await vfs.isFile('/app/node_modules/demo/package.json')).toBe(true);
  });

  it('prefers a shared version and retains the first range if a nested version is needed', async () => {
    const metadata = {
      versions: {
        [v1[1]]: { dist: { tarball: v1[2] } },
        [v2[1]]: { dist: { tarball: v2[2] } },
      },
    };
    request.mockImplementation(async () => new Response(JSON.stringify(metadata)));
    const resolve = (first: string, extra: string) =>
      manager.dependenciesAnylysis(['demo', first], { registry }, undefined, [extra]);
    expect((await resolve('*', '^1')).currentNpmInfo).toEqual(v1);
    expect((await resolve('^2', '^1')).currentNpmInfo).toEqual(v2);
    await expect(resolve('^3', '^1')).rejects.toThrow('未找到');
  });

  it('reports the requested name, version and cause of resolution errors', async () => {
    request
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ versions: {} })));
    await expect(manager.dependenciesAnylysis(['demo', 'latest'])).rejects.toThrow(
      /demo@latest.*404/
    );
    await expect(manager.dependenciesAnylysis(['demo', '^3'])).rejects.toThrow(
      /demo@\^3.*未找到/
    );
  });
});
