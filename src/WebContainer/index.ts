import { Buffer } from 'buffer';
import type { BuildOptions } from 'esbuild-wasm';
import path from 'path-browserify';

import { BrowserifyBuild, BuildType } from '../BrowserifyBuild';
import { MAX_WORKER_NUM, ROOT_DIR } from '../constants';
import { PackageManager } from '../PackageManager';
import { SpawnManager } from '../SpawnManager';
import { WorkerPool } from '../SpawnManager/utils';
import { VirtualFileSystem } from '../VirtualFileSystem';
import type { ILogItem } from '../types';

export interface IFile {
  [filePath: string]: {
    fileType: 'document' | 'directory';
    content?: string | Uint8Array;
    children?: IFile;
  };
}

export interface WebContainerConfig {
  /** 单个安装阶段的并发上限。默认不超过 5。 */
  maxWorkers?: number;
  rootDir?: string;
  clearRootDir?: boolean;
  clearDistDir?: boolean;
  clearCache?: boolean;
  externalPath?: string[];
  /** 与包内 esbuild-wasm 版本匹配的资源地址，相对地址以当前页面为基准。 */
  wasmURL?: string;
}

export interface BuildOutput {
  success: boolean;
  outputs: string[];
}

/** 构建结果写入虚拟文件系统。插件函数无法通过 Worker 消息传输。 */
export type ContainerBuildOptions = Omit<BuildOptions, 'plugins' | 'write'> & {
  write?: false;
};

type LogHandler = (log: ILogItem) => void;

export class WebContainer {
  private static vfs: VirtualFileSystem;
  private readonly packageManager: PackageManager;
  private readonly browserifyBuild: BrowserifyBuild;
  private readonly pool: WorkerPool;
  private readonly maxWorkers: number;
  private queue = Promise.resolve();
  private closing?: Promise<void>;

  constructor(
    public readonly fs: VirtualFileSystem,
    public readonly rootDir: string,
    maxWorkers?: number,
    wasmURL?: string
  ) {
    this.rootDir = path.resolve('/', rootDir);
    const cores = globalThis.navigator?.hardwareConcurrency || MAX_WORKER_NUM;
    this.maxWorkers = Number.isFinite(maxWorkers) && maxWorkers! >= 1
      ? Math.floor(maxWorkers!)
      : Math.min(cores, MAX_WORKER_NUM);
    const url = wasmURL && typeof document !== 'undefined'
      ? new URL(wasmURL, document.baseURI).href
      : wasmURL;
    this.pool = new WorkerPool(url);
    this.packageManager = new PackageManager(fs);
    this.browserifyBuild = new BrowserifyBuild(BuildType.ESBUILD, fs, url);
    if (typeof window !== 'undefined') window.Buffer ??= Buffer;
  }

  static async boot(config: WebContainerConfig = {}) {
    try {
      const fs = await VirtualFileSystem.init();
      const root = path.resolve('/', config.rootDir || ROOT_DIR);
      if (config.clearRootDir && await fs.exists(root)) {
        await fs.empty(root, config.externalPath);
      }
      await fs.mkdir(root, { recursive: true });
      const dist = path.join(root, 'dist');
      if (config.clearDistDir && await fs.exists(dist)) await fs.empty(dist);
      if (config.clearCache) {
        for (const name of ['.depCache', '.installCache']) {
          const file = path.join(root, name);
          if (await fs.exists(file)) await fs.deleteFile(file);
        }
      }
      this.vfs = fs;
      return new WebContainer(fs, root, config.maxWorkers, config.wasmURL);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`初始化 Web 容器失败: ${reason}`);
    }
  }

  static async empty(dirPath: string, external?: string[]) {
    await this.vfs.empty(dirPath, external);
  }

  /** 保持同一容器内操作的提交顺序。失败会返回给本次调用者，下一次仍可重试。 */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('容器已关闭'));
    const result = this.queue.then(run);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  clearDir(dirPath: string, external?: string[]) {
    return this.enqueue(() => this.fs.empty(dirPath, external));
  }

  mount(files: IFile, directory = this.rootDir) {
    return this.enqueue(async () => {
      const batch = this.fs.createWriteBatch();
      const visit = async (tree: IFile, dir: string) => {
        for (const [name, item] of Object.entries(tree)) {
          const file = path.join(dir, name);
          if (item.fileType === 'directory') {
            await batch.mkdir(file);
            if (item.children) await visit(item.children, file);
          } else {
            const content = item.content ?? '';
            if (typeof content === 'string' && await this.fs.isFile(file) &&
                await this.fs.readFile(file) === content) continue;
            await batch.writeFile(file, content);
          }
        }
      };
      await visit(files, directory);
    });
  }

  spawn(
    command: 'npm',
    args: ['run', 'build'],
    subscribe?: LogHandler,
    config?: ContainerBuildOptions
  ): Promise<BuildOutput>;
  spawn(command: 'npm', args: ['install', ...string[]], subscribe?: LogHandler): Promise<void>;
  spawn(
    command: string,
    args?: string[],
    subscribe?: LogHandler,
    config?: ContainerBuildOptions
  ): Promise<BuildOutput | void>;
  spawn(
    command: string,
    args: string[] = [],
    subscribe?: LogHandler,
    config?: ContainerBuildOptions
  ) {
    const task = new SpawnManager(
      command, [...args], this.fs, this.rootDir, this.maxWorkers, this.pool
    );
    return this.enqueue(async () => {
      if (command !== 'npm') throw new Error(`不支持的命令: ${command}`);
      return task.startManage(config, subscribe);
    });
  }

  /** 等待已提交的操作结束，释放编译上下文和所有 Worker。重复调用安全。 */
  dispose(): Promise<void> {
    return this.closing ??= this.queue.then(async () => {
      try {
        await this.pool.dispose();
      } finally {
        await this.browserifyBuild.dispose();
        this.packageManager.clearInstallCache();
      }
    });
  }

  getPackageManager() {
    return this.packageManager;
  }

  getBrowserifyBuild() {
    return this.browserifyBuild;
  }
}
