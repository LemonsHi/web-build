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

  test('第二个文件提交失败会恢复旧版本、撤销新建文件，随后可重试', async () => {
    const builder = createBuilder();
    const updated = [output(js.path, 'next'), cssMap, output(css.path, 'next style')];
    mockBuild.mockResolvedValueOnce({ outputFiles: [js, css] })
      .mockResolvedValue({ outputFiles: updated });
    await builder.runBuild();
    const rename = fs.rename.bind(fs);
    const spy = jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from.includes('/new/') && to === css.path) throw new Error('commit failed');
      await rename(from, to);
    });

    await expect(builder.runBuild()).rejects.toThrow('commit failed');
    expect(await fs.readFile(js.path)).toBe(js.text);
    expect(await fs.readFile(css.path)).toBe(css.text);
    expect(await fs.exists(cssMap.path)).toBe(false);
    expect(await fs.readdir('/vf-root')).toEqual(['dist']);
    spy.mockRestore();
    await builder.runBuild();
    expect(await fs.readFile(js.path)).toBe('next');
    expect(await fs.readFile(css.path)).toBe('next style');
  });

  test('删除过期产物失败也会撤销替换和已经移走的旧文件', async () => {
    const builder = createBuilder();
    mockBuild.mockResolvedValueOnce({ outputFiles: [js, css, cssMap] })
      .mockResolvedValue({ outputFiles: [output(js.path, 'updated')] });
    await builder.runBuild();
    const rename = fs.rename.bind(fs);
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === cssMap.path) throw new Error('cleanup failed');
      await rename(from, to);
    });
    await expect(builder.runBuild()).rejects.toThrow('cleanup failed');
    for (const file of [js, css, cssMap]) {
      expect(await fs.readFile(file.path)).toBe(file.text);
    }
  });

  test('暂存文件校验失败时不发布任何文件', async () => {
    const builder = createBuilder();
    await builder.runBuild();
    mockBuild.mockResolvedValue({ outputFiles: [output(js.path, 'changed'), css] });
    const write = fs.writeFile.bind(fs);
    jest.spyOn(fs, 'writeFile').mockImplementation((name, data, ...args) =>
      write(name, name.endsWith('app.css') ? 'truncated' : data, ...args)
    );
    await expect(builder.runBuild()).rejects.toThrow('暂存产物校验失败');
    expect(await fs.readFile(js.path)).toBe(js.text);
    expect(await fs.exists(css.path)).toBe(false);
    expect(await fs.readdir('/vf-root')).toEqual(['dist']);
  });

  test('回滚失败时报告备份位置，并保留原文件以便恢复', async () => {
    const builder = createBuilder();
    await builder.runBuild();
    mockBuild.mockResolvedValue({ outputFiles: [output(js.path, 'changed')] });
    const rename = fs.rename.bind(fs);
    jest.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === js.path) throw new Error('rename failed');
      await rename(from, to);
    });
    await expect(builder.runBuild()).rejects.toThrow(/回滚失败.*\.web-build-/);
    const backup = (await fs.readdir('/vf-root')).find((name) => name.startsWith('.web-build-'));
    expect(await fs.readFile(`/vf-root/${backup}/old${js.path}`)).toBe(js.text);
  });

  test('保留暂存过程中用户编辑的过期文件', async () => {
    const builder = createBuilder();
    mockBuild.mockResolvedValueOnce({ outputFiles: [js, css] })
      .mockResolvedValue({ outputFiles: [output(js.path, 'changed')] });
    await builder.runBuild();
    const write = fs.writeFile.bind(fs);
    jest.spyOn(fs, 'writeFile').mockImplementationOnce(async (...args) => {
      await write(css.path, 'user edit');
      return write(...args);
    });
    await builder.runBuild();
    expect(await fs.readFile(css.path)).toBe('user edit');
  });

  test('相同修改时间和长度的用户编辑不能被当成过期产物删除', async () => {
    const builder = createBuilder();
    mockBuild.mockResolvedValueOnce({ outputFiles: [js, css] });
    await builder.runBuild();
    const original = await fs.stats(css.path);
    const edited = css.text.replace('red', 'tan');
    await fs.writeFile(css.path, edited);
    const stat = fs.stats.bind(fs);
    jest.spyOn(fs, 'stats').mockImplementation(async (file) => file === css.path
      ? original : stat(file));
    await builder.runBuild();
    expect(await fs.readFile(css.path)).toBe(edited);
  });

  test('未变化的输出跳过暂存与写入', async () => {
    const builder = createBuilder();
    await builder.runBuild();
    const stage = jest.spyOn(fs, 'createTempDirectory');
    await builder.runBuild();
    expect(stage).not.toHaveBeenCalled();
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
