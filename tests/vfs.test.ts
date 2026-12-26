import { VirtualFileSystem } from '../src/VirtualFileSystem';

describe('VirtualFileSystem', () => {
  let vfs: VirtualFileSystem;

  beforeEach(async () => {
    vfs = await VirtualFileSystem.init({ fs: 'InMemory', options: {} });
  });

  test('initializing another in-memory filesystem does not reset the first', async () => {
    await vfs.writeFile('/shared', 'one');
    const other = await VirtualFileSystem.init({ fs: 'InMemory' });
    await other.writeFile('/shared', 'two');
    expect(await vfs.readFile('/shared')).toBe('one');
    expect(await other.readFile('/shared')).toBe('two');
  });

  test('preserves raw byte ranges and default UTF-8 text', async () => {
    const data = Uint8Array.of(1, 255, 0, 192, 2).subarray(1, 4);
    await vfs.writeFile('/bytes', data);
    const bytes = await vfs.readFile('/bytes', null);
    expect(Buffer.isBuffer(bytes)).toBe(true);
    expect(Array.from(bytes)).toEqual([255, 0, 192]);
    expect(await vfs.readFile('/bytes', 'base64')).toBe(bytes.toString('base64'));
    await vfs.writeFile('/text', Buffer.from('中文'));
    expect(await vfs.readFile('/text')).toBe('中文');
  });

  test('a write batch shares directory checks, including concurrent writes', async () => {
    await vfs.mkdir('/shared');
    const mkdir = jest.spyOn(vfs, 'mkdir');
    const batch = vfs.createWriteBatch();
    await Promise.all([
      batch.mkdir('/shared/'),
      batch.writeFile('/shared/a', 'a'),
      batch.writeFile('/shared/b', 'b'),
    ]);
    expect(mkdir).toHaveBeenCalledTimes(1);
    expect((await vfs.readdir('/shared')).sort()).toEqual(['a', 'b']);
    await vfs.removeDirectory('/shared');
    await vfs.createWriteBatch().writeFile('/shared/c', 'c');
    expect(await vfs.readFile('/shared/c')).toBe('c');
  });

  /** 文件写入和读取 */
  test('should write and read a file', async () => {
    // 写入文件
    await vfs.writeFile('/hello.txt', 'Hello, virtual file system!');
    // 读取文件
    const content = await vfs.readFile('/hello.txt');
    expect(content).toBe('Hello, virtual file system!');
  });

  /** 校验是是否存在 */
  test('should check if a file exists', async () => {
    await vfs.writeFile('/hello.txt', 'hello');
    // 检查文件是否存在
    const exists = await vfs.exists('/hello.txt');
    expect(exists).toBe(true);
  });

  /** 删除文件 */
  test('should delete a file', async () => {
    await vfs.writeFile('/hello.txt', 'hello');
    // 删除文件
    await vfs.deleteFile('/hello.txt');
    // 检查文件是否存在
    const existsAfterDelete = await vfs.exists('/hello.txt');
    expect(existsAfterDelete).toBe(false);
  });

  /** 创建文件夹 */
  test('should create a directory', async () => {
    await vfs.mkdir('/testDir');
    const isDirectory = await vfs.isDirectory('/testDir');
    expect(isDirectory).toBe(true);
  });

  test('allows repeated directory creation but propagates filesystem errors', async () => {
    await vfs.mkdir('/existing');
    await vfs.mkdir('/existing');
    await vfs.writeFile('/file', 'keep');
    await expect(vfs.mkdir('/missing/subdir')).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(vfs.mkdir('/file', { recursive: true })).rejects.toThrow();
    await expect(
      vfs.mkdir('/file/subdir', { recursive: true })
    ).rejects.toThrow();
    expect(await vfs.readFile('/file')).toBe('keep');
  });

  /** 读取文件夹中所有文件 */
  test('should read directory contents', async () => {
    await vfs.writeFile('/testDir/file1.txt', 'File 1');
    await vfs.writeFile('/testDir/file2.txt', 'File 2');
    const files = await vfs.readdir('/testDir');
    expect(files).toEqual(expect.arrayContaining(['file1.txt', 'file2.txt']));
  });

  /** 判断是否是文件 */
  test('should check if path is a file', async () => {
    await vfs.writeFile('/testFile.txt', 'File content');
    const isFile = await vfs.isFile('/testFile.txt');
    expect(isFile).toBe(true);
  });

  /** 判断是否是文件夹 */
  test('should check if path is a directory', async () => {
    await vfs.mkdir('/testDir');
    const isDirectory = await vfs.isDirectory('/testDir');
    expect(isDirectory).toBe(true);
  });

  /** 删除文件夹内所有内容 */
  test('should empty a directory', async () => {
    await vfs.writeFile('/testDir/file1.txt', 'File 1');
    await vfs.writeFile('/testDir/file2.txt', 'File 2');
    await vfs.empty('/testDir');
    const files = await vfs.readdir('/testDir');
    expect(files).toEqual([]);
  });

  test('empty preserves named files, directories and their ancestors', async () => {
    await vfs.writeFile('/project/src/keep.js', 'keep');
    await vfs.writeFile('/project/src/drop.js', 'drop');
    await vfs.writeFile('/project/cache/nested/item', 'cached');
    await vfs.writeFile('/project/cache-old/nested/item', 'drop');
    await vfs.empty('/project/', ['/project//src/./keep.js', './cache/']);
    expect(await vfs.readFile('/project/src/keep.js')).toBe('keep');
    expect(await vfs.readFile('/project/cache/nested/item')).toBe('cached');
    expect(await vfs.exists('/project/src/drop.js')).toBe(false);
    expect(await vfs.exists('/project/cache-old')).toBe(false);
  });

  test('empty accepts preserved paths prefixed with a relative root', async () => {
    await vfs.writeFile('/project/cache/file', 'keep');
    await vfs.writeFile('/project/drop', 'drop');
    await vfs.empty('project', ['project/cache']);
    expect(await vfs.readFile('/project/cache/file')).toBe('keep');
    expect(await vfs.exists('/project/drop')).toBe(false);
  });

  test('removeDirectory removes only the requested tree and accepts missing targets', async () => {
    await vfs.writeFile('/modules/pkg/lib/index.js', 'old');
    await vfs.writeFile('/modules/pkg-other/index.js', 'keep');
    await vfs.removeDirectory('/modules/pkg/');
    await vfs.removeDirectory('/modules/pkg');
    expect(await vfs.readdir('/modules')).toEqual(['pkg-other']);
    expect(await vfs.readFile('/modules/pkg-other/index.js')).toBe('keep');
  });

  test('removeDirectory rejects root paths, parent references and files', async () => {
    await vfs.writeFile('/protected/file', 'keep');
    const paths = ['/', '', '.', '/a/..', '/a/../protected', '/protected/file'];
    for (const dir of paths) {
      await expect(vfs.removeDirectory(dir)).rejects.toThrow();
    }
    expect(await vfs.readFile('/protected/file')).toBe('keep');
  });

  /** 读取文件路径 */
  test('should resolve a path', async () => {
    await vfs.writeFile(
      '/node_modules/test-package/index.js',
      'module.exports = {}'
    );
    const resolvedPath = await vfs.reslovePath('/node_modules', 'test-package');
    expect(resolvedPath).toBe('/node_modules/test-package/index.js');
  });
});
