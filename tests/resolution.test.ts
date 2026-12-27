import * as esbuild from 'esbuild-wasm';
import { esbuildConfig } from '../src/BrowserifyBuild/configs';
import { createPackageResolver } from '../src/BrowserifyBuild/resolution/exports';
import { VirtualFileSystem } from '../src/VirtualFileSystem';

const rootDir = '/app';
const src = rootDir + '/src';
const modules = rootDir + '/node_modules';
let vfs: VirtualFileSystem;

beforeEach(async () => {
  vfs = await VirtualFileSystem.init({ fs: 'InMemory' });
});
afterAll(() => esbuild.stop());

async function setup(entry: string, options: esbuild.BuildOptions = {}) {
  await vfs.writeFile(src + '/main.ts', entry);
  return esbuildConfig({
    rootDir, vfs,
    esbuildConfig: {
      entryPoints: ['src/main.ts'], sourcemap: false, logLevel: 'silent', ...options,
    },
  });
}

async function bundle(entry: string, options?: esbuild.BuildOptions) {
  const result = await esbuild.build(await setup(entry, options));
  return result.outputFiles![0].text;
}

async function pkg(name: string, exports: unknown, files: Record<string, string>) {
  const dir = modules + '/' + name;
  await vfs.writeFile(dir + '/package.json', JSON.stringify({ name, exports }));
  for (const [file, content] of Object.entries(files)) {
    await vfs.writeFile(dir + '/' + file, content);
  }
}

test('作用域包可按浏览器和导入方式选择入口，子路径按精确、最长通配符匹配', async () => {
  await pkg('@lib/ui', {
    '.': {
      browser: { import: './web.mjs', require: './web.cjs' },
      default: './other.js',
    },
    './*': './generic/*.js',
    './icons/*': './icons/*.js',
    './icons/star': './special.js',
    './errors': './lib/errors.js',
  }, {
    'web.mjs': 'export default "web-esm"',
    'web.cjs': 'module.exports = "web-cjs"',
    'special.js': 'export default "override"',
    'icons/social/twitter.js': 'export default "twitter"',
    'lib/errors.js': 'export default "public-subpath"',
  });
  const js = await bundle(`
    import ui from '@lib/ui';
    import err from '@lib/ui/errors';
    import icon from '@lib/ui/icons/star';
    import logo from '@lib/ui/icons/social/twitter';
    console.log(ui, require('@lib/ui'), err, icon, logo);
  `);
  for (const value of ['web-esm', 'web-cjs', 'public-subpath', 'override', 'twitter']) {
    expect(js).toContain(value);
  }
}, 20000);

test('自定义条件按包声明顺序匹配，不满足的嵌套条件回退到 default', async () => {
  await pkg('flavor', {
    development: './development.js',
    browser: { custom: './custom.js' },
    default: './default.js',
  }, {
    'development.js': 'export default "dev-flavor"',
    'custom.js': 'export default "custom-flavor"',
    'default.js': 'export default "default-flavor"',
  });
  const entry = 'import value from "flavor"; console.log(value)';
  expect(await bundle(entry, { conditions: ['custom', 'development'] })).toContain('dev-flavor');
  expect(await bundle(entry, { conditions: ['custom'] })).toContain('custom-flavor');
  expect(await bundle(entry)).toContain('default-flavor');
});

test('exports 数组跳过无效目标和未命中条件，但不跳过缺失文件', async () => {
  await pkg('fallback', {
    '.': ['../invalid.js', { node: './node.js' }, './browser.js'],
    './nested': { browser: [{ development: './dev.js' }], default: './browser.js' },
    './missing': ['./missing.js', './browser.js'],
  }, { 'browser.js': '' });
  const resolve = createPackageResolver(vfs);
  for (const id of ['fallback', 'fallback/nested']) {
    expect(await resolve(src, id, 'import-statement')).toBe(modules + '/fallback/browser.js');
  }
  await expect(resolve(src, 'fallback/missing', 'import-statement')).rejects.toThrow('导出文件不存在');
});

