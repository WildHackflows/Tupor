import { describe, expect, it } from 'vitest'
import { canonicalIanaTimezone, TIMEZONE_MAX_LENGTH } from '../src/timezone.js'

/**
 * R-P3-Z 裁决 2 的新家：IANA 时区的**形状 + 存在性**那道门，从 `apps/server/src/routes/me.ts`
 * 整段提到 core 来（判据 4 的"搬过去而不是复制两份"）。
 *
 * 这套用例是**搬**来的等价件，不是新增的第二套判据：服务端 `me.test.ts` 那族钉的是
 * 「`PATCH /api/me` 对同一批输入回 400 + 那句中文」，这里钉的是那道门**本身**的输入输出 ——
 * 服务器只剩一个薄封装，所以门被改松的时候第一个红的就是这里（变异 ④ 的落点）。
 *
 * 三条前提都是量出来的（控制器 2026-10-10 在宿主 Node 24 上实测，见
 * `.superpowers/sdd/2026-10-05-tupor-p3/tz-finding-2026-10-10.md`）：
 * ① `Intl.DateTimeFormat(…, { timeZone: '+00:00' })` **不抛**，`.resolvedOptions().timeZone`
 *    原样回 `+00:00` —— 那一族读数在 Android WebView（Chrome 153）里就是 `Intl` 给出来的。
 *    ⇒ 挡它的只能是本文件的形状闸门；只靠 `Intl` 会把偏移形态一路放行，
 *    于是 `users.timezone` 里出现一个 `dayBounds` 认不出 DST 的值。
 *    受害者：那台设备上的用户永远停在错误的「今天」上，而界面既不说也不给改。
 * ② `GMT` 会被 `Intl` 规范化成 `UTC` 并**被收下** —— 「GMT 被服务器拒了」那句自相矛盾的抄误
 *    就由下面那一格钉死（它同时是"不许把规范化当成美化"的证据：交出去的是 `resolvedOptions()` 那一份）。
 * ③ `+HH:MM` 不许进来（裁决 1：不放宽服务器）。放它进来就得让 `views.ts` 的 `dayBounds`
 *    支持无 DST 的偏移区，那是另一件事。
 */

describe('canonicalIanaTimezone：合法读数给出 IANA 规范名', () => {
  it('斜杠形态的两段与三段名都收，交出去的是 Intl 的规范名而不是原样字符串', () => {
    expect(canonicalIanaTimezone('Asia/Shanghai')).toBe('Asia/Shanghai')
    expect(canonicalIanaTimezone('Europe/London')).toBe('Europe/London')
    // CLDR 的 canonical ID 会把三段式收成两段（与 `me.test.ts` 那条同一事实，两处口径必须一样）。
    expect(canonicalIanaTimezone('America/Argentina/Buenos_Aires')).toBe('America/Buenos_Aires')
  })

  it('大小写与写法不规范的输入被折成规范名：同一个时区不许在库里以七八种写法共存', () => {
    expect(canonicalIanaTimezone('asia/shanghai')).toBe('Asia/Shanghai')
    expect(canonicalIanaTimezone('ASIA/SHANGHAI')).toBe('Asia/Shanghai')
  })

  it('`Etc/GMT+8` 这一族带偏移量的 IANA 名字收（它是区名，不是 `+HH:MM` 那种形态）', () => {
    expect(canonicalIanaTimezone('Etc/GMT+8')).toBe('Etc/GMT+8')
    expect(canonicalIanaTimezone('Etc/GMT-8')).toBe('Etc/GMT-8')
  })

  it('`GMT` 被规范化成 `UTC` 并且**收**：那句「模拟器读数是 GMT 所以被拒」是自相矛盾的假话', () => {
    // 系统属性 `persist.sys.timezone` 是 GMT，而 apk 的 WebView 里 Intl 给的是 `+00:00` —— 两件事。
    // 这一格钉的是前者：`GMT` 从来不是被拒的那一个，被拒的是偏移形态（下面那一格）。
    expect(canonicalIanaTimezone('GMT')).toBe('UTC')
  })

  it('`UTC` 收：库里 `timezone` 的缺省值就是它，判成非法等于让设置页存不回自己默认的那一格', () => {
    expect(canonicalIanaTimezone('UTC')).toBe('UTC')
  })

  it('收下的每一个值都能再被 Intl 认一次，且长度不超过列宽（上界 64）', () => {
    for (const raw of ['Asia/Shanghai', 'UTC', 'Etc/GMT+8', 'America/Argentina/Buenos_Aires', 'Australia/Lord_Howe']) {
      const zone = canonicalIanaTimezone(raw)
      expect(zone, `${raw} 应当收`).not.toBeNull()
      const value = String(zone)
      expect(() => new Intl.DateTimeFormat('en-CA', { timeZone: value }), `${value} 必须还能被解析回一个时区`).not.toThrow()
      expect(value.length, `${value} 不许超过列宽（超了就会被 clean() 静默截断）`).toBeLessThanOrEqual(TIMEZONE_MAX_LENGTH)
    }
  })
})

