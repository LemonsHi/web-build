import type * as esbuild from 'esbuild-wasm';
import path from 'path-browserify';
import type { Subject } from 'rxjs';

import type { VirtualFileSystem } from '../VirtualFileSystem';
import { ROOT_DIR } from '../constants';
import type { ILogItem } from '../types';
import { DEFAULT_ESBUILD_WASM_URL } from './constants';
import { Logger } from '../Logger';
import { publishOutputs } from './publish';
import { logBuildSuccess } from './plugins/streamingLogsLoader';
import { esbuildConfig } from './configs';
import type { LessCompiler } from './plugins/lessLoader';

export enum BuildType {
  ESBUILD = 'esbuild',
}

export type BuildConfig = esbuild.BuildOptions & { rootDir?: string };

// 同一线程的 esbuild 只能初始化一次。最后一个使用者释放时再停止服务。
let service: { url: string; ready: Promise<void>; users: number } | undefined;

export class BrowserifyBuild {
  private queue = Promise.resolve();
  private compiler?: typeof esbuild;
  private readonly files = new Set<string>();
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
            fileList: this.files,
            less,
          }));
          this.current = { key, less, context };
        }
        const started = Date.now();
        const result = await this.current.context.rebuild();
        const outputs = result.outputFiles || [];
        try {
          await publishOutputs(this.vfs, root, outputs);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (logStream) Logger.log(logStream, `产物写入失败：${reason}`, 'error');
          throw Object.assign(new Error(reason), { name: 'BuildPublishError' });
        }
        if (logStream) logBuildSuccess(logStream, this.files, outputs, Date.now() - started);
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
