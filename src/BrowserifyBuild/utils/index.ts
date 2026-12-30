import type { VirtualFileSystem } from '../../VirtualFileSystem';

// 开头的 # 可以是 alias 或 paths 前缀，只有路径之后的 # 才表示片段。
export function splitSpecifier(request: string) {
  const suffix = request.slice(1).match(/[?#].*$/)?.[0] || '';
  return { id: request.slice(0, request.length - suffix.length), suffix };
}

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
