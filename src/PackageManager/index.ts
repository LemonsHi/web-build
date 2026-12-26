import semver from 'semver';
import { Subject } from 'rxjs';
import path from 'path-browserify';

import { VirtualFileSystem } from '../VirtualFileSystem';
import { Logger } from '../Logger';
import { ROOT_DIR } from '../constants';
import { ILogItem } from '../types';
import { DEFAULT_REGISTRY, PACKAGE_NAME } from './constants';

interface PackageMetadata {
  'dist-tags'?: Record<string, string>;
  versions: Record<
    string,
    {
      dist?: { tarball?: string };
      dependencies?: Record<string, string>;
    }
  >;
}

function matchesPackage(
  pkg: { name?: string; version?: string },
  name: string,
  version: string
) {
  return (
    pkg?.name === name &&
    typeof pkg.version === 'string' &&
    semver.satisfies(pkg.version, version)
  );
}

/** 容器可能在安装后清理或替换过 node_modules，不能仅依赖缓存记录。 */
export async function installedVersionMatches(
  vfs: VirtualFileSystem,
  rootDir: string,
  [name, version]: [string, string, ...string[]]
) {
  try {
    const file = path.join(rootDir || '/', 'node_modules', name, 'package.json');
    return matchesPackage(JSON.parse(await vfs.readFile(file)), name, version);
  } catch (error) {
    if (error instanceof SyntaxError || (error as { code?: string }).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * PackageManager 类用于管理虚拟文件系统中的依赖包。
 * 它提供了安装依赖包、获取包元数据、下载并解压 tarball 文件等功能。
 *
 * @remarks
 * 该类的主要功能包括：
 * - 获取指定包的元数据。
 * - 下载并解压 tarball 文件。
 * - 安装指定的依赖包及其依赖项。
 */
export class PackageManager {
  // 相同目标只保留当前版本。并发请求共享同一次写入，失败后可重试。
  private installs = new Map<string, { source: string; result: Promise<void> }>();

  constructor(private vfs: VirtualFileSystem) {}

  /** 上层已按注册表和安装清单核对过缓存时，重新执行交给该 Worker 的任务。 */
  clearInstallCache(): void {
    this.installs.clear();
  }

  /** 在下载、解压和校验完成后才替换旧包。 */
  private async downloadAndExtractTarball(
    target: string,
    tarballUrl: string,
    name: string,
    version: string
  ): Promise<void> {
    const [response, { extractPackage }] = await Promise.all([
      fetch(tarballUrl),
      import(/* webpackChunkName: "archive" */ './archive'),
    ]);
    if (!response.ok) {
      throw new Error(
        `无法下载 tarball：${response.status} ${response.statusText}`
      );
    }

    // 暂存目录与目标包在同一个虚拟文件系统，保留旧包直到新包写完并通过校验。
    const work = await this.vfs.createTempDirectory(path.dirname(target));
    const staged = path.join(work, 'new');
    const backup = path.join(work, 'old');
    let hasBackup = false;
    try {
      await extractPackage(response, this.vfs, staged);
      const manifest = path.join(staged, 'package.json');
      if (
        !(await this.vfs.exists(manifest)) ||
        !matchesPackage(
          JSON.parse(await this.vfs.readFile(manifest)),
          name,
          semver.validRange(version) || '*'
        )
      ) {
        throw new Error(`压缩包与请求的 ${name}@${version} 不一致`);
      }

      const current = await this.vfs.stats(target).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (current) {
        if (!current.isDirectory()) {
          throw new Error(`安装目标不是目录: ${target}`);
        }
        await this.vfs.rename(target, backup);
        hasBackup = true;
      }
      try {
        await this.vfs.rename(staged, target);
      } catch (error) {
        if (hasBackup) {
          try {
            await this.vfs.rename(backup, target);
          } catch (restoreError) {
            throw new Error(`恢复失败，已保留旧包 ${backup}：${restoreError}`);
          }
          hasBackup = false;
        }
        throw error;
      }
      hasBackup = false;
    } finally {
      // 恢复失败时保留备份，禁止误删仅存的旧版本。
      if (!hasBackup) {
        // 清理失败不应覆盖安装错误，也不能让已经切换成功的版本被误判为失败。
        await this.vfs.removeDirectory(work).catch((error) => {
          console.warn(`无法清理安装暂存目录 ${work}`, error);
        });
      }
    }
  }

  /**
   * 解析依赖版本为具体版本号
   * @param packageName 包名
   * @param versionRange 版本范围（如：^1.0.0, ~2.1.3, >=1.2.0 <2.0.0）
   * @returns 符合范围的最新版本号
   */
  private async resolveDependencyVersion(
    packageName: string,
    versionRange: string,
    options?: Record<string, string>,
    additionalRanges: string[] = []
  ) {
    const registry = options?.registry || DEFAULT_REGISTRY;
    const response = await fetch(`${registry}/${encodeURIComponent(packageName)}`);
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
          others.every((range) => semver.satisfies(version, range))
        )
      : versions;
    // 无公共版本时由调度器为不兼容的分支分别安装嵌套版本。
    const resolvedVersion =
      semver.maxSatisfying(candidates, first) ||
      (others.length ? semver.maxSatisfying(versions, first) : null);
    if (!resolvedVersion || !metadata.versions[resolvedVersion]) {
      throw new Error(`未找到符合版本范围 "${versionRange}" 的版本`);
    }

    const { dist, dependencies = {} } = metadata.versions[resolvedVersion];
    if (!dist?.tarball) {
      throw new Error(`${packageName}@${resolvedVersion} 缺少 tarball 地址`);
    }
    return { resolvedVersion, dependencies, tarballUrl: dist.tarball };
  }

  /** 安装指定的依赖包。 */
  public async installPackage(
    rootDir: string = ROOT_DIR,
    packageInfo: [string, string, string],
    options?: Record<string, string>,
    logStream?: Subject<ILogItem>
  ): Promise<void> {
    const [pkgName, pkgVersion = 'latest', url] = packageInfo;
    const key = `${pkgName}@${pkgVersion}`;
    try {
      if (!PACKAGE_NAME.test(pkgName)) throw new Error('无效的包名');
      const { resolvedVersion, tarballUrl } = url
        ? { resolvedVersion: pkgVersion, tarballUrl: url }
        : await this.resolveDependencyVersion(pkgName, pkgVersion, options);
      const target = path.join(rootDir || '/', 'node_modules', pkgName);
      const source = JSON.stringify([
        options?.registry || DEFAULT_REGISTRY,
        resolvedVersion,
        tarballUrl,
      ]);
      const current = this.installs.get(target);
      if (current?.source === source) {
        await current.result;
        if (await installedVersionMatches(this.vfs, rootDir, [pkgName, resolvedVersion])) {
          logStream && Logger.log(logStream, `hit cache ${key}`);
          return;
        }
      }

      // 同一目录的不同版本串行写入，避免相互覆盖。
      const install = () =>
        this.downloadAndExtractTarball(target, tarballUrl, pkgName, resolvedVersion);
      const result = current ? current.result.then(install, install) : install();
      this.installs.set(target, { source, result });
      try {
        await result;
      } catch (error) {
        if (this.installs.get(target)?.result === result) {
          this.installs.delete(target);
        }
        throw error;
      }
      logStream && Logger.log(logStream, `install npm done ${key}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const message = `安装失败：${key}，${reason}`;
      logStream && Logger.log(logStream, message, 'error');
      throw new Error(message);
    }
  }

  /** 依赖分析 */
  async dependenciesAnylysis(
    pkgInfo: [string, string],
    options?: Record<string, string>,
    logStream?: Subject<ILogItem>,
    additionalRanges?: string[]
  ): Promise<{
    currentNpmInfo: [string, string, string];
    dependencies: [string, string][];
  }> {
    const [pkgName, pkgVersion = 'latest'] = pkgInfo;
    const key = `${pkgName}@${pkgVersion}`;
    try {
      logStream && Logger.log(logStream, `开始分析: ${key}`);
      const { resolvedVersion, dependencies, tarballUrl } =
        await this.resolveDependencyVersion(pkgName, pkgVersion, options, additionalRanges);
      logStream && Logger.log(logStream, `分析结束: ${key}`);
      return {
        currentNpmInfo: [pkgName, resolvedVersion, tarballUrl],
        dependencies: Object.entries(dependencies),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const message = `依赖分析失败：${key}，${reason}`;
      logStream && Logger.log(logStream, message, 'error');
      throw new Error(message);
    }
  }
}
