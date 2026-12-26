import IndexedDB from 'browserfs/dist/node/backend/IndexedDB';
import InMemory from 'browserfs/dist/node/backend/InMemory';
import shared from 'browserfs/dist/node/core/node_fs';
import type FS from 'browserfs/dist/node/core/FS';
import type { ApiError } from 'browserfs/dist/node/core/api_error';
import browserResolve from 'browser-resolve';
import { Buffer } from 'buffer';
import path from 'path-browserify';

interface FileSystemConfig {
  fs: 'IndexedDB' | 'InMemory';
  options?: { storeName?: string };
}

interface FileStats {
  size: number;
  mode: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

interface ResolveOptions {
  basedir?: string;
  browser?: string;
  filename?: string;
  modules?: Record<string, string>;
  packageFilter?: (pkg: any, pkgdir: string) => any;
  paths?: string[];
}

/** 每个实例拥有独立的 BrowserFS 前端。相同 IndexedDB 存储仍可跨 Worker 共享。 */
export class VirtualFileSystem {
  private constructor(private readonly fs: FS) {}

  static async init(config?: FileSystemConfig): Promise<VirtualFileSystem> {
    // 只加载容器使用的后端，避免把 BrowserFS 的其他驱动打进每个 Worker。
    const Driver = config?.fs === 'InMemory' ? InMemory : IndexedDB;
    const backend = await new Promise<Parameters<FS['initialize']>[0]>(
      (resolve, reject) => {
        Driver.Create(config?.options || {}, (err, result) => {
          if (err || !result) {
            return reject(err || new Error('文件系统初始化失败'));
          }
          resolve(result);
        });
      }
    );
    // browser-resolve 的 fs 适配层需要读取当前默认 IndexedDB 的 browser 字段。
    if (!config) shared.initialize(backend);
    const fs = new shared.FS();
    fs.initialize(backend);
    return new VirtualFileSystem(fs);
  }

  /** 单次安装或挂载内共享目录创建任务，批次结束后不保留路径缓存。 */
  createWriteBatch() {
    const directories = new Map<string, Promise<void>>();
    const mkdir = (dirPath: string): Promise<void> => {
      const dir = path.resolve('/', dirPath);
      let pending = directories.get(dir);
      if (!pending) {
        pending = this.mkdir(dir, { recursive: true }).catch((error) => {
          directories.delete(dir);
          throw error;
        });
        directories.set(dir, pending);
      }
      return pending;
    };

    return {
      mkdir,
      writeFile: (
        filePath: string,
        content: string | Uint8Array,
        encoding?: string | null
      ) => this.writeFile(filePath, content, encoding, mkdir),
    };
  }

  async writeFile(
    filePath: string,
    content: string | Uint8Array,
    encoding?: string | null,
    ensureDir?: (dirPath: string) => Promise<void>
  ): Promise<boolean> {
    const dir = path.dirname(filePath);
    if (ensureDir) await ensureDir(dir);
    else await this.mkdir(dir, { recursive: true });

    const data =
      typeof content === 'string' || Buffer.isBuffer(content)
        ? content
        : Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    return new Promise((resolve, reject) => {
      this.fs.writeFile(filePath, data, encoding || 'utf8', (err) =>
        err ? reject(err) : resolve(true)
      );
    });
  }

  /** 默认读取 UTF-8 文本。显式传入 null 读取原始字节。 */
  readFile(filePath: string, encoding: null): Promise<Buffer>;
  readFile(filePath: string, encoding?: string): Promise<string>;
  readFile(filePath: string, encoding?: string | null): Promise<string | Buffer>;
  async readFile(
    filePath: string,
    encoding: string | null = 'utf8'
  ): Promise<string | Buffer> {
    return new Promise((resolve, reject) => {
      if (encoding === null) {
        this.fs.readFile(filePath, (err, data) => {
          if (err || !data) return reject(err || new Error('未返回文件内容'));
          resolve(Buffer.from(data));
        });
      } else {
        this.fs.readFile(filePath, encoding, (err, data) => {
          if (err || data === undefined) {
            return reject(err || new Error('未返回文件内容'));
          }
          resolve(data);
        });
      }
    });
  }

