import http from "node:http"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  HOST_CONCURRENCY,
  pacingHostOf,
  resetHostLimiters,
  withHostSlot,
} from "../utils/host-pacing"

/**
 * 按目标主机的串行闸门。
 *
 * ## 为什么需要
 *
 * `FETCH_CONCURRENCY`（默认 4）限制的是「同时跑几个 job」，但**不限制打谁**。
 * 一个 tick 里到期的几百个源里可能有 4 个都指向同一台服务器（同一站点的多个栏目、
 * 或两个用户订了同一批源），它们会在同一秒对同一 host 打出 4 个请求。
 * 对源站不友好，也更容易触发限流 —— 而限流又要靠 Retry-After 退避，等于自己制造问题。
 *
 * 对照 Miniflux 的 `POLLING_LIMIT_PER_HOST`。
 */

/** 记录某 host 上「同时进行中」的最大数量 */
function trackConcurrency() {
  let active = 0
  let peak = 0
  return {
    async run(ms = 30): Promise<void> {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, ms))
      active -= 1
    },
    peak: () => peak,
  }
}

beforeEach(() => { resetHostLimiters() })
afterEach(() => { resetHostLimiters() })

describe("pacingHostOf", () => {
  it("按 hostname 分组，忽略端口（同机器同服务）", () => {
    expect(pacingHostOf("https://example.com/a")).toBe("example.com")
    expect(pacingHostOf("http://example.com:8080/b")).toBe("example.com")
    expect(pacingHostOf("https://EXAMPLE.COM/c")).toBe("example.com")
  })

  it("不同子域算不同 host（www 与 feed 往往是不同的机器）", () => {
    expect(pacingHostOf("https://www.example.com/a")).not.toBe(pacingHostOf("https://feed.example.com/a"))
  })

  it("非法 URL 落到空串桶（异常输入下的安全默认）", () => {
    expect(pacingHostOf("not a url")).toBe("")
  })
})

describe("withHostSlot", () => {
  it("默认让同一 host 的请求串行（并发峰值 1）", async () => {
    expect(HOST_CONCURRENCY).toBe(1)
    const t = trackConcurrency()
    await Promise.all(
      Array.from({ length: 5 }, () => withHostSlot("https://same.example/feed", () => t.run())),
    )
    expect(t.peak()).toBe(1)
  })

  it("不同 host 之间不互相阻塞（仍然并行）", async () => {
    // 这是闸门必须保住的另一半：真正需要并行的是不同 host
    const t = trackConcurrency()
    await Promise.all(
      ["https://a.example/f", "https://b.example/f", "https://c.example/f"]
        .map((u) => withHostSlot(u, () => t.run(40))),
    )
    expect(t.peak()).toBeGreaterThan(1)
  })

  it("fn 抛错时名额照样放行（否则一个坏源会永久占住该 host）", async () => {
    await expect(withHostSlot("https://boom.example/f", async () => {
      throw new Error("boom")
    })).rejects.toThrow("boom")

    // 名额没被吞掉：后续请求仍能跑完
    const t = trackConcurrency()
    await withHostSlot("https://boom.example/f", () => t.run(5))
    expect(t.peak()).toBe(1)
  })

  it("返回值与异常原样传递（闸门不该改变语义）", async () => {
    await expect(withHostSlot("https://x.example/f", async () => 42)).resolves.toBe(42)
  })
})

describe("withHostSlot 接到真实请求路径上", () => {
  it("同一 host 的并发抓取在真实 HTTP 上也串行", async () => {
    // 不直接测 withHostSlot，而是走 fetchFeed 的真实入口：确认闸门确实接在
    // 出网路径上（而不是一个没人调用的函数）
    process.env.SSRF_GUARD_ALLOW_PRIVATE = "1"
    const { allowTrustedEndpoint } = await import("../rss/ssrf-guard")

    let active = 0
    let peak = 0
    const xml = '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title></channel></rss>'
    const server = http.createServer((_req, res) => {
      active += 1
      peak = Math.max(peak, active)
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/rss+xml" })
        res.end(xml)
        active -= 1
      }, 40)
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port
    allowTrustedEndpoint(`http://127.0.0.1:${port}`)

    try {
      const { fetchFeed } = await import("../rss/parser")
      await Promise.all(
        Array.from({ length: 3 }, () => fetchFeed(`http://127.0.0.1:${port}/feed.xml`)),
      )
      expect(peak).toBe(1)
    } finally {
      server.close()
    }
  }, 30_000)
})
