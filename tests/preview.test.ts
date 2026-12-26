import type { WebContainer } from '../src/WebContainer';
import { run } from '../src/examples/utils';
import { commonHtmlTemplate } from '../src/examples/demos/common';

function preview(outputs: string[]) {
  const readFile = jest.fn(async (path: string) =>
    path.endsWith('.js') ? 'console.log("current")' : 'body { color: red }'
  );
  const container = {
    rootDir: '/demo',
    mount: jest.fn(),
    spawn: jest.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ outputs }),
    fs: { readFile },
  } as unknown as WebContainer;
  return { readFile, result: run(container, {}, jest.fn()) };
}

test('预览仅使用当次构建清单中的样式，忽略磁盘上的旧 CSS', async () => {
  const { readFile, result } = preview(['/demo/dist/app.js']);
  await expect(result).resolves.toEqual({ js: 'console.log("current")', css: '' });
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(readFile).toHaveBeenCalledWith('/demo/dist/app.js');
});

test('构建清单缺少入口时不能回退到磁盘上的旧 JS', async () => {
  const { readFile, result } = preview(['/demo/dist/app.css']);
  await expect(result).rejects.toThrow('本次构建未生成 app.js');
  expect(readFile).not.toHaveBeenCalled();
});

test('JS 和 CSS 内的闭合标签不会改变预览 HTML 结构', () => {
  const js = 'console.log("</script><span>demo</span>")';
  const css = 'body::after { content: "</style>"; }';
  const html = commonHtmlTemplate(js, css);
  expect(html).toContain(encodeURIComponent(js));
  expect(html).toContain(encodeURIComponent(css));
  expect(html).not.toContain('<span>');
  expect(html.match(/<\/script>/g)).toHaveLength(1);
});
