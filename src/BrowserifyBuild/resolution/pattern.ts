/** 精确匹配优先，其次按通配符前缀、后缀长度选择。键中其他字符均按字面量匹配。 */
export function matchPattern(keys: string[], id: string) {
  if (keys.includes(id)) return { key: id, capture: '' };
  let best: { key: string; capture: string } | undefined;
  let longest = -1;
  for (const key of keys) {
    const star = key.indexOf('*');
    if (star < 0 || star !== key.lastIndexOf('*') || star < longest) continue;
    if (best && star === longest && key.length <= best.key.length) continue;
    const suffix = key.slice(star + 1);
    if (
      id.length < star + suffix.length ||
      !id.startsWith(key.slice(0, star)) ||
      !id.endsWith(suffix)
    ) continue;
    longest = star;
    best = { key, capture: id.slice(star, id.length - suffix.length) };
  }
  return best;
}
