import http from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * **会跳转的 feed 报 403** —— 跳转链上没有带走 `Set-Cookie`。
 *
 * ## 现象
 *
 * `https://cn.technode.com/feed` 加进订阅后稳定报 `HTTP 403`，浏览器打开同一个地址却正常。
 *
 * ## 原因（2026-12-02 实测）
 *
 * 该站的真实行为：
 *
 *   - `GET /feed`  → `301 Location: /feed/`，响应头带 `Set-Cookie: __cf_bm=…`；
 *   - `GET /feed/` **不带**这个 cookie → `403`（Cloudflare 挑战页）；
 *     带上 → `200 application/rss+xml`。
 *
 * 而 `fetchFeedWithRedirects` 逐跳跟随时一个 `Set-Cookie` 都不保存，所以第二跳永远
 * 拿不到那张通行证。对照实测：等到一次 301 后用它的 cookie 请求下一跳，4/4 次 200；
 * 同一地址不带 cookie 则稳定 403。所以不是源站拒绝了我们，是我们自己把凭证丢了。
 *
 * ## 为什么用本地服务复刻，而不是直接请求那个站
 *
 * 单测不能依赖外网（CI 无网、源站行为随时会变、还会真的去打人家）。但**必须**走
 * 真实的 `fetchFeed` 入口 —— 这是本次 bug 的教训：`CookieJar` 单独写对了很容易，
 * 而需求是「抓取链路真的用上了它」。所以这里用一个会 301 + Set-Cookie 的本地源站，
 * 断言最终拿到 200 与正文；把 parser 里那行 `headers["Cookie"] = cookie` 删掉，
 * 这条用例立刻变红（已验证）。
 *
 * ## 为什么不试图通过 Cloudflare 挑战本身
 *
 * 挑战页（`403` + `cf-mitigated: challenge`，**没有任何跳转**）在这里同样是失败 ——
 * 那是对方的访问控制，不该被绕过。本用例守的只是「源站自己用 301 交出的 cookie」，
 * 浏览器同款行为（RFC 6265）。
 */

process.env.SSRF_GUARD_ALLOW_PRIVATE = "1"

const XML = '<?xml version="1.0"?><rss version="2.0"><channel>'
  + "<title>technode</title>"
  + "<item><title>hi</title><guid>g1</guid><description>d</description></item>"
  + "</channel></rss>"

const TOKEN = "__cf_bm=abc123"

/** 一次请求的记录，供断言「第二跳确实带了 cookie」 */
interface Hop {
  path: string
  cookie?: string
}

let hops: Hop[] = []
let server: http.Server
let basePort = 0

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hops.push({
      path: req.url ?? "",
      ...(req.headers.cookie ? { cookie: req.headers.cookie } : {}),
    })

    // 复刻 cn.technode.com：无斜杠地址 301 到带斜杠，同时下发通行证。
    //
    // 真实源站在 https 上会带 `Secure`，这里刻意**不带**：本服务跑在明文 http 上，
    // 而 cookie-jar 会拒绝把 Secure cookie 发回 http（浏览器同款行为）。
    // 那个规则由 cookie-jar.test.ts 单独钉，不要在这里靠真源站的头去"顺便"验证。
    if (req.url === "/feed") {
      res.writeHead(301, {
        Location: "/feed/",
        "Set-Cookie": `${TOKEN}; Path=/; HttpOnly; SameSite=None`,
      })
      res.end()
      return
    }
    // 带斜杠的地址：没带那张 cookie 就当挑战页拒绝
    if (req.url === "/feed/") {
      if ((req.headers.cookie ?? "").includes(TOKEN)) {
        res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" })
        res.end(XML)
        return
      }
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8", "cf-mitigated": "challenge" })
      res.end("<html><title>Just a moment...</title></html>")
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  basePort = (server.address() as { port: number }).port

  const { allowTrustedEndpoint } = await import("../rss/ssrf-guard")
  allowTrustedEndpoint(`http://127.0.0.1:${basePort}`)
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe("跳转链保留 Set-Cookie", () => {
  it("301 下发 cookie、下一跳靠它才放行时，能拿到正文", async () => {
    hops = []
    const { fetchFeed } = await import("../rss/parser")
    const result = await fetchFeed(`http://127.0.0.1:${basePort}/feed`)

    expect(result.notModified).toBe(false)
    expect((result as { content: string }).content).toContain("<title>technode</title>")

    // 两跳：先 /feed（301），再 /feed/（200）
    expect(hops.map((h) => h.path)).toEqual(["/feed", "/feed/"])
    // 关键断言：第二跳带上了第一跳给的 cookie
    expect(hops[1]!.cookie).toContain(TOKEN)
    // 第一跳本来就没有 cookie 可带
    expect(hops[0]!.cookie).toBeUndefined()
  }, 20_000)

  it("没有通行证的源站照常失败：cookie 不会把 403 变成通过", async () => {
    hops = []
    const { fetchFeed } = await import("../rss/parser")
    // 直接打带斜杠的地址：这里没有任何 301 可拿 cookie，必须还是 403
    await expect(fetchFeed(`http://127.0.0.1:${basePort}/feed/`)).rejects.toMatchObject({ status: 403 })
    expect(hops.map((h) => h.path)).toEqual(["/feed/"])
  }, 20_000)

  it("cookie 不跨请求泄漏：第二次抓取仍然从空 jar 开始", async () => {
    hops = []
    const { fetchFeed } = await import("../rss/parser")
    await fetchFeed(`http://127.0.0.1:${basePort}/feed`)
    await fetchFeed(`http://127.0.0.1:${basePort}/feed`)
    // 两次抓取各两跳，每次第一跳都不该带上一轮留下的 cookie
    expect(hops.map((h) => h.path)).toEqual(["/feed", "/feed/", "/feed", "/feed/"])
    expect(hops[0]!.cookie).toBeUndefined()
    expect(hops[2]!.cookie).toBeUndefined()
  }, 20_000)
})
