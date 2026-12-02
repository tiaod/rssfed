import { describe, expect, it } from "vitest"
import { CookieJar } from "../rss/cookie-jar"

/**
 * 抓取跳转链里的 cookie 容器。
 *
 * ## 这组用例守的是什么
 *
 * `fetchFeed` 原先逐跳跟随重定向但**不保存任何 Set-Cookie**，等于一个记不住东西的客户端。
 * 而 `https://cn.technode.com/feed` 的真实行为是：
 *
 *   1. `GET /feed` → `301 /feed/`，响应头带 `Set-Cookie: __cf_bm=…`；
 *   2. `GET /feed/` 不带该 cookie → `403`（Cloudflare 挑战页）；带上 → `200 application/rss+xml`。
 *
 * 实测（2026-12-02）等到一次 301 后用它的 cookie 请求下一跳，4/4 次 200；
 * 同一地址不带 cookie 稳定 403。也就是说"会跳转的 feed 报 403"的根因在我们这一侧。
 *
 * ## 为什么这些用例看起来"在测 tough-cookie"
 *
 * 是有意的。cookie 语义（host-only、Domain 后缀边界、Path 匹配、Max-Age 压过 Expires、
 * Secure 降级、public suffix）**全部由 `tough-cookie` 实现**，本模块只是把
 * `Set-Cookie` 头的形状与"解析失败不抛错"收敛掉。所以这里断言的是**我们依赖的契约**：
 * 一条具体的 `Set-Cookie` 输入，应该产生一条具体的 `Cookie` 输出。
 *
 * 这类断言的价值在于**升级时报警**：`tough-cookie` 大版本更新若改了 `looseMode` 语义、
 * 或改了 `getCookieStringSync` 的行为，这里会变红。它不重复测库的内部实现
 * （比如不去断言它怎么解析日期），只钉"我们的抓取链路依赖的那部分行为"。
 *
 * 端到端那条（301 拿到 cookie 再靠它通过下一跳）在 `fetch-redirect-cookie.test.ts`，
 * 从真实 `fetchFeed` 入口验证，两者分工不同。
 */

const FEED = "https://cn.technode.com/feed"
const FEED_SLASH = "https://cn.technode.com/feed/"

describe("CookieJar：跨跳携带（本 bug 的核心）", () => {
  it("301 下发的 cookie 会带在下一跳上", () => {
    const jar = new CookieJar()
    expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
    // 与真实响应头同形（cn.technode.com 的 __cf_bm 就是这么发的）。
    //
    // ⚠️ `Expires` 必须写成**相对当前时间**的将来，不能钉死日期：写成固定日期的那一版
    // 在过了那天之后会静默变红（本用例就踩过——钉了 `2026-12-02T12:16:53Z`，
    // 当天 20:20 跑就因"已过期"而失败）。tough-cookie 用真实时钟，测试里没有假时钟。
    const soon = new Date(Date.now() + 30 * 60 * 1000).toUTCString()
    jar.store(
      FEED,
      `__cf_bm=abc123; HttpOnly; SameSite=None; Partitioned; Secure; Path=/; Domain=cn.technode.com; Expires=${soon}`,
    )
    expect(jar.headerFor(FEED_SLASH)).toBe("__cf_bm=abc123")
  })

  it("多条 Set-Cookie 用数组传入时逐条收下，最终用 `; ` 连接", () => {
    const jar = new CookieJar()
    jar.store(FEED, ["a=1", "b=2"])
    expect(jar.headerFor(FEED_SLASH)).toBe("a=1; b=2")
  })

  it("没有 Set-Cookie 时保持为空", () => {
    const jar = new CookieJar()
    jar.store(FEED, undefined)
    jar.store(FEED, [])
    expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
  })
})

