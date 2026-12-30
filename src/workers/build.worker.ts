import { expose } from 'threads/worker';

import { Logger } from '../Logger';
import { VirtualFileSystem } from '../VirtualFileSystem';
import { BrowserifyBuild, BuildConfig, BuildType } from '../BrowserifyBuild';
import type { LessCompiler } from '../BrowserifyBuild/plugins/lessLoader';

let builder: BrowserifyBuild | undefined;
let logger: Logger | undefined;

// 仅在第一次遇到 .less 时加载编译器，关闭浏览器入口的自动页面扫描。
const less: LessCompiler = {
  async render(source, options) {
    global.window = global.window || {
      less: { onReady: false },
      location: {},
      document: { getElementsByTagName: () => [] },
    };
    global.document = global.document || global.window.document;
    const { default: compiler } = await import(/* webpackChunkName: "less" */ 'less');
    return compiler.render(source, options);
  },
};

async function stop() {
  try {
    await builder?.dispose();
  } finally {
    logger?.stop();
    logger = undefined;
    builder = undefined;
  }
}

expose({
  async init(wasmURL?: string) {
    if (builder) await stop();
    const vfs = await VirtualFileSystem.init();
    logger = new Logger();
    builder = new BrowserifyBuild(BuildType.ESBUILD, vfs, wasmURL);
    return { success: true };
  },

  async build(config?: BuildConfig) {
    if (!builder || !logger) throw new Error('构建 Worker 未初始化');
    try {
      const result = await builder.runBuild(config, logger.logStream, less);
      return { success: true, outputs: result.outputFiles!.map(({ path }) => path) };
    } catch (error) {
      // threads 传递错误的 name 和 message。源码诊断无需重启 WASM 服务。
      if (error instanceof Error && 'errors' in error &&
          Array.isArray(error.errors) && error.errors.length) {
        error.name = 'BuildDiagnosticsError';
      }
      throw error;
    }
  },

  subscribeLogStream: () => logger?.subscribeLogStream(),
  stop,
});
