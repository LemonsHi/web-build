import type { BuildOptions, TsconfigRaw } from 'esbuild-wasm';
import type { ParseError } from 'jsonc-parser';
import path from 'path-browserify';
import type { VirtualFileSystem } from '../../VirtualFileSystem';
import { matchPattern } from './pattern';

type Options = Pick<BuildOptions, 'tsconfig' | 'tsconfigRaw'>;
type Config = TsconfigRaw & { extends?: string };

async function parseConfig(source: string, filename: string): Promise<Config> {
  const text = source.replace(/^\uFEFF/, '');
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  // 只有包含注释、尾随逗号等 JSONC 语法的项目才需要额外的解析器。
  const { parse } = await import(/* webpackChunkName: "jsonc" */ 'jsonc-parser');
  const errors: ParseError[] = [];
  const config = parse(text, errors, { allowTrailingComma: true });
  if (errors.length) throw new Error(`无法解析 ${filename}，位置 ${errors[0].offset}`);
  return config;
}

/** 每次 rebuild 重新读取本地继承链，内联配置以构建目录为基准。 */
export async function readTsPaths(vfs: VirtualFileSystem, cwd: string, options: Options) {
  const { tsconfig, tsconfigRaw } = options;
  let file = tsconfigRaw === undefined ? path.resolve(cwd, tsconfig || 'tsconfig.json') : undefined;
  if (file && !tsconfig && !(await vfs.isFile(file))) return;

  const visited = new Set<string>();
  let baseUrl: string | undefined;
  let pathsDir = cwd;
  let paths: Record<string, string[]> | undefined;
  for (;;) {
    if (file) {
      if (visited.has(file)) throw new Error(`tsconfig 循环继承：${[...visited, file].join(' -> ')}`);
      visited.add(file);
    }
    const source = file ? await vfs.readFile(file) : tsconfigRaw;
    const config: Config | undefined = typeof source === 'string'
      ? await parseConfig(source, file || 'tsconfigRaw') : source;
    const dir = file ? path.dirname(file) : cwd;
    const compiler = config?.compilerOptions;
    // 从子级向上取最近的声明。TypeScript 的 paths 是整体覆盖，不合并单个键。
    if (baseUrl === undefined && compiler?.baseUrl !== undefined) {
      baseUrl = path.resolve(dir, compiler.baseUrl);
    }
    if (paths === undefined && compiler?.paths) {
      paths = compiler.paths;
      pathsDir = dir;
    }

    const parent = config?.extends;
    // 仅处理本地文件。包名形式的 extends 不影响当前配置已有的映射。
    if (typeof parent !== 'string' || !/^(?:\/|\.\.?\/)/.test(parent)) break;
    file = path.resolve(dir, parent);
    if (!file.endsWith('.json') && !(await vfs.isFile(file))) file += '.json';
  }

  const base = baseUrl ?? pathsDir;
  const mappings = paths || {};
  const patterns = Object.keys(mappings);
  return (id: string) => {
    const match = matchPattern(patterns, id);
    const candidates: string[] = [];
    if (match) {
      const targets = mappings[match.key];
      if (!Array.isArray(targets) || targets.some((item) => typeof item !== 'string')) {
        throw new Error(`无效的 tsconfig paths 映射：${match.key}`);
      }
      for (const target of targets) {
        candidates.push(path.resolve(base, target.replace('*', () => match.capture)));
      }
    }
    if (baseUrl !== undefined) candidates.push(path.resolve(base, id));
    return candidates;
  };
}
