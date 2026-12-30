// global.d.ts
declare module 'worker-loader!*' {
  class WebpackWorker extends Worker {
    constructor();
  }
  export default WebpackWorker;
}

declare module 'less' {
  const less: import('./src/BrowserifyBuild/plugins/lessLoader').LessCompiler;
  export default less;
}
