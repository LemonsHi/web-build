import { expose } from 'threads/worker';

import { Logger } from '../Logger';
import { analyzeDependencies } from '../PackageManager/metadata';

let logger: Logger | undefined;

function stop() {
  logger?.stop();
  logger = undefined;
}

expose({
  async init() {
    stop();
    logger = new Logger();
    return { success: true };
  },

  subscribeLogStream: () => logger?.subscribeLogStream(),
  stop,

  async dependenciesAnylysis(
    dependencies: [string, string],
    options: Record<string, string>,
    additionalRanges: string[]
  ) {
    if (!logger) throw new Error('依赖分析 Worker 尚未初始化');
    const { currentNpmInfo, dependencies: depList } = await analyzeDependencies(
      dependencies, options, logger.logStream, additionalRanges
    );
    return { currentNpmInfo, depList };
  },
});
