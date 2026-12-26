import type { BuildOptions } from 'esbuild-wasm';
import path from 'path-browserify';
import type { Subject } from 'rxjs';

import type { VirtualFileSystem } from '../../VirtualFileSystem';
import { ROOT_DIR } from '../../constants';
import type { ILogItem } from '../../types';
import { cssLoader } from '../plugins/cssLoader';
import { imageLoader } from '../plugins/imageLoader';
import { lessLoader, LessCompiler } from '../plugins/lessLoader';
import { streamingLogsLoader } from '../plugins/streamingLogsLoader';
import { virtualFsLoader } from '../plugins/virtualFsLoader';

interface Props {
  vfs: VirtualFileSystem;
  rootDir: string;
  esbuildConfig?: BuildOptions;
  logStream?: Subject<ILogItem> | (() => Subject<ILogItem> | undefined);
  less?: LessCompiler;
  fileList?: Set<string>;
}

export const esbuildConfig = ({
  vfs, rootDir = ROOT_DIR, esbuildConfig: options = {}, logStream, less, fileList = new Set<string>(),
}: Props): BuildOptions => {
  // tsconfig 是虚拟文件系统内的路径。tsconfigRaw 还需传给 esbuild 处理 JSX 等设置。
  const { alias, external, tsconfig, plugins = [], define, ...rest } = options;
  const cwd = path.resolve('/', rootDir, options.absWorkingDir || '.');
  const entryPoints = options.entryPoints ??
    (options.stdin ? undefined : ['src/index.jsx']);
  const namedEntries = entryPoints && (
    !Array.isArray(entryPoints) || entryPoints.length > 1 || typeof entryPoints[0] === 'object'
  );
  const useOutdir = namedEntries || options.splitting ||
    options.entryNames || options.outExtension;
  const isStyle = Array.isArray(entryPoints) &&
    typeof entryPoints[0] === 'string' && /\.(css|less)$/.test(entryPoints[0]);
  const output = options.outfile || options.outdir
    ? {}
    : useOutdir ? { outdir: 'dist' } : { outfile: isStyle ? 'dist/app.css' : 'dist/app.js' };

  return {
    bundle: true,
    sourcemap: true,
    jsx: 'automatic',
    logLevel: 'warning',
    treeShaking: true,
    target: ['esnext'],
    format: 'esm',
    ...rest,
    ...output,
    absWorkingDir: cwd,
    entryPoints,
    write: false,
    define: { 'process.env.NODE_ENV': '"production"', ...define },
    plugins: [
      ...plugins,
      imageLoader(vfs, options.loader),
      ...(options.loader?.['.less'] ? [] : [lessLoader(vfs, less)]),
      ...(options.loader?.['.css'] ? [] : [cssLoader(vfs, rootDir)]),
      virtualFsLoader(vfs, cwd, fileList, {
        external, alias,
        loader: options.loader,
        resolveExtensions: options.resolveExtensions,
        platform: options.platform,
        conditions: options.conditions,
        tsconfig,
        tsconfigRaw: options.tsconfigRaw,
      }),
      streamingLogsLoader(fileList, logStream),
    ],
  };
};
