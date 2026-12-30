import semver from 'semver';
import { Subject } from 'rxjs';
import path from 'path-browserify';

import { VirtualFileSystem } from '../VirtualFileSystem';
import { Logger } from '../Logger';
import { ROOT_DIR } from '../constants';
import { ILogItem } from '../types';
import { DEFAULT_REGISTRY, PACKAGE_NAME } from './constants';
import { analyzeDependencies, resolveDependencyVersion } from './metadata';

export type PackageInfo = [name: string, version: string, tarball: string, integrity?: string];
export type PackageFiles = Array<[path: string, size: number]>;

/** 安装清单来自持久缓存，不接受重复文件或包目录之外的路径。 */
export function validPackageFiles(value: unknown): value is PackageFiles {
  if (!Array.isArray(value)) return false;
  const paths = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [file, size] = entry;
    if (
      typeof file !== 'string' || paths.has(file) || file.includes('\\') ||
      file.includes('\0') || file.split('/').some((part) => !part || part === '.' || part === '..') ||
      !Number.isSafeInteger(size) || size < 0
    ) return false;
    paths.add(file);
  }
  return paths.has('package.json');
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

interface InstalledCheck {
  rootDir: string;
  pkg: [string, string, ...unknown[]];
  files?: PackageFiles;
}

const MANIFEST_READ_LIMIT = 8;
const FILE_STAT_LIMIT = 32;

/** 同层所有包共享读取上限，返回与输入顺序一致的检查结果。 */
export async function checkInstalledPackages(vfs: VirtualFileSystem, checks: InstalledCheck[]) {
  const targets = checks.map(({ rootDir, pkg }) => path.join(rootDir || '/', 'node_modules', pkg[0]));
  const valid = checks.map(() => true);
  const batch: Promise<void>[] = [];
  async function flush() {
    const results = await Promise.allSettled(batch);
    batch.length = 0;
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  async function check(index: number, file: string, size?: number) {
    try {
      const target = path.join(targets[index], file);
      if (file === 'package.json') {
        // 直接核对原始字节数，无须为已读取的清单再执行一次 stat。
        const data = await vfs.readFile(target, null);
        const [name, version] = checks[index].pkg;
        valid[index] = (size === undefined || data.byteLength === size) &&
          matchesPackage(JSON.parse(data.toString('utf8')), name, version);
      } else {
        const stat = await vfs.stats(target);
        if (!stat?.isFile() || stat.size !== size) valid[index] = false;
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (error instanceof SyntaxError || code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
        valid[index] = false;
        return;
      }
      throw error;
    }
  }

  // 先验证包身份。清单需读取完整文件，限制同时驻留的文件数。
  for (const [index, { files }] of checks.entries()) {
    const size = files?.find(([file]) => file === 'package.json')?.[1];
    batch.push(check(index, 'package.json', size));
    if (batch.length === MANIFEST_READ_LIMIT) await flush();
  }
  if (batch.length) await flush();
  // 按文件分批，不为每个包单独分配并发槽。
  for (const [index, { files }] of checks.entries()) {
    for (const [file, size] of files || []) {
      if (!valid[index]) break;
      if (file === 'package.json') continue;
      batch.push(check(index, file, size));
      if (batch.length === FILE_STAT_LIMIT) await flush();
    }
  }
  if (batch.length) await flush();
  return valid;
}

/** 容器可能在安装后清理或替换过 node_modules，不能仅依赖缓存记录。 */
export async function installedVersionMatches(
  vfs: VirtualFileSystem,
  rootDir: string,
  pkg: InstalledCheck['pkg'],
  files?: PackageFiles
) {
  const [valid] = await checkInstalledPackages(vfs, [{ rootDir, pkg, files }]);
  return valid;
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
  private installs = new Map<string, { source: string; result: Promise<PackageFiles> }>();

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
    version: string,
    integrity?: string
  ): Promise<PackageFiles> {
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
      const files = await extractPackage(response, this.vfs, staged, integrity);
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
      return files;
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

  /** 安装指定的依赖包。 */
  public async installPackage(
    rootDir: string = ROOT_DIR,
    packageInfo: PackageInfo,
    options?: Record<string, string>,
    logStream?: Subject<ILogItem>
  ): Promise<void> {
    await this.installPackageWithFiles(rootDir, packageInfo, options, logStream);
  }

  /** 返回实际解压的文件清单，供安装 Worker 保存到对应目录的缓存。 */
  async installPackageWithFiles(
    rootDir: string,
    packageInfo: PackageInfo,
    options?: Record<string, string>,
    logStream?: Subject<ILogItem>
  ): Promise<PackageFiles> {
    const [pkgName, pkgVersion = 'latest', url, expectedIntegrity] = packageInfo;
    const key = `${pkgName}@${pkgVersion}`;
    try {
      if (!PACKAGE_NAME.test(pkgName)) throw new Error('无效的包名');
      const resolved = url
        ? { resolvedVersion: pkgVersion, tarballUrl: url, integrity: expectedIntegrity }
        : await resolveDependencyVersion(pkgName, pkgVersion, options);
      const { resolvedVersion, tarballUrl } = resolved;
      const integrity = expectedIntegrity ?? resolved.integrity;
      const target = path.join(rootDir || '/', 'node_modules', pkgName);
      const source = JSON.stringify([
        options?.registry || DEFAULT_REGISTRY,
        resolvedVersion,
        tarballUrl,
        integrity,
      ]);
      const current = this.installs.get(target);
      if (current?.source === source) {
        const files = await current.result;
        if (await installedVersionMatches(this.vfs, rootDir, [pkgName, resolvedVersion], files)) {
          logStream && Logger.log(logStream, `hit cache ${key}`);
          return files;
        }
      }

      // 同一目录的不同版本串行写入，避免相互覆盖。
      const install = () =>
        this.downloadAndExtractTarball(target, tarballUrl, pkgName, resolvedVersion, integrity);
      const result = current ? current.result.then(install, install) : install();
      this.installs.set(target, { source, result });
      try {
        const files = await result;
        logStream && Logger.log(logStream, `install npm done ${key}`);
        return files;
      } catch (error) {
        if (this.installs.get(target)?.result === result) {
          this.installs.delete(target);
        }
        throw error;
      }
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
    currentNpmInfo: PackageInfo;
    dependencies: [string, string][];
  }> {
    return analyzeDependencies(pkgInfo, options, logStream, additionalRanges);
  }
}
