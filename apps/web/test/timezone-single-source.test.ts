import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * R-P3-Z 判据 2 的源码级护栏：IANA 形状判断**只许有一份**，它住在 `packages/core/src/timezone.ts`。
 *
 * 形状借 `share-activity-literals.test.ts` / `widget-provider-literals.test.ts` 那一族（任务书点名），
 * 并且带上那一族学到的教训：**护栏要同时拦名字与指纹**。控制器 2026-10-10 自己造的那一发变异里
 * 没有任何一枚原有的名字，只有照文档抄的等价实现 —— 只拦 `IANA_SHAPE` 这个标识符的护栏照样全绿。
 * 所以这里既扫 `IANA_SHAPE` / `canonicalTimezone` 这两个名字，也扫那三片段正则指纹。
 *
 * 为什么这一格值得存在（受害者）：端上筛与服务器筛一旦漂开，现场就是"界面上那句降级说不发，
 * 而服务器还在收；或者反过来 —— 每一次打开应用都换一句 console.error"，
 * 而两种坏法都不会让任何单一文件的用例变红。
 *
 * 注释里提"不许抄第二份"不算抄：先把块注释、行注释、模板注释剥掉再扫（与 `alarms.test.ts:376` 同一手）。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WEB_ROOT = path.resolve(HERE, '..')                       // apps/web
const REPO_ROOT = path.resolve(WEB_ROOT, '..', '..')            // 仓库根

/** 被扫的三块源码地：web 侧、服务端、core。新地只要有人 import 得到 core 就该进来。 */
const SRC_ROOTS = ['apps/web/src', 'apps/server/src', 'packages/core/src']

const sourceFiles = (absDir: string): string[] =>
  readdirSync(absDir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(absDir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(ts|vue)$/.test(entry.name) ? [full] : []
  })

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
}

/**
 * 名字两枚 + 指纹三片段（少一段都算"抄了一份形状判断"）。
 * `canonicalTimezone` 只在 web 那一侧算鬼名字：服务端 `routes/me.ts:29` 就有一枚同名的**薄封装**
 * （`const canonicalTimezone = canonicalIanaTimezone`，它是 import 出来的调用点，不是第二份判断），
 * 全仓那一格只按正则指纹扫 —— 一份判断的真身是那段正则，不是它的名字。
 */
const WEB_GHOSTS = ['IANA_SHAPE', 'canonicalTimezone', '[A-Za-z]{1,32}', 'A-Za-z0-9_+-', '(?:\\/']
const FINGERPRINTS = ['IANA_SHAPE', '[A-Za-z]{1,32}', 'A-Za-z0-9_+-', '(?:\\/']

const offendersIn = (relDir: string, ghosts: string[]): { file: string; ghosts: string[] }[] => {
  const abs = path.join(REPO_ROOT, ...relDir.split('/'))
  return sourceFiles(abs)
    .map((f) => {
      const bare = stripComments(readFileSync(f, 'utf8'))
      const hit = ghosts.filter((g) => bare.includes(g))
      return { file: path.relative(REPO_ROOT, f).replace(/\\/g, '/'), ghosts: hit }
    })
    .filter((row) => row.ghosts.length > 0)
}

describe('IANA 形状判断只有一份（判据 2）', () => {
  it('apps/web/src 里不许出现第二份形状正则：名字与指纹一起扫', () => {
    const hit = offendersIn('apps/web/src', WEB_GHOSTS)
    expect(hit, `端上抄了第二份形状判断，下一刀就会漂出第三份：${JSON.stringify(hit)}`).toEqual([])
  })

  it('阳性对照：这份护栏真拦得住 —— core 那一枚原件一段指纹都不缺', () => {
    // 少了这一格，把名单改成 ['绝不存在的串'] 也能全绿（本仓抓过的正是这一类空转护栏）。
    const core = readFileSync(path.join(REPO_ROOT, 'packages', 'core', 'src', 'timezone.ts'), 'utf8')
    const bare = stripComments(core)
    for (const ghost of FINGERPRINTS) {
      expect(bare.includes(ghost), `core 那份原件里缺指纹 ${ghost} —— 上面那一格的名单是空转的`).toBe(true)
    }
  })

  it('全仓只有一处指纹：服务端那份已经搬走，web 侧那份从没出现过', () => {
    const all = SRC_ROOTS.flatMap((dir) => offendersIn(dir, FINGERPRINTS))
      // core 是唯一合法的那一份。
      .filter((row) => !row.file.endsWith('packages/core/src/timezone.ts'))
    expect(all, `形状判断在第二个地方又长出来了一遍：${JSON.stringify(all)}`).toEqual([])
  })

  it('两端都真的在 import core 那一枚（不是各自"恰好"没有正则）', () => {
    const webSession = stripComments(readFileSync(path.join(WEB_ROOT, 'src', 'stores', 'session.ts'), 'utf8'))
    expect(webSession, '端上那道筛不是从 core 取的话，它就是第二份判断').toContain('canonicalIanaTimezone')
    expect(webSession).toContain("from '@tupor/core'")

    const serverMe = stripComments(readFileSync(path.join(REPO_ROOT, 'apps', 'server', 'src', 'routes', 'me.ts'), 'utf8'))
    expect(serverMe, '服务端不再自己算形状，只薄封装 core 那一枚').toContain('canonicalIanaTimezone')
    expect(serverMe).toContain("from '@tupor/core'")
  })

  it('候选清单不是一份白名单：apps/web/src 里不许出现成排的区名字面量', () => {
    // 裁决 4 明说"不维护白名单"。这一格钉的是它的另一面：候选只能来自宿主（`Intl.supportedValuesOf`）。
    // 判据形状：一枚 .ts/.vue 文件里同时出现 3 枚以上 `Region/City` 形态的字面量就算有人开始抄名单。
    const zoneLiteral = /["'](Asia|Europe|America|Pacific|Australia)\/[A-Za-z_+-]+["']/g
    const abs = path.join(WEB_ROOT, 'src')
    const fat = sourceFiles(abs)
      .map((f) => ({
        file: path.relative(REPO_ROOT, f).replace(/\\/g, '/'),
        count: (stripComments(readFileSync(f, 'utf8')).match(zoneLiteral) ?? []).length,
      }))
      .filter((row) => row.count >= 3)
    expect(fat, `这些地方写死了时区名单，搬家的人从此挑不到自己的区：${JSON.stringify(fat)}`).toEqual([])
    // 阳性对照：宿主那一份清单确实是这一格的唯一来源，而且它是运行时取的（不是常量）。
    const lib = stripComments(readFileSync(path.join(abs, 'lib', 'timezones.ts'), 'utf8'))
    expect(lib).toContain("supportedValuesOf")
    expect(lib, '注释里那句"不许有白名单"要有落点：拿不到清单就必须退回手输').toContain('manual')
  })
})
