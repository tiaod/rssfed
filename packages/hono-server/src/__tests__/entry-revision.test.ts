import { describe, expect, it } from "vitest"
import { fingerprint } from "../services/owner-fetch"

/**
 * 「已存在条目是否被源站修订」的判定基础。
 *
 * ## 背景
 *
 * 抓取路径对已存在条目是**写一次即定稿**（`partitionByExistence` 见到 present/tombstoned
 * 就 skip），而 Miniflux 默认会更新（`IgnoreEntryUpdates` 可关）。于是「先发摘要、
 * 几分钟后补全文」的源在这里永远停在摘要。
 *
 * 但反过来的代价是真的：每轮全量 diff 所有条目 = 每个源每轮多读 N 份带正文的文档，
 * 命中修订时还要重写（并触发一次同步到每个浏览器）。收益取决于「修订到底多常见」，
 * 那是个经验问题。
 *
 * 所以这一版**只统计、不写回**：worker 日志里报 `源站已修订=N`，攒够数据再决定。
 * 这里钉的是那个统计的唯一判据 —— 指纹错了两边都失真：
 *   - 误报（不该判变却判变）→ 会让我们高估收益、错误地开启写回；
 *   - 漏报（该判变却判不变）→ 会让我们低估收益、永远不开这个功能。
 */

describe("fingerprint", () => {
  it("同一内容指纹相同", () => {
    expect(fingerprint("正文")).toBe(fingerprint("正文"))
    expect(fingerprint("")).toBe(fingerprint(""))
    expect(fingerprint(undefined)).toBe(fingerprint(""))
    expect(fingerprint(null)).toBe(fingerprint(""))
  })

  it("内容不同则指纹不同", () => {
    expect(fingerprint("摘要")).not.toBe(fingerprint("摘要 + 全文"))
    expect(fingerprint("a")).not.toBe(fingerprint("b"))
  })

  it("长度相同但内容不同的，指纹必须不同", () => {
    // 这是关键：只比长度的实现会把「先发 100 字摘要、后补 100 字全文」判成没变。
    // 加入哈希正是为了挡住这种同长度替换。
    const a = "x".repeat(100)
    const b = "y".repeat(100)
    expect(a.length).toBe(b.length)
    expect(fingerprint(a)).not.toBe(fingerprint(b))
  })

  it("指纹里带上长度（让不同长度的比较短路得更快，也更可读）", () => {
    expect(fingerprint("abcd")).toContain("4:")
  })

  it("空白差异算作变化（RSS 正文是原样入库的，不该被 trim 掉）", () => {
    // 不做归一化是有意的：条目 content 原样存库、原样送给客户端，
    // 这里若 trim 就会对「只是多了个空格」的修订判成无变化。
    expect(fingerprint("abc ")).not.toBe(fingerprint("abc"))
  })
})
