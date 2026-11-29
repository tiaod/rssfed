import http from "node:http"
import { afterAll, describe, expect, it } from "vitest"

/**
 * SSRF 地址闸门。
 *
 * 设计参考 Miniflux 的 `Dialer.Control`：校验必须发生在「已解析出 IP、尚未建连」那一刻，
 * 这样被检查的 IP 与真正连接的 IP 是同一个，DNS rebinding 绕不过去。Node 里对应的位置是
 * `lookup` 回调（见 rss/ssrf-guard.ts 的头部注释）。
 *
 * 这个文件钉住三件事：
 *  1. 常规私网/保留地址全部拦下；
 *  2. **把 IPv4 藏在 IPv6 里的写法也拦下**（`BlockList` 自己认不出 `::ffff:127.0.0.1`，
 *     实测 check 返回 false，所以必须单独处理）；
 *  3. 真正建立连接时，`lookup` 钩子确实生效（而不是只有个没人调用的函数）。
 *
 * ⚠️ 全局 vitest 配置里开着 `SSRF_GUARD_ALLOW_PRIVATE=1`（其它测试要靠 127.0.0.1 的
 * 临时服务），所以这里在导入被测模块**之前**把它清掉，并在文件末尾恢复 —— 否则本文件
 * 会在一个"什么都放行"的配置下自证清白。
 */

const savedFlag = process.env.SSRF_GUARD_ALLOW_PRIVATE
delete process.env.SSRF_GUARD_ALLOW_PRIVATE

const { allowTrustedEndpoint, assertFetchableUrl, guardedHttpAgent, isBlockedIp } = await import("../rss/ssrf-guard")

afterAll(() => {
  if (savedFlag === undefined) delete process.env.SSRF_GUARD_ALLOW_PRIVATE
  else process.env.SSRF_GUARD_ALLOW_PRIVATE = savedFlag
})

describe("isBlockedIp", () => {
  it.each([
    ["127.0.0.1", "环回"],
    ["10.1.2.3", "私网 A"],
    ["172.16.5.4", "私网 B"],
    ["192.168.1.1", "私网 C"],
    ["169.254.169.254", "链路本地 / 云元数据"],
    ["100.64.0.1", "CGNAT（RFC 6598）"],
    ["0.0.0.0", "未指定"],
    ["240.0.0.1", "保留"],
    ["192.0.0.192", "Oracle 元数据"],
    ["198.18.0.1", "基准测试段"],
  ])("拦截 %s（%s）", (ip) => {
    expect(isBlockedIp(ip)).toBe(true)
  })

  it.each([
    ["::1", "IPv6 环回"],
    ["fc00::1", "唯一本地地址"],
    ["fe80::1", "IPv6 链路本地"],
    ["ff02::1", "IPv6 组播"],
  ])("拦截 %s（%s）", (ip) => {
    expect(isBlockedIp(ip)).toBe(true)
  })

  it.each([
    ["8.8.8.8"],
    ["1.1.1.1"],
    ["2606:4700:4700::1111"],
  ])("放行公网地址 %s", (ip) => {
    expect(isBlockedIp(ip)).toBe(false)
  })

  it("拦截把 IPv4 藏进 IPv6 的写法", () => {
    // BlockList 直接 check 这几类会返回 false（实测），所以必须拆出内嵌 IPv4 再判
    expect(isBlockedIp("::ffff:127.0.0.1")).toBe(true)
    expect(isBlockedIp("::ffff:7f00:1")).toBe(true) // 127.0.0.1 的十六进制写法
    expect(isBlockedIp("64:ff9b::7f00:1")).toBe(true) // NAT64 映射到 127.0.0.1
    expect(isBlockedIp("64:ff9b::a00:1")).toBe(true) // NAT64 映射到 10.0.0.1
    expect(isBlockedIp("2002:7f00:1::")).toBe(true) // 6to4 内嵌 127.0.0.1
  })

  it("不是 IP 字面量时按不安全处理（避免静默放行）", () => {
    expect(isBlockedIp("example.com")).toBe(true)
  })
})

