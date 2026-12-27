import path from 'path-browserify';
import type { BuildOptions, ImportKind, Loader } from 'esbuild-wasm';

import type { VirtualFileSystem } from '../../VirtualFileSystem';
import type { IPlugin } from '../../types';
import { ROOT_DIR } from '../../constants';
import { createPackageResolver } from '../resolution/exports';
import { readTsPaths } from '../resolution/tsconfig';
import { createFileResolver, splitSpecifier } from '../utils';

const namespace = 'virtual-fs';
const loaderByExtension: Record<string, Loader> = {
  '.mjs': 'js', '.cjs': 'js', '.mts': 'ts', '.cts': 'ts',
};

export const virtualFsLoader = (
  vfs: VirtualFileSystem,
  rootDir: string = ROOT_DIR,
  fileList: Set<string>,
  options: Pick<BuildOptions,
    'external' | 'alias' | 'loader' | 'resolveExtensions' |
    'platform' | 'conditions' | 'tsconfig' | 'tsconfigRaw'
  > = {}
): IPlugin => {
  const { external = [], alias = {}, loader = {}, resolveExtensions } = options;
  const aliases = Object.keys(alias).sort((a, b) => b.length - a.length);
  const cache = new Map<string, Promise<string>>();
  const files = createFileResolver(vfs, resolveExtensions);
  let resolvePackage: ReturnType<typeof createPackageResolver>;
  let paths: Awaited<ReturnType<typeof readTsPaths>>;

  async function resolve(dir: string, id: string, kind: ImportKind, aliased: boolean) {
    const local = path.isAbsolute(id) || /^\.{1,2}(\/|$)/.test(id);
    if (local || kind === 'entry-point' || kind === 'url-token' || kind === 'import-rule') {
      const base = path.resolve(dir, id);
      const file = await files.localFile(base);
      if (file) return file;
      if (local) throw new Error(`无法解析模块：${base}`);
    }
    // 项目路径映射不能改变依赖包内部的导入，也不再次改写显式 alias 的结果。
    if (!aliased && paths && !dir.split('/').includes('node_modules')) {
      for (const candidate of paths(id)) {
        const file = await files.localFile(candidate);
        if (file) return file;
      }
    }
    return resolvePackage(dir, id, kind);
  }

  return {
    name: 'virtual-fs-loader',
    setup(build) {
      // 增量重建会复用插件实例，挂载的文件和依赖版本则可能已经变化。
      build.onStart(async () => {
        resolvePackage = createPackageResolver(vfs, options, files);
        paths = await readTsPaths(vfs, rootDir, options);
      });
      // 及时释放大目录清单，不能让增量上下文在两次构建之间一直持有它们。
      build.onEnd(() => {
        cache.clear();
        files.clear();
      });
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (external.some((pattern) => args.path === pattern || args.path.startsWith(pattern + '/'))) {
          return { path: args.path, external: true };
        }

        let { id, suffix } = splitSpecifier(args.path);
        const key = aliases.find((key) =>
          id === key || id.startsWith(key.endsWith('/') ? key : key + '/')
        );
        if (key) {
          const rest = id.slice(key.length);
          const separator = rest && key.endsWith('/') && !alias[key].endsWith('/') ? '/' : '';
          const target = splitSpecifier(alias[key] + separator + rest);
          id = target.id;
          suffix ||= target.suffix;
          if (id.startsWith('.')) id = path.resolve(rootDir, id);
        }
        const dir = args.importer && args.namespace === namespace
          ? path.dirname(args.importer)
          : args.resolveDir || rootDir;
        const cacheKey = JSON.stringify([dir, args.kind, id, !!key]);
        let pending = cache.get(cacheKey);
        if (!pending) {
          pending = resolve(dir, id, args.kind, !!key);
          cache.set(cacheKey, pending);
        }
        const file = await pending;
        if (!file.includes('/node_modules/')) fileList.add(file);
        return { path: file, namespace, suffix };
      });

      build.onLoad({ filter: /.*/, namespace }, async (args) => {
        const ext = path.extname(args.path);
        const selected = loader[ext] ?? loaderByExtension[ext] ?? (ext.slice(1) || 'jsx');
        return {
          contents: await vfs.readFile(args.path, null),
          loader: selected as Loader,
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
};
