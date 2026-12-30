import path from 'path-browserify';
import type { BuildOptions, ImportKind, Loader } from 'esbuild-wasm';

import type { VirtualFileSystem } from '../../VirtualFileSystem';
import type { IPlugin } from '../../types';
import { ROOT_DIR } from '../../constants';
import { resolveWithExtensions } from '../utils';

const namespace = 'virtual-fs';
const loaderByExtension: Record<string, Loader> = {
  '.mjs': 'js', '.cjs': 'js', '.mts': 'ts', '.cts': 'ts',
};

export const virtualFsLoader = (
  vfs: VirtualFileSystem,
  rootDir: string = ROOT_DIR,
  fileList: Set<string>,
  options: Pick<BuildOptions, 'external' | 'alias' | 'loader' | 'resolveExtensions'> = {}
): IPlugin => {
  const { external = [], alias = {}, loader = {}, resolveExtensions } = options;
  const aliases = Object.keys(alias).sort((a, b) => b.length - a.length);
  const cache = new Map<string, Promise<string>>();

  async function resolve(dir: string, id: string, kind: ImportKind) {
    const local = path.isAbsolute(id) || /^\.{1,2}(\/|$)/.test(id);
    if (local || kind === 'entry-point' || kind === 'url-token' || kind === 'import-rule') {
      const base = path.resolve(dir, id);
      if (await vfs.isFile(base)) return base;
      const file = await resolveWithExtensions(vfs, base, resolveExtensions);
      if (file) return file;
      if (local) throw new Error(`无法解析模块：${base}`);
    }
    const commonJS = kind === 'require-call' || kind === 'require-resolve';
    return vfs.reslovePath(dir, id, commonJS ? {
      packageFilter: (pkg) => ({ ...pkg, main: pkg.main || 'index.js' }),
    } : undefined);
  }

  return {
    name: 'virtual-fs-loader',
    setup(build) {
      // 增量重建会复用插件实例，挂载的文件和依赖版本则可能已经变化。
      build.onStart(() => cache.clear());
      build.onResolve({ filter: /.*/ }, async (args) => {
        let id = args.path;
        if (external.some((pattern) => id === pattern || id.startsWith(pattern + '/'))) {
          return { path: id, external: true };
        }

        const key = aliases.find((key) =>
          id === key || id.startsWith(key.endsWith('/') ? key : key + '/')
        );
        if (key) {
          id = alias[key] + id.slice(key.length);
          if (id.startsWith('.')) id = path.resolve(rootDir, id);
        }
        const dir = args.importer && args.namespace === namespace
          ? path.dirname(args.importer)
          : args.resolveDir || rootDir;
        const suffix = id.match(/[?#].*$/)?.[0] || '';
        if (suffix) id = id.slice(0, -suffix.length);
        const cacheKey = JSON.stringify([dir, args.kind, id]);
        let pending = cache.get(cacheKey);
        if (!pending) {
          pending = resolve(dir, id, args.kind);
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
