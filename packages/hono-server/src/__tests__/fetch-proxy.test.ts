import { afterEach, describe, expect, it, vi } from "vitest"

/**
 * 抓取代理只认 RSS_FETCH_PROXY，**不能**认 HTTP_PROXY / HTTPS_PROXY。
 *
 * 后者是进程级惯例变量，axios（nano → CouchDB）、AWS SDK、undici 等库都会自动读取：
 * 一旦后端进程里设了 HTTP_PROXY，CouchDB / S3 / ActivityPub 的请求也会被塞进代理，
 * 而且现象很隐蔽（本地请求超时/412 之类），所以这里把它钉成回归测试。
 */

const ENV_KEYS = [
  "RSS_FETCH_PROXY", "rss_fetch_proxy",
  "RSS_FETCH_NO_PROXY", "rss_fetch_no_proxy",
  "RSS_FETCH_PROXY_HOSTS", "rss_fetch_proxy_hosts",
  "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy",
  "NO_PROXY", "no_proxy",
] as const

/** 清空所有代理相关变量，避免受运行环境（CI/本机）影响 */
function clearProxyEnv() {
  for (const key of ENV_KEYS) delete process.env[key]
}

/** 设置指定变量后重新加载 parser（模块级常量在顶层求值，需重置模块注册表） */
async function load(env: Partial<Record<typeof ENV_KEYS[number], string>>) {
  vi.resetModules()
  clearProxyEnv()
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  return await import("../rss/parser")
}

afterEach(clearProxyEnv)

describe("抓取代理环境变量", () => {
  it("配 RSS_FETCH_PROXY 时：agent 生效，非本机地址走代理", async () => {
    const { shouldProxy, httpAgent, httpsAgent } = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })

    expect(httpAgent).toBeDefined()
    expect(httpsAgent).toBeDefined()
    expect(shouldProxy("https://news.ycombinator.com/rss")).toBe(true)
  })

  it("只配 HTTP_PROXY / HTTPS_PROXY 时：不生效，也不会把 CouchDB 等请求塞进代理", async () => {
    const { shouldProxy, httpAgent, httpsAgent } = await load({
      HTTP_PROXY: "http://127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "",
    })

    // 未配置 RSS_FETCH_PROXY 时不走代理。agent 现在恒为「带 SSRF 校验的直连 agent」
    // （不再是 undefined，见 rss/ssrf-guard.ts），所以断言的是"不是代理 agent"。
    expect(httpAgent?.constructor.name).not.toMatch(/Proxy/)
    expect(httpsAgent?.constructor.name).not.toMatch(/Proxy/)
    expect(shouldProxy("https://news.ycombinator.com/rss")).toBe(false)
    expect(shouldProxy("http://localhost:5984/rssfed")).toBe(false)
  })

  it("默认绕过本机：本地 RSSHub 不会被丢给代理", async () => {
    const { shouldProxy } = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })

    expect(shouldProxy("http://localhost:1200/acfun/article/110")).toBe(false)
    expect(shouldProxy("http://127.0.0.1:1200/feed")).toBe(false)
    expect(shouldProxy("http://[::1]:1200/feed")).toBe(false)
    expect(shouldProxy("https://example.com/feed")).toBe(true)
  })

  it("RSS_FETCH_NO_PROXY 可覆盖默认值（空前缀/子域写法都支持）", async () => {
    const { shouldProxy } = await load({
      RSS_FETCH_PROXY: "http://127.0.0.1:7890",
      RSS_FETCH_NO_PROXY: ".internal,example.com",
    })

    expect(shouldProxy("http://wiki.internal/feed")).toBe(false)
    expect(shouldProxy("https://example.com/feed")).toBe(false)
    expect(shouldProxy("https://elsewhere.com/feed")).toBe(true)
  })

  it("未配置代理时 shouldProxy 恒为 false", async () => {
    const { shouldProxy, httpAgent, httpsAgent } = await load({})

    // agent 恒为「带 SSRF 校验的直连 agent」（不再是 undefined，见 rss/ssrf-guard.ts）
    expect(httpAgent?.constructor.name).not.toMatch(/Proxy/)
    expect(httpsAgent?.constructor.name).not.toMatch(/Proxy/)
    expect(shouldProxy("https://news.ycombinator.com/rss")).toBe(false)
  })
})

/**
 * 走哪条链路**只由配置决定**，失败不自动换另一条。
 *
 * 旧版是「先试一条、网络级失败再换另一条，并按域名记住哪条走通过」。那套机制让实际
 * 走哪条链路取决于这台机器此前的失败经验：配置、日志、行为三者对不上，代理挂死时
 * 还会静默回落直连把故障藏起来。现在删掉了，行为由 `shouldProxy` 一次定死。
 */
