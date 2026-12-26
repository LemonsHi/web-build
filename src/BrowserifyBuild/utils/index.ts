import type { VirtualFileSystem } from '../../VirtualFileSystem';

export const resolveWithExtensions = async (
  vfs: VirtualFileSystem,
  basePath: string,
  extensions = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.css']
) => {
  for (const base of [basePath, basePath + '/index']) {
    for (const ext of extensions) {
      if (await vfs.isFile(base + ext)) return base + ext;
    }
  }
  return null;
};
