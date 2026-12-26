import type { PluginBuild } from 'esbuild-wasm';
import path from 'path-browserify';
import type { IPlugin } from '../../types';
import type { VirtualFileSystem } from '../../VirtualFileSystem';
import { splitSpecifier } from '../utils';

interface LessPlugin {
  install(
    less: { FileManager: new () => object },
    manager: { addFileManager(fileManager: object): void }
  ): void;
}

export interface LessCompiler {
  render(source: string, options?: {
    filename: string;
    rewriteUrls: 'all';
    plugins: LessPlugin[];
  }): Promise<{ css: string }>;
}

// 每次 render 注册局部插件。不能把 VFS 或文件缓存挂在 Less 的全局环境上。
function virtualImports(vfs: VirtualFileSystem, build: PluginBuild): LessPlugin {
  return {
    install(less, manager) {
      class VirtualFileManager extends less.FileManager {
        supports() { return true; }
        supportsSync() { return false; }
        alwaysMakePathsAbsolute() { return false; }

        async loadFile(request: string, dir: string, options: { ext?: string; mime?: string }) {
          if (options.mime === 'application/javascript') {
            throw new Error('虚拟项目不支持加载 Less 脚本插件');
          }
          if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(request)) {
            throw new Error(`不支持远程 Less 导入：${request}`);
          }
          const { id } = splitSpecifier(request.replace(/^~/, ''));
          const ext = options.ext && !path.extname(id) ? options.ext : '';
          // 省略扩展名的本地文件优先。包子路径交给构建器按 exports 查找。
          const local = path.resolve(dir, id + ext);
          const candidates = !request.startsWith('~') && await vfs.isFile(local)
            ? [local]
            : ext ? [id, id + ext] : [id];
          for (const candidate of candidates) {
            const resolved = await build.resolve(candidate, {
              kind: 'import-rule', resolveDir: dir, namespace: 'virtual-fs',
            });
            if (!resolved.errors.length && resolved.namespace === 'virtual-fs' && !resolved.external) {
              const filename = resolved.path;
              return { filename, contents: await vfs.readFile(filename) };
            }
          }
          throw new Error(`无法从 ${dir} 导入 Less 文件：${request}`);
        }
      }
      manager.addFileManager(new VirtualFileManager());
    },
  };
}

export const lessLoader = (vfs: VirtualFileSystem, less?: LessCompiler): IPlugin => ({
  name: 'less-loader',
  setup(build) {
    build.onLoad({ filter: /\.less$/, namespace: 'virtual-fs' }, async (args) => {
      if (!less) throw new Error('未提供 Less 编译器');
      const source = await vfs.readFile(args.path);
      const { css } = await less.render(source, {
        filename: args.path,
        rewriteUrls: 'all',
        plugins: [virtualImports(vfs, build)],
      });
      return { contents: css, loader: 'css', resolveDir: path.dirname(args.path) };
    });
  },
});
