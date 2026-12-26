import semver from 'semver';
import { validPackageFiles, type PackageFiles } from '../PackageManager';
import { PACKAGE_NAME, skipPackages } from '../PackageManager/constants';
import type { Dependency, Package, WorkerThread } from './utils';

// 只存包名组成的祖先链，不从缓存读取任意文件路径。
export interface Placement {
  parents: string[];
  pkg: Package;
  dependencies: Dependency[];
  /** 仅安装缓存包含文件清单。缺失或损坏时仍跟踪目录，但不复用其内容。 */
  files?: PackageFiles;
  /** 仅在切换源中途失败、旧包和新包共存时覆盖安装清单的默认来源。 */
  registry?: string;
}

interface Resolution {
  currentNpmInfo: Package;
  depList: Dependency[];
}

interface Task {
  name: string;
  depth: number;
  requests: { parents: string[]; range: string }[];
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && PACKAGE_NAME.test(name);
}

function validPackage(value: unknown): value is Package {
  return Array.isArray(value) && validName(value[0]) &&
    (value.length === 3 ||
      (value.length === 4 && typeof value[3] === 'string' && !!value[3].trim())) &&
    typeof value[1] === 'string' && !!semver.valid(value[1]) &&
    typeof value[2] === 'string' && value[2].length > 0;
}

function validDependency(value: unknown): value is Dependency {
  return Array.isArray(value) && value.length === 2 &&
    validName(value[0]) && typeof value[1] === 'string';
}

export function placementKey(names: string[]) {
  return names.join('/node_modules/');
}

export function packageKey({ parents, pkg }: Placement) {
  return placementKey([...parents, pkg[0]]);
}

/** 只兼容带 registry 的旧安装清单，旧解析清单缺少依赖关系，必须重新分析。 */
export function readPlacements(values: unknown, installed: boolean): Placement[] | undefined {
  if (!Array.isArray(values)) return;
  const keys = new Set<string>();
  const packages: Placement[] = [];
  for (const value of values) {
    let item = value;
    if (installed) {
      item = validPackage(value)
        ? { parents: [], pkg: value, dependencies: [] }
        : { parents: value?.parents, pkg: value?.pkg, dependencies: [], registry: value?.registry };
      if (validPackageFiles(value?.files) && value.fileCount === value.files.length) {
        item.files = value.files;
      }
    }
    if (
      !validPackage(item?.pkg) ||
      (!installed && item.files !== undefined) ||
      (item.registry !== undefined && (!installed || typeof item.registry !== 'string')) ||
      !Array.isArray(item.parents) || !item.parents.every(validName) ||
      !Array.isArray(item.dependencies) || !item.dependencies.every(validDependency) ||
      keys.has(packageKey(item))
    ) return;
    keys.add(packageKey(item));
    packages.push(item);
  }
  if (packages.some(({ parents }) => parents.length && !keys.has(placementKey(parents)))) {
    return;
  }
  return packages;
}

/** 与 Node 的查找顺序一致，先检查依赖方自身，再逐层向上。 */
function nearest(index: Map<string, Placement>, parents: string[], name: string) {
  for (let i = parents.length; i >= 0; i--) {
    const found = index.get(placementKey([...parents.slice(0, i), name]));
    if (found) return found;
  }
}

/** 缓存必须覆盖所有可达边，也不能包含已从清单移除的孤立包。 */
export function coversRequests(packages: Placement[], requests: Dependency[]) {
  const index = new Map(packages.map((item) => [packageKey(item), item]));
  const seen = new Set<Placement>();
  const queue = [{ parents: [] as string[], dependencies: requests }];
  for (const { parents, dependencies } of queue) {
    for (const [name, range] of dependencies) {
      const item = nearest(index, parents, name);
      if (!item || !semver.satisfies(item.pkg[1], range)) return false;
      if (seen.has(item)) continue;
      seen.add(item);
      queue.push({
        parents: [...item.parents, name],
        dependencies: item.dependencies,
      });
    }
  }
  return seen.size === packages.length;
}

