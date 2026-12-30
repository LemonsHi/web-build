import { Subject } from 'rxjs';
import { spawn, Thread } from 'threads';
import { VirtualFileSystem } from '../src/VirtualFileSystem';
import { WebContainer } from '../src/WebContainer';
import type { ILogItem } from '../src/types';

jest.mock('threads', () => ({ spawn: jest.fn(), Thread: { terminate: jest.fn() } }));
jest.mock('worker-loader!../workers/build.worker.ts', () => class {}, { virtual: true });
jest.mock('worker-loader!../workers/install.worker.ts', () => class {}, { virtual: true });
jest.mock('worker-loader!../workers/npm.worker.ts', () => class {}, { virtual: true });

const root = '/app';
const wasmURL = 'https://assets.example.test/esbuild.wasm';
const result = { success: true, outputs: [root + '/dist/app.js'] };
const log = (message: string): ILogItem => ({ message, timestamp: 'now', type: 'info' });

function createWorker() {
  const logs = new Subject<ILogItem>();
  return {
    init: jest.fn().mockResolvedValue({ success: true }),
    build: jest.fn().mockResolvedValue(result),
    stop: jest.fn(),
    subscribeLogStream: () => logs.asObservable(),
    logs,
  };
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

let fs: VirtualFileSystem;
let container: WebContainer;
let worker: ReturnType<typeof createWorker>;

beforeEach(async () => {
  jest.clearAllMocks();
  fs = await VirtualFileSystem.init({ fs: 'InMemory' });
  container = new WebContainer(fs, root, 2, wasmURL);
  worker = createWorker();
  (spawn as jest.Mock).mockResolvedValue(worker);
});

afterEach(async () => {
  await container.dispose();
  jest.restoreAllMocks();
});

test('重复构建只初始化一次，日志仅发送给当前订阅者', async () => {
  const first = jest.fn();
  const second = jest.fn();
  worker.build.mockImplementation(async ({ outfile }) => {
    worker.logs.next(log(outfile));
    return result;
  });
  await container.spawn('npm', ['run', 'build'], first, { outfile: 'one.js' });
  worker.logs.next(log('between'));
  await container.spawn('npm', ['run', 'build'], second, { outfile: 'two.js' });
  await container.spawn('npm', ['run', 'build'], undefined, { outfile: 'three.js' });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(worker.init).toHaveBeenCalledTimes(1);
  expect(worker.init).toHaveBeenCalledWith(wasmURL);
  expect(first.mock.calls).toEqual([[log('one.js')]]);
  expect(second.mock.calls).toEqual([[log('two.js')]]);
  expect(worker.stop).not.toHaveBeenCalled();
  await container.dispose();
  expect(worker.stop).toHaveBeenCalledTimes(1);
  expect(Thread.terminate).toHaveBeenCalledWith(worker);
});

test('失败后排队的下一次构建可重试，旧线程不再接收日志', async () => {
  const retry = createWorker();
  (spawn as jest.Mock).mockResolvedValueOnce(worker).mockResolvedValueOnce(retry);
  const first = jest.fn();
  const second = jest.fn();
  worker.build.mockRejectedValueOnce(new Error('build failed'));
  retry.build.mockImplementation(async () => {
    worker.logs.next(log('stale'));
    retry.logs.next(log('retry'));
    return result;
  });

  const failed = container.spawn('npm', ['run', 'build'], first);
  const next = container.spawn('npm', ['run', 'build'], second);
  await expect(failed).rejects.toThrow('build failed');
  await expect(next).resolves.toEqual(result);
  expect(Thread.terminate).toHaveBeenCalledWith(worker);
  expect(retry.init).toHaveBeenCalledTimes(1);
  expect(first).not.toHaveBeenCalled();
  expect(second.mock.calls).toEqual([[log('retry')]]);
});

test('挂载与构建按提交顺序执行，dispose 等待已排队操作并拒绝新请求', async () => {
  const entered = signal();
  const resume = signal();
  const source = root + '/src/main.js';
  const events: string[] = [];
  const mount = (content: string) => container.mount({
    'src/main.js': { fileType: 'document', content },
  });
  worker.build
    .mockImplementationOnce(async () => {
      entered.resolve();
      await resume.promise;
      events.push(await fs.readFile(source));
      return result;
    })
    .mockImplementationOnce(async () => {
      events.push(await fs.readFile(source));
      return result;
    });
  worker.stop.mockImplementation(() => { events.push('stop'); });

  await mount('first');
  const first = container.spawn('npm', ['run', 'build']);
  await entered.promise;
  const write = mount('second');
  const second = container.spawn('npm', ['run', 'build']);
  const closing = container.dispose();
  try {
    expect(container.dispose()).toBe(closing);
    await expect(mount('late')).rejects.toThrow('容器已关闭');
    expect(await fs.readFile(source)).toBe('first');
    expect(worker.build).toHaveBeenCalledTimes(1);
    expect(Thread.terminate).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
  }
  await Promise.all([first, write, second, closing]);
  expect(events).toEqual(['first', 'second', 'stop']);
  await container.dispose();
  expect(Thread.terminate).toHaveBeenCalledTimes(1);
  await expect(container.spawn('npm', ['run', 'build'])).rejects.toThrow('容器已关闭');
  await expect(container.clearDir(root)).rejects.toThrow('容器已关闭');
  expect(await fs.readFile(source)).toBe('second');
});

test('挂载跳过未变化的文本，并原样保存二进制切片', async () => {
  const mount = (content: string) => container.mount({
    src: {
      fileType: 'directory',
      children: { 'main.ts': { fileType: 'document', content } },
    },
  });
  const write = jest.spyOn(fs, 'writeFile');
  await mount('one');
  await mount('one');
  await mount('two');
  expect(write).toHaveBeenCalledTimes(2);
  expect(await fs.readFile(root + '/src/main.ts')).toBe('two');

  const bytes = new Uint8Array([1, 0, 255, 128, 2]).subarray(1, 4);
  await container.mount({ 'image.png': { fileType: 'document', content: bytes } });
  expect(await fs.readFile(root + '/image.png', null)).toEqual(Buffer.from([0, 255, 128]));
});

test('重复挂载按原始字节比较文本和二进制，只写入实际变化的文件', async () => {
  const data = Uint8Array.of(8, 255, 0, 128, 2);
  const files = {
    'src/index.ts': { fileType: 'document', content: '你好' },
    'assets/logo.png': { fileType: 'document', content: data.subarray(1, 4) },
    'empty': { fileType: 'document', content: new Uint8Array() },
  } as const;
  await container.mount(files);
  const writes = jest.spyOn(fs, 'writeFile');
  const reads = jest.spyOn(fs, 'readFile');
  const probes = jest.spyOn(fs, 'isFile');
  data[0] = 3;
  await container.mount(files);
  expect(reads).toHaveBeenCalledTimes(3);
  expect(probes).not.toHaveBeenCalled();
  expect(writes).not.toHaveBeenCalled();

  data[2] = 9;
  await container.mount(files);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(await fs.readFile(root + '/assets/logo.png', null)).toEqual(Buffer.from([255, 9, 128]));
  // 无效的单字节序列解码后也显示为替换字符，不能把这两份文件视为相同。
  await fs.writeFile(root + '/empty', Uint8Array.of(255));
  await container.mount({ empty: { fileType: 'document', content: '\uFFFD' } });
  expect(await fs.readFile(root + '/empty', null)).toEqual(Buffer.from('\uFFFD'));
});

test('路径归一化和嵌套目录指向同一文件时保留最后一次挂载', async () => {
  const doc = (content: string) => ({ fileType: 'document' as const, content });
  await container.mount({ 'src/app.ts': doc('old') });
  await container.mount({
    src: { fileType: 'directory', children: { 'app.ts': doc('first') } },
    'src/./app.ts': doc('old'),
    'src/empty': { fileType: 'directory' },
  });
  expect(await fs.readFile(root + '/src/app.ts')).toBe('old');
  expect(await fs.isDirectory(root + '/src/empty')).toBe(true);
});

test('首次批量挂载在发现缺失文件后复用目录清单，后续挂载仍能发现外部改动', async () => {
  const doc = (content: string) => ({ fileType: 'document' as const, content });
  const files = Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['src/' + i, doc(String(i))]));
  const read = jest.spyOn(fs, 'readFile');
  const list = jest.spyOn(fs, 'readdir');
  const write = jest.spyOn(fs, 'writeFile');
  await container.mount({ ...files, 'src/./31': doc('31') });
  expect(read.mock.calls.length).toBeLessThanOrEqual(9);
  expect(list).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledTimes(32);
  await fs.deleteFile(root + '/src/1');
  await fs.writeFile(root + '/src/31', 'xx');
  write.mockClear();
  await container.mount(files);
  expect(write.mock.calls.map(([file]) => file)).toEqual([root + '/src/1', root + '/src/31']);
  expect(await fs.readFile(root + '/src/31')).toBe('31');
});

