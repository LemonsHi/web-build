import { createHash } from 'node:crypto';
import { spawn, Thread } from 'threads';
import { VirtualFileSystem } from '../src/VirtualFileSystem';
import { WebContainer } from '../src/WebContainer';
import { packageTarball } from './fixtures/package';

// 仅替换线程传输和网络。每个 Worker 运行真实的入口代码，共享同一内存文件系统。
jest.mock('threads', () => ({
  spawn: jest.fn(),
  Thread: { terminate: jest.fn() },
}));
jest.mock('worker-loader!../workers/npm.worker.ts', () => class { kind = 'npm'; terminate = jest.fn(); }, { virtual: true });
jest.mock('worker-loader!../workers/install.worker.ts', () => class { kind = 'install'; terminate = jest.fn(); }, { virtual: true });
jest.mock('worker-loader!../workers/build.worker.ts', () => class { kind = 'build'; terminate = jest.fn(); }, { virtual: true });
const mockExpose = jest.fn();
jest.mock('threads/worker', () => ({ expose: mockExpose }));

const root = '/app';
const registry = 'https://registry.test';
const pkg = root + '/node_modules/sample';
let fs: VirtualFileSystem;
let container: WebContainer;
let request: jest.SpiedFunction<typeof fetch>;

const buildWorker = {
  init: jest.fn(),
  build: jest.fn(),
  stop: jest.fn(),
};

function createWorker(kind: string) {
  if (kind === 'build') return buildWorker;
  jest.isolateModules(() => {
    const { VirtualFileSystem: WorkerFS } = require('../src/VirtualFileSystem');
    jest.spyOn(WorkerFS, 'init').mockResolvedValue(fs);
    if (kind === 'npm') require('../src/workers/npm.worker');
    else require('../src/workers/install.worker');
  });
  return mockExpose.mock.calls[mockExpose.mock.calls.length - 1][0];
}

const install = (source = registry) =>
  container.spawn('npm', ['install', '--registry=' + source]);

async function manifest(dependencies: Record<string, string>) {
  await fs.writeFile(root + '/package.json', JSON.stringify({ dependencies }));
}

function metadata(name: string, version: string, dependencies = {}, integrity?: string) {
  return new Response(JSON.stringify({
    'dist-tags': { latest: version },
    versions: {
      [version]: { dist: { tarball: registry + '/' + name + '.tgz', integrity }, dependencies },
    },
  }));
}

async function archive(version: string, name = 'sample') {
  return new Response(await packageTarball(name, version, { 'index.js': version }));
}

type Versions = Record<string, Record<string, Record<string, string>>>;

function mockRegistry(graph: Versions, failOnce?: string) {
  const downloads: string[] = [];
  request.mockImplementation(async (url) => {
    const key = decodeURIComponent(String(url).slice(registry.length + 1));
    if (key.endsWith('.tgz')) {
      const id = key.slice(0, -4);
      downloads.push(id);
      if (id === failOnce) {
        failOnce = undefined;
        return new Response('', { status: 503 });
      }
      const separator = id.lastIndexOf('@');
      return archive(id.slice(separator + 1), id.slice(0, separator));
    }
    if (!graph[key]) return new Response('', { status: 404 });
    const versions = Object.fromEntries(
      Object.entries(graph[key]).map(([version, dependencies]) => [
        version,
        { dependencies, dist: { tarball: `${registry}/${key}@${version}.tgz` } },
      ])
    );
    return new Response(JSON.stringify({ versions }));
  });
  return downloads;
}

beforeAll(() => {
  Object.defineProperty(global, 'window', { value: {}, configurable: true });
  Object.defineProperty(global, 'navigator', { value: { userAgent: 'node' }, configurable: true });
});

beforeEach(async () => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  fs = await VirtualFileSystem.init({ fs: 'InMemory', options: {} });
  container = new WebContainer(fs, root, 2);
  await manifest({ sample: '1.0.0' });
  (spawn as jest.Mock).mockImplementation(async ({ kind }) => createWorker(kind));
  request = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected request'));
  buildWorker.init.mockResolvedValue({ success: true });
  buildWorker.build.mockResolvedValue({ success: true, outputs: [root + '/dist/app.js'] });
});

