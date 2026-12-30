import { ModuleThread, spawn, Thread } from 'threads';
import type { PackageFiles, PackageInfo } from '../../PackageManager';
import type { ILogItem } from '../../types';

export type Dependency = [name: string, range: string];
export type Package = PackageInfo;
export type LogHandler = (log: ILogItem) => void;
type WorkerClass = new () => Worker;

type WorkerMethods = {
  init(wasmURL?: string): { success: boolean };
  stop(): void;
  subscribeLogStream(): ILogItem;
  build(config?: Record<string, unknown>): { success: boolean; outputs: string[] };
  dependenciesAnylysis(
    task: Dependency,
    options: Record<string, string>,
    additionalRanges: string[]
  ): { currentNpmInfo: Package; depList: Dependency[] };
  installDependencies(
    root: string,
    task: Package,
    options: Record<string, string>
  ): { success: boolean; files: PackageFiles };
};
export type WorkerThread = ModuleThread<WorkerMethods>;

async function startWorker(Worker: WorkerClass, wasmURL?: string) {
  const instance = new Worker();
  let worker: WorkerThread | undefined;
  try {
    worker = await spawn<WorkerMethods>(instance);
    const result = await worker.init(wasmURL);
    if (!result?.success) throw new Error('Worker 初始化失败');
    return worker;
  } catch (error) {
    if (worker) await Thread.terminate(worker);
    else instance.terminate();
    throw error;
  }
}

async function stopWorker(worker: WorkerThread) {
  try {
    await worker.stop();
  } finally {
    await Thread.terminate(worker);
  }
}

/** 每个容器独立管理线程。命令按顺序执行，同一批中的并行任务独占各自的槽位。 */
export class WorkerPool {
  private readonly groups = new Map<WorkerClass, WorkerThread[]>();

  constructor(private readonly wasmURL?: string) {}

  async use<R>(
    Worker: WorkerClass,
    index: number,
    subscribe: LogHandler | undefined,
    run: (worker: WorkerThread) => Promise<R>
  ): Promise<R> {
    let workers = this.groups.get(Worker);
    if (!workers) {
      workers = [];
      this.groups.set(Worker, workers);
    }
    const worker = workers[index] ??= await startWorker(Worker, this.wasmURL);
    const subscription = subscribe && worker.subscribeLogStream().subscribe(subscribe);
    try {
      return await run(worker);
    } finally {
      subscription?.unsubscribe();
    }
  }

  async dispose(groups = Array.from(this.groups.keys())) {
    const workers = groups.flatMap((group) => this.groups.get(group) ?? []);
    for (const group of groups) this.groups.delete(group);
    const stopped = await Promise.allSettled(workers.map(stopWorker));
    for (const result of stopped) {
      if (result.status === 'rejected') throw result.reason;
    }
  }
}

/**
 * 同层任务由空闲线程连续领取，按入队顺序合并结果，以便下一层看见全部版本约束。
 * 首次失败后停止分配任务，等待已启动的任务结束，避免重试时仍有后台写入。
 */
export async function runTasks<T, R>(
  Worker: WorkerClass,
  tasks: T[],
  maxWorkers: number,
  subscribe: LogHandler | undefined,
  run: (worker: WorkerThread, task: T) => Promise<R>,
  onSuccess?: (task: T, value: R) => void,
  pool?: WorkerPool
) {
  const active = pool ?? new WorkerPool();
  try {
    let cursor = 0;
    while (cursor < tasks.length) {
      const start = cursor;
      const end = tasks.length;
      const values: R[] = [];
      let failed = false;
      const consume = async (index: number) => {
        try {
          await active.use(Worker, index, subscribe, async (worker) => {
            while (!failed && cursor < end) {
              const i = cursor++;
              values[i - start] = await run(worker, tasks[i]);
            }
          });
        } catch (error) {
          failed = true;
          throw error;
        }
      };
      const count = Math.min(maxWorkers, end - start);
      const results = await Promise.allSettled(
        Array.from({ length: count }, (_, index) => consume(index))
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
      values.forEach((value, i) => onSuccess?.(tasks[start + i], value));
    }
  } finally {
    if (!pool) await active.dispose();
  }
}