test('文件比较限制并发数量，大文件单独比较，变更仍依次写入', async () => {
  const files = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [
    String(i), { fileType: 'document' as const, content: i === 9 ? new Uint8Array(3 * 1024 * 1024) : 'x' },
  ]));
  for (const key of Object.keys(files)) await fs.writeFile(root + '/' + key, 'old');
  const read = fs.readFile.bind(fs);
  let active = 0;
  let peak = 0;
  const groups: string[][] = [];
  jest.spyOn(fs, 'readFile').mockImplementation(async (file, encoding) => {
    if (active === 0) groups.push([]);
    groups[groups.length - 1].push(file);
    peak = Math.max(peak, ++active);
    try {
      return await read(file, encoding);
    } finally {
      active--;
    }
  });
  const writes = jest.spyOn(fs, 'writeFile');
  await container.mount(files);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
  expect(groups).toContainEqual([root + '/9']);
  expect(writes.mock.calls.map(([file]) => file)).toEqual(Object.keys(files).map(key => root + '/' + key));
});

test('比较失败时不覆盖原文件或写入后续文件，队列仍可重试', async () => {
  await fs.writeFile(root + '/first', 'keep');
  const read = jest.spyOn(fs, 'readFile');
  read.mockRejectedValueOnce(Object.assign(new Error('read failed'), { code: 'EIO' }));
  const files = {
    first: { fileType: 'document', content: 'changed' },
    next: { fileType: 'document', content: 'next' },
  } as const;
  await expect(container.mount(files)).rejects.toThrow('read failed');
  expect(await fs.readFile(root + '/first')).toBe('keep');
  expect(await fs.exists(root + '/next')).toBe(false);
  await container.mount(files);
  expect(await fs.readFile(root + '/next')).toBe('next');
});

test('发布失败后重试保留上一次产物所属的 Worker', async () => {
  worker.build.mockRejectedValueOnce(Object.assign(new Error('disk full'), {
    name: 'BuildPublishError',
  }));
  await expect(container.spawn('npm', ['run', 'build'])).rejects.toThrow('disk full');
  await expect(container.spawn('npm', ['run', 'build'])).resolves.toEqual(result);
  expect(worker.build).toHaveBeenCalledTimes(2);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(Thread.terminate).not.toHaveBeenCalled();
});
