const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright-core');
const webpack = require('webpack');
const lock = require('../package-lock.json');

const origin = 'https://web-build.test';
const root = path.join(__dirname, '..');
const wasm = require.resolve('esbuild-wasm/esbuild.wasm');

async function buildExample(directory) {
  const config = require('../webpack/webpack.dev.config');
  await new Promise((resolve, reject) => {
    webpack({
      ...config, devtool: false, output: { ...config.output, path: directory },
    }, (err, stats) => {
      if (err || stats.hasErrors()) reject(err || new Error(stats.toString('errors-only')));
      else resolve();
    });
  });
}

// 在子路径提供真实产物。所有请求都由本地文件响应，测试不依赖 CDN 或在线注册表。
async function open(browser, directory) {
  const page = await browser.newPage();
  const errors = [];
  const requests = [];
  const workers = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('worker', (worker) => workers.push(worker.url()));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    requests.push(url.href);
    const headers = { 'access-control-allow-origin': '*' };
    if (url.href === origin + '/') {
      const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
      return route.fulfill({ contentType: 'text/html', body: html.replace('src="index.js"', 'src="/lib/index.js"') });
    }
    if (url.origin === origin && /^\/lib\/(index|(chunks|workers)\/[\w.-]+)\.js$/.test(url.pathname)) {
      return route.fulfill({ path: path.join(directory, url.pathname.slice(5)), contentType: 'application/javascript' });
    }
    if (url.pathname.endsWith('/esbuild.wasm')) {
      return route.fulfill({ path: wasm, headers, contentType: 'application/wasm' });
    }
    if (url.origin === 'https://registry.npmjs.org') {
      const name = decodeURIComponent(url.pathname.slice(1).replace(/\.tgz$/, ''));
      const entry = lock.packages['node_modules/' + name];
      if (!entry || !/^[\w-]+$/.test(name)) return route.abort();
      if (url.pathname.endsWith('.tgz')) {
        const body = execFileSync('tar', ['-czf', '-', '-C', path.join(root, 'node_modules', name), '.'],
          { maxBuffer: 10 * 1024 * 1024 });
        return route.fulfill({ body, headers });
      }
      return route.fulfill({ headers, json: { versions: {
        [entry.version]: { dependencies: entry.dependencies, dist: { tarball: url.href + '.tgz' } },
      } } });
    }
    return route.abort();
  });
  await page.goto(origin);
  return { page, errors, requests, workers };
}

// 对同一组文件重复挂载，检查实际写入次数，避免在 CI 中依赖机器耗时。
async function repeatedMount(page) {
  const result = await page.evaluate(async () => {
    const box = await WebBuild.WebContainer.boot({ rootDir: '/mount' });
    try {
      const files = Object.fromEntries(Array.from({ length: 96 }, (_, i) => {
        const binary = i % 4 === 3;
        const content = binary ? new Uint8Array(2048).fill(i) : 'export default ' + i;
        return [(binary ? 'assets/' : 'src/') + i, { fileType: 'document', content }];
      }));
      const changes = [];
      const write = box.fs.writeFile.bind(box.fs);
      box.fs.writeFile = (file, ...args) => {
        changes.push(file);
        return write(file, ...args);
      };
      await box.mount(files);
      const first = changes.length;
      changes.length = 0;
      await box.mount(files);
      const second = changes.length;
      files['src/0'].content = 'export default 1';
      files['assets/3'].content[0] = 255;
      await box.mount(files);
      const [byte] = await box.fs.readFile('/mount/assets/3', null);
      return { first, second, changes, byte };
    } finally {
      await box.dispose();
    }
  });
  assert.deepEqual(result, {
    first: 96, second: 0, changes: ['/mount/src/0', '/mount/assets/3'], byte: 255,
  });
  console.log('IndexedDB 重复挂载 96 个文件，未变化时零写入，修改后仅写入两个文件');
}

