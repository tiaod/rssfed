import http from "node:http"
import { describe, expect, it } from "vitest"

/**
 * 429/503 的 `Retry-After` 必须**一路传到调用方**。
 *
 * 只把解析函数写对是不够的：`requestOnce` 原先 `reject(new Error("HTTP 429"))`，
 * 头信息在这一句就丢了，而错误对象是抓取层到 worker 之间**唯一**的载体
 * （`fetch-cache` 把 `error` 原样透传）。丢掉它，worker 就只剩 `errorStreak` 可算，
 * 于是源站说「等到 14:30」之后我们仍按 15 分钟节奏敲门。
 *
 * 这条用例走真实 HTTP 请求 + 真实缓存层，钉住「错误类型与头部确实穿过了整条链路」。
 */

process.env.SSRF_GUARD_ALLOW_PRIVATE = "1"

const { allowTrustedEndpoint } = await import("../rss/ssrf-guard")

/** 起一个只回指定状态码与头的临时服务 */
function startStatusServer(status: number, headers: Record<string, string>): Promise<{ url: string, close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(status, { "Content-Type": "text/xml", ...headers })
      res.end("<rss/>")
    })
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port
      resolve({ url: `http://127.0.0.1:${port}/feed`, close: () => server.close() })
    })
  })
}

describe("Retry-After 穿过抓取层到达调用方", () => {
  it("429 + Retry-After: 90 时，调用方拿到 HttpStatusError 与 90s", async () => {
    const { url, close } = await startStatusServer(429, { "Retry-After": "90" })
    allowTrustedEndpoint(url)

    const { getFeedContent } = await import("../rss/fetch-cache")
    const { HttpStatusError } = await import("../rss/parser")
    try {
      await expect(getFeedContent(url)).rejects.toBeInstanceOf(HttpStatusError)
      // 再取一次错误对象细看头部（上一行的 rejects 不保留引用）
      try {
        await getFeedContent(url)
      } catch (err) {
        expect(err).toBeInstanceOf(HttpStatusError)
        const httpErr = err as InstanceType<typeof HttpStatusError>
        expect(httpErr.status).toBe(429)
        expect(httpErr.retryAfterMs).toBe(90_000)
      }
    } finally {
      close()
    }
  }, 20_000)

  it("404 不带 Retry-After 时 retryAfterMs 是 undefined（不退避到 8 小时）", async () => {
    const { url, close } = await startStatusServer(404, {})
    allowTrustedEndpoint(url)

    const { getFeedContent } = await import("../rss/fetch-cache")
    const { HttpStatusError } = await import("../rss/parser")
    try {
      await getFeedContent(url).then(
        () => { throw new Error("应当失败") },
        (err) => {
          expect(err).toBeInstanceOf(HttpStatusError)
          expect((err as InstanceType<typeof HttpStatusError>).status).toBe(404)
          expect((err as InstanceType<typeof HttpStatusError>).retryAfterMs).toBeUndefined()
        },
      )
    } finally {
      close()
    }
  }, 20_000)

  it("503 + HTTP-date 形式的 Retry-After 也能解析", async () => {
    const when = new Date(Date.now() + 120_000).toUTCString()
    const { url, close } = await startStatusServer(503, { "Retry-After": when })
    allowTrustedEndpoint(url)

    const { getFeedContent } = await import("../rss/fetch-cache")
    const { HttpStatusError } = await import("../rss/parser")
    try {
      await getFeedContent(url).then(
        () => { throw new Error("应当失败") },
        (err) => {
          const ms = (err as InstanceType<typeof HttpStatusError>).retryAfterMs
          expect(ms).toBeDefined()
          // HTTP-date 精度只到秒，允许几秒误差
          expect(ms!).toBeGreaterThan(100_000)
          expect(ms!).toBeLessThanOrEqual(120_000)
        },
      )
    } finally {
      close()
    }
  }, 20_000)
})
