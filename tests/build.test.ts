import { VirtualFileSystem } from '../src/VirtualFileSystem';

const mockInitialize = jest.fn();
const mockBuild = jest.fn();
const mockContext = jest.fn();
const mockDispose = jest.fn();
const mockStop = jest.fn();
const mockExpose = jest.fn();

jest.mock('esbuild-wasm', () => ({
  initialize: mockInitialize,
  context: mockContext,
  stop: mockStop,
}));
jest.mock('threads/worker', () => ({ expose: mockExpose }));

const dist = '/vf-root/dist';
const output = (path: string, text: string) => ({
  path, text, contents: Buffer.from(text), hash: text,
});
const js = output(`${dist}/app.js`, 'console.log(1)');
const css = output(`${dist}/app.css`, 'body { color: red }');
const cssMap = output(`${css.path}.map`, '{}');

describe('BrowserifyBuild', () => {
  let fs: VirtualFileSystem;
  let createBuilder: (wasmURL?: string) => import('../src/BrowserifyBuild').BrowserifyBuild;

  beforeEach(async () => {
    jest.resetModules();
    jest.clearAllMocks();
    mockContext.mockResolvedValue({ rebuild: mockBuild, dispose: mockDispose });
    mockInitialize.mockReset().mockResolvedValue(undefined);
    mockBuild.mockReset().mockResolvedValue({ outputFiles: [js] });
    fs = await VirtualFileSystem.init({ fs: 'InMemory', options: {} });
    await fs.mkdir('/vf-root');
    const { BrowserifyBuild, BuildType } = await import('../src/BrowserifyBuild');
    createBuilder = (url) => new BrowserifyBuild(BuildType.ESBUILD, fs, url);
  });

  test('并发构建按需共享 WASM 初始化，失败后可以重试', async () => {
    const first = createBuilder();
    const second = createBuilder();
    expect(mockInitialize).not.toHaveBeenCalled();
    mockInitialize.mockRejectedValueOnce(new Error('WASM unavailable'));
    await Promise.all(
      [first, second].map((builder) =>
        expect(builder.runBuild()).rejects.toThrow('WASM unavailable')
      )
    );
    expect(mockInitialize).toHaveBeenCalledTimes(1);
    expect(mockBuild).not.toHaveBeenCalled();
    await first.runBuild();
    await second.runBuild();
    expect(mockInitialize).toHaveBeenCalledTimes(2);
  });

  test('纯 JS 构建不依赖 app.css', async () => {
    await createBuilder().runBuild();
    expect(await fs.readFile(js.path)).toBe(js.text);
    expect(await fs.exists(css.path)).toBe(false);
  });

  test('移除样式后仅清理旧 CSS 及其 source map', async () => {
    mockBuild.mockResolvedValueOnce({ outputFiles: [js, css, cssMap] });
    await createBuilder().runBuild();
    expect(await fs.readFile(css.path)).toBe(css.text);
    expect(await fs.readFile(cssMap.path)).toBe(cssMap.text);
    await fs.writeFile(`${dist}/custom.css`, 'keep');
    await createBuilder().runBuild();
    expect(await fs.exists(css.path)).toBe(false);
    expect(await fs.exists(cssMap.path)).toBe(false);
    expect(await fs.readFile(`${dist}/custom.css`)).toBe('keep');
  });

  test('写入失败时保留上一轮样式', async () => {
    await fs.writeFile(css.path, css.text);
    jest.spyOn(fs, 'writeFile').mockRejectedValueOnce(new Error('disk full'));
    await expect(createBuilder().runBuild()).rejects.toThrow('disk full');
    expect(await fs.readFile(css.path)).toBe(css.text);
  });

  test('Worker 向调用方传播编译异常，成功时才返回成功标记', async () => {
    const { VirtualFileSystem } = await import('../src/VirtualFileSystem');
    jest.spyOn(VirtualFileSystem, 'init').mockResolvedValueOnce(fs);
    await import('../src/workers/build.worker');
    const worker = mockExpose.mock.calls[0][0];
    await expect(worker.build()).rejects.toThrow('未初始化');
    await worker.init('/wasm/esbuild.wasm');
    await worker.build();
    mockBuild.mockRejectedValueOnce(new Error('syntax error'));
    await expect(worker.build()).rejects.toThrow('syntax error');
    expect(await fs.readFile(js.path)).toBe(js.text);
    expect(mockDispose).toHaveBeenCalledTimes(1);
    await expect(worker.build()).resolves.toEqual({ success: true, outputs: [js.path] });
    expect(mockContext).toHaveBeenCalledTimes(2);
    expect(mockInitialize).toHaveBeenCalledWith({ wasmURL: '/wasm/esbuild.wasm', worker: true });
    await worker.stop();
    expect(mockDispose).toHaveBeenCalledTimes(2);
    expect(mockStop).toHaveBeenCalledTimes(1);
  });

  test('同配置复用 context，修改设置重建，重复 dispose 不会影响其他构建器', async () => {
    const first = createBuilder();
    const second = createBuilder();
    await first.runBuild();
    await first.runBuild({});
    expect(mockContext).toHaveBeenCalledTimes(1);
    const config = {
      entryPoints: ['app.ts'], outdir: 'custom', format: 'cjs' as const,
      target: 'es2018', sourcemap: false, write: true,
    };
    await first.runBuild(config);
    expect(mockDispose).toHaveBeenCalledTimes(1);
    expect(mockContext).toHaveBeenLastCalledWith(expect.objectContaining({
      ...config, write: false,
    }));
    expect(mockContext.mock.calls[1][0]).not.toHaveProperty('outfile');
    await second.runBuild();
    await first.dispose();
    await first.dispose();
    expect(mockStop).not.toHaveBeenCalled();
    await second.dispose();
    expect(mockDispose).toHaveBeenCalledTimes(3);
    expect(mockStop).toHaveBeenCalledTimes(1);
  });
});
