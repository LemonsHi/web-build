import { Subject } from 'rxjs';
import { BrowserifyBuild, BuildType } from '../src/BrowserifyBuild';
import { VirtualFileSystem } from '../src/VirtualFileSystem';
import type { ILogItem } from '../src/types';

// Node 版 esbuild-wasm 内置 WASM 文件。仅替换浏览器专用的初始化参数。
jest.mock('esbuild-wasm', () => ({
  ...jest.requireActual('esbuild-wasm'),
  initialize: async () => {},
}));

let vfs: VirtualFileSystem;
let builder: BrowserifyBuild;

beforeEach(async () => {
  vfs = await VirtualFileSystem.init({ fs: 'InMemory' });
  builder = new BrowserifyBuild(BuildType.ESBUILD, vfs);
});

afterEach(async () => {
  await builder.dispose();
});

test('真实增量构建会读取最新文件、重新解析路径并切换日志流', async () => {
  const first = new Subject<ILogItem>();
  const second = new Subject<ILogItem>();
  const oldLogs: string[] = [];
  const newLogs: string[] = [];
  first.subscribe(({ message }) => oldLogs.push(message));
  second.subscribe(({ message }) => newLogs.push(message));
  const config = { rootDir: '/project', entryPoints: ['src/main.ts'], sourcemap: false };
  await vfs.writeFile('/project/src/main.ts', 'import "./child";');
  await vfs.writeFile('/project/src/child.ts', 'console.log("first")');
  await builder.runBuild(config, first);
  expect(await vfs.readFile('/project/dist/app.js')).toContain('first');
  expect(await vfs.exists('/project/dist/app.js.map')).toBe(false);
  const count = oldLogs.length;
  await vfs.deleteFile('/project/src/child.ts');
  await vfs.writeFile('/project/src/child.js', 'console.log("second")');
  await builder.runBuild(config, second);
  expect(await vfs.readFile('/project/dist/app.js')).toContain('second');
  expect(oldLogs).toHaveLength(count);
  expect(newLogs.join(' ')).toContain('/project/src/child.js');
  expect(newLogs.join(' ')).not.toContain('child.ts');
}, 20000);

test('按导入者解析嵌套依赖并区分 ESM 与 CommonJS 入口', async () => {
  const root = '/vf-root/node_modules';
  await vfs.writeFile('/vf-root/src/index.jsx', `
    import value from 'shared';
    import child from 'other';
    console.log(value, require('shared'), child);
  `);
  await vfs.writeFile(`${root}/shared/package.json`, JSON.stringify({
    main: 'main.cjs', module: 'module.mjs',
  }));
  await vfs.writeFile(`${root}/shared/main.cjs`, 'module.exports = "root-CJS"');
  await vfs.writeFile(`${root}/shared/module.mjs`, 'export default "root-ESM"');
  await vfs.writeFile(`${root}/other/index.js`, 'export { default } from "shared"');
  await vfs.writeFile(`${root}/other/node_modules/shared/index.js`, 'export default "nested-ESM"');
  await builder.runBuild();
  const js = await vfs.readFile('/vf-root/dist/app.js');
  for (const value of ['root-CJS', 'root-ESM', 'nested-ESM']) {
    expect(js).toContain(value);
  }
}, 20000);

test('JS 和 CSS 中的图片、已有 Data URL 不会被重复编码', async () => {
  const png = Buffer.from('89504e470d0a1a0a00ff80', 'hex');
  const url = 'data:image/png;base64,AA==';
  await vfs.writeFile('/vf-root/src/image.png', png);
  await vfs.writeFile('/vf-root/src/main.ts', `
    import "./style.css";
    import file from "./image.png";
    import inline from "${url}";
    console.log(file, inline);
  `);
  await vfs.writeFile('/vf-root/src/style.css', `
    .a { background: url(image.png) }
    .b { background: url(${url}) }
  `);
  await builder.runBuild({ entryPoints: ['src/main.ts'], outfile: 'out/main.js' });
  for (const extension of ['js', 'css']) {
    const output = await vfs.readFile(`/vf-root/out/main.${extension}`);
    expect(output).toContain(`data:image/png;base64,${png.toString('base64')}`);
    expect(output).toContain(url);
    expect(output).not.toContain('data:text/plain');
  }
}, 20000);

test('修改入口和输出目录时保留用户文件，并清理过期产物', async () => {
  const rootDir = '/custom';
  await vfs.writeFile('/custom/one.ts', 'export const title = "one"');
  await vfs.writeFile('/custom/two.ts', 'export const title = "two"');
  await vfs.writeFile('/custom/dist/user.js', 'keep');
  await vfs.writeFile('/custom/.buildOutputs', '["/custom/dist/user.js"]');
  await builder.runBuild({
    rootDir, entryPoints: { a: 'one.ts', b: 'two.ts' }, outdir: 'old',
  });
  expect(await vfs.exists('/custom/old/a.js.map')).toBe(true);
  expect(await vfs.exists('/custom/old/b.js')).toBe(true);
  await vfs.writeFile('/custom/old/b.js', 'edited by user');

  await builder.runBuild({
    rootDir, entryPoints: ['two.ts'], outfile: 'new/bundle.js',
    format: 'cjs', target: 'es2018', sourcemap: false,
  });
  expect(await vfs.readFile('/custom/new/bundle.js')).toContain('module.exports');
  expect(await vfs.exists('/custom/new/bundle.js.map')).toBe(false);
  expect(await vfs.exists('/custom/old/a.js')).toBe(false);
  expect(await vfs.exists('/custom/old/a.js.map')).toBe(false);
  expect(await vfs.readFile('/custom/old/b.js')).toBe('edited by user');
  expect(await vfs.readFile('/custom/dist/user.js')).toBe('keep');
}, 20000);

test('实际构建的 CSS 写入失败后 JS 和样式都保留上一版，日志只在提交后报告成功', async () => {
  const stream = new Subject<ILogItem>();
  const logs: ILogItem[] = [];
  stream.subscribe((log) => logs.push(log));
  const config = { sourcemap: false };
  const mount = async (name: string, color: string) => {
    await vfs.writeFile('/vf-root/src/index.jsx', `import './style.css'; console.log("${name}")`);
    await vfs.writeFile('/vf-root/src/style.css', `p { color: ${color} }`);
  };
  await mount('old', 'blue');
  await builder.runBuild(config);
  await mount('new', 'red');
  const write = vfs.writeFile.bind(vfs);
  const failing = jest.spyOn(vfs, 'writeFile').mockImplementation(async (name, ...args) => {
    if (name.endsWith('/app.css')) throw new Error('disk full');
    return write(name, ...args);
  });
  await expect(builder.runBuild(config, stream)).rejects.toThrow('disk full');
  expect(await vfs.readFile('/vf-root/dist/app.js')).toContain('old');
  expect(await vfs.readFile('/vf-root/dist/app.css')).toContain('blue');
  expect(logs.some(({ message }) => /Build completed|Done in/.test(message))).toBe(false);
  expect(logs.some((log) => log.type === 'error' && log.message.includes('disk full'))).toBe(true);
  failing.mockRestore();
  await builder.runBuild(config, stream);
  expect(await vfs.readFile('/vf-root/dist/app.js')).toContain('new');
  expect(await vfs.readFile('/vf-root/dist/app.css')).toContain('red');
  expect(logs.filter(({ message }) => message.includes('Build completed'))).toHaveLength(1);
}, 20000);
