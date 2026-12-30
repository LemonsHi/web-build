import type { OutputFile } from 'esbuild-wasm';
import type { Subject } from 'rxjs';
import type { ILogItem, IPlugin, LogType } from '../../types';
import { Logger } from '../../Logger';

export const streamingLogsLoader = (
  files: Set<string>,
  stream?: Subject<ILogItem> | (() => Subject<ILogItem> | undefined)
): IPlugin => ({
  name: 'streaming-logs-loader',
  setup(build) {
    function log(msg: string, type: LogType = 'info') {
      const target = typeof stream === 'function' ? stream() : stream;
      if (target) Logger.log(target, msg, type);
    }

    build.onStart(() => {
      files.clear();
      log('Build started...');
    });
    build.onEnd((result) => {
      for (const { text, location } of result.errors) {
        const where = location
          ? `\n${location.file}:${location.line}:${location.column}\n${location.lineText}`
          : '';
        log(`✘ [ERROR] ${text}${where}`, 'error');
      }
    });
  },
});

// esbuild 的 onEnd 只代表编译结束，写入和清理旧产物成功后才能报告完成。
export function logBuildSuccess(
  stream: Subject<ILogItem>, files: Set<string>, outputs: OutputFile[], elapsed: number
) {
  Logger.log(stream, `Build completed with ${files.size} files`);
  Logger.log(stream, `Compiled Files: ${Array.from(files)}`);
  for (const file of outputs) {
    Logger.log(stream, `${file.path} - ${(file.contents.byteLength / 1024).toFixed(2)} KB`);
  }
  Logger.log(stream, `⚡ Done in ${elapsed}ms`);
}
