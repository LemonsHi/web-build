import * as esbuild from 'esbuild-wasm';
import less from 'less';
import { esbuildConfig } from '../src/BrowserifyBuild/configs';
import { VirtualFileSystem } from '../src/VirtualFileSystem';

let vfs: VirtualFileSystem;
const rootDir = '/project';
const entry = '/project/styles/app.less';
beforeEach(async () => {
  vfs = await VirtualFileSystem.init({ fs: 'InMemory' });
});
afterAll(() => esbuild.stop());

function options() {
  return esbuildConfig({
    vfs, rootDir, less,
    esbuildConfig: { entryPoints: ['styles/app.less'], logLevel: 'silent', sourcemap: false },
  });
}

test('Less 多级相对导入、省略扩展名、嵌套图片和重建后的变量更新', async () => {
  await vfs.writeFile(entry, '@import "./parts/title";');
  await vfs.writeFile('/project/styles/parts/title.less', `
    @import "../colors.less";
    .title { color: @color; background-image: url("./pic.png"); }
  `);
  const png = Buffer.from('89504e470d0a1a0a00ff80', 'hex');
  await vfs.writeFile('/project/styles/parts/pic.png', png);
  const colors = '/project/styles/colors.less';
  await vfs.writeFile(colors, '@color: red;');
  const context = await esbuild.context(options());
  try {
    const first = (await context.rebuild()).outputFiles![0].text;
    expect(first).toContain('color: red');
    expect(first).toContain(`data:image/png;base64,${png.toString('base64')}`);
    await vfs.writeFile(colors, '@color: green;');
    const second = (await context.rebuild()).outputFiles![0].text;
    expect(second).toContain('color: green');
    expect(second).not.toContain('color: red');
  } finally {
    await context.dispose();
  }
}, 20000);

test('包的公开 Less 子路径走 exports，未公开的物理路径不能回退加载', async () => {
  const theme = '/project/node_modules/@lib/theme';
  await vfs.writeFile(theme + '/package.json', JSON.stringify({
    exports: { './colors': './styles/colors.less' },
  }));
  await vfs.writeFile(theme + '/styles/colors.less', '@brand: red;');
  await vfs.writeFile(entry, '@import "~@lib/theme/colors"; .button{color:@brand}');
  const result = await esbuild.build(options());
  expect(result.outputFiles![0].text).toContain('color: red');
  await vfs.writeFile(entry, '@import "@lib/theme/styles/colors.less";');
  await expect(esbuild.build(options())).rejects.toThrow(/导入 Less 文件/);
});

test('缺失的 Less 文件报出来源目录，optional 导入可以跳过', async () => {
  await vfs.writeFile(entry, '@import "./missing.less";');
  await expect(esbuild.build(options())).rejects.toThrow(/\/project\/styles.*missing\.less/);
  await vfs.writeFile(entry, '@import (optional) "./missing.less"; .box { width: 1px; }');
  const output = (await esbuild.build(options())).outputFiles![0].text;
  expect(output).toContain('width: 1px');
});

test('拒绝由 Less 在编译期间向远程地址请求源码', async () => {
  await vfs.writeFile(entry, '@import "https://example.invalid/theme.less";');
  await expect(esbuild.build(options())).rejects.toThrow(/不支持远程 Less 导入/);
});

test('拒绝 Less 源码指定的脚本插件', async () => {
  await vfs.writeFile(entry, '@plugin "./theme.js";');
  await vfs.writeFile('/project/styles/theme.js', 'module.exports = { install() {} };');
  await expect(esbuild.build(options())).rejects.toThrow(/不支持加载 Less 脚本插件/);
});