afterEach(async () => {
  await container.dispose();
  jest.restoreAllMocks();
});

test('解析失败时安装命令拒绝，不写缓存，释放 Worker', async () => {
  request.mockResolvedValueOnce(new Response('', { status: 404 }));
  const log = jest.fn();
  await expect(container.spawn('npm', ['install'], log)).rejects.toThrow(/sample.*404/);
  expect(log).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  expect(await fs.exists(root + '/.depCache')).toBe(false);
  expect(await fs.exists(root + '/.installCache')).toBe(false);
  expect(Thread.terminate).toHaveBeenCalledTimes(1);
});

test('下载失败不会写入成功标记，重试会下载并安装，之后命中缓存', async () => {
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'));
  await expect(install()).rejects.toThrow(/sample.*503/);
  expect(await fs.exists(root + '/.installCache')).toBe(false);
  expect(Thread.terminate).toHaveBeenCalledTimes(2);
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
  await install();
  expect(request).toHaveBeenCalledTimes(4);
  expect(spawn).toHaveBeenCalledTimes(4);
});

test('换版会替换旧文件，移除依赖时清理不可达的子依赖，保留其他目录', async () => {
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0', { child: '^1' }))
    .mockResolvedValueOnce(metadata('child', '1.0.0', { sample: '^1' }))
    .mockImplementationOnce(async () => archive('1.0.0'))
    .mockImplementationOnce(async () => archive('1.0.0', 'child'))
    .mockResolvedValueOnce(metadata('sample', '2.0.0'))
    .mockResolvedValueOnce(await archive('2.0.0'));
  await install();
  await fs.writeFile(pkg + '/obsolete.js', 'old');
  await fs.writeFile(root + '/node_modules/user/index.js', 'keep');
  expect(await fs.exists(root + '/node_modules/child')).toBe(true);
  await manifest({ sample: '^2' });
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('2.0.0');
  expect(await fs.exists(pkg + '/obsolete.js')).toBe(false);
  expect(await fs.exists(root + '/node_modules/child')).toBe(false);
  await manifest({});
  await install();
  expect(await fs.exists(pkg)).toBe(false);
  expect(await fs.readFile(root + '/node_modules/user/index.js')).toBe('keep');
  expect(request).toHaveBeenCalledTimes(6);
});

test('旧版缓存、目录丢失及来源变更均不会误命中', async () => {
  await fs.writeFile(root + '/.depCache', JSON.stringify([['sample', '0.9.0', 'old']]));
  await fs.writeFile(root + '/.installCache', '["sample"]');
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'))
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'));
  await install();
  await fs.removeDirectory(pkg);
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
  await install('https://mirror.test');
  expect(request).toHaveBeenNthCalledWith(4, 'https://mirror.test/sample', {
    headers: { Accept: expect.stringContaining('application/vnd.npm.install-v1+json') },
  });
  expect(request).toHaveBeenCalledTimes(5);
});

test('新的 dist-tag 指向会重新解析', async () => {
  await manifest({ sample: 'latest' });
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'))
    .mockResolvedValueOnce(metadata('sample', '2.0.0'))
    .mockResolvedValueOnce(await archive('2.0.0'));
  await install();
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('2.0.0');
});

test('间接依赖与根版本不兼容时嵌套安装，兼容的循环边复用已有目录', async () => {
  const downloads = mockRegistry({
    sample: { '1.0.0': { child: '^1' }, '2.0.0': { child: '^1' } },
    child: { '1.0.0': { sample: '^2' } },
  });
  await install();
  const child = root + '/node_modules/child';
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
  expect(await fs.readFile(child + '/node_modules/sample/index.js')).toBe('2.0.0');
  expect(downloads.sort()).toEqual(['child@1.0.0', 'sample@1.0.0', 'sample@2.0.0']);
  request.mockClear();
  await install();
  expect(request).not.toHaveBeenCalled();
});