  async rename(from: string, to: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.fs.rename(from, to, (err) => err ? reject(err) : resolve());
    });
  }

  /** 使用排他创建，避免不同 Worker 共用或清理已有的暂存目录。 */
  async createTempDirectory(parent: string): Promise<string> {
    await this.mkdir(parent, { recursive: true });
    const name = `.web-build-${Math.random().toString(36).slice(2)}`;
    const dir = path.join(parent, name);
    return new Promise((resolve, reject) => {
      this.fs.mkdir(dir, 0o700, (err) => (err ? reject(err) : resolve(dir)));
    });
  }

  async deleteFile(filePath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.fs.unlink(filePath, (err) => err ? reject(err) : resolve());
    });
  }

  async exists(filePath: string): Promise<boolean> {
    return new Promise((resolve) => this.fs.exists(filePath, resolve));
  }

  /**
   * 创建目录的方法。
   *
   * @param dirPath - 要创建的目录路径。
   * @param options - 可选参数，支持 recursive（是否递归创建）属性。
   * @returns 一个表示操作完成的 Promise 对象。
   * @throws 如果创建目录时发生错误，则返回一个被拒绝的 Promise。
   */
  async mkdir(
    dirPath: string,
    options: { recursive?: boolean } = {}
  ): Promise<void> {
    const fs = this.fs;
    const dir = path.resolve('/', dirPath);
    if (options.recursive) {
      // 常见情况是同一目录下连续写入多个文件，只需检查一次目标目录。
      try {
        if ((await this.stats(dir))?.isDirectory()) return;
      } catch (error) {
        if ((error as ApiError).code !== 'ENOENT' || dir === '/') throw error;
        await this.mkdir(path.dirname(dir), options);
      }
    }

    try {
      await new Promise<void>((resolve, reject) => {
        fs.mkdir(dir, 0o777, (err) => (err ? reject(err) : resolve()));
      });
    } catch (error) {
      // 其他 Worker 可能已经创建了同一个目录。文件冲突等错误仍需上报。
      if (
        (error as ApiError).code === 'EEXIST' &&
        (await this.stats(dir))?.isDirectory()
      ) {
        return;
      }
      throw error;
    }
  }

  /**
   * 异步读取指定路径下的目录内容。
   *
   * @param path - 要读取的目录路径。
   * @returns 返回一个包含目录内容的 Promise 数组。
   * @throws 如果读取目录时发生错误，则返回一个拒绝的 Promise。
   */
  async readdir(path: string): Promise<string[]> {
    const fs = this.fs;
    return new Promise((resolve, reject) => {
      fs.readdir(path, (err, files) => {
        if (err) {
          return reject(err);
        }
        resolve(files || []);
      });
    });
  }

  async stats(path: string): Promise<FileStats | undefined> {
    const fs = this.fs;

    const stats = await new Promise<FileStats | undefined>((resolve, reject) =>
      fs.stat(path, (err, stats) => (err ? reject(err) : resolve(stats)))
    );

    return stats;
  }

  async isFile(path: string) {
    const fs = this.fs;

    const stats = await new Promise<FileStats | null | undefined>(
      (resolve, reject) =>
        fs.stat(path, (err, stats) => (err ? resolve(null) : resolve(stats)))
    );

    return stats?.isFile();
  }

  async isDirectory(path: string) {
    const fs = this.fs;

    const stats = await new Promise<FileStats | null | undefined>(
      (resolve, reject) =>
        fs.stat(path, (err, stats) => (err ? resolve(null) : resolve(stats)))
    );

    return stats?.isDirectory();
  }

  private async rmdir(dir: string): Promise<void> {
    const fs = this.fs;
    return new Promise((resolve, reject) => {
      fs.rmdir(dir, (err) => (err ? reject(err) : resolve()));
    });
  }

  /** 清空目录内容，保留目录本身及指定的绝对路径或目录内的相对路径。 */
  async empty(dirPath: string, external: string[] = []): Promise<void> {
    if (!dirPath) throw new Error('清空目录的路径不能为空');
    const root = path.resolve('/', dirPath);
    const preserved = new Set<string>();
    for (const item of external) {
      preserved.add(path.resolve(root, item));
      // 兼容 empty('project', ['project/cache']) 这种带相对根目录的旧调用。
      if (!path.isAbsolute(dirPath)) preserved.add(path.resolve('/', item));
    }

    // 返回是否已删除这一项，避免再次读取目录，也保留受保护项的祖先目录。
    const visit = async (entry: string): Promise<boolean> => {
      if (preserved.has(entry)) return false;
      if (entry !== root && !(await this.stats(entry))?.isDirectory()) {
        await this.deleteFile(entry);
        return true;
      }
      let removable = entry !== root;
      for (const name of await this.readdir(entry)) {
        if (!(await visit(path.join(entry, name)))) removable = false;
      }
      if (removable) await this.rmdir(entry);
      return removable;
    };

    await visit(root);
  }

  /** 递归删除指定目录本身及全部内容，目标不存在时直接返回。 */
  async removeDirectory(dirPath: string): Promise<void> {
    const dir = path.resolve('/', dirPath);
    if (dir === '/' || dirPath.split('/').includes('..')) {
      throw new Error('禁止删除虚拟文件系统根目录或使用父级路径');
    }
    try {
      await this.empty(dir);
      await this.rmdir(dir);
    } catch (error) {
      if ((error as ApiError).code !== 'ENOENT' || (await this.exists(dir))) {
        throw error;
      }
    }
  }

  /**
   * 异步解析路径方法。
   *
   * @param rootDir - 根目录路径。
   * @param pkgName - 包名称。
   * @returns 返回一个解析后的路径字符串的 Promise。
   * @throws 如果在解析过程中发生错误，则返回一个被拒绝的 Promise。
   */
  async reslovePath(rootDir: string, pkgName: string, config?: ResolveOptions) {
    try {
      const fs = this.fs;
      return await new Promise<string>((resolve, reject) => {
        browserResolve(
          pkgName,
          {
            basedir: rootDir,
            packageFilter: (pkg, pkgdir) => {
              if (pkg.module) {
                // 优先使用 module 字段
                pkg.main = pkg.module;
              } else if (!pkg.main) {
                // 如果没有 main 字段，默认使用 index.js
                pkg.main = 'index.js';
              }
              return pkg;
            },
            ...config,
            isFile: (file, cb) => {
              fs.stat(file, (err, stats) => {
                if (err) {
                  return cb(null, false);
                }
                cb(null, !!stats?.isFile());
              });
            },
            isDirectory: (directory, cb) => {
              fs.stat(directory, (err, stats) => {
                if (err) {
                  return cb(null, false);
                }
                cb(null, !!stats?.isDirectory());
              });
            },
            realpath: (file, cb) => {
              // BrowserFS 不支持符号链接，直接返回原路径
              cb(null, file);
            },
            readFile: (file, cb) => {
              fs.readFile(file, 'utf8', (err, data) => {
                if (err) {
                  return cb(err);
                }
                cb(null, data);
              });
            },
          },
          (error, resolvedPath) => {
            if (error) {
              reject(error);
            } else {
              resolve(resolvedPath || '');
            }
          }
        );
      });
    } catch (e) {
      return Promise.reject(e);
    }
  }
}
