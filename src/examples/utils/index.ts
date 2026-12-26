import type { IFile, WebContainer } from '../../WebContainer';
import type { ILogItem } from '../../types';

export async function run(
  container: WebContainer,
  file: IFile,
  addLog: (log: string) => void
) {
  const log = ({ timestamp, type, message }: ILogItem) =>
    addLog(`[${timestamp}] ${type} - ${message}`);

  addLog('挂载项目文件…');
  await container.mount(file);
  addLog('安装项目依赖…');
  await container.spawn('npm', ['install'], log);
  addLog('构建项目…');
  const { outputs } = await container.spawn('npm', ['run', 'build'], log);

  // IndexedDB 可能保留另一次会话的文件，只读取这一次成功构建的产物。
  const jsPath = `${container.rootDir}/dist/app.js`;
  const cssPath = `${container.rootDir}/dist/app.css`;
  if (!outputs.includes(jsPath)) throw new Error('本次构建未生成 app.js');
  const js = await container.fs.readFile(jsPath);
  const css = outputs.includes(cssPath) ? await container.fs.readFile(cssPath) : '';
  addLog('构建完成');
  return { js, css };
}
