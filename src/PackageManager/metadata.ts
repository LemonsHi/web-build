import type { Subject } from 'rxjs';
import satisfies from 'semver/functions/satisfies';
import maxSatisfying from 'semver/ranges/max-satisfying';
import { Logger } from '../Logger';
import type { ILogItem } from '../types';
import { DEFAULT_REGISTRY } from './constants';
import type { PackageInfo } from './index';

interface PackageMetadata {
  'dist-tags'?: Record<string, string>;
  versions: Record<
    string,
    {
      dist?: { tarball?: string; integrity?: string };
      dependencies?: Record<string, string>;
    }
  >;
}

// npm 的精简元数据保留 dist-tags、依赖和完整性字段，省去 README 等展示信息。
const ACCEPT = 'application/vnd.npm.install-v1+json, application/json;q=0.8, */*;q=0.1';

/**
 * 解析依赖版本为具体版本号
 * @param packageName 包名
 * @param versionRange 版本范围（如：^1.0.0, ~2.1.3, >=1.2.0 <2.0.0）
 * @returns 符合范围的最新版本号
 */
export async function resolveDependencyVersion(
  packageName: string,
  versionRange: string,
  options?: Record<string, string>,
  additionalRanges: string[] = []
) {
  const registry = options?.registry || DEFAULT_REGISTRY;
  const url = `${registry}/${encodeURIComponent(packageName)}`;
  let response = await fetch(url, { headers: { Accept: ACCEPT } });
  // 部分私有源不支持内容协商。仅在明确拒绝该格式时重试默认请求。
  if (response.status === 406) response = await fetch(url);
  if (!response.ok) {
    throw new Error(`无法获取包信息：${response.status} ${response.statusText}`);
  }

  const metadata: PackageMetadata = await response.json();
  const [first, ...others] = [versionRange, ...additionalRanges].map(
    (range) => metadata['dist-tags']?.[range] || range
  );
  const versions = Object.keys(metadata.versions);
  const candidates = others.length
    ? versions.filter((version) =>
        others.every((range) => satisfies(version, range))
      )
    : versions;
  // 无公共版本时由调度器为不兼容的分支分别安装嵌套版本。
  const resolvedVersion =
    maxSatisfying(candidates, first) ||
    (others.length ? maxSatisfying(versions, first) : null);
  if (!resolvedVersion || !metadata.versions[resolvedVersion]) {
    throw new Error(`未找到符合版本范围 "${versionRange}" 的版本`);
  }

  const { dist, dependencies = {} } = metadata.versions[resolvedVersion];
  if (!dist?.tarball) {
    throw new Error(`${packageName}@${resolvedVersion} 缺少 tarball 地址`);
  }
  if (dist.integrity !== undefined &&
      (typeof dist.integrity !== 'string' || !dist.integrity.trim())) {
    throw new Error(`${packageName}@${resolvedVersion} integrity 无效`);
  }
  return { resolvedVersion, dependencies, tarballUrl: dist.tarball, integrity: dist.integrity };
}

/** 分析只需要注册表，无需打开 IndexedDB 或加载安装器。 */
export async function analyzeDependencies(
  pkgInfo: [string, string],
  options?: Record<string, string>,
  logStream?: Subject<ILogItem>,
  additionalRanges?: string[]
): Promise<{
  currentNpmInfo: PackageInfo;
  dependencies: [string, string][];
}> {
  const [pkgName, pkgVersion = 'latest'] = pkgInfo;
  const key = `${pkgName}@${pkgVersion}`;
  try {
    logStream && Logger.log(logStream, `开始分析: ${key}`);
    const { resolvedVersion, dependencies, tarballUrl, integrity } =
      await resolveDependencyVersion(pkgName, pkgVersion, options, additionalRanges);
    logStream && Logger.log(logStream, `分析结束: ${key}`);
    return {
      currentNpmInfo: integrity
        ? [pkgName, resolvedVersion, tarballUrl, integrity]
        : [pkgName, resolvedVersion, tarballUrl],
      dependencies: Object.entries(dependencies),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const message = `依赖分析失败：${key}，${reason}`;
    logStream && Logger.log(logStream, message, 'error');
    throw new Error(message);
  }
}
