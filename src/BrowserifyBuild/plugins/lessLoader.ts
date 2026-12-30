import type { IPlugin } from '../../types';
import type { VirtualFileSystem } from '../../VirtualFileSystem';

export interface LessCompiler {
  render(source: string): Promise<{ css: string }>;
}

export const lessLoader = (vfs: VirtualFileSystem, less?: LessCompiler): IPlugin => ({
  name: 'less-loader',
  setup(build) {
    build.onLoad({ filter: /\.less$/, namespace: 'virtual-fs' }, async (args) => {
      if (!less) throw new Error('未提供 Less 编译器');
      const source = (await vfs.readFile(args.path)) as string;
      const { css } = await less.render(source);
      return { contents: css, loader: 'css' };
    });
  },
});