// 直接测试生产包中两个依赖 Worker 之间的摘要传递和持久缓存修复。
async function installation(page) {
  const registry = 'https://packages.test';
  const name = 'js-tokens';
  const version = lock.packages['node_modules/' + name].version;
  const headers = { 'access-control-allow-origin': '*' };
  const body = execFileSync('tar', ['-czf', '-', '-C', path.join(root, 'node_modules', name), '.']);
  const integrity = 'sha512-' + createHash('sha512').update(body).digest('base64');
  let downloads = 0;
  const metadataHeaders = [];
  await page.route(registry + '/**', (route) => {
    if (route.request().url() === registry + '/package.tgz') {
      const bytes = Buffer.from(body);
      if (++downloads === 1) bytes[4] ^= 1; // 仅改变 gzip 时间戳，内容仍能正常解压。
      return route.fulfill({ headers, body: bytes });
    }
    metadataHeaders.push(route.request().headers().accept);
    return route.fulfill({ headers, json: { versions: {
      [version]: { dist: { tarball: registry + '/package.tgz', integrity } },
    } } });
  });
  await page.evaluate(async ({ registry, name, version }) => {
    await box.mount({ 'package.json': {
      fileType: 'document', content: JSON.stringify({ dependencies: { [name]: version } }),
    } });
    window.install = () => box.spawn('npm', ['install', '--registry=' + registry]);
  }, { registry, name, version });
  const install = () => page.evaluate(() => window.install());
  const file = '/demo/node_modules/js-tokens/index.js';
  await assert.rejects(install(), /integrity/);
  assert.equal(await page.evaluate((file) => box.fs.exists(file), file), false);
  await install();
  await install();
  assert.equal(downloads, 2);
  await page.evaluate((file) => box.fs.deleteFile(file), file);
  await install();
  assert.equal(downloads, 3);
  assert.equal(metadataHeaders.length, 2);
  for (const accept of metadataHeaders) assert.match(accept, /^application\/vnd\.npm\.install-v1\+json/);
  assert.equal(await page.evaluate((file) => box.fs.exists(file), file), true);
}

async function compatibility(page, requests) {
  const compiled = await page.evaluate(async () => {
    const file = (content) => ({ fileType: 'document', content });
    await box.mount({
      'tsconfig.json': file(`{
        // 验证 Worker 中的 JSONC 按需加载。
        "compilerOptions": { "baseUrl": "./src", "paths": { "@/*": ["lib/*"] }, },
      }`),
      'src/main.ts': file(`
        import text from '@/message';
        import value from 'example/feature';
        import './style.less';
        console.log(text, value, require('example/feature'));
      `),
      'src/lib/message.ts': file('export default "message-from-paths"'),
      'node_modules/example/package.json': file(JSON.stringify({
        name: 'example',
        exports: { './feature': { browser: { import: './esm.js', require: './cjs.js' } } },
      })),
      'node_modules/example/esm.js': file('export default "browser-esm"'),
      'node_modules/example/cjs.js': file('module.exports = "browser-cjs"'),
      'src/style.less': file('@import "./parts/theme";'),
      'src/parts/theme.less': file('@import "../colors.less"; h1 { color: @brand; background: url("./logo.png"); }'),
      'src/parts/logo.png': file(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)),
      'src/colors.less': file('@brand: red;'),
    });
    const compile = async () => {
      await box.spawn('npm', ['run', 'build'], undefined, {
        entryPoints: ['src/main.ts'], sourcemap: false,
      });
      return box.fs.readFile('/demo/dist/app.css');
    };
    const first = await compile();
    await box.mount({ 'src/colors.less': file('@brand: green;') });
    const second = await compile();
    return { first, second, js: await box.fs.readFile('/demo/dist/app.js') };
  });
  for (const text of ['message-from-paths', 'browser-esm', 'browser-cjs']) {
    assert.ok(compiled.js.includes(text), text);
  }
  assert.match(compiled.first, /color: red/);
  assert.match(compiled.second, /color: green/);
  assert.match(compiled.second, /data:image\/png/);
  assert.ok(!requests.some((url) => /\.less(?:$|\?)/.test(url)), 'Less 导入不得回退到网络');
  console.log('包的条件导出、JSONC 路径映射和多级 Less 导入通过');
}