test('跨分支同名包按路径缓存，升级父包、修复丢失目录和移除分支后仍正确', async () => {
  await manifest({ a: '^1', b: '^1' });
  const downloads = mockRegistry({
    a: { '1.0.0': { '@scope/lib': '^1' } },
    b: { '1.0.0': { '@scope/lib': '^2' }, '2.0.0': { '@scope/lib': '^2' } },
    '@scope/lib': { '1.0.0': {}, '2.0.0': {} },
  });
  const top = root + '/node_modules/@scope/lib';
  const nested = root + '/node_modules/b/node_modules/@scope/lib';
  await install();
  expect(await fs.readFile(top + '/index.js')).toBe('1.0.0');
  expect(await fs.readFile(nested + '/index.js')).toBe('2.0.0');

  downloads.length = 0;
  await fs.removeDirectory(nested);
  await install();
  expect(downloads).toEqual(['@scope/lib@2.0.0']);
  downloads.length = 0;
  await manifest({ a: '^1', b: '^2' });
  await install();
  expect(downloads).toEqual(['b@2.0.0', '@scope/lib@2.0.0']);
  expect(await fs.readFile(nested + '/index.js')).toBe('2.0.0');

  await manifest({ b: '^2' });
  await install();
  expect(await fs.exists(nested)).toBe(false);
  expect(await fs.exists(root + '/node_modules/a')).toBe(false);
  expect(await fs.readFile(top + '/index.js')).toBe('2.0.0');
});

test('嵌套下载失败后只重试未完成的目录', async () => {
  await manifest({ a: '^1', child: '^1', leaf: '^1' });
  const downloads = mockRegistry({
    a: { '1.0.0': { child: '^2' } },
    child: { '1.0.0': {}, '2.0.0': { leaf: '^2' } },
    leaf: { '1.0.0': {}, '2.0.0': {} },
  }, 'leaf@2.0.0');
  await expect(install()).rejects.toThrow(/leaf.*503/);
  downloads.length = 0;
  await install();
  expect(downloads).toEqual(['leaf@2.0.0']);
  const nested = root + '/node_modules/a/node_modules/child/node_modules/leaf';
  expect(await fs.readFile(nested + '/index.js')).toBe('2.0.0');
});

test('不满足任一分支的版本范围时拒绝整个安装', async () => {
  mockRegistry({
    sample: { '1.0.0': { child: '^1' } },
    child: { '1.0.0': { sample: '^2' } },
  });
  await expect(install()).rejects.toThrow(/sample@\^2/);
  expect(await fs.exists(root + '/.installCache')).toBe(false);
});

test('无法用有限目录表达的交替自依赖不会无限递归', async () => {
  mockRegistry({
    sample: { '1.0.0': { sample: '^2' }, '2.0.0': { sample: '^1' } },
  });
  await expect(install()).rejects.toThrow(/循环依赖/);
  expect(request).toHaveBeenCalledTimes(2);
  expect(await fs.exists(root + '/.installCache')).toBe(false);
});

test('构建失败、无返回值和初始化失败均拒绝并释放线程', async () => {
  const build = () => container.spawn('npm', ['run', 'build']);
  buildWorker.build.mockRejectedValueOnce(new Error('syntax error'));
  await expect(build()).rejects.toThrow('syntax error');
  buildWorker.build.mockResolvedValueOnce(undefined);
  await expect(build()).rejects.toThrow('构建失败');
  buildWorker.init.mockRejectedValueOnce(new Error('init failed'));
  await expect(build()).rejects.toThrow('init failed');
  expect(buildWorker.stop).toHaveBeenCalledTimes(2);
  expect(Thread.terminate).toHaveBeenCalledTimes(3);
  await build();
  expect(buildWorker.build).toHaveBeenLastCalledWith({ rootDir: root });
  await container.dispose();
  expect(Thread.terminate).toHaveBeenCalledTimes(4);
});

test('同批下载部分失败时只缓存完整的包，重试只下载缺失项', async () => {
  await manifest({ a: '1.0.0', b: '1.0.0' });
  let failed = false;
  request.mockImplementation(async (url) => {
    const name = String(url).split('/').pop()!;
    if (!name.endsWith('.tgz')) return metadata(name, '1.0.0');
    if (name === 'b.tgz' && !failed) {
      failed = true;
      return new Response('', { status: 503 });
    }
    return archive('1.0.0', name.slice(0, -4));
  });
  await expect(install()).rejects.toThrow(/b@1.0.0.*503/);
  expect(Thread.terminate).toHaveBeenCalledTimes(4);
  expect(await fs.readFile(root + '/node_modules/a/index.js')).toBe('1.0.0');
  expect(await fs.exists(root + '/node_modules/b')).toBe(false);
  await install();
  const downloads = request.mock.calls.map(([url]) => url)
    .filter((url) => String(url).endsWith('.tgz'));
  expect(downloads.sort()).toEqual([
    registry + '/a.tgz',
    registry + '/b.tgz',
    registry + '/b.tgz',
  ]);
});

