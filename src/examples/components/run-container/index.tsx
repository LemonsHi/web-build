import React, { FC, useEffect, useRef, useState } from 'react';
import { WebContainer } from '../../../WebContainer';
import { run } from '../../utils';
import { getFile, getHtmlTemplate } from '../../demos';
import * as styles from './index.module.less';

const RunContainer: FC<{ exampleId: string }> = ({ exampleId }) => {
  const [logList, setLogList] = useState<string[]>([]);
  const [preview, setPreview] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const pending = useRef(Promise.resolve());
  const instance = useRef<WebContainer | undefined>(undefined);

  useEffect(() => () => {
    pending.current = pending.current.then(async () => {
      const container = instance.current;
      instance.current = undefined;
      await container?.dispose();
    }).catch((error) => console.error('释放容器失败', error));
  }, []);

  useEffect(() => {
    let current = true;
    let frame: number | undefined;
    const logs: string[] = [];
    const addLog = (message: string) => {
      if (!current) return;
      logs.push(message);
      frame ??= requestAnimationFrame(() => {
        frame = undefined;
        const batch = logs.splice(0);
        setLogList((previous) => previous.concat(batch).slice(-300));
      });
    };
    setLogList([]);
    setPreview('');

    // 示例共用同一虚拟目录，切换时跳过过期任务，等待已开始的写入完成。
    pending.current = pending.current
      .then(async () => {
        if (!current) return;
        const container = instance.current ??= await WebContainer.boot();
        if (!current) return;
        const { js, css } = await run(container, getFile(exampleId), addLog);
        if (current) setPreview(getHtmlTemplate(exampleId)(js, css));
      })
      .catch((error) => {
        addLog(`预览失败：${error instanceof Error ? error.message : error}`);
      });

    return () => {
      current = false;
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [exampleId]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [logList]);

  return (
    <div className={styles.runContainer}>
      <div className={styles.item}>
        {preview && (
          <iframe
            title="构建预览"
            sandbox="allow-scripts"
            srcDoc={preview}
            style={{ border: 0, width: '100%', height: '100%' }}
          />
        )}
      </div>
      <div role="log" aria-label="构建日志" ref={listRef}
        className={`${styles.item} ${styles.consoleContainer}`}>
        {logList.map((message, index) => <div key={index}>{message}</div>)}
      </div>
    </div>
  );
};

export default RunContainer;
