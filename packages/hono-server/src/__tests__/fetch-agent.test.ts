import http from "node:http"
import { describe, expect, it } from "vitest"

/**
 * 直连抓取必须走**带 SSRF 校验的 agent**。
 *
 * ## 这条测试挡的是什么
 *
 * `rss/ssrf-guard.ts` 的整套防 DNS rebinding 机制都挂在 `guardedHttpAgent` /
 * `guardedHttpsAgent` 的 `lookup` 钩子上，文档也写着「语义与 Miniflux 的 `Dialer.Control`
 * 一致」。但 `requestOnce` 原先写的是：
 *
 *     const agent = useProxy ? (isHttps ? httpsAgent : httpAgent) : undefined
 *
 * 没配 `RSS_FETCH_PROXY`（自建常态）时 `useProxy` 恒为 false，于是 `agent` 是 `undefined`
 * —— Node 用全局 agent 发请求，**`guardLookup` 一次都不会被调用**。整套防护是死代码，
 * 直连路径上只剩 `assertFetchableUrl()` 那次「先解析、再请求」的检查（正是 ssrf-guard.ts
 * 开头批评的 TOCTOU 写法：DNS rebinding 可以第一次解析到公网、第二次解析到内网）。
 *
 * 当时的实测输出是 `guardPaths= 0  defaultGlobalAgentPaths= 1`，所以这里的断言就是
 * 「guard 路径必须被走到，全局 agent 必须不被走到」。
 *
 * ## 为什么不直接请求内网地址来断言
 *
 * 会断言成「反正被拦了就对了」—— 但前置检查 `assertFetchableUrl` 本来就会拦内网地址，
 * 那样测试即使 agent 没接上也照样通过（假绿）。必须观察**连接实际走了哪条 agent**。
 */

// 本文件自带一个本地 HTTP 服务，需要放行环回（vitest 全局已开，这里显式不依赖它）
process.env.SSRF_GUARD_ALLOW_PRIVATE = "1"

const { allowTrustedEndpoint, guardedHttpAgent } = await import("../rss/ssrf-guard")

function startServer(body: string): Promise<{ port: number, close: () => void }> {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/rss+xml; charset=utf-8" })
      res.end(body)
    })
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: (server.address() as { port: number }).port,
        close: () => server.close(),
      })
    })
  })
}

/** 统计某条 agent 的 createConnection 被调用了几次（包一层后还原） */
function countConnections(agent: http.Agent): { get: () => number, restore: () => void } {
  let calls = 0
  const original = (agent as unknown as { createConnection: (...args: unknown[]) => unknown }).createConnection
  ;(agent as unknown as { createConnection: unknown }).createConnection = function (this: unknown, ...args: unknown[]) {
    calls += 1
    return original.apply(this, args)
  }
  return {
    get: () => calls,
    restore: () => {
      ;(agent as unknown as { createConnection: unknown }).createConnection = original
    },
  }
}

describe("直连抓取走受保护的 agent", () => {
  it("未配置代理时，fetchFeed 的建连走 guardedHttpAgent，不走全局 agent", async () => {
    delete process.env.RSS_FETCH_PROXY
    const xml = '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>'
      + "<item><title>x</title><guid>g</guid><description>d</description></item></channel></rss>"
    const { port, close } = await startServer(xml)
    // 登记为可信端点，免得前置检查把 127.0.0.1 拦掉（本用例测的是 agent 选择，不是闸门）
    allowTrustedEndpoint(`http://127.0.0.1:${port}`)

    const guard = countConnections(guardedHttpAgent)
    const globalAgent = countConnections(http.globalAgent)
    try {
      const { fetchFeed } = await import("../rss/parser")
      const result = await fetchFeed(`http://127.0.0.1:${port}/feed.xml`)

      expect(result.notModified).toBe(false)
      expect((result as { content: string }).content).toContain("<title>t</title>")
      // 关键断言：受保护的 agent 参与了建连，全局 agent 没有
      expect(guard.get()).toBeGreaterThan(0)
      expect(globalAgent.get()).toBe(0)
    } finally {
      guard.restore()
      globalAgent.restore()
      close()
    }
  }, 20_000)
})
