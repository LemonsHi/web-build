const webpack = require('webpack');
const path = require('path');
const TerserPlugin = require('terser-webpack-plugin');

module.exports = {
  output: {
    filename: (pathData) => {
      return pathData.chunk.name.includes('worker')
        ? 'workers/[name].bundle.js'
        : '[name].js';
    },
    publicPath: 'auto',
    chunkFilename: 'chunks/[name].[contenthash:8].js',
    path: path.resolve(__dirname, '../dist'),
    globalObject: 'this',
    clean: false,
    iife: true, // 确保 iife 设置为 true
    library: {
      type: 'umd', // 确保 library.type 设置为 umd
    },
  },
  target: 'web',
  optimization: {
    minimize: false,
    minimizer: [
      new TerserPlugin({ parallel: 2 }),
    ],
  },
  resolve: {
    extensions: ['.ts', '.js', '.tsx', '.jsx'], // 解析文件扩展名
    alias: {
      '@': path.resolve(__dirname, '../src'),
    },
    fallback: {
      fs: path.resolve(__dirname, 'browser-fs.js'),
      path: require.resolve('path-browserify'),
      stream: require.resolve('stream-browserify'),
      vm: require.resolve('vm-browserify'),
      buffer: require.resolve('buffer/'),
      os: require.resolve('os-browserify/browser'),
      process: require.resolve('process/browser'),
    },
  },
  plugins: [
    new webpack.ProvidePlugin({
      process: require.resolve('process/browser'),
      Buffer: ['buffer', 'Buffer'],
    }),
    new webpack.DefinePlugin({
      // webpack 的 mode 会注入 process.env.NODE_ENV，其他构建环境变量留在构建机上。
      'process.version': JSON.stringify('v14.17.0'), // 你可以根据需要设置 Node.js 版本
      'process.versions': JSON.stringify({
        node: '14.17.0', // 同上
      }),
    }),
  ],
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /node_modules/,
        use: [
          {
            loader: 'ts-loader',
            options: {
              transpileOnly: true,
              compilerOptions: { target: 'es2020' },
            },
          },
        ],
      },
      {
        test: /\.css$/,
        use: [
          'style-loader',
          {
            loader: 'css-loader',
            options: {
              modules: {
                localIdentName: '[name]__[local]___[hash:base64:5]', // 样式类名的格式
              },
              esModule: true, // 启用 ES 模块语法
              sourceMap: true,
            },
          },
        ],
      },
      {
        test: /\.less$/,
        exclude: /\.module\.less$/,
        use: ['style-loader', 'css-loader', 'less-loader'],
      },
      {
        test: /\.module\.less$/,
        use: [
          'style-loader',
          {
            loader: 'css-loader',
            options: {
              modules: { localIdentName: '[name]__[local]___[hash:base64:5]' },
              sourceMap: true,
            },
          },
          'less-loader',
        ],
      },
    ],
  },
  stats: {
    children: true, // 启用子编译详细信息
  },
};
