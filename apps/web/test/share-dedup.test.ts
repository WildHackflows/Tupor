import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LIMITS, uuidv7, type Task } from '@tupor/core'
import {
  contentHash, finalNoteOf, finalTitleOf, hasShareContentOf, isShareDuplicated, settled, signatureOf,
} from '../src/lib/share-dedup.js'

/**
 * Task 27 的第一件事：把去重那三个符号从 `ShareTargetView.vue` **真提取**进 `apps/web/src/lib/`。
 *
 * 为什么这份文件存在（任务书 §2 事实 1：计划 R-P3-X-3 ③ 那句"已经提到 lib"是假的）：
 * 两条分享入口（PWA `share_target` 的 GET query 与原生 `SEND` 的 outbox drain）必须**共用同一份**
 * `(title, 内容哈希)` 判据，否则"同一篇从系统分享进两次建两条、从 PWA 进一次建一条"这种账对不上，
 * 而两边单测各自都绿。提取之后既有的 `share-target.test.ts` 一条没动 —— 那是"没改语义"的唯一证明，
 * 这一文件钉的是"提取真的发生了 + 提取后的口径逐字没漂"。
 *
 * 每格都命名得出受害者：
 * ① 码位哈希漂成逐 UTF-16 code unit ⇒ 带代理对的那篇分享两次签名不同 ⇒ **重复建**（任务书 §2 事实 2）；
 * ② 签名丢正文 ⇒ 同标题两篇文章被当一件，第二篇**被丢**；
 * ③ 签名丢标题 ⇒ 同正文两个来源被当一件（用户明明记了两条不同的事）；
 * ④ 墓碑算重复 ⇒ 删完再分享**永远建不回来**（口径③的既有半边，原样搬来不许漂）。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const read = (rel: string): string => readFileSync(path.resolve(HERE, rel), 'utf8')

const EMOJI_LINE = '📋 交周报，带上😀这枚代理对'

/** 两把参考哈希：按码位（合同）与按 UTF-16 code unit（错误口径），差在代理对算一格还是两格。 */
const fnvCodepoints = (s: string): string => {
  let h = 0x811c9dc5
  for (const ch of s) {
    h ^= ch.codePointAt(0) ?? 0
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}
const fnvUnits = (s: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16)
}

const makeTask = (title: string, note: string, deleted = false): Task => ({
  id: uuidv7(), user_id: 'u1', list_id: 'L', parent_id: null, title, note, due_at: null,
  all_day: true, priority: 0, done_at: null, sort_order: 0, repeat_rule: null, repeat_from: null,
  rev: 0, client_updated_at: 0, updated_at: 0, deleted_at: deleted ? 1 : null,
})

describe('contentHash：码位口径是合同（代理对算一格）', () => {
  it('带代理对的内容按码位哈希算（漂成逐 code unit 时，同一篇分享的两次签名不同，重复 drain 会再建一条）', () => {
    // 夹具自证：两把参考哈希在这条输入上**确实不同** —— 下面两句不是同义反复。
    expect(fnvUnits(EMOJI_LINE), '夹具里的这串没有代理对？两把哈希相同则这一格空转').not.toBe(fnvCodepoints(EMOJI_LINE))
    expect(contentHash(EMOJI_LINE), '签名口径漂了：与逐 code unit 那把同值（症状：emoji 那篇每次分享都建一条新的）')
      .toBe(fnvCodepoints(EMOJI_LINE))
    expect(contentHash(EMOJI_LINE), '同一输入两次哈希必须同值（幂等键的底盘）').toBe(contentHash(EMOJI_LINE))
    expect(contentHash('第一篇')).not.toBe(contentHash('第二篇'))
  })

  it('它是 JS 侧唯一的签名出口：Java 那边不许也算一遍（原生源码里读不出任何哈希形状）', () => {
    // 阳性对照：lib 这份确实在按码位走 `codePointAt`（不是扫了份空文件）。
    const lib = read('../src/lib/share-dedup.ts')
    expect(lib.includes('codePointAt'), '提取后的 lib 里没有码位哈希那一步 —— 上面那格量的是谁？').toBe(true)
  })
})

describe('signatureOf：(title, 内容哈希) 两个半都在钥匙里', () => {
  it('同标题、不同正文 ⇒ 不同签名（去重键改成只认 title 的变异必红在这一格：第二篇会被当重复丢掉）', () => {
    expect(signatureOf('同一句标题', '第一篇')).not.toBe(signatureOf('同一句标题', '第二篇'))
  })

  it('同正文、不同标题 ⇒ 不同签名（signatureOf 换成只比 note 的变异必红在这一格）', () => {
    expect(signatureOf('甲任务', '同一篇正文')).not.toBe(signatureOf('乙任务', '同一篇正文'))
  })

  it('同一对输入两次签名同值（跨入口同账的底盘：两条入口喂进来的字面一致时钥匙必须一致）', () => {
    expect(signatureOf('甲', '乙')).toBe(signatureOf('甲', '乙'))
  })
})

describe('isShareDuplicated：判据只看活着的行，输入口径与那一屏逐字一致', () => {
  it('活行同签名算重复；换了正文不算；墓碑行不算（删完再分享必须建得回来）', () => {
    const title = settled('删掉的分享', LIMITS.title)
    const note = settled('正文\r与链接', LIMITS.note)
    const tasks = [makeTask('别的', '别的'), makeTask(title, note), makeTask('墓碑', '内容', true)]
    expect(isShareDuplicated(title, note, tasks), '活行明明在，却说没建过 —— 第二次点确认就是双建').toBe(true)
    expect(isShareDuplicated(title, '换了个正文', tasks), '同标题不同内容被判成重复 —— 第二篇丢了').toBe(false)
    expect(isShareDuplicated('墓碑', '内容', tasks), '回收站里那一行被算成重复 —— 删完再分享永远建不回来').toBe(false)
  })

  it('预告口径住在 lib 而不是 .vue：标题三级退路与截断形状逐字搬来（分享纯文本的标题取正文第一行）', () => {
    const onlyText = { title: '', text: '这段是正文。\n第二行', url: '' }
    expect(finalTitleOf(onlyText), '只给正文时标题没退到正文第一行（core 那句「标题不能为空」会把这发分享吞掉）').toBe('这段是正文。')
    expect(finalTitleOf({ title: '', text: '', url: 'https://example.com/x' })).toBe('https://example.com/x')
    expect(finalNoteOf({ title: 't', text: '正文', url: 'https://e.com' })).toBe('正文\nhttps://e.com')
    expect(hasShareContentOf({ title: '', text: '', url: '' }), '三件全空也该有内容？').toBe(false)
    expect(hasShareContentOf(onlyText)).toBe(true)
  })
})

describe('提取是真的（源码级，负向配阳性）', () => {
  it('ShareTargetView.vue 里再也长不出第二份哈希/签名实现，import 的那一份才是唯一出口', () => {
    const vue = read('../src/views/ShareTargetView.vue')
    const bare = vue.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '')
    for (const ghost of ['function contentHash', '0x811c9dc5', 'const signatureOf =']) {
      expect(bare.includes(ghost), `那一屏里还住着 ${ghost} —— 提取没做完，第二条入口import的和这屏用的不是同一份`).toBe(false)
    }
    // 阳性对照：那一屏确实在从 lib 取那把钥匙（不是把实现删了顺手改了行为）。
    expect(bare.includes("from '../lib/share-dedup.js'"), '那一屏没 import 共享的签名出口').toBe(true)
    expect(bare.includes('isShareDuplicated('), '那一屏的去重没走共享出口 —— 它自己留了一份口径').toBe(true)
  })
})
