import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';

/** 构造 npm 格式的本地压缩包，末尾为 / 的条目表示目录。 */
export async function packageTarball(
  name: string,
  version: string,
  files: Record<string, string | Buffer> = {}
): Promise<Buffer> {
  const archive = pack();
  archive.entry({ name: 'package/package.json' }, JSON.stringify({ name, version }));
  for (const [file, content] of Object.entries(files)) {
    const type = file.endsWith('/') ? 'directory' : 'file';
    archive.entry({ name: `package/${file}`, type }, content);
  }
  archive.finalize();

  const chunks: Buffer[] = [];
  for await (const chunk of archive) chunks.push(chunk);
  return gzipSync(Buffer.concat(chunks));
}
