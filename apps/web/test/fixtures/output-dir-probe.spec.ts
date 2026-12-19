import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { test } from '@playwright/test'

/**
 * `e2e-output-dir.test.ts` 的探针用例：**唯一职责**是把 Playwright 这一次真正交给它的
 * `testInfo.outputDir` 写到父进程指定的文件里，并在那个目录里落一份可回读的标记文件。
 *
 * 为什么不在父进程里"算路径"对比：算出来的路径只能证明 config 里的字符串不同，证明不了
 * "Playwright 真的把这一格的 trace/截图写到了那里"。所以这里用真浏览器（`page` 一出现就会
 * 启动一份 context，配 `trace: 'on'` 落一份 `trace.zip`），父进程再回读 `testInfo.outputDir`
 * 与盘上那份 `trace.zip` 的绝对路径 —— 两边各说一遍，对得上才算数。
 *
 * 标记文件用 `writeFileSync` 而不是 `testInfo.attach({ body })`：实测后者在**绿**的那一格不会
 * 落到 `testInfo.outputDir`（读过一遍，目录里只有 trace.zip），而这一格要的正是"绿也留下一份
 * 能被父进程回读的落盘证据"。
 */
test('输出目录探针：把这一格的 outputDir 写到 E2E_PROBE_LOG', async ({ page }, testInfo) => {
  const logPath = process.env.E2E_PROBE_LOG
  if (logPath === undefined || logPath === '') throw new Error('E2E_PROBE_LOG 没设置：探针没地方交回自己的落点')
  await page.setContent('<h1>e2e output dir probe</h1>')
  writeFileSync(logPath, JSON.stringify({
    outputDir: testInfo.outputDir,
    title: testInfo.title,
    project: testInfo.project.name,
  }))
  // Playwright 要到"真要落盘"那一刻才建这个目录（实测：格内先 write 会 ENOENT，失败后才由
  // error-context.md 建出来），所以这里自己 mkdir —— 这同时把"目录确实由 testInfo.outputDir 决定"
  // 这件事做成一条可见的写盘动作。
  mkdirSync(testInfo.outputDir, { recursive: true })
  writeFileSync(path.join(testInfo.outputDir, 'probe.txt'), testInfo.outputDir)
})

