import { PackageManager } from '../src/PackageManager';
import { VirtualFileSystem } from '../src/VirtualFileSystem';

// 单独运行，常规测试不依赖外部网络。
test('从公开 npm 注册表解析、下载和安装真实 tarball', async () => {
  const fs = await VirtualFileSystem.init({ fs: 'InMemory' });
  const manager = new PackageManager(fs);
  const { currentNpmInfo } = await manager.dependenciesAnylysis(['is-number', '7.0.0']);
  expect(currentNpmInfo.slice(0, 2)).toEqual(['is-number', '7.0.0']);
  expect(currentNpmInfo[3]).toMatch(/^sha512-/);
  await manager.installPackage('/live', currentNpmInfo);
  const path = '/live/node_modules/is-number';
  expect(JSON.parse(await fs.readFile(path + '/package.json')).version).toBe('7.0.0');
  expect(await fs.readFile(path + '/index.js')).toContain('module.exports');
}, 30000);
