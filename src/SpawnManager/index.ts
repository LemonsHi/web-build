import type { BuildOptions } from 'esbuild-wasm';
import BuildWorker from 'worker-loader!../workers/build.worker.ts';
import InstallWorker from 'worker-loader!../workers/install.worker.ts';
import NpmWorker from 'worker-loader!../workers/npm.worker.ts';

import { MAX_WORKER_NUM } from '../constants';
import { checkInstalledPackages, installedVersionMatches, validPackageFiles } from '../PackageManager';
import { DEFAULT_REGISTRY } from '../PackageManager/constants';
import { VirtualFileSystem } from '../VirtualFileSystem';
import { Dependency, LogHandler, runTasks, WorkerPool } from './utils';
import {
  coversRequests,
  DependencyPlan,
  packageKey,
  Placement,
  placementKey,
  readPlacements,
} from './dependencies';

interface PackageCache {
  registry: string;
  packages: Placement[];
  requests?: string;
}

// v1 解析结果没有保存 dist.integrity，首次升级必须重新获取注册表元数据。
const DEP_CACHE_VERSION = 2;

export class SpawnManager {
  private readonly depCache: string;
  private readonly installCacheFilePath: string;
  private readonly maxWorkers: number;

  constructor(
    private command: string,
    private args: string[] = [],
    private vfs: VirtualFileSystem,
    private rootDir: string,
    maxWorkers: number,
    private pool?: WorkerPool
  ) {
    this.depCache = `${rootDir}/.depCache`;
    this.installCacheFilePath = `${rootDir}/.installCache`;
    this.maxWorkers = Math.max(1, Math.floor(maxWorkers || MAX_WORKER_NUM));
  }

  async startManage(config?: BuildOptions, subscribe?: LogHandler) {
    const installing = this.args[0] === 'install';
    try {
      if (installing) return await this.startWorkers(subscribe);
      if (this.args.join(' ') === 'run build') {
        if (config?.plugins?.length) {
          throw new Error('Worker 不支持传递插件函数，请使用 getBrowserifyBuild().runBuild()');
        }
        return await this.startBuild({ ...config, rootDir: this.rootDir }, subscribe);
      }
      throw new Error(`不支持的命令: ${this.command} ${this.args.join(' ')}`);
    } catch (error) {
      // 源码错误和已回滚的发布错误需保留上一次产物记录。其他故障释放对应线程。
      if (!(error instanceof Error &&
        (error.name === 'BuildDiagnosticsError' || error.name === 'BuildPublishError'))) {
        const groups = installing ? [NpmWorker, InstallWorker] : [BuildWorker];
        await this.pool?.dispose(groups).catch((reason) => console.warn('Worker 清理失败', reason));
      }
      throw error;
    }
  }

  async startBuild(config?: Record<string, unknown>, subscribe?: LogHandler) {
    const active = this.pool ?? new WorkerPool();
    try {
      return await active.use(BuildWorker, 0, subscribe, async (worker) => {
        const result = await worker.build(config);
        if (!result?.success || !Array.isArray(result.outputs) || !result.outputs.length) {
          throw new Error('构建失败，Worker 未返回产物清单');
        }
        return result;
      });
    } finally {
      if (!this.pool) await active.dispose();
    }
  }

