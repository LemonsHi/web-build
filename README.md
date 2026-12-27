# WebBuild

WebBuild 在浏览器中把源码挂载到 IndexedDB，通过 Web Worker 解析并安装 npm 依赖，再用 esbuild-wasm 构建 JS 和 CSS。示例页提供 React、Ant Design 和 Less 项目。

## 快速上手

在支持 Worker、IndexedDB 和 WebAssembly 的浏览器中使用。安装包后，请将 `dist/workers/` 和 `dist/chunks/` 原样复制到加载 WebBuild 的脚本所在目录。静态资源的部署方式见下文。

```javascript
import { WebContainer } from 'web-build';

const container = await WebContainer.boot();
try {
  await container.mount({
    'package.json': {
      fileType: 'document',
      content: JSON.stringify({ dependencies: {} }),
    },
    'src/index.jsx': {
      fileType: 'document',
      content: 'console.log("Hello WebBuild")',
    },
  });

  await container.spawn('npm', ['install']);
  const { outputs } = await container.spawn('npm', ['run', 'build']);
  const js = outputs.find((file) => file.endsWith('/app.js'));
  if (!js) throw new Error('未生成 app.js');
  console.log(await container.fs.readFile(js));
} finally {
  await container.dispose();
}
```

实际应用可以在多次构建之间保留容器，只在离开项目时调用 `dispose()`。同一容器中的 `mount`、`spawn` 和 `clearDir` 按提交顺序执行。关闭时会等待队列完成并释放 Worker、日志订阅和编译上下文。安装或构建失败会抛出异常，预览应只读取最近一次成功调用返回的 `outputs`。

## 项目和构建选项

- 默认目录为 `/vf-root`，不同项目建议设置不同的 `rootDir`。同源页面和 Worker 共用 IndexedDB。避免多个容器同时写同一目录。
- `mount` 支持路径或带有 `children` 的目录树。文件内容支持字符串和 `Uint8Array`。重复挂载会保留未提及的文件，按原始字节比较文本和二进制内容，只写入发生变化的文件。指向同一路径的条目仍按提交顺序处理。使用 `fs.readFile(path, null)` 读取二进制。
- 启动时可用 `clearRootDir` 清空项目并通过 `externalPath` 保留指定文件，或用 `clearDistDir` 只清空默认输出目录。`clearCache` 删除依赖解析和安装清单。上述选项默认关闭。
- `maxWorkers` 限制每个依赖阶段的并行数，默认取逻辑核心数和 5 的较小值。没有待处理任务时不会启动依赖 Worker。
- `npm install` 解析 `dependencies`，兼容的版本尽量共用，不兼容的版本安装到依赖方的 `node_modules`。支持 semver 和 dist-tag。可传入 `['install', '--registry=https://registry.npmjs.org']`。注册表和压缩包地址需要允许浏览器跨域访问。
- 分析依赖时优先请求 npm 的精简元数据，同时接受普通 JSON。仅在注册表返回 HTTP 406 时用默认请求头重试一次。此设置不影响压缩包下载。
- 当前只实现依赖安装和构建，不执行 npm 生命周期脚本，不自动安装 peerDependencies，也不读取锁文件。间接依赖默认跳过类型包和 webpack，显式声明的直接依赖仍会安装。

默认入口是 `src/index.jsx`，输出为 `dist/app.js`、可选的 `dist/app.css` 和相应的 source map。传入第四个参数可修改入口、输出、格式等选项。

```typescript
const result = await container.spawn(
  'npm',
  ['run', 'build'],
  (log) => console.log(log.message),
  { entryPoints: ['src/main.ts'], outfile: 'build/site.js', sourcemap: false },
);
```

容器始终使用 esbuild 的 `write: false`，由 WebBuild 将结果写入虚拟文件系统。插件函数无法跨 Worker 传输，自定义插件可通过 `container.getBrowserifyBuild().runBuild({ rootDir: container.rootDir, plugins })` 在主线程使用。

## 模块和样式解析

