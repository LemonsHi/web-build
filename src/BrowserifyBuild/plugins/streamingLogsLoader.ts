import type { Subject } from 'rxjs';
import type { ILogItem, IPlugin, LogType } from '../../types';
import { Logger } from '../../Logger';

export const streamingLogsLoader = (
  files: Set<string>,
  stream?: Subject<ILogItem> | (() => Subject<ILogItem> | undefined)
): IPlugin => ({
  name: 'streaming-logs-loader',
  setup(build) {
    let startTime = 0;
    function log(msg: string, type: LogType = 'info') {
      const target = typeof stream === 'function' ? stream() : stream;
      if (target) Logger.log(target, msg, type);
    }

    build.onStart(() => {
      startTime = Date.now();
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
      if (result.errors.length) return;
      log(`Build completed with ${files.size} files`);
      log(`Compiled Files: ${Array.from(files)}`);
      for (const file of result.outputFiles || []) {
        log(`${file.path} - ${(file.contents.byteLength / 1024).toFixed(2)} KB`);
      }
      log(`⚡ Done in ${Date.now() - startTime}ms`);
    });
  },
});
