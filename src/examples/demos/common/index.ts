// 将源码编码为独立资源，避免脚本或样式中的 HTML 闭合标签改变文档结构。
export const commonHtmlTemplate = (codeString = '', cssString = '') => `
<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>构建预览</title>
    <link rel="stylesheet" href="data:text/css;charset=utf-8,${encodeURIComponent(cssString)}">
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="data:text/javascript;charset=utf-8,${encodeURIComponent(codeString)}"></script>
  </body>
</html>
`;

export const commonAppFile = `
import React from 'react';
import ReactDOM from 'react-dom/client';
import Demo from './components/demo';

const App = () => {
  return <Demo />;
};

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<App />);`;