test('最近的同名包决定 exports 可见性，不回退到上层或磁盘上的私有子路径', async () => {
  await pkg('shared', { '.': './index.js', './hidden': './hidden.js' }, {
    'index.js': '', 'hidden.js': '',
  });
  const nested = modules + '/parent';
  await pkg('parent/node_modules/shared', {
    '.': './nested.js', './blocked/*': null, './*': './*.js',
  }, {
    'nested.js': '', 'blocked/secret.js': '',
  });
  const resolve = createPackageResolver(vfs);
  expect(await resolve(src, 'shared', 'import-statement')).toBe(modules + '/shared/index.js');
  expect(await resolve(nested, 'shared', 'import-statement')).toBe(nested + '/node_modules/shared/nested.js');
  await expect(resolve(nested, 'shared/hidden', 'import-statement')).rejects.toThrow('导出文件不存在');
  await expect(resolve(nested, 'shared/blocked/secret', 'import-statement')).rejects.toThrow('未导出');
  await expect(resolve(src, 'shared/index.js', 'import-statement')).rejects.toThrow('未导出');
});

test('拒绝包外目标、编码分隔符、嵌套依赖目标以及未导出的路径', async () => {
  await pkg('bad', {
    '.': '../other/index.js',
    './abs': '/app/src/main.ts',
    './lib/*': './lib/*',
    './unrelated': './node_modules/other/file.js',
    './with.dot/*': './lib/*',
  }, { 'lib/a.js': '' });
  const resolve = createPackageResolver(vfs);
  for (const id of ['bad', 'bad/abs', 'bad/unrelated', 'bad/lib/../a.js',
    'bad/lib/%2e%2e/a.js', 'bad/lib/a%2fb.js']) {
    await expect(resolve(src, id, 'import-statement')).rejects.toThrow('无效');
  }
  await expect(resolve(src, 'bad/withXdot/a.js', 'import-statement')).rejects.toThrow('未导出');
});

test('无 exports 时保留原有 module、main 及 index.js 解析', async () => {
  await vfs.writeFile(modules + '/old/package.json', '{"module":"a.mjs","main":"b.cjs"}');
  await vfs.writeFile(modules + '/old/a.mjs', '');
  await vfs.writeFile(modules + '/old/b.cjs', '');
  await vfs.writeFile(modules + '/plain/index.js', '');
  const resolve = createPackageResolver(vfs);
  expect(await resolve(src, 'old', 'import-statement')).toBe(modules + '/old/a.mjs');
  expect(await resolve(src, 'old', 'require-call')).toBe(modules + '/old/b.cjs');
  expect(await resolve(src, 'plain', 'require-call')).toBe(modules + '/plain/index.js');
});

test('JSONC 项目映射支持多个候选、baseUrl 和包回退，显式别名优先', async () => {
  await vfs.writeFile('/app/tsconfig.json', `{
    // 项目内相对目录
    "compilerOptions": {
      "baseUrl": "./src",
      "paths": {
        "@/*": ["missing/*", "lib/*"],
        "@/ui/*": ["widgets/*"],
        "@/title": ["other"],
        "legacy": ["no-such-path"],
      },
    },
  }`);
  await vfs.writeFile(src + '/lib/util.ts', 'export default "fallback-util"');
  await vfs.writeFile(src + '/widgets/menu/index.ts', 'export default "ui-menu"');
  await vfs.writeFile(src + '/other.ts', 'export default "incorrect-title"');
  await vfs.writeFile('/app/title.ts', 'export default "alias-title"');
  await vfs.writeFile(src + '/direct.ts', 'export default "base-url"');
  await vfs.writeFile(modules + '/legacy/index.js', 'export default "package-fallback"');
  const js = await bundle(`
    import util from '@/util';
    import menu from '@/ui/menu';
    import title from '@/title';
    import direct from 'direct';
    import legacy from 'legacy';
    console.log(util, menu, title, direct, legacy);
  `, { alias: { '@/title': './title' } });
  for (const value of ['fallback-util', 'ui-menu', 'alias-title', 'base-url', 'package-fallback']) {
    expect(js).toContain(value);
  }
  expect(js).not.toContain('incorrect-title');
});

test('保留井号开头的 alias 和 paths，并分离文件后面的查询参数和片段', async () => {
  await vfs.writeFile(src + '/alias.ts', 'console.log("from-alias")');
  await vfs.writeFile(src + '/mapped.ts', 'console.log("from-paths")');
  const js = await bundle('import "#ui/alias?x=1"; import "#lib/mapped#part";', {
    alias: { '#ui/': './src' },
    tsconfigRaw: { compilerOptions: { paths: { '#lib/*': ['./src/*'] } } },
  });
  expect(js).toContain('from-alias');
  expect(js).toContain('from-paths');
});