test('汇总同层的版本约束后，选择所有上游均兼容的最高版本', async () => {
  await manifest({ a: '1.0.0', b: '1.0.0' });
  request.mockImplementation(async (url) => {
    const name = String(url).split('/').pop()!;
    if (name === 'a') return metadata(name, '1.0.0', { child: '^1' });
    if (name === 'b') return metadata(name, '1.0.0', { child: '~1.0.0' });
    if (name === 'child') {
      return new Response(JSON.stringify({
        versions: {
          '1.0.0': { dist: { tarball: registry + '/old.tgz' } },
          '1.0.1': { dist: { tarball: registry + '/child.tgz' } },
          '1.2.0': { dist: { tarball: registry + '/incompatible.tgz' } },
        },
      }));
    }
    return archive(name === 'child.tgz' ? '1.0.1' : '1.0.0', name.slice(0, -4));
  });
  await install();
  expect(await fs.readFile(root + '/node_modules/child/index.js')).toBe('1.0.1');
  expect(request).toHaveBeenCalledTimes(6);
});

test('升级下载失败时保留原包，不会把旧版标为新版本', async () => {
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'))
    .mockResolvedValueOnce(metadata('sample', '2.0.0'))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(metadata('sample', '2.0.0'))
    .mockResolvedValueOnce(await archive('2.0.0'));
  await install();
  await manifest({ sample: '2.0.0' });
  await expect(install()).rejects.toThrow(/503/);
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('2.0.0');
});

test('不信任缺少直接依赖的缓存，重新解析并保留正确的已安装文件', async () => {
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'))
    .mockResolvedValueOnce(metadata('sample', '1.0.0'));
  await install();
  const path = root + '/.depCache';
  const cache = JSON.parse(String(await fs.readFile(path)));
  await fs.writeFile(path, JSON.stringify({ ...cache, packages: [] }));
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
  expect(request).toHaveBeenCalledTimes(3);
});

test('显式声明的作用域包不会被间接依赖过滤规则跳过', async () => {
  const name = '@types/sample';
  await manifest({ [name]: '1.0.0' });
  request
    .mockResolvedValueOnce(metadata(name, '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0', name));
  await install();
  expect(await fs.readFile(root + '/node_modules/@types/sample/index.js')).toBe('1.0.0');
});

test('同一层有多个主版本时，兼容的分支仍共享最高公共版本', async () => {
  await manifest({ a: '1', b: '1', c: '1' });
  const downloads = mockRegistry({
    a: { '1.0.0': { shared: '^1' } },
    b: { '1.0.0': { shared: '^2' } },
    c: { '1.0.0': { shared: '~1.0.0' } },
    shared: { '1.0.1': {}, '1.2.0': {}, '2.0.0': {} },
  });
  await install();
  expect(downloads.filter((id) => id.startsWith('shared@'))).toEqual([
    'shared@1.0.1', 'shared@2.0.0',
  ]);
  expect(await fs.exists(root + '/node_modules/c/node_modules/shared')).toBe(false);
});

test('缓存缺少嵌套依赖时重新解析，不重复下载完整的目录', async () => {
  await manifest({ a: '1', b: '1' });
  const downloads = mockRegistry({
    a: { '1.0.0': { b: '2' } },
    b: { '1.0.0': {}, '2.0.0': {} },
  });
  await install();
  const cache = JSON.parse(await fs.readFile(root + '/.depCache'));
  cache.packages.pop();
  await fs.writeFile(root + '/.depCache', JSON.stringify(cache));
  request.mockClear();
  downloads.length = 0;
  await install();
  expect(request).toHaveBeenCalled();
  expect(downloads).toEqual([]);
  expect(await fs.readFile(root + '/node_modules/a/node_modules/b/index.js')).toBe('2.0.0');
});

