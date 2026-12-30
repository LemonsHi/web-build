import { expose } from 'threads/worker';

import { VirtualFileSystem } from '../VirtualFileSystem';
import { PackageManager } from '../PackageManager';
import { Logger } from '../Logger';

class DependenciesAnylysisWorker {
  /**
   * 静态虚拟文件系统实例。
   */
  private vfs: VirtualFileSystem | null = null;

  /**
   * 包管理器实例。
   */
  private packageManager: PackageManager | null = null;

  /**
   * 日志记录器实例。
   */
  private logger: Logger | null = null;

  constructor() {}

  /**
   * 订阅日志流并将订阅添加到订阅列表中。
   *
   * @returns 返回日志流的可观察对象。
   */
  subscribeLogStream() {
    return this.logger?.subscribeLogStream();
  }

  /**
   * 初始化安装依赖项的工作器。
   *
   * @returns 一个包含成功状态的对象。
   *
   * 步骤：
   * 1. 初始化虚拟文件模块。
   * 2. 等待虚拟文件初始化完成。
   * 3. 初始化包管理器。
   * 4. 初始化日志记录器。
   */
  async initdependenciesAnylysisWorker() {
    /** step1: 初始化虚拟文件模块 */
    this.vfs = await VirtualFileSystem.init();

    /** step2: 初始化包管理器 */
    this.packageManager = new PackageManager(this.vfs);

    /** step3: 初始化日志记录器 */
    this.logger = new Logger();

    return { success: true };
  }

  async dependenciesAnylysis(
    dependencies: [string, string],
    options: Record<string, string>,
    additionalRanges: string[]
  ) {
    if (!this.packageManager) {
      throw new Error('依赖分析 Worker 尚未初始化');
    }
    const { currentNpmInfo, dependencies: depList } =
      await this.packageManager.dependenciesAnylysis(
        dependencies,
        options,
        this.logger?.logStream,
        additionalRanges
      );
    return { currentNpmInfo, depList };
  }

  /**
   * 停止当前操作。
   *
   * 该方法执行以下步骤：
   * 1. 完成 RxJS 流。
   * 2. 停止日志记录器。
   * 3. 将虚拟文件系统 (vfs) 设置为 null。
   * 4. 将包管理器 (packageManager) 设置为 null。
   *
   * 调用此方法后，RxJS 流和 Worker 将被关闭，并在控制台输出相关信息。
   */
  stop() {
    /** step1: 完成 RxJS 流 */
    this.logger?.stop();

    /** step2: 将虚拟文件系统 (vfs) 设置为 null */
    this.vfs = null;
    this.packageManager = null;

    console.log('[@ke/webContainer] RxJS 流和 Worker 已关闭');
  }
}

const dependenciesAnylysisWorker = new DependenciesAnylysisWorker();

/**
 * 暴露给主线程的方法
 */
const exposedMethods = {
  /** 初始化 WebContainer Worker */
  init: () => dependenciesAnylysisWorker.initdependenciesAnylysisWorker(),

  /** 日志监听 */
  subscribeLogStream: () => dependenciesAnylysisWorker.subscribeLogStream(),

  /** 停止 Worker */
  stop: () => dependenciesAnylysisWorker.stop(),

  /** 分析依赖 */
  dependenciesAnylysis: (
    dependencies: [string, string],
    options: Record<string, string>,
    additionalRanges: string[]
  ) => dependenciesAnylysisWorker.dependenciesAnylysis(
    dependencies, options, additionalRanges
  ),
};

expose(exposedMethods);
