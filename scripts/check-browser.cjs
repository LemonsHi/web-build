const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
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

async function production(browser) {
  const { page, errors, requests, workers } = await open(browser, path.join(root, 'dist'));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const example = readme.match(/```javascript\n([\s\S]*?)```/)[1];
  const code = example.replace("import { WebContainer } from 'web-build'", 'const { WebContainer } = WebBuild');
  await page.evaluate('(async () => {' + code + '})()');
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
  const last = await build('console.log(2)');
  assert.deepEqual(last.outputs, ['/demo/dist/app.js']);
  assert.equal(await page.evaluate(() => box.fs.exists('/demo/dist/app.css')), false);
  assert.match(await page.evaluate(() => box.fs.readFile('/demo/dist/app.js')), /console\.log\(2\)/);
  await page.evaluate(() => box.dispose());
  assert.equal(requests.filter((url) => url === origin + '/local/esbuild.wasm').length, 1);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('README 示例、子路径、WASM 复用、失败恢复和产物清理通过');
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
