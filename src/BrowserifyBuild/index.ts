import type * as esbuild from 'esbuild-wasm';
import path from 'path-browserify';
import type { Subject } from 'rxjs';

import type { VirtualFileSystem } from '../VirtualFileSystem';
import { ROOT_DIR } from '../constants';
import type { ILogItem } from '../types';
import { DEFAULT_ESBUILD_WASM_URL } from './constants';
import { esbuildConfig } from './configs';
import type { LessCompiler } from './plugins/lessLoader';

export enum BuildType {
  ESBUILD = 'esbuild',
}

export type BuildConfig = esbuild.BuildOptions & { rootDir?: string };

interface OutputStamp {
  hash: string;
  size: number;
  mtime: number;
}

// 仅跟踪本进程在该 VFS、该项目中写入的文件，不从项目文件读取待删除路径。
type ProjectOutputs = Map<string, Map<string, OutputStamp>>;
const generated = new WeakMap<VirtualFileSystem, ProjectOutputs>();

// 同一线程的 esbuild 只能初始化一次。最后一个使用者释放时再停止服务。
let service: { url: string; ready: Promise<void>; users: number } | undefined;

export class BrowserifyBuild {
  private queue = Promise.resolve();
  private compiler?: typeof esbuild;
  private logStream?: Subject<ILogItem>;
  private current?: {
    key: string;
    less?: LessCompiler;
    context: esbuild.BuildContext;
  };

  constructor(
    private buildType: BuildType,
    private vfs: VirtualFileSystem,
    private wasmURL: string = DEFAULT_ESBUILD_WASM_URL
  ) {}

  private async initialize() {
    if (this.compiler) return this.compiler;
    const esbuild = await import(/* webpackChunkName: "esbuild" */ 'esbuild-wasm');
    if (!service) {
      const ready = esbuild.initialize({ wasmURL: this.wasmURL, worker: true });
      service = { url: this.wasmURL, ready, users: 0 };
    }
    if (service.url !== this.wasmURL) {
      throw new Error('切换 wasmURL 前请先释放同一线程中的其他构建器');
    }
    const instance = service;
    instance.users++;
    try {
      await instance.ready;
      this.compiler = esbuild;
      return esbuild;
    } catch (error) {
      if (instance === service) service = undefined;
      throw error;
    }
  }

  // esbuild 会合并重叠的 rebuild 调用。串行化以便每次调用使用自己的配置和日志流。
  private enqueue<T>(task: () => Promise<T>) {
    const pending = this.queue.then(task);
    this.queue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  private async releaseContext() {
    const current = this.current;
    this.current = undefined;
    await current?.context.dispose();
  }

  dispose() {
    return this.enqueue(async () => {
      try {
        await this.releaseContext();
      } finally {
        if (this.compiler) {
          const esbuild = this.compiler;
          this.compiler = undefined;
          if (service && --service.users === 0) {
            service = undefined;
            await esbuild.stop();
          }
        }
      }
    });
  }

  private async unchanged(file: string, stamp: OutputStamp) {
    try {
      const stats = await this.vfs.stats(file);
      return stats?.isFile() && stats.size === stamp.size &&
        stats.mtime.getTime() === stamp.mtime;
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
      return false;
    }
  }

  private async publish(root: string, files: esbuild.OutputFile[]) {
    if (!files.length) throw new Error('构建未生成任何产物');
    let projects = generated.get(this.vfs);
    if (!projects) {
      projects = new Map();
      generated.set(this.vfs, projects);
    }
    const previous = projects.get(root);
    const next = new Map<string, OutputStamp>();
    const writer = this.vfs.createWriteBatch();
    for (const { path: file, contents, hash } of files) {
      const old = previous?.get(file);
      if (old && old.hash === hash && await this.unchanged(file, old)) {
        next.set(file, old);
        continue;
      }
      await writer.writeFile(file, contents);
      const stats = await this.vfs.stats(file);
      if (!stats) throw new Error(`无法读取构建产物：${file}`);
      next.set(file, { hash, size: stats.size, mtime: stats.mtime.getTime() });
    }

    // 所有产物写入成功后才清理失效输出，保留其他文件和用户修改过的产物。
    if (previous) {
      for (const [file, stamp] of previous) {
        if (!next.has(file) && await this.unchanged(file, stamp)) {
          await this.vfs.deleteFile(file);
        }
      }
    }
    projects.set(root, next);
  }

  runBuild(config: BuildConfig = {}, logStream?: Subject<ILogItem>, less?: LessCompiler) {
    return this.enqueue(async () => {
      if (this.buildType !== BuildType.ESBUILD) {
        throw new Error(`未知的构建工具类型：${this.buildType}`);
      }
      const esbuild = await this.initialize();
      this.logStream = logStream;
      try {
        const { rootDir = ROOT_DIR, ...options } = config;
        const root = path.resolve('/', rootDir);
        // 正则配置需要保留匹配规则。自定义插件可能包含闭包，不能比较其 JSON。
        const key = options.plugins?.length ? '' : JSON.stringify(config, (_, value) =>
          value instanceof RegExp ? value.toString() : value
        );
        if (!key || this.current?.key !== key || this.current.less !== less) {
          await this.releaseContext();
          const context = await esbuild.context(esbuildConfig({
            rootDir: root,
            vfs: this.vfs,
            esbuildConfig: options,
            logStream: () => this.logStream,
            less,
          }));
          this.current = { key, less, context };
        }
        const result = await this.current.context.rebuild();
        await this.publish(root, result.outputFiles || []);
        return result;
      } catch (error) {
        await this.releaseContext();
        throw error;
      } finally {
        this.logStream = undefined;
      }
    });
  }
}