async function production(browser) {
  const { page, errors, requests, workers } = await open(browser, path.join(root, 'dist'));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const example = readme.match(/```javascript\n([\s\S]*?)```/)[1];
  const code = example.replace("import { WebContainer } from 'web-build'", 'const { WebContainer } = WebBuild');
  await page.evaluate('(async () => {' + code + '})()');
  await repeatedMount(page);
  assert.equal(workers.filter((url) => /\/(npm|install)\.worker/.test(url)).length, 0);
  assert.ok(!requests.some((url) => url.includes('/chunks/less.')));

  await page.evaluate(async () => {
    window.box = await WebBuild.WebContainer.boot({ rootDir: '/demo', wasmURL: './local/esbuild.wasm' });
    window.rebuild = async (content) => {
      await box.mount({
        'main.ts': { fileType: 'document', content },
        'demo.less': { fileType: 'document', content: '@color: red; h1 {color: @color;}' },
      });
      return box.spawn('npm', ['run', 'build'], undefined, { entryPoints: ['main.ts'], sourcemap: false });
    };
  });
  const build = (source) => page.evaluate((source) => window.rebuild(source), source);
  const first = await build("import './demo.less'; console.log(1)");
  assert.deepEqual(first.outputs.sort(), ['/demo/dist/app.css', '/demo/dist/app.js']);
  await assert.rejects(build('const = ;'), /Expected identifier/);
  await page.evaluate(() => box.mount({
    'main.ts': { fileType: 'document', content: "import './demo.less'; console.log(1)" },
  }));
  // 让第二个产物与用户目录冲突，触发已写入 JS 的回滚。
  const failed = await page.evaluate(async () => {
    await box.fs.mkdir('/demo/dist/other.css');
    const logs = [];
    const error = await box.spawn('npm', ['run', 'build'], (log) => logs.push(log.message), {
      entryPoints: ['main.ts'], outfile: 'dist/other.js', sourcemap: false,
    }).then(() => '', (e) => e.message);
    return { error, logs, exists: await box.fs.exists('/demo/dist/other.js') };
  });
  assert.match(failed.error, /产物路径不是文件/);
  assert.equal(failed.exists, false);
  assert.doesNotMatch(failed.logs.join(' '), /Build completed|Done in/);
  const last = await build('console.log(2)');
  assert.deepEqual(last.outputs, ['/demo/dist/app.js']);
  assert.equal(await page.evaluate(() => box.fs.exists('/demo/dist/app.css')), false);
  assert.match(await page.evaluate(() => box.fs.readFile('/demo/dist/app.js')), /console\.log\(2\)/);
  await installation(page);
  await compatibility(page, requests);
  await page.evaluate(() => box.dispose());
  assert.equal(requests.filter((url) => url === origin + '/local/esbuild.wasm').length, 1);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('README 示例、WASM 复用、产物回滚、包完整性和依赖修复通过');
}

async function preview(browser, directory) {
  await buildExample(directory);
  const { page, errors } = await open(browser, directory);
  // 第一个示例仍在安装时切换项目，让它稍后失败。新预览和日志应属于第二个项目。
  let release;
  const delayed = new Promise((resolve) => { release = resolve; });
  const antd = /^https:\/\/registry\.npmjs\.org\/(antd|%40ant-design%2Ficons)$/i;
  await page.route(antd, async (route) => {
    await delayed;
    await route.fulfill({ status: 503, headers: { 'access-control-allow-origin': '*' } });
  });
  const started = page.waitForRequest(antd);
  await page.getByText('react+antd 的项目例子').click();
  await started;
  try {
    await page.locator('.ant-select-selector').click();
    await page.getByText('react+less 的项目例子').click();
  } finally {
    release();
  }
  const heading = page.frameLocator('iframe').getByText('Hello, World!');
  await heading.waitFor({ timeout: 60000 });
  const result = await heading.evaluate((element) => {
    let dom = true;
    let storage = true;
    try { void parent.document.body; } catch { dom = false; }
    try { void localStorage.length; } catch { storage = false; }
    return { color: getComputedStyle(element).color, dom, storage };
  });
  assert.deepEqual(result, { color: 'rgb(255, 0, 0)', dom: false, storage: false });
  assert.doesNotMatch(await page.getByRole('log').innerText(), /预览失败|antd|503 Service Unavailable/);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('快速切换示例、React、Less 和 iframe 预览隔离通过');
}

async function check() {
  const executablePath = process.env.CHROMIUM_PATH ||
    (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  const browser = await chromium.launch({ executablePath });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'web-build-demo-'));
  try {
    await production(browser);
    await preview(browser, directory);
  } finally {
    await browser.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
check().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
