import type { BuildOptions, ImportKind } from 'esbuild-wasm';
import path from 'path-browserify';
import type { VirtualFileSystem } from '../../VirtualFileSystem';
import { createFileResolver } from '../utils';
import { matchPattern } from './pattern';

type Options = Pick<BuildOptions, 'conditions' | 'platform'>;

// 在路径规范化前检查每一段，避免把非法的导出目标或通配符替换解析到包外。
function checkSegments(value: string) {
  for (const part of value.split('/')) {
    const decoded = decodeURIComponent(part);
    if (!decoded || /^(\.{1,2}|node_modules)$/i.test(decoded) || /[\\/\0]/.test(decoded)) {
      throw new Error(`无效的包路径：${value}`);
    }
  }
}

// 未命中的嵌套条件可以继续匹配外层 default，显式 null 则阻止导出。
function selectTarget(target: unknown, conditions: Set<string>, capture: string): string | null | undefined {
  if (target === null) return null;
  if (typeof target === 'string') {
    if (!target.startsWith('./')) throw new Error(`无效的 exports 目标：${target}`);
    const relative = target.slice(2).replace(/\*/g, () => capture);
    checkSegments(relative);
    return decodeURIComponent(relative);
  }
  if (Array.isArray(target)) {
    // 数组允许跳过无效目标，但合法目标缺少文件时不能换用其他入口。
    if (!target.length) return null;
    let failure: unknown;
    for (const item of target) {
      try {
        const selected = selectTarget(item, conditions, capture);
        if (selected) return selected;
        if (selected === null) failure = null;
      } catch (error) {
        failure = error;
      }
    }
    if (failure) throw failure;
    return failure === null ? null : undefined;
  }
  if (typeof target === 'object') {
    for (const [key, value] of Object.entries(target)) {
      if (!conditions.has(key)) continue;
      const selected = selectTarget(value, conditions, capture);
      if (selected !== undefined) return selected;
    }
    return;
  }
  throw new Error('无效的 package.json exports 配置');
}

function exportedFile(map: unknown, subpath: string, conditions: Set<string>, id: string) {
  let capture = '';
  let target = map;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    const keys = Object.keys(map);
    if (keys.some((key) => key.startsWith('.'))) {
      if (!keys.every((key) => key === '.' || key.startsWith('./'))) {
        throw new Error(`exports 不能混用条件和子路径：${id}`);
      }
      const match = matchPattern(keys, subpath);
      if (!match) throw new Error(`包未导出该路径：${id}`);
      capture = match.capture;
      target = (map as Record<string, unknown>)[match.key];
    } else if (subpath !== '.') {
      throw new Error(`包未导出该路径：${id}`);
    }
  } else if (subpath !== '.') {
    throw new Error(`包未导出该路径：${id}`);
  }

  const file = selectTarget(target, conditions, capture);
  if (!file) throw new Error(`当前条件下包未导出该路径：${id}`);
  return file;
}

/** 每轮构建新建一次，复用并发查询同一包目录的结果。 */
export function createPackageResolver(
  vfs: VirtualFileSystem,
  options: Options = {},
  files = createFileResolver(vfs)
) {
  const { platform = 'browser', conditions } = options;
  const active = new Set(['default', ...(conditions || [])]);
  if (platform !== 'neutral') {
    active.add(platform);
    if (!conditions) active.add('module');
  }
  async function inspect(dir: string) {
    if (!(await vfs.isDirectory(dir))) return;
    const file = path.join(dir, 'package.json');
    if (!(await files.isFile(file))) return {};
    const pkg = JSON.parse(await vfs.readFile(file));
    return { exports: pkg.exports as unknown };
  }

  const cache = new Map<string, ReturnType<typeof inspect>>();
  return async (dir: string, id: string, kind: ImportKind): Promise<string> => {
    const commonJS = kind === 'require-call' || kind === 'require-resolve';
    const parts = id.split('/');
    const name = parts.splice(0, id.startsWith('@') ? 2 : 1).join('/');
    checkSegments(name);
    const rest = parts.join('/');
    if (rest) checkSegments(rest);

    // 第一个同名包决定可见性。未导出的子路径不能回退至上层版本或物理文件。
    for (let parent = dir; ; parent = path.dirname(parent)) {
      if (path.basename(parent) === 'node_modules') continue;
      const candidate = path.join(parent, 'node_modules', name);
      let pending = cache.get(candidate);
      if (!pending) {
        pending = inspect(candidate);
        cache.set(candidate, pending);
      }
      const pkg = await pending;
      if (pkg) {
        if (pkg.exports === undefined) break;
        const flags = new Set(active);
        flags.add(commonJS ? 'require' : 'import');
        const subpath = parts.length ? `./${rest}` : '.';
        const relative = exportedFile(pkg.exports, subpath, flags, id);
        const file = path.join(candidate, relative);
        if (!(await files.isFile(file))) throw new Error(`导出文件不存在：${file}`);
        return file;
      }
      if (parent === path.dirname(parent)) break;
    }
    return vfs.reslovePath(dir, id, commonJS ? {
      packageFilter: (pkg) => ({ ...pkg, main: pkg.main || 'index.js' }),
    } : undefined);
  };
}
