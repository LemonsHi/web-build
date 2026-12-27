const mockExpose = jest.fn();
jest.mock('threads/worker', () => ({ expose: mockExpose }));
jest.mock('../src/VirtualFileSystem', () => { throw new Error('分析 Worker 不应加载文件系统'); });
jest.mock('../src/PackageManager', () => { throw new Error('分析 Worker 不应加载安装器'); });

require('../src/workers/npm.worker');
const worker = mockExpose.mock.calls[0][0];
const registry = 'https://registry.test';
const url = registry + '/%40demo%2Flib';
const tarball = registry + '/lib.tgz';
const request = () => worker.dependenciesAnylysis(['@demo/lib', '*'], { registry }, ['^1']);
const metadata = () => new Response(JSON.stringify({
  versions: {
    '1.2.0': { dist: { tarball, integrity: 'sha512-demo' }, dependencies: { nested: '^3' } },
    '2.0.0': { dist: { tarball: registry + '/other.tgz' } },
  },
}));

let network: jest.SpiedFunction<typeof fetch>;
beforeEach(async () => {
  network = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('意外的额外请求'));
  await worker.init();
});

afterEach(() => {
  worker.stop();
  jest.restoreAllMocks();
});

test('分析 Worker 无需文件系统，优先请求精简元数据并返回符合所有范围的包和日志', async () => {
  network.mockResolvedValueOnce(metadata());
  const log = jest.fn();
  worker.subscribeLogStream().subscribe(log);
  await expect(request()).resolves.toEqual({
    currentNpmInfo: ['@demo/lib', '1.2.0', tarball, 'sha512-demo'],
    depList: [['nested', '^3']],
  });
  expect(network).toHaveBeenCalledWith(url, {
    headers: { Accept: 'application/vnd.npm.install-v1+json, application/json;q=0.8, */*;q=0.1' },
  });
  expect(log.mock.calls.map(([item]) => item.message)).toEqual([
    '开始分析: @demo/lib@*', '分析结束: @demo/lib@*',
  ]);
});

test('仅注册表拒绝精简格式时回退一次无自定义请求头的查询', async () => {
  network.mockResolvedValueOnce(new Response('', { status: 406 })).mockResolvedValueOnce(metadata());
  await expect(request()).resolves.toMatchObject({ depList: [['nested', '^3']] });
  expect(network).toHaveBeenNthCalledWith(2, url);
  expect(network).toHaveBeenCalledTimes(2);
});

test.each([[406, 406], [404], [503]])('注册表错误 %i 会拒绝并发出错误日志，限制重试次数', async (...statuses) => {
  for (const status of statuses) network.mockResolvedValueOnce(new Response('', { status }));
  const log = jest.fn();
  worker.subscribeLogStream().subscribe(log);
  await expect(request()).rejects.toThrow(String(statuses[statuses.length - 1]));
  expect(network).toHaveBeenCalledTimes(statuses.length);
  expect(log).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error' }));
});

test('重复初始化和停止会结束旧订阅，重新初始化后仍可分析', async () => {
  const oldLog = jest.fn();
  const complete = jest.fn();
  worker.subscribeLogStream().subscribe({ next: oldLog, complete });
  await worker.init();
  expect(complete).toHaveBeenCalledTimes(1);
  const current = worker.subscribeLogStream().subscribe();
  worker.stop();
  worker.stop();
  expect(current.closed).toBe(true);
  await expect(request()).rejects.toThrow('尚未初始化');
  expect(network).not.toHaveBeenCalled();
  await worker.init();
  network.mockResolvedValueOnce(metadata());
  await request();
  expect(oldLog).not.toHaveBeenCalled();
});