test('tsconfigRaw 字符串或对象覆盖项目配置，项目 paths 不覆盖包内部的依赖', async () => {
  await vfs.writeFile('/app/tsconfig.json', '{"compilerOptions":{"paths":{"name":["./missing"]}}}');
  await vfs.writeFile(src + '/name.ts', 'export default "project-name"');
  await pkg('parent', './index.js', { 'index.js': 'export {default} from "name"' });
  await pkg('name', './name.js', { 'name.js': 'export default "package-name"' });
  const raw = { compilerOptions: { paths: { name: ['./src/name'] } } };
  for (const tsconfigRaw of [raw, JSON.stringify(raw)]) {
    const js = await bundle('import a from "name"; import b from "parent"; console.log(a,b)', { tsconfigRaw });
    expect(js).toContain('project-name');
    expect(js).toContain('package-name');
  }
});

test('同一个构建上下文重新加载 tsconfig 与包导出映射', async () => {
  const configure = async (version: string) => {
    await vfs.writeFile('/app/tsconfig.json', JSON.stringify({
      compilerOptions: { paths: { local: ['./src/' + version] } },
    }));
    await vfs.writeFile(src + '/' + version + '.ts', `console.log("local-${version}")`);
    await pkg('lib', './' + version + '.js', { [version + '.js']: `console.log("lib-${version}")` });
  };
  await configure('one');
  const context = await esbuild.context(await setup('import "local"; import "lib";'));
  try {
    const first = (await context.rebuild()).outputFiles![0].text;
    expect(first).toContain('local-one');
    expect(first).toContain('lib-one');
    await configure('two');
    const second = (await context.rebuild()).outputFiles![0].text;
    expect(second).toContain('local-two');
    expect(second).toContain('lib-two');
    expect(second).not.toContain('one.js');
  } finally {
    await context.dispose();
  }
});

test('显式 tsconfig 相对于构建目录读取，paths 相对于配置文件解析', async () => {
  await vfs.writeFile('/app/config/project.json', `{
    /* 多行注释及尾随逗号 */
    "compilerOptions": { "paths": { "local": ["../src/feature"], }, },
  }`);
  await vfs.writeFile(src + '/feature.ts', 'export default "from-file"');
  const code = await bundle('import item from "local"; console.log(item)', {
    tsconfig: 'config/project.json',
  });
  expect(code).toContain('from-file');
});

test('JSONC 语法错误会报告配置文件位置，修复后可以重新构建', async () => {
  const filename = '/app/tsconfig.json';
  await vfs.writeFile(filename, '{"compilerOptions": }');
  await expect(bundle('console.log("test")')).rejects.toThrow(/tsconfig\.json.*位置/);
  await vfs.writeFile(filename, '{ /* fixed */ }');
  expect(await bundle('console.log("test")')).toContain('test');
});

test('tsconfigRaw 的 JSX 配置仍由 esbuild 生效', async () => {
  const code = await bundle('console.log(<h1>title</h1>)', {
    loader: { '.ts': 'tsx' },
    jsx: 'transform',
    tsconfigRaw: { compilerOptions: { jsx: 'react', jsxFactory: 'createTag' } },
  });
  expect(code).toContain('createTag("h1"');
});

test('extends 支持省略 .json 的相对和绝对路径，增量构建按父配置目录重新解析', async () => {
  await vfs.writeFile('/app/tsconfig.json', '{"extends":"./config/base"}');
  await vfs.writeFile('/app/config/base.json', '{"extends":"/app/shared/tsconfig.base"}');
  const configure = async (name: string) => {
    await vfs.writeFile('/app/shared/tsconfig.base.json', JSON.stringify({
      compilerOptions: { paths: { local: ['./' + name] } },
    }));
    await vfs.writeFile('/app/shared/' + name + '.ts', `console.log("parent-${name}")`);
  };
  await configure('one');
  const context = await esbuild.context(await setup('import "local";'));
  try {
    expect((await context.rebuild()).outputFiles![0].text).toContain('parent-one');
    await configure('two');
    const updated = (await context.rebuild()).outputFiles![0].text;
    expect(updated).toContain('parent-two');
    expect(updated).not.toContain('parent-one');
  } finally {
    await context.dispose();
  }
});

test('子级 paths 整体覆盖父映射，并继承相对于父配置声明的 baseUrl', async () => {
  await vfs.writeFile('/app/config/base.json', JSON.stringify({
    compilerOptions: { baseUrl: '../src', paths: { local: ['old'], direct: ['old'] } },
  }));
  await vfs.writeFile('/app/tsconfig.json', JSON.stringify({
    extends: './config/base.json', compilerOptions: { paths: { local: ['custom'] } },
  }));
  await vfs.writeFile(src + '/custom.ts', 'console.log("child-path")');
  await vfs.writeFile(src + '/direct.ts', 'console.log("inherited-base")');
  const js = await bundle('import "local"; import "direct";');
  expect(js).toContain('child-path');
  expect(js).toContain('inherited-base');
});

