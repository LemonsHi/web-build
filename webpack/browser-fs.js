// browser-resolve 内部的 fs.readFile 需要与模块解析使用同一个 IndexedDB。
module.exports = require('browserfs/dist/node/core/node_fs').default;