describe("失败不自动换链路", () => {
  const servers: import("node:http").Server[] = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  })

  /** 起一个本地 RSS 服务，返回它的地址 */
  async function serveRss(): Promise<string> {
    const http = await import("node:http")
    const server = http.createServer((_, res) => {
      res.writeHead(200, { "Content-Type": "application/rss+xml" })
      res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>本地源</title><item><title>条目一</title><guid>g1</guid></item></channel></rss>`)
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as import("node:net").AddressInfo).port
    return `http://127.0.0.1:${port}/feed`
  }

  it("走代理的域名即使代理连不上也不回落直连（抓取直接失败）", async () => {
    const url = await serveRss()
    // 死代理（端口 1 必然 ECONNREFUSED）+ 让本机也走代理（默认是绕过本机）
    const parser = await load({
      RSS_FETCH_PROXY: "http://127.0.0.1:1",
      RSS_FETCH_NO_PROXY: "notlocalhost",
    })
    expect(parser.shouldProxy(url)).toBe(true)

    // 目标站其实活着，但因为配置指定走代理而代理是死的 → 必须失败，不能偷跑直连
    await expect(parser.parseFeedUrl(url)).rejects.toThrow()
  })

  it("没有代理时不回退（直连失败就是失败）", async () => {
    const parser = await load({})
    await expect(parser.parseFeedUrl("http://127.0.0.1:1/feed")).rejects.toThrow()
  })

  it("只尝试配置指定的那一条链路", async () => {
    const proxy = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })
    const proxyCalls: boolean[] = []
    await proxy.withRouteDecision("https://example.com/feed", async (useProxy: boolean) => {
      proxyCalls.push(useProxy)
      throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" })
    }).catch(() => {})
    expect(proxyCalls).toEqual([true])

    const direct = await load({})
    const directCalls: boolean[] = []
    await direct.withRouteDecision("https://example.com/feed", async (useProxy: boolean) => {
      directCalls.push(useProxy)
      throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" })
    }).catch(() => {})
    expect(directCalls).toEqual([false])
  })
})

/** `RSS_FETCH_PROXY_HOSTS`：只有名单内域名走代理，其余直连且失败不回退。 */
describe("RSS_FETCH_PROXY_HOSTS 按域名指定", () => {
  it("只有名单内域名走代理", async () => {
    const { shouldProxy } = await load({
      RSS_FETCH_PROXY: "http://127.0.0.1:7890",
      RSS_FETCH_PROXY_HOSTS: "news.ycombinator.com, .google.com",
    })

    expect(shouldProxy("https://news.ycombinator.com/rss")).toBe(true)
    expect(shouldProxy("https://www.google.com/feed")).toBe(true)
    // 名单外的能直连就直连，失败也不换链路
    expect(shouldProxy("https://techcrunch.com/feed/")).toBe(false)
    expect(shouldProxy("https://github.com/feed")).toBe(false)
  })

  it("名单不影响本机绕过的优先级（NO_PROXY 仍然生效）", async () => {
    const { shouldProxy } = await load({
      RSS_FETCH_PROXY: "http://127.0.0.1:7890",
      RSS_FETCH_PROXY_HOSTS: "localhost,127.0.0.1",
    })

    // 即使在名单里，本机地址也被 NO_PROXY 拦下 —— 否则本地 RSSHub 会被丢进代理
    expect(shouldProxy("http://localhost:1200/acfun/article/110")).toBe(false)
  })

  it("留空表示不限制（配了代理就是全局代理）", async () => {
    const { shouldProxy } = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })

    expect(shouldProxy("https://techcrunch.com/feed/")).toBe(true)
    expect(shouldProxy("https://news.ycombinator.com/rss")).toBe(true)
  })

  it("没配代理时名单不起作用", async () => {
    const { shouldProxy } = await load({ RSS_FETCH_PROXY_HOSTS: "news.ycombinator.com" })

    expect(shouldProxy("https://news.ycombinator.com/rss")).toBe(false)
  })
})

/** 订阅源是文本：不带 Accept-Encoding 会一直拿未压缩全文；带验证器则内容没变时只回 304。 */
describe("条件请求与响应压缩", () => {
  const servers: import("node:http").Server[] = []

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  })

  /** 起一个自定义行为的本地 HTTP 服务，返回 feed 地址 */
  async function serve(handler: import("node:http").RequestListener): Promise<string> {
    const http = await import("node:http")
    const server = http.createServer(handler)
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as import("node:net").AddressInfo).port
    return `http://127.0.0.1:${port}/feed`
  }

  const RSS = `<?xml version="1.0"?><rss version="2.0"><channel><title>本地源</title><item><title>条目一</title><guid>g1</guid></item></channel></rss>`

  it("请求带 Accept-Encoding，gzip 响应能正确解压", async () => {
    const zlib = await import("node:zlib")
    let acceptEncoding = ""
    const url = await serve((req, res) => {
      acceptEncoding = String(req.headers["accept-encoding"] ?? "")
      res.writeHead(200, { "Content-Type": "application/rss+xml", "Content-Encoding": "gzip" })
      res.end(zlib.gzipSync(Buffer.from(RSS)))
    })

    const parser = await load({})
    const feed = await parser.parseFeedUrl(url)

    expect(acceptEncoding).toContain("gzip")
    expect(feed.title).toBe("本地源")
    expect(feed.items[0]?.title).toBe("条目一")
  })

  it("带 ETag 条件请求命中 304 时返回 notModified，不再返回正文", async () => {
    const url = await serve((req, res) => {
      if (req.headers["if-none-match"] === '"v1"') {
        res.writeHead(304, { ETag: '"v1"' })
        res.end()
        return
      }
      res.writeHead(200, { "Content-Type": "application/rss+xml", ETag: '"v1"' })
      res.end(RSS)
    })

    const parser = await load({})
    const first = await parser.fetchParsedFeed(url)
    if (first.notModified) throw new Error("首次抓取不应该拿到 304")
    expect(first.feed.title).toBe("本地源")
    expect(first.etag).toBe('"v1"')

    const second = await parser.fetchParsedFeed(url, { etag: first.etag })
    expect(second.notModified).toBe(true)
  })
})
