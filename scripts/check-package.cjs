const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Script } = require('node:vm');

const root = join(__dirname, '..');
const project = fs.mkdtempSync(join(tmpdir(), 'web-build-consumer-'));
const modules = join(project, 'node_modules');
const dir = join(modules, 'web-build');
const read = (file) => fs.readFileSync(file, 'utf8');

try {
  const [{ filename, files }] = JSON.parse(execFileSync('npm', [
    'pack', '--ignore-scripts', '--offline', '--json', '--pack-destination', project,
    '--no-update-notifier', '--cache', join(project, '.npm'),
  ], { cwd: root, encoding: 'utf8' }));
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xzf', join(project, filename), '-C', dir, '--strip-components=1']);
  const pkg = JSON.parse(read(join(dir, 'package.json')));
  assert.equal(pkg.name, 'web-build');
  assert.ok(fs.statSync(join(dir, pkg.types)).size, '缺少类型入口');

  const consumer = join(project, 'consumer.ts');
  const main = createRequire(consumer).resolve('web-build');
  assert.equal(main, join(dir, pkg.main));
  const entry = read(main);
  new Script(entry, { filename: main });
  for (const name of ['build', 'install', 'npm']) {
    const worker = `workers/${name}.worker.bundle.js`;
    assert.ok(entry.includes(worker), `入口未引用 ${worker}`);
    const source = read(join(dir, 'dist', worker));
    assert.ok(source.length, `${worker} 为空`);
    new Script(source, { filename: worker });
    if (name === 'npm') {
      assert.doesNotMatch(source, /indexedDB/i, '依赖分析 Worker 不应加载 IndexedDB');
      assert.ok(Buffer.byteLength(source) <= 64000, '依赖分析 Worker 超出 64 kB 体积预算');
    }
  }

  // 只向消费者暴露发布清单中的运行时依赖，不继承仓库的 tsconfig 或 @types。
  for (const name of Object.keys(pkg.dependencies)) {
    if (name.startsWith('@')) fs.mkdirSync(join(modules, name.split('/')[0]), { recursive: true });
    fs.symlinkSync(join(root, 'node_modules', name), join(modules, name), 'junction');
  }
  fs.writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      strict: true, skipLibCheck: false, noEmit: true, preserveSymlinks: true,
      module: 'ESNext', moduleResolution: 'bundler', target: 'ES2022',
      lib: ['DOM', 'ES2022'], types: [],
    },
    files: ['consumer.ts'],
  }));
  fs.writeFileSync(consumer, `
    import { WebContainer, type BuildOutput } from 'web-build';
    // @ts-expect-error 浏览器消费者不应加载 Node 全局声明。
    process.cwd();
    const app = await WebContainer.boot({ rootDir: '/app', maxWorkers: 2 });
    await app.mount({ 'index.js': { fileType: 'document', content: 'export default 1' } });
    const text: string = await app.fs.readFile('/app/index.js');
    await app.fs.writeFile('/app/data.bin', new TextEncoder().encode(text));
    const bytes: Uint8Array = await app.fs.readFile('/app/data.bin', null);
    await app.spawn('npm', ['install']);
    const build: BuildOutput = await app.spawn('npm', ['run', 'build'],
      log => console.log(log.message), { entryPoints: ['index.js'] });
    const outputs: string[] = build.outputs;
    await app.dispose();
  `);
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', project],
    { cwd: project, stdio: 'inherit' });
  const marker = process.env.WEB_BUILD_PRIVATE_MARKER;
  let raw = 0;
  let gzip = 0;
  for (const { path } of files) {
    const data = fs.readFileSync(join(dir, path));
    if (marker) assert.ok(!data.includes(marker), `构建环境变量进入了 ${path}`);
    if (path.endsWith('.d.ts')) {
      assert.doesNotMatch(data.toString(), /['"](?:@\/|worker-loader!)/, path);
    }
    if (path.endsWith('.js')) {
      raw += data.length;
      gzip += require('node:zlib').gzipSync(data).length;
      assert.ok(data.length <= 250000, `${path} 超过 Webpack 默认体积限制`);
    }
  }
  console.log('发布包入口、三个 Worker 和独立浏览器项目的严格类型检查通过', { raw, gzip });
} finally {
  fs.rmSync(project, { recursive: true, force: true });
}