test('失败升级后仍可移除原包及其仅有的依赖', async () => {
  mockRegistry({
    sample: { '1.0.0': { child: '1' }, '2.0.0': {} },
    child: { '1.0.0': {} },
  }, 'sample@2.0.0');
  await install();
  await manifest({ sample: '2' });
  await expect(install()).rejects.toThrow(/503/);
  expect(await fs.readFile(root + '/node_modules/child/index.js')).toBe('1.0.0');
  await manifest({});
  await install();
  expect(await fs.exists(pkg)).toBe(false);
  expect(await fs.exists(root + '/node_modules/child')).toBe(false);
});

test('忽略含非法祖先路径的安装缓存，保留用户目录', async () => {
  await manifest({});
  await fs.writeFile(root + '/node_modules/user/index.js', 'keep');
  await fs.writeFile(root + '/.installCache', JSON.stringify({
    registry,
    packages: [{ parents: ['..'], pkg: ['user', '1.0.0', 'unused'] }],
  }));
  await install();
  expect(await fs.readFile(root + '/node_modules/user/index.js')).toBe('keep');
  expect(request).not.toHaveBeenCalled();
});

test('切换源时部分下载失败，重试不复用旧源同版包，仍能清理旧依赖', async () => {
  const mirror = 'https://mirror.test';
  await manifest({ a: '1', b: '1' });
  let source = registry;
  let fail = false;
  const downloads: string[] = [];
  request.mockImplementation(async (url) => {
    const key = String(url).split('/').pop()!;
    if (!key.endsWith('.tgz')) {
      // 两个 registry 可以返回相同的 tarball 地址，不能依赖 URL 区分来源。
      return metadata(key, '1.0.0', source === registry && key === 'a' ? { old: '1' } : {});
    }
    const name = key.slice(0, -4);
    downloads.push(name);
    if (name === 'b' && fail) return new Response('', { status: 503 });
    return new Response(await packageTarball(name, '1.0.0', { 'index.js': source }));
  });
  await install();
  source = mirror;
  fail = true;
  await expect(install(mirror)).rejects.toThrow(/503/);
  expect(await fs.readFile(root + '/node_modules/b/index.js')).toBe(registry);
  downloads.length = 0;
  fail = false;
  await install(mirror);
  expect(downloads).toEqual(['b']);
  expect(await fs.readFile(root + '/node_modules/b/index.js')).toBe(mirror);
  expect(await fs.exists(root + '/node_modules/old')).toBe(false);
});

test('移除旧依赖失败后可以再次清理，且不重下已经安装的包', async () => {
  const downloads = mockRegistry({ sample: { '1.0.0': {} }, other: { '1.0.0': {} } });
  await install();
  await manifest({ other: '^1' });
  const remove = fs.removeDirectory.bind(fs);
  jest.spyOn(fs, 'removeDirectory').mockImplementation(async (path) => {
    if (path === pkg) throw new Error('cleanup failed');
    return remove(path);
  });
  await expect(install()).rejects.toThrow('cleanup failed');
  jest.mocked(fs.removeDirectory).mockRestore();
  downloads.length = 0;
  await install();
  expect(await fs.exists(pkg)).toBe(false);
  expect(downloads).toEqual([]);
});

test('旧源不提供 integrity 时仍能只修复丢失或截断入口的包', async () => {
  await manifest({ sample: '1', other: '1' });
  const downloads = mockRegistry({ sample: { '1.0.0': {} }, other: { '1.0.0': {} } });
  await install();
  const reads = jest.spyOn(fs, 'readFile');
  request.mockClear();
  await install();
  expect(request).not.toHaveBeenCalled();
  expect(reads.mock.calls.some(([path]) => path.endsWith('.js'))).toBe(false);

  downloads.length = 0;
  await fs.deleteFile(pkg + '/index.js');
  await install();
  expect(downloads).toEqual(['sample@1.0.0']);
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');

  await fs.writeFile(pkg + '/index.js', '');
  await install();
  expect(downloads).toEqual(['sample@1.0.0', 'sample@1.0.0']);
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
});