describe('canonicalIanaTimezone：不是时区名的读数一律 null', () => {
  it('设备 WebView 那一族偏移形态读数一律 null（裁决 1：不放宽服务器，端上先筛的就是这一格）', () => {
    // 阳性对照在本文件上面那几格（合法读数收得下）：少了它们，把这里整段改成"一律 null"也能绿。
    // `Intl` 认这三串（实测回原值），所以挡得住它们的只有形状闸门 —— 这一格是整件缺陷的牙。
    expect(canonicalIanaTimezone('+00:00')).toBeNull()
    expect(canonicalIanaTimezone('+08:00')).toBeNull()
    expect(canonicalIanaTimezone('-05:00')).toBeNull()
  })

  it('IANA 里不存在的名字 null，包括把偏移量硬拼在区名后面那种', () => {
    for (const bogus of ['Mars/Olympus', 'Asia/Mars', 'UTC+8', 'Shanghai', 'Etc/Nowhere']) {
      expect(canonicalIanaTimezone(bogus), bogus).toBeNull()
    }
  })

  it('注入型字符串在碰到 SQL 之前就被形状挡掉（正则先行、Intl 在后那两道是有意分开的）', () => {
    expect(canonicalIanaTimezone("UTC'); DROP TABLE users;--")).toBeNull()
    expect(canonicalIanaTimezone('UTC`')).toBeNull()
    expect(canonicalIanaTimezone('Asia/Shanghai; DROP')).toBeNull()
  })

  it('空串、纯空白、超过三段的一律 null', () => {
    for (const empty of ['', ' ', '   ', '\n']) {
      expect(canonicalIanaTimezone(empty), JSON.stringify(empty)).toBeNull()
    }
    expect(canonicalIanaTimezone('Asia/Shanghai/Padding/Extra')).toBeNull()
  })

  it('超过列宽上界的输入 null，且上界就是 64（与 `repos/users.ts` 那一列同一口径）', () => {
    expect(TIMEZONE_MAX_LENGTH).toBe(64)
    expect(canonicalIanaTimezone('A'.repeat(65))).toBeNull()
    expect(canonicalIanaTimezone(`Asia/${'B'.repeat(40)}`)).toBeNull()
  })
})

describe('形状闸门与日界计算的关系（这一格的受害者是「今天」那一屏）', () => {
  it('收下的规范名可以立刻喂给 `Intl` 的日界计算，偏移形态则连区名都不是', () => {
    const shanghai = canonicalIanaTimezone('asia/shanghai')
    expect(shanghai).toBe('Asia/Shanghai')
    // 规范名是 `views.ts` 的 `dayBounds` 唯一能吃的东西：这里当场算一次日界，证明它不是"只是好看"。
    const noonUtc = Date.UTC(2026, 8, 30, 12)
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: String(shanghai), hour: '2-digit', hour12: false })
    expect(Number.parseInt(fmt.format(new Date(noonUtc)).slice(0, 2), 10), '上海那天中午是 20 点').toBe(20)
    expect(canonicalIanaTimezone('+05:30')).toBeNull()
  })

  it('一小时之内不会有两个规范名撞在一起（规范化把大小写那七八种写法收成同一个键）', () => {
    const seen = new Set(['Asia/Shanghai', 'asia/shanghai', 'ASIA/SHANGHAI', 'Asia/SHANGHAI'].map((r) => canonicalIanaTimezone(r)))
    expect([...seen]).toEqual(['Asia/Shanghai'])
  })
})