test('继承链出现循环时报告涉及的配置文件', async () => {
  await vfs.writeFile('/app/tsconfig.json', '{"extends":"./config/base"}');
  await vfs.writeFile('/app/config/base.json', '{"extends":"../tsconfig"}');
  await expect(bundle('console.log(1)')).rejects.toThrow(/循环继承.*tsconfig\.json.*base\.json/);
});

test('未安装的共享配置包不影响项目本身的 paths', async () => {
  await vfs.writeFile('/app/tsconfig.json', JSON.stringify({
    extends: '@org/tsconfig', compilerOptions: { paths: { local: ['./src/local'] } },
  }));
  await vfs.writeFile(src + '/local.ts', 'console.log("local-only")');
  expect(await bundle('import "local";')).toContain('local-only');
});

test('同一轮构建只探测一次同一文件，跳过目录中不存在的扩展名和映射候选', async () => {
  await vfs.writeFile(src + '/alpha.ts', 'export default "alpha-ts"');
  await vfs.writeFile(src + '/beta/index.ts', 'export default "beta-index"');
  await pkg('shared', { '.': './lib.js', './alias': './lib.js' }, {
    'lib.js': 'export default "shared-lib"',
  });
  const options = await setup(`
    import a from './alpha';
    import b from './beta';
    import c from '#alpha';
    import d from 'shared';
    import e from 'shared/alias';
    console.log(a, b, c, d, e, require('./alpha'), require('shared/alias'));
  `, { tsconfigRaw: { compilerOptions: { paths: { '#alpha': ['./src/missing', './src/alpha'] } } } });
  const files = jest.spyOn(vfs, 'isFile');
  const dirs = jest.spyOn(vfs, 'isDirectory');
  const listings = jest.spyOn(vfs, 'readdir');
  const js = (await esbuild.build(options)).outputFiles![0].text;
  for (const value of ['alpha-ts', 'beta-index', 'shared-lib']) expect(js).toContain(value);
  const probes = files.mock.calls.map(([file]) => file);
  expect(probes.filter(file => file === src + '/alpha.ts')).toHaveLength(1);
  expect(probes.filter(file => file === modules + '/shared/lib.js')).toHaveLength(1);
  expect(probes.some(file => file.startsWith(src + '/missing'))).toBe(false);
  expect(listings.mock.calls.filter(([dir]) => dir === src)).toHaveLength(1);
  expect(probes.length + dirs.mock.calls.length + listings.mock.calls.length).toBeLessThanOrEqual(10);
}, 20000);

test('重建会刷新目录和文件状态，按自定义后缀顺序查找文件再查 index', async () => {
  await vfs.writeFile(src + '/view/index.ts', 'console.log("index-entry")');
  await vfs.mkdir(src + '/view.jsx');
  const context = await esbuild.context(await setup('import "./view";', {
    resolveExtensions: ['.jsx', '.ts', '.js'],
  }));
  const rebuild = async () => (await context.rebuild()).outputFiles![0].text;
  try {
    expect(await rebuild()).toContain('index-entry');
    await vfs.writeFile(src + '/view.js', 'console.log("second-choice")');
    await vfs.writeFile(src + '/view.ts', 'console.log("first-choice")');
    expect(await rebuild()).toContain('first-choice');
    await vfs.deleteFile(src + '/view.ts');
    expect(await rebuild()).toContain('second-choice');
    await vfs.removeDirectory(src + '/view.jsx');
    await vfs.writeFile(src + '/view.jsx', 'console.log("new-file")');
    expect(await rebuild()).toContain('new-file');
  } finally {
    await context.dispose();
  }
});

test('显式文件只检查一次且无需目录清单，空扩展名列表禁用推断', async () => {
  await vfs.writeFile(src + '/direct.ts', 'console.log("explicit")');
  const listings = jest.spyOn(vfs, 'readdir');
  const files = jest.spyOn(vfs, 'isFile');
  const js = await bundle('import "./direct.ts";');
  expect(js).toContain('explicit');
  expect(files.mock.calls.filter(([file]) => file === src + '/direct.ts')).toHaveLength(1);
  await expect(bundle('import "./direct";', { resolveExtensions: [] })).rejects.toThrow(/无法解析模块/);
  expect(listings).not.toHaveBeenCalled();
});
