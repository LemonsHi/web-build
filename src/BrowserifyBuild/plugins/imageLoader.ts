import type { Loader } from 'esbuild-wasm';
import path from 'path-browserify';
import type { IPlugin } from '../../types';
import type { VirtualFileSystem } from '../../VirtualFileSystem';

export const imageLoader = (
  vfs: VirtualFileSystem,
  loaders: Record<string, Loader> = {}
): IPlugin => ({
  name: 'image-loader',
  setup(build) {
    // CSS 的 url() 直接保留 URL，JS 则需要一个导出原字符串的模块。
    build.onResolve({ filter: /^(data:|https?:\/\/|\/\/|#)/ }, (args) => {
      if (args.kind === 'url-token' || args.kind === 'import-rule') {
        return { path: args.path, external: true };
      }
      if (/^data:(image|application)\//.test(args.path) ||
          /\.(png|gif|jpe?g|svg|webp|avif|bmp|ico)([?#]|$)/i.test(args.path)) {
        return { path: args.path, namespace: 'image-url' };
      }
    });
    build.onLoad({ filter: /.*/, namespace: 'image-url' }, ({ path }) => ({
      contents: path, loader: 'text',
    }));

    // 交给 esbuild 根据扩展名和原始字节生成带正确 MIME 类型的 URL。
    build.onLoad(
      { filter: /\.(png|gif|jpe?g|svg|webp|avif|bmp|ico)$/i, namespace: 'virtual-fs' },
      async (args) => ({
        contents: await vfs.readFile(args.path, null),
        loader: loaders[path.extname(args.path)] ?? 'dataurl',
      })
    );
  },
});