export class DependencyPlan {
  readonly tasks: Task[] = [];
  cacheable = true;
  private readonly direct: Set<string>;
  private readonly groups = new Map<string, Task>();
  private readonly locations = new Map<string, Placement>();
  private readonly resolved = new Map<string, Map<string, Resolution>>();

  constructor(requests: Dependency[]) {
    this.direct = new Set(requests.map(([name]) => name));
    for (const request of requests) this.enqueue([], request, 0);
  }

  get packages() {
    return Array.from(this.locations.values());
  }

  private enqueue(parents: string[], request: Dependency, depth: number) {
    const [name, range] = request;
    if (!validDependency(request)) throw new Error(`无效依赖: ${name}@${range}`);
    if (!semver.validRange(range)) this.cacheable = false;
    const existing = nearest(this.locations, parents, name);
    if (existing && semver.satisfies(existing.pkg[1], range)) return;

    // 同层的请求一起求解，Worker 返回顺序不影响哪个版本提升到根目录。
    const key = `${depth}:${name}`;
    let task = this.groups.get(key);
    if (!task) {
      task = { name, depth, requests: [] };
      this.groups.set(key, task);
      this.tasks.push(task);
    }
    task.requests.push({ parents, range });
  }

  async resolve(worker: WorkerThread, task: Task, registry: string) {
    const { name } = task;
    const remaining = new Set(task.requests.map(({ range }) => range));
    const known = this.resolved.get(name) ?? new Map<string, Resolution>();
    while (remaining.size) {
      const [first, ...others] = remaining;
      // 优先使用共享版本。无公共候选时 Worker 返回符合首个请求的版本，
      // 其余范围继续求解。dist-tag 必须独立确认其指向。
      const compatible: string[] = [];
      if (semver.validRange(first)) {
        for (const range of others) {
          if (semver.validRange(range) && semver.intersects(first, range) &&
            compatible.every((other) => semver.intersects(other, range))) {
            compatible.push(range);
          }
        }
      }
      const result = known.get(first) ||
        Array.from(known.values()).find(({ currentNpmInfo }) =>
          semver.satisfies(currentNpmInfo[1], first)
        ) ||
        await worker.dependenciesAnylysis([name, first], { registry }, compatible);
      if (
        !validPackage(result?.currentNpmInfo) || result.currentNpmInfo[0] !== name ||
        !Array.isArray(result.depList) || !result.depList.every(validDependency) ||
        (semver.validRange(first) && !semver.satisfies(result.currentNpmInfo[1], first))
      ) throw new Error(`依赖分析失败: ${name}@${first}`);

      for (const range of remaining) {
        if (range === first || semver.satisfies(result.currentNpmInfo[1], range)) {
          known.set(range, result);
          remaining.delete(range);
        }
      }
    }
    return known;
  }

  place(task: Task, versions: Map<string, Resolution>) {
    const { name, depth } = task;
    this.resolved.set(name, versions);
    for (const request of task.requests) {
      const { currentNpmInfo: pkg, depList } = versions.get(request.range)!;
      const visible = nearest(this.locations, request.parents, name);
      if (visible && (visible.pkg[1] === pkg[1] ||
        semver.satisfies(visible.pkg[1], request.range))) continue;

      // 首次遇到的版本提升至根目录。已有版本不兼容时放在请求方目录内。
      const parents = visible ? request.parents : [];
      if (parents.some((parent, i) =>
        parent === name &&
        this.locations.get(placementKey(parents.slice(0, i + 1)))?.pkg[1] === pkg[1]
      )) {
        throw new Error(`无法用有限目录解析循环依赖: ${name}@${pkg[1]}`);
      }
      const dependencies = depList.filter(([child]) =>
        this.direct.has(child) || !skipPackages.some((pkg) => child.includes(pkg))
      );
      const item = { parents, pkg, dependencies };
      this.locations.set(packageKey(item), item);
      const owner = [...parents, name];
      for (const dep of dependencies) this.enqueue(owner, dep, depth + 1);
    }
  }
}
