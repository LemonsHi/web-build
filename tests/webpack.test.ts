import { runInNewContext } from 'node:vm';
import webpack, { Configuration } from 'webpack';

test('生产包保留 NODE_ENV，但不包含构建机的私有环境变量', async () => {
  const key = 'WEB_BUILD_TEST_PRIVATE';
  const previous = process.env[key];
  const marker = 'private-test-value-81524';
  process.env[key] = marker;
  try {
    const config: Configuration = require('../webpack/webpack.prod.config');
    const source =
      'globalThis.flags = [process.env.NODE_ENV, process.env, process.env.WEB_BUILD_TEST_PRIVATE]';
    const bundle = await new Promise<string>((resolve, reject) => {
      webpack(
        {
          ...config,
          entry: { index: 'data:text/javascript,' + encodeURIComponent(source) },
          plugins: [
            ...(config.plugins || []),
            (compiler) => compiler.hooks.shouldEmit.tap('NoEmit', () => false),
          ],
        },
        (err, stats) => {
          if (err || !stats || stats.hasErrors()) {
            return reject(err || new Error(stats?.toString('errors-only')));
          }
          const asset = stats.compilation.getAsset('index.js');
          if (!asset) return reject(new Error('缺少测试产物 index.js'));
          resolve(asset.source.source().toString());
        }
      );
    });
    // 只断言布尔值，回归时也不会把整个产物和环境变量打印到日志。
    expect(bundle.includes(marker)).toBe(false);
    const context = { flags: [] as unknown[] };
    runInNewContext(bundle, context);
    expect(context.flags[0]).toBe('production');
    expect(context.flags[1]).not.toHaveProperty(key);
    expect(context.flags[2]).toBeUndefined();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}, 15000);
