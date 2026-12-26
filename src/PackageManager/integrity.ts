import { sha256, sha384, sha512 } from '@noble/hashes/sha2';
import { Buffer } from 'buffer';

const algorithms = new Map([
  ['sha256', sha256],
  ['sha384', sha384],
  ['sha512', sha512],
]);

/** npm 的 dist.integrity 针对下载到的 .tgz 字节，不能用解压后的内容校验。 */
export function createIntegrityCheck(integrity?: string) {
  if (integrity === undefined) return;
  const invalid = new Error('dist.integrity 无效或没有支持的摘要算法');
  if (typeof integrity !== 'string' || !integrity.trim()) throw invalid;

  let strongest: typeof sha512 | undefined;
  const expected = new Set<string>();
  for (const token of integrity.trim().split(/\s+/)) {
    const match = /^([a-z0-9]+)-([a-z0-9+/_-]+={0,2})(?:\?[!-~]*)?$/i.exec(token);
    if (!match) throw invalid;
    const algorithm = algorithms.get(match[1].toLowerCase());
    if (!algorithm) continue;

    // Buffer.from 对错误填充等格式很宽容，回编码检查后才接受摘要。
    const encoded = match[2].replace(/-/g, '+').replace(/_/g, '/');
    if (encoded.length > 4 * Math.ceil(algorithm.outputLen / 3)) throw invalid;
    const bytes = Buffer.from(encoded, 'base64');
    const canonical = bytes.toString('base64');
    if (
      bytes.length !== algorithm.outputLen ||
      (encoded !== canonical && encoded !== canonical.replace(/=+$/, ''))
    ) {
      throw invalid;
    }
    if (!strongest || algorithm.outputLen > strongest.outputLen) {
      strongest = algorithm;
      expected.clear();
    }
    if (algorithm === strongest) expected.add(canonical);
  }
  if (!strongest) throw invalid;

  const hash = strongest.create();
  return {
    update(chunk: Uint8Array) {
      hash.update(chunk);
    },
    verify() {
      if (!expected.has(Buffer.from(hash.digest()).toString('base64'))) {
        throw new Error('dist.integrity 校验失败');
      }
    },
  };
}
