import { afterEach, describe, expect, it, vi } from "vitest"
import { MAX_PROXY_HOSTS, ProxyHostsError, normalizeProxyHosts, resolveProxyHosts } from "../rss/proxy-hosts"

/**
 * 代理域名名单的校验与优先级。
 *
 * 三件事必须钉死：归一化规则（和 parser 的匹配方式一致）、
 * 「null 与空数组语义不同」（前者回退 env，后者是有效的"不限制"）、
 * 以及数据库优先于环境变量。
 */

describe("normalizeProxyHosts", () => {
  it("接受主机名，去重并保持顺序", () => {
    expect(normalizeProxyHosts(["huggingface.co", "news.ycombinator.com", "huggingface.co"]))
      .toEqual(["huggingface.co", "news.ycombinator.com"])
  })

  it("统一小写、去掉首尾空白", () => {
    expect(normalizeProxyHosts(["  HuggingFace.CO  "])).toEqual(["huggingface.co"])
  })

  it("前导点写法归一化成裸主机名（与 env 的写法互通）", () => {
    // env 里写 .example.com，界面上存成 example.com，两者匹配行为必须一致
    expect(normalizeProxyHosts([".example.com"])).toEqual(["example.com"])
  })

  it("保留 * （表示不限制）", () => {
    expect(normalizeProxyHosts(["*"])).toEqual(["*"])
  })

  it("null 表示恢复默认（删掉数据库配置）", () => {
    expect(normalizeProxyHosts(null)).toBeNull()
  })

  it("空数组是有效配置，不等于 null", () => {
    expect(normalizeProxyHosts([])).toEqual([])
  })

  it("拒绝完整 URL：粘整条订阅地址是最常见的手误", () => {
    // 带协议或路径都该报错，而不是猜出主机名
    expect(() => normalizeProxyHosts(["https://huggingface.co/blog/feed.xml"])).toThrow(ProxyHostsError)
    expect(() => normalizeProxyHosts(["huggingface.co/feed"])).toThrow(ProxyHostsError)
    expect(() => normalizeProxyHosts(["huggingface.co:443"])).toThrow(ProxyHostsError)
  })

  it("拒绝空项、非字符串与非法主机名", () => {
    expect(() => normalizeProxyHosts([""])).toThrow(/空项/)
    expect(() => normalizeProxyHosts(["   "])).toThrow(/空项/)
    expect(() => normalizeProxyHosts([123])).toThrow(/字符串/)
    expect(() => normalizeProxyHosts(["not a host"])).toThrow(/合法的主机名/)
    expect(() => normalizeProxyHosts(["-bad.com"])).toThrow(/合法的主机名/)
  })

  it("超量拒绝（防御性上限）", () => {
    const many = Array.from({ length: MAX_PROXY_HOSTS + 1 }, (_, i) => `h${i}.com`)
    expect(() => normalizeProxyHosts(many)).toThrow(new RegExp(`最多 ${MAX_PROXY_HOSTS} 项`))
  })

  it("非数组拒绝", () => {
    expect(() => normalizeProxyHosts("huggingface.co")).toThrow(ProxyHostsError)
  })
})

describe("resolveProxyHosts：数据库优先于环境变量", () => {
  it("数据库为 null 时回退环境变量", () => {
    expect(resolveProxyHosts(null, ["huggingface.co"])).toEqual(["huggingface.co"])
    expect(resolveProxyHosts(undefined, ["a.com"])).toEqual(["a.com"])
  })

  it("数据库有值时忽略环境变量", () => {
    // 这是本次改动的核心：界面上改了就以界面为准，不能出现双源不一致
    expect(resolveProxyHosts(["only-db.com"], ["from-env.com"])).toEqual(["only-db.com"])
  })

  it("数据库中空数组表示不限制，不会掉回环境变量", () => {
    // 若把空数组也当成「未配置」，管理员清空名单后 env 里的旧值会偷偷回来
    expect(resolveProxyHosts([], ["from-env.com"])).toEqual([])
  })

  it("返回副本，避免调用方改写内部状态", () => {
    const stored = ["a.com"]
    const out = resolveProxyHosts(stored, [])
    out.push("b.com")
    expect(stored).toEqual(["a.com"])
  })
})

/**
 * 运行时注入：管理员保存后抓取层立即改用它，不需要重启。
 */
describe("setProxyHosts 注入生效", () => {
  const ENV_KEYS = ["RSS_FETCH_PROXY", "RSS_FETCH_NO_PROXY", "RSS_FETCH_PROXY_HOSTS"] as const

  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k]
  })

  async function load(env: Record<string, string>) {
    vi.resetModules()
    for (const k of ENV_KEYS) delete process.env[k]
    for (const [k, v] of Object.entries(env)) process.env[k] = v
    return await import("../rss/parser")
  }

  it("注入后 shouldProxy 立刻按新名单判定", async () => {
    const parser = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })

    // 未注入：名单为空 = 不限制，全部走代理
    expect(parser.shouldProxy("https://techcrunch.com/feed/")).toBe(true)

    parser.setProxyHosts(["huggingface.co"])
    expect(parser.shouldProxy("https://huggingface.co/blog/feed.xml")).toBe(true)
    expect(parser.shouldProxy("https://techcrunch.com/feed/")).toBe(false)

    // 再改一次：应覆盖上一次的名单，而不是叠加
    parser.setProxyHosts(["techcrunch.com"])
    expect(parser.shouldProxy("https://huggingface.co/blog/feed.xml")).toBe(false)
    expect(parser.shouldProxy("https://techcrunch.com/feed/")).toBe(true)
  })

  it("注入空数组 = 不限制（全部走代理）", async () => {
    const parser = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })
    parser.setProxyHosts([])
    expect(parser.shouldProxy("https://anything.example.com/feed")).toBe(true)
  })

  it("传 null 回退环境变量那份", async () => {
    const parser = await load({
      RSS_FETCH_PROXY: "http://127.0.0.1:7890",
      RSS_FETCH_PROXY_HOSTS: "env-only.com",
    })
    parser.setProxyHosts(["db-only.com"])
    expect(parser.shouldProxy("https://env-only.com/feed")).toBe(false)

    parser.setProxyHosts(null)
    expect(parser.shouldProxy("https://env-only.com/feed")).toBe(true)
    expect(parser.shouldProxy("https://db-only.com/feed")).toBe(false)
  })

  it("本机地址永远不走代理，即便在名单里", async () => {
    const parser = await load({ RSS_FETCH_PROXY: "http://127.0.0.1:7890" })
    parser.setProxyHosts(["localhost", "127.0.0.1"])
    // NO_PROXY 优先级高于名单：否则本地 RSSHub 会被丢进代理
    expect(parser.shouldProxy("http://localhost:1200/acfun/article/110")).toBe(false)
  })
})