  private async readCache(path: string): Promise<PackageCache | undefined> {
    if (!(await this.vfs.exists(path))) return;
    const text = await this.vfs.readFile(path);
    try {
      const cache = JSON.parse(String(text));
      if (typeof cache?.registry !== 'string') return;
      if (path === this.depCache && cache.version !== DEP_CACHE_VERSION) return;
      const packages = readPlacements(cache.packages, path === this.installCacheFilePath);
      if (packages) return { registry: cache.registry, requests: cache.requests, packages };
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  async startWorkers(subscribe?: LogHandler) {
    const manifest = await this.vfs.readFile(`${this.rootDir}/package.json`);
    const { dependencies = {} } = JSON.parse(String(manifest));
    const requests: Dependency[] = Object.keys(dependencies)
      .sort()
      .map((name) => [name, dependencies[name]]);
    const registry =
      this.args
        .find((arg) => arg.startsWith('--registry='))
        ?.slice('--registry='.length)
        .replace(/\/+$/, '') || DEFAULT_REGISTRY;
    const key = JSON.stringify(requests);
    const cached = await this.readCache(this.depCache);

    // 请求清单变化时重新遍历当前可达的依赖图，不能直接合并历史记录。
    if (
      cached?.registry === registry &&
      cached.requests === key &&
      coversRequests(cached.packages, requests)
    ) {
      return this.installDependencies(cached.packages, registry, subscribe);
    }

    const plan = new DependencyPlan(requests);
    await runTasks(
      NpmWorker,
      plan.tasks,
      this.maxWorkers,
      subscribe,
      (worker, task) => plan.resolve(worker, task, registry),
      (task, result) => plan.place(task, result),
      this.pool
    );
    const { packages, cacheable } = plan;
    await this.installDependencies(packages, registry, subscribe);
    await this.vfs.writeFile(
      this.depCache,
      JSON.stringify({
        version: DEP_CACHE_VERSION, registry, packages, requests: cacheable ? key : undefined,
      })
    );
  }

  private parentDirectory(parents: string[]) {
    return parents.length
      ? `${this.rootDir}/node_modules/${placementKey(parents)}`
      : this.rootDir;
  }

  private async installDependencies(
    packages: Placement[],
    registry: string,
    subscribe?: LogHandler
  ) {
    const cache = await this.readCache(this.installCacheFilePath);
    const previous = new Map(cache?.packages.map((item) => [packageKey(item), item]));
    const retained = new Map<string, Placement>();
    const damaged = new Set<string>();
    const pending: Placement[][] = [];

    // 父目录被整体替换时，其中的嵌套包也必须重装，即使子包版本没有变化。
    const levels: Placement[][] = [];
    for (const item of packages) (levels[item.parents.length] ??= []).push(item);
    for (const level of levels) {
      const checks = [];
      for (const item of level) {
        const { parents, pkg } = item;
        const key = packageKey(item);
        const old = previous.get(key);
        previous.delete(key);
        if (
          (old?.registry ?? cache?.registry) === registry &&
          old?.pkg[1] === pkg[1] && old.pkg[2] === pkg[2] && old.pkg[3] === pkg[3] &&
          (!parents.length || retained.has(placementKey(parents)))
        ) {
          if (old.files) {
            checks.push({ key, item, rootDir: this.parentDirectory(parents), pkg, files: old.files });
          } else {
            damaged.add(key);
          }
        }
      }
      const valid = await checkInstalledPackages(this.vfs, checks);
      checks.forEach(({ key, item, files }, index) => {
        if (valid[index]) retained.set(key, { ...item, files });
        else damaged.add(key);
      });
      const missing = level.filter((item) => !retained.has(packageKey(item)));
      if (missing.length) pending.push(missing);
    }

    if (cache?.registry === registry && !pending.length && !previous.size) return;
    const save = (items: Placement[]) => this.vfs.writeFile(
      this.installCacheFilePath,
      JSON.stringify({
        registry,
        packages: items.map(({ parents, pkg, registry, files }) => ({
          parents, pkg, registry, files, fileCount: files?.length,
        })),
      })
    );
    const installed = Array.from(retained.values());
    if (cache && pending.length) await save(installed);
    try {
      // 每层内部并行，下一层等所有父包完成后才能写入。
      for (const level of pending) {
        await runTasks(
          InstallWorker,
          level,
          this.maxWorkers,
          subscribe,
          async (worker, item) => {
            const root = this.parentDirectory(item.parents);
            const result = await worker.installDependencies(root, item.pkg, { registry });
            if (!result?.success || !validPackageFiles(result.files) ||
              !(await installedVersionMatches(this.vfs, root, item.pkg))) {
              throw new Error(`安装失败: ${item.pkg[0]}@${item.pkg[1]} 未完整安装`);
            }
            installed.push({ ...item, files: result.files });
          },
          undefined,
          this.pool
        );
      }
      // 仅删除上次管理的目录。若父目录已移除或已替换，不重复操作其子目录。
      for (const [key, { parents }] of previous) {
        if (!parents.length || retained.has(placementKey(parents))) {
          await this.vfs.removeDirectory(`${this.rootDir}/node_modules/${key}`);
        }
      }
    } catch (error) {
      // 失败后仍需追踪待清理目录及完好的旧包，不能把它们归到新源名下。
      if (cache) {
        const completed = new Set(installed.map(packageKey));
        const unchanged = new Set(retained.keys());
        for (const old of cache.packages) {
          if (old.parents.length && !unchanged.has(placementKey(old.parents))) continue;
          const key = packageKey(old);
          if (completed.has(key)) continue;
          // 修复失败也要保留目录归属，以便移除；不保留其有效清单，重试时必定重装。
          const invalid = damaged.has(key);
          if (!invalid && !previous.has(key) &&
            !(await installedVersionMatches(this.vfs, this.parentDirectory(old.parents), old.pkg))) continue;
          const source = old.registry ?? cache.registry;
          installed.push({
            ...old,
            files: invalid ? undefined : old.files,
            registry: source === registry ? undefined : source,
          });
          unchanged.add(key);
        }
      }
      if (installed.length > retained.size) await save(installed);
      throw error;
    }
    await save(installed);
  }
}