describe("assertFetchableUrl", () => {
  it("拒绝直接写内网 IP 的地址", async () => {
    // 这类请求不会走 lookup（Node 直接把 IP 拿去 connect），必须在这里挡
    await expect(assertFetchableUrl("http://127.0.0.1:5984/")).rejects.toThrow(/内网|保留/)
    await expect(assertFetchableUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/内网|保留/)
    await expect(assertFetchableUrl("http://[::1]:5984/")).rejects.toThrow(/内网|保留/)
  })

  it("拒绝 localhost 之类会解析到环回的域名", async () => {
    await expect(assertFetchableUrl("http://localhost:1200/")).rejects.toThrow(/内网|保留/)
  })

  it("拒绝非 http/https 协议", async () => {
    await expect(assertFetchableUrl("file:///etc/passwd")).rejects.toThrow(/http/)
    await expect(assertFetchableUrl("ftp://example.com/x")).rejects.toThrow(/http/)
  })

  it("放行公网地址", async () => {
    // 不真正联网，只验证不抛错（8.8.8.8 是 IP 字面量，不触发 DNS）
    await expect(assertFetchableUrl("https://8.8.8.8/feed.xml")).resolves.toBeUndefined()
  })
})

describe("guardedHttpAgent", () => {
  it("真正建连时拦下内网目标（lookup 钩子生效）", async () => {
    // 这是最关键的一条：证明防护接在了真实连接路径上，而不只是一个没人调用的函数
    const error = await new Promise<Error | null>((resolve) => {
      const req = http.get("http://localhost:3001/api/health", { agent: guardedHttpAgent }, (res) => {
        res.resume()
        resolve(null)
      })
      req.on("error", (err) => resolve(err))
      req.setTimeout(3000, () => {
        req.destroy()
        resolve(new Error("timeout"))
      })
    })

    expect(error).toBeTruthy()
    expect(error?.message).toMatch(/内网|保留/)
  })
})

describe("可信端点只放行登记的那一个端口", () => {
  it("登记 localhost:1200 之后，同主机的其它端口仍然被拦", async () => {
    // 回归：原先 trustedEndpoints 里同时塞了「裸 hostname」，于是登记自建 RSSHub
    // （RSSHUB_BASE_URL=http://localhost:1200，文档里的推荐配置）等于把 localhost 上
    // 的 CouchDB(5984) / Redis(6379) / SeaweedFS(8888) 一起放行 —— 每个注册用户
    // 都拿到了一个内网探测入口。端口必须参与匹配。
    allowTrustedEndpoint("http://localhost:1200")

    await expect(assertFetchableUrl("http://localhost:1200/smzdm/haowen/1")).resolves.toBeUndefined()
    await expect(assertFetchableUrl("http://localhost:5984/_all_dbs")).rejects.toThrow(/内网|保留/)
    await expect(assertFetchableUrl("http://localhost:6379/")).rejects.toThrow(/内网|保留/)
    await expect(assertFetchableUrl("http://localhost:8888/buckets")).rejects.toThrow(/内网|保留/)
  })

  it("https 端点按 443 归一化，不会顺带放行 http 的默认端口", async () => {
    // 用 127.0.0.1 而不是随便一个不存在的域名：域名解析失败时 isBlockedHost 返回 false
    // （「不能把 DNS 抖动变成源永久不可用」），那样断言会因为「域名压根不存在」而通过，
    // 证明不了端口/协议归一化。用与上一个用例**不同**的主机，避免共享的
    // trustedEndpoints 里已经登记过 http://localhost:1200 干扰本用例。
    allowTrustedEndpoint("https://127.0.0.1:1200")
    await expect(assertFetchableUrl("https://127.0.0.1:1200/feed")).resolves.toBeUndefined()
    // 同一端口的明文服务没被登记：协议进 key 之后必须拦住
    await expect(assertFetchableUrl("http://127.0.0.1:1200/feed")).rejects.toThrow(/内网|保留/)
    // https 的默认端口是 443，不是 1200
    await expect(assertFetchableUrl("https://127.0.0.1/feed")).rejects.toThrow(/内网|保留/)
  })
})