test('只修复损坏的嵌套版本，失败后可以重试', async () => {
  await manifest({ a: '1', sample: '1' });
  const downloads = mockRegistry({
    a: { '1.0.0': { sample: '2' } },
    sample: { '1.0.0': {}, '2.0.0': {} },
  });
  await install();
  const nested = root + '/node_modules/a/node_modules/sample';
  await fs.writeFile(nested + '/index.js', '2');
  downloads.length = 0;
  request.mockResolvedValueOnce(new Response('', { status: 503 }));
  await expect(install()).rejects.toThrow(/sample@2.*503/);
  expect(await fs.readFile(pkg + '/index.js')).toBe('1.0.0');
  expect(await fs.readFile(nested + '/index.js')).toBe('2');
  await install();
  expect(downloads).toEqual(['sample@2.0.0']);
  expect(await fs.readFile(nested + '/index.js')).toBe('2.0.0');
  request.mockClear();
  await install();
  expect(request).not.toHaveBeenCalled();
});

test('文件清单丢失、条目减少或路径异常时按包重建缓存', async () => {
  await manifest({ other: '1', sample: '1' });
  const downloads = mockRegistry({ other: { '1.0.0': {} }, sample: { '1.0.0': {} } });
  await install();
  const file = root + '/.installCache';
  for (const damage of ['legacy', 'truncated', 'invalid']) {
    const cache = JSON.parse(await fs.readFile(file));
    const sample = cache.packages.find((entry: { pkg: string[] }) => entry.pkg[0] === 'sample');
    if (damage === 'legacy') delete sample.files;
    if (damage === 'truncated') sample.files.pop();
    if (damage === 'invalid') sample.files[1][0] = '../other/index.js';
    await fs.writeFile(file, JSON.stringify(cache));
    downloads.length = 0;
    await install();
    expect(downloads).toEqual(['sample@1.0.0']);
  }
});

test('旧依赖图升级会重新获取 integrity，复用缓存修复时仍校验压缩包', async () => {
  const content = await packageTarball('sample', '1.0.0', { 'index.js': 'verified' });
  const digest = 'sha512-' + createHash('sha512').update(content).digest('base64');
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0'))
    .mockResolvedValueOnce(await archive('1.0.0'))
    .mockResolvedValueOnce(metadata('sample', '1.0.0', {}, digest))
    .mockResolvedValueOnce(new Response(content));
  await install();
  const depPath = root + '/.depCache';
  const legacy = JSON.parse(await fs.readFile(depPath));
  delete legacy.version;
  await fs.writeFile(depPath, JSON.stringify(legacy));
  await install();
  expect(request).toHaveBeenCalledTimes(4);
  expect(await fs.readFile(pkg + '/index.js')).toBe('verified');
  for (const cache of [depPath, root + '/.installCache']) {
    expect(JSON.parse(await fs.readFile(cache)).packages[0].pkg[3]).toBe(digest);
  }

  await fs.deleteFile(pkg + '/index.js');
  request.mockClear();
  request.mockResolvedValueOnce(await archive('1.0.0')).mockResolvedValueOnce(new Response(content));
  await expect(install()).rejects.toThrow(/integrity 校验失败/);
  expect(await fs.exists(pkg + '/index.js')).toBe(false);
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('verified');
  expect(request.mock.calls).toEqual([[registry + '/sample.tgz'], [registry + '/sample.tgz']]);
});

test('同版本同 URL 的 integrity 改变时不能复用旧文件，校验失败保留原包', async () => {
  await manifest({ sample: 'latest' });
  const old = await packageTarball('sample', '1.0.0', { 'index.js': 'old' });
  const next = await packageTarball('sample', '1.0.0', { 'index.js': 'new' });
  const digest = (data: Buffer) => 'sha256-' + createHash('sha256').update(data).digest('base64');
  request
    .mockResolvedValueOnce(metadata('sample', '1.0.0', {}, digest(old)))
    .mockResolvedValueOnce(new Response(old))
    .mockResolvedValueOnce(metadata('sample', '1.0.0', {}, digest(next)))
    .mockResolvedValueOnce(new Response(old))
    .mockResolvedValueOnce(metadata('sample', '1.0.0', {}, digest(next)))
    .mockResolvedValueOnce(new Response(next));
  await install();
  await expect(install()).rejects.toThrow(/integrity 校验失败/);
  expect(await fs.readFile(pkg + '/index.js')).toBe('old');
  await install();
  expect(await fs.readFile(pkg + '/index.js')).toBe('new');
});

