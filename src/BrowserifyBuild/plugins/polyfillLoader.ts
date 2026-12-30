import type { IPlugin } from '../../types';
import type { VirtualFileSystem } from '../../VirtualFileSystem';

const polyfills: Record<string, string> = {
  util: 'util',
  stream: 'stream-browserify',
  crypto: 'crypto-browserify',
  events: 'events',
  buffer: 'buffer',
};

/** 仅解析实际引用的 polyfill，文件交给统一的虚拟文件加载器处理。 */
export const polyfillLoader = (
  vfs: VirtualFileSystem,
  rootDir: string
): IPlugin => ({
  name: 'polyfill-loader',
  setup(build) {
    build.onResolve({ filter: /^(cluster|vm)$/ }, ({ path }) => ({
      path, namespace: 'empty-polyfill',
    }));
    build.onLoad({ filter: /.*/, namespace: 'empty-polyfill' }, () => ({
      contents: 'export default {};', loader: 'js',
    }));

    build.onResolve({ filter: /^(util|stream|crypto|events|buffer)$/ }, async (args) => ({
      path: await vfs.reslovePath(rootDir, polyfills[args.path]),
      namespace: 'virtual-fs',
    }));
  },
});
