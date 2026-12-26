const { merge } = require('webpack-merge');
const path = require('path');

const common = require('./webpack.default.config');

module.exports = merge(common, {
  mode: 'development',
  entry: {
    index: path.resolve(__dirname, '../src/examples/index.tsx'),
  },
  devtool: 'source-map', // 生成 source map 以便调试
  devServer: {
    proxy: process.env.WEB_BUILD_REGISTRY_PROXY ? [
      {
        context: ['/ke-registry-proxy'],
        target: process.env.WEB_BUILD_REGISTRY_PROXY,
        changeOrigin: true,
        pathRewrite: { '^/ke-registry-proxy': '' },
      },
    ] : [],
    static: path.resolve(__dirname, '../public'), // 静态文件目录
    open: false, // 自动打开浏览器
    hot: true, // 启用热模块替换
    port: Number(process.env.PORT) || 3000,
  },
});