describe("CookieJar：作用域（错了就会把凭证发给别人）", () => {
  it("host-only cookie 不发给子域", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1")
    expect(jar.headerFor(FEED_SLASH)).toBe("a=1")
    expect(jar.headerFor("https://feeds.cn.technode.com/x")).toBeUndefined()
  })

  it("带 Domain 的 cookie 才发给子域", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Domain=technode.com")
    expect(jar.headerFor("https://www.technode.com/x")).toBe("a=1")
  })

  it("后缀相似但不是子域时不发（evilexample.com 不命中 example.com）", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Domain=technode.com")
    expect(jar.headerFor("https://eviltechnode.com/x")).toBeUndefined()
  })

  it("https 设下的 Secure cookie 不发给明文 http", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Secure")
    expect(jar.headerFor("http://cn.technode.com/feed/")).toBeUndefined()
    expect(jar.headerFor(FEED_SLASH)).toBe("a=1")
  })

  it("Path 不匹配时不发", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Path=/admin")
    expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
    expect(jar.headerFor("https://cn.technode.com/admin/x")).toBe("a=1")
  })

  it("Domain 与请求主机无关时整条丢掉（中间跳是 CDN 塞别人的 cookie）", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Domain=evil.com")
    expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
  })

  it("public suffix（Domain=com）被拒", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Domain=com")
    expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
  })
})

describe("CookieJar：有效期与覆盖", () => {
  it("Max-Age 换算成到期时刻，过期后不再发送", () => {
    const jar = new CookieJar()
    const before = Date.now()
    jar.store(FEED, "a=1; Max-Age=1; Path=/")
    // 刚存下时可用
    expect(jar.headerFor(FEED_SLASH)).toBe("a=1")
    // 等到过期：tough-cookie 用真实时钟，所以这里等到 >1s
    const waitMs = Math.max(0, before + 1100 - Date.now())
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
        resolve()
      }, waitMs)
    })
  }, 10_000)

  it("Max-Age=0 表示删除，同名 cookie 被撤掉", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=1; Path=/")
    expect(jar.headerFor(FEED_SLASH)).toBe("a=1")
    jar.store(FEED, "a=; Max-Age=0; Path=/")
    expect(jar.headerFor(FEED_SLASH)).toBeUndefined()
  })

  it("同名同域同路径后写入的覆盖前者", () => {
    const jar = new CookieJar()
    jar.store(FEED, "a=old")
    jar.store(FEED, "a=new")
    expect(jar.headerFor(FEED_SLASH)).toBe("a=new")
  })

  it("Max-Age 压过 Expires（RFC 6265 §5.3）", () => {
    const jar = new CookieJar()
    // Expires 是过去（本该立刻过期），但 Max-Age 说 600 秒后 —— 应以后者为准
    jar.store(FEED, "a=1; Max-Age=600; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/")
    expect(jar.headerFor(FEED_SLASH)).toBe("a=1")
  })
})

describe("CookieJar：坏输入不让抓取失败", () => {
  it("畸形 Set-Cookie 不抛错（抓取不该因为一个坏响应头而整体失败）", () => {
    const jar = new CookieJar()
    // 这些是真实见过的畸形形态。**不断言它们被"丢弃"** —— 按 Cookie 头语法，
    // `novalue` 其实是合法的 nameless cookie（key 为空、value 为 "novalue"），
    // 该不该留是 tough-cookie 的判断，不是我们的。这里只钉「不抛错」，
    // 因为我们的职责边界就到这里（见 cookie-jar.ts：畸形输入不让抓取失败）。
    for (const bad of ["", "novalue", "=empty", ";;;", "a=1; Domain=;"]) {
      expect(() => jar.store(FEED, bad)).not.toThrow()
    }
  })

  it("非法 URL 时 store/headerFor 都不抛错", () => {
    const jar = new CookieJar()
    expect(() => jar.store("not a url", "a=1")).not.toThrow()
    expect(jar.headerFor("not a url")).toBeUndefined()
  })

  it("坏的地址不影响同一批里合法的条目", () => {
    const jar = new CookieJar()
    // 第二个地址非法会让那次 store 被吞掉，但第一条照常生效
    jar.store(FEED, ["good=1"])
    jar.store("not a url", "bad=1")
    expect(jar.headerFor(FEED_SLASH)).toBe("good=1")
  })

  it("单段主机名（内网/本地自建）在 loose 下仍能工作", () => {
    // 严格模式会因"不在 public suffix 下"把它丢掉；抓本地自建服务时很常见
    const jar = new CookieJar()
    jar.store("http://wiki/feed", "a=1")
    expect(jar.headerFor("http://wiki/x")).toBe("a=1")
  })
})