- 包声明了 `exports` 时，按最近的同名包查找入口和公开子路径。支持精确路径、通配符、数组回退，以及按声明顺序匹配的 `browser`、`import`、`require`、`default` 和自定义条件。显式禁用或未导出的子路径会报错。未声明 `exports` 的包沿用 `module`、`main` 和目录入口解析。
- 项目源码优先使用显式 `alias`。对于裸模块名，会依次尝试 `paths` 中匹配的候选文件、`baseUrl` 下的文件和依赖包。项目路径映射不改写依赖包内部的导入。
- 同一轮构建共享目录和文件类型查询结果。构建结束后清空这些记录，新增或删除的文件、扩展名优先级变化会在下次构建时生效。
- 路径配置按 `tsconfigRaw`、显式 `tsconfig`、构建目录下的 `tsconfig.json` 的优先级选取。支持注释、尾随逗号和指向单个本地文件的 `extends`，可多级继承。暂不解析包名或数组形式的 `extends`。文件配置只用于路径解析，JSX 等编译选项可通过 `tsconfigRaw` 或构建参数传入。
- Less 的 `@import` 从虚拟文件系统加载。支持省略本地文件的 `.less` 后缀、多级相对导入和包的公开子路径。嵌套样式里的相对图片地址以该样式文件为基准。编译时拒绝远程 Less 源码和 `@plugin` 脚本。

例如，在项目根目录挂载以下 `tsconfig.json` 后，`import { Button } from '@/ui'` 可以解析到 `src/ui/index.ts`。修改配置、包导出或导入的样式后可直接重新构建。

```json
{
  "compilerOptions": {
    "baseUrl": "./src",
    "paths": { "@/*": ["*"] }
  }
}
```

## 失败恢复与包校验

构建先暂存并核对有变化的产物，再依次替换目标文件、移走过期产物。提交出错时按相反顺序恢复旧文件。只有全部成功后日志才会显示构建完成。若恢复也失败，错误消息会给出保留的备份目录。此机制处理运行中的写入异常，无法保证浏览器进程退出或多个容器同时写入时的跨文件原子性。

安装时，若注册表提供 `dist.integrity`，会对下载的压缩字节流进行校验，同时支持 SHA-256、SHA-384 和 SHA-512，优先使用最强的可用算法。摘要无效、无支持的算法或校验失败时会拒绝安装。没有该字段的源仍可使用，此时仅检查包结构、名称和版本。

每个压缩包最多 64 MiB，展开的 tar 数据最多 256 MiB，单文件最多 64 MiB，最多 20,000 个条目。包内路径限制为 1,024 个字符、64 层目录。超限将中止安装。

升级后首次安装会刷新旧版依赖图和缺少文件清单的包。之后复用缓存前会核对包名、版本、文件是否存在及字节数。同层包共用并发额度，每批最多读取 8 份包清单或查询 32 个文件的状态。发现缺失或大小异常会重新安装对应包及其受影响的嵌套依赖。此检查不会逐个重新计算已安装文件的摘要，因此无法发现同长度内容替换。

## 部署

- 发布包提供 UMD 入口。直接部署时，将 `dist/` 放在同源静态目录，保留目录结构。例如通过 `<script src="/lib/index.js"></script>` 引入后，可从 `window.WebBuild` 获取 `WebContainer`。子目录 `/lib/workers/` 和 `/lib/chunks/` 分别提供 Worker 和按需加载的 JS。使用其他打包器时应随入口同步部署这两个目录。
- 默认首次编译从 unpkg 获取 esbuild-wasm 0.24.0。自托管时复制对应版本的 `esbuild.wasm`，设置 `WebContainer.boot({ wasmURL: '/assets/esbuild.wasm' })`，服务端使用 `application/wasm`。相对地址按页面的基准 URL 解析。
- 示例用 `sandbox="allow-scripts"` 隔离 iframe，并限制脚本、样式、图片和网络访问。对外运行不受信任的代码时，建议另行使用独立预览源并限制资源用量。

## 开发和验证

项目要求 Node.js 18 或更高版本，运行 Playwright 浏览器检查需要 Node.js 20 或更高版本。执行 `npm ci` 后运行 `npm start` 访问示例。默认端口为 3000，可用 `PORT` 覆盖。设置 `WEB_BUILD_REGISTRY_PROXY` 后可启用开发服务器的 `/ke-registry-proxy` 代理。

```bash
npm test -- --runInBand
npm run build
npm run test:package
npm run test:browser
```

构建会先运行类型检查。发布包检查通过 `npm pack` 在独立项目中验证类型和资源，仅需要本地依赖及 `tar`。浏览器检查用本地依赖模拟注册表，运行 README 示例和 React + Less 预览。可通过 `CHROMIUM_PATH` 指定浏览器，或用 `npx playwright-core install chromium` 安装。

需要验证公网连通性时，单独运行 `npm run test:registry`，从 npm 官方注册表解析并安装固定版本的 is-number。
