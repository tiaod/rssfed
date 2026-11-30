import { describe, expect, it } from "vitest"
import { fingerprint, isWithinRevisionWindow } from "../services/owner-fetch"

/**
 * 「已存在条目被源站修订」时的**写回规则**。
 *
 * ## 这项功能为什么迟了一轮才做
 *
 * 抓取路径原先对已存在条目写一次即定稿，于是「先发摘要、几分钟后补全文」的源永远
 * 停在摘要。Miniflux 默认会更新（`IgnoreEntryUpdates` 可关）。
 * 当初没直接照搬，是因为反过来的代价是真的：全量 diff + 重写会让每个浏览器收到变更。
 *
 * 现在做的依据：**比对内容不额外读库** —— `partitionByExistence` 用 `include_docs`
 * 顺手带回来了（CouchDB 的 `_all_docs` 不支持 fields 投影，反正要整份取回）。
 * 于是代价只剩「命中修订时的那一次写」。
 *
 * ## 这条用例覆盖不到什么
 *
 * `applyRevisions` 需要真实 CouchDB（走 `scope.get` / `scope.insert`），单测里没有。
 * 所以这里钉的是它**唯一的判据**——指纹——以及窗口语义的边界条件；
 * 写回路径本身靠集成环境验证。
 */

describe("fingerprint 作为修订判据", () => {
  it("摘要 → 全文（最常见的修订形态）必须判为变化", () => {
    const summary = "<p>摘要：本文讨论了 X。</p>"
    const full = "<p>摘要：本文讨论了 X。</p><p>全文：更长的内容……</p>"
    expect(fingerprint(summary)).not.toBe(fingerprint(full))
  })

  it("末尾追加「更新：」段落必须判为变化", () => {
    const before = "<p>正文</p>"
    const after = "<p>正文</p><p>更新：补充一条说明。</p>"
    expect(fingerprint(before)).not.toBe(fingerprint(after))
  })

  it("同长度替换必须判为变化（只比长度会漏掉）", () => {
    // 这是不能用「只比长度」的理由：先发 100 字摘要、后补 100 字全文时，
    // 长度完全一样而内容全换。
    const a = "甲".repeat(100)
    const b = "乙".repeat(100)
    expect(a.length).toBe(b.length)
    expect(fingerprint(a)).not.toBe(fingerprint(b))
  })

  it("内容未变时不判为变化（否则每轮都重写，变成写放大）", () => {
    const content = "<p>稳定内容</p>"
    expect(fingerprint(content)).toBe(fingerprint(content))
    // undefined / null / "" 三者等价：条目可以没有正文
    expect(fingerprint(undefined)).toBe(fingerprint(""))
    expect(fingerprint(null)).toBe(fingerprint(""))
  })

  it("空白差异算变化（正文原样入库、原样送前端，不该 trim）", () => {
    expect(fingerprint("abc")).not.toBe(fingerprint("abc "))
  })
})

describe("修订窗口语义", () => {
  /**
   * 窗口的作用：只更新发布时间足够新的条目。老条目的修订价值低，而重写的代价一样高
   * （客户端重新收整份正文、已读状态可能与内容版本错位）。默认 24h。
   */
  const WINDOW = 24 * 60 * 60 * 1000
  const now = Date.parse("2026-11-30T12:00:00Z")

  // 直接调实现里那个函数，而不是在用例里复制一份判断逻辑 ——
  // 复制的那份会与实现脱节（实现改了测试还绿着）
  const withinWindow = (pubDate: string | undefined, windowMs = WINDOW) =>
    isWithinRevisionWindow(pubDate, windowMs, now)

  it("窗口内的新条目会更新", () => {
    expect(withinWindow("2026-11-30T10:00:00Z")).toBe(true) // 2 小时前
    expect(withinWindow("2026-11-30T11:59:00Z")).toBe(true) // 1 分钟前
  })

  it("窗口外的老条目不更新", () => {
    expect(withinWindow("2026-11-28T10:00:00Z")).toBe(false) // 2 天前
    expect(withinWindow("2025-01-01T00:00:00Z")).toBe(false) // 一年前
  })

  it("发布时间解析不出来时不更新（宁可不动，也不要猜）", () => {
    // 没有日期的条目无法判断新老，而"猜成新"会让每次抓取都可能重写老内容
    expect(withinWindow(undefined)).toBe(false)
    expect(withinWindow("not a date")).toBe(false)
    expect(withinWindow("")).toBe(false)
  })

  it("窗口设 0 等于关闭更新", () => {
    // ENTRY_REVISION_WINDOW_HOURS=0 是文档里写明的关闭方式
    expect(withinWindow("2026-11-30T11:59:59Z", 0)).toBe(false)
  })
})