test('入口损坏且修复请求失败后，移除依赖仍会删除受损目录', async () => {
  mockRegistry({ sample: { '1.0.0': {} } });
  await install();
  await fs.deleteFile(pkg + '/index.js');
  request.mockResolvedValueOnce(new Response('', { status: 503 }));
  await expect(install()).rejects.toThrow(/503/);
  await manifest({});
  await install();
  expect(await fs.exists(pkg)).toBe(false);
});

test('热安装跨包合并文件检查，并发上限不会随同级包数增加', async () => {
  const names = Array.from({ length: 12 }, (_, i) => 'lib-' + i);
  await manifest(Object.fromEntries(names.map((name) => [name, '1'])));
  request.mockImplementation(async (url) => {
    const file = String(url).split('/').pop()!;
    if (!file.endsWith('.tgz')) return metadata(file, '1.0.0');
    return new Response(await packageTarball(file.slice(0, -4), '1.0.0', {
      'index.js': 'a', 'index.css': 'b', 'data.json': '{}', 'logo.png': 'image',
    }));
  });
  await install();
  request.mockClear();
  jest.mocked(spawn).mockClear();

  // 不依赖计时器，直接记录每轮尚未结束的文件操作数。
  const waves: number[] = [];
  let active = 0;
  async function record<T>(task: Promise<T>) {
    if (!active) waves.push(0);
    active++;
    waves[waves.length - 1]++;
    try {
      return await task;
    } finally {
      active--;
    }
  }
  const read = fs.readFile.bind(fs);
  const stat = fs.stats.bind(fs);
  jest.spyOn(fs, 'readFile').mockImplementation((file, encoding) =>
    file.includes('/node_modules/') ? record(read(file, encoding)) : read(file, encoding)
  );
  const stats = jest.spyOn(fs, 'stats').mockImplementation((file) => record(stat(file)));
  await install();
  expect(waves).toEqual([8, 4, 32, 16]);
  expect(stats).toHaveBeenCalledTimes(48);
  expect(stats.mock.calls.some(([file]) => file.endsWith('package.json'))).toBe(false);
  expect(spawn).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test('一包丢失文件而另一包遇到读取故障时，停止安装且保留原有缓存', async () => {
  await manifest({ a: '1', b: '1' });
  mockRegistry({ a: { '1.0.0': {} }, b: { '1.0.0': {} } });
  await install();
  request.mockClear();
  const cache = await fs.readFile(root + '/.installCache');
  await fs.deleteFile(root + '/node_modules/a/index.js');
  const stat = fs.stats.bind(fs);
  jest.spyOn(fs, 'stats').mockImplementation(async (file) => {
    if (file.endsWith('/b/index.js')) throw new Error('read failed');
    return stat(file);
  });
  await expect(install()).rejects.toThrow('read failed');
  expect(request).not.toHaveBeenCalled();
  expect(await fs.readFile(root + '/.installCache')).toBe(cache);
  jest.mocked(fs.stats).mockRestore();
  await install();
  expect(await fs.readFile(root + '/node_modules/a/index.js')).toBe('1.0.0');
});

test('父包已损坏时跳过旧子树检查并按层重装', async () => {
  await manifest({ a: '1', b: '1' });
  const downloads = mockRegistry({
    a: { '1.0.0': { b: '2' } },
    b: { '1.0.0': {}, '2.0.0': {} },
  });
  await install();
  downloads.length = 0;
  await fs.deleteFile(root + '/node_modules/a/index.js');
  const nested = root + '/node_modules/a/node_modules/b/index.js';
  const stats = jest.spyOn(fs, 'stats');
  await install();
  expect(stats).not.toHaveBeenCalledWith(nested);
  expect(downloads).toEqual(['a@1.0.0', 'b@2.0.0']);
  expect(await fs.readFile(nested)).toBe('2.0.0');
});
