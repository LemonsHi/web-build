import { Subject } from 'rxjs';
import { ILogItem, LogType } from '../types';

export class Logger {
  readonly logStream = new Subject<ILogItem>();

  subscribeLogStream() {
    return this.logStream.asObservable();
  }

  static log(logStream: Subject<ILogItem>, message: string, type: LogType = 'info') {
    logStream.next({ timestamp: new Date().toISOString(), message, type });
  }

  stop() {
    this.logStream.complete();
  }
}
