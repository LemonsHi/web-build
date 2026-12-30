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
