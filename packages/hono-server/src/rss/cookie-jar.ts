import { CookieJar as ToughCookieJar } from "tough-cookie"

/**
 * 一次抓取请求内的 Cookie 容器（跨重定向用）。
 *
 * ## 为什么需要它
 *
 * 原先 `fetchFeedWithRedirects` 逐跳跟随时**不保存任何 `Set-Cookie`**，等于一个"记不住"
 * 的客户端。而 `https://cn.technode.com/feed` 这类站的真实行为是：
 *
 *   1. `GET /feed` → `301 Location: /feed/`，响应头带 `Set-Cookie: __cf_bm=…`；
 *   2. `GET /feed/` **不带**该 cookie → `403`（Cloudflare 挑战页）；
 *      带上该 cookie → `200 application/rss+xml`。
 *
 * 实测（2026-12-02）：等到一次 301 后用它的 cookie 请求下一跳，4/4 次都是 200；
 * 同一 URL 不带 cookie 则稳定 403。所以"会跳转的 feed 报 403"不是源站拒绝了我们，
 * 而是我们在自己的重定向跟随里把源站发的凭证丢了 —— 浏览器不会这样。
 *
 * 这**不是**绕过访问控制：是源站自己用 301 交出的 cookie，浏览器同款行为（RFC 6265）。
 * Cloudflare 的挑战页本身（`403` + `cf-mitigated: challenge` 且没有任何跳转）照样失败，
 * 本模块不试图破解它（界面侧会单独说明这种情况，见 frontend 的 fetchErrorHint.ts）。
 *
 * ## 为什么用 `tough-cookie` 而不是自己解析
 *
 * 这块的规则比看上去多得多，且**每一条错了都只是静默的抓取失败**，很难在测试里穷举：
 * host-only 与 `Domain` 的差别、后缀必须落在 `.` 边界（`evilexample.com` 不能命中
 * `example.com`）、`Max-Age` 压过 `Expires`、`Path` 的目录默认值与匹配规则、
 * `Secure` 的降级限制、public suffix（`Domain=com` 要拒掉，靠 tldts 的 PSL 数据）……
 * `tough-cookie` 是这件事的事实标准（axios、got、jsdom、fetch-cookie 都在用），
 * 按 RFC 6265 实现并有完整测试。自己写一份等价物只会得到「大部分场景能跑、
 * 边界上悄悄错」的东西 —— 而这里的错误表现是"某个源一直 403"，排查成本极高。
 *
 * 代价：新增一个直接依赖（BSD-3-Clause）。它本来就已经在依赖树里（jsdom 带进来的），
 * 只是从传递依赖升为直接依赖，并没有真正多装一份。
 *
 * ## 作用域
 *
 * **只在一次 fetchFeed 的跳转链内有效**，不跨请求持久化：源站用 cookie 表达的是
 * "这次给跳转目标的通行证"，把它留到下一轮抓取既没依据，也会让行为随时间漂移
 * （`__cf_bm` 的生命期只有 30 分钟，过期后再带只是噪声）。
 *
 * 本文件只是一个极薄的适配层：把 `Set-Cookie` 头的形状（`string | string[]`）
 * 与"解析失败不抛错"这两件事收敛掉，其余语义全交给 `tough-cookie`。
 */

/**
 * 一次抓取内的 cookie 容器。
 *
 * 用法：每收到一个响应就 `store(url, res.headers["set-cookie"])`，
 * 每个请求前用 `headerFor(url)` 取要带的 `Cookie` 头。
 */
export class CookieJar {
  // 为什么要 `loose`：tough-cookie 默认会拒绝"域名不在 public suffix 下"的 cookie。
  // 抓取目标里有大量自建/内网/测试域名（单段主机名如 `http://wiki/feed`、
  // 或本地 `127.0.0.1`），严格模式会把它们全部丢掉，而那正是我们最容易踩到跳转 + cookie
  // 的场景（本地跑的服务经常这么发）。loose 只放宽这一条，其余规则（路径、HostOnly、
  // Max-Age 优先级、Secure 降级）仍然按 RFC 执行。
  private readonly jar = new ToughCookieJar(undefined, { looseMode: true })

  /**
   * 收下响应里的 `Set-Cookie`。
   *
   * `ignoreError`：**抓取不该因为一个畸形响应头而失败**。非 200 也会带 cookie
   *（挑战页自己就发 `__cf_bm`），所以调用方在状态判断之前就该调它。
   */
  store(requestUrl: string, setCookie: string | string[] | undefined): void {
    if (!setCookie) return
    const list = Array.isArray(setCookie) ? setCookie : [setCookie]
    for (const raw of list) {
      try {
        this.jar.setCookieSync(raw, requestUrl, { ignoreError: true })
      } catch {
        // 地址本身不合法（理论上到不了这里：上游都校验过）——丢掉这一次，别影响抓取
      }
    }
  }

  /**
   * 该 URL 该带哪些 cookie（`Name=Value; Name2=Value2`）；一条都没有时返回 undefined。
   *
   * 只发域匹配 + 路径匹配 + 未过期 + （Secure 时要求 https）的那些 —— 规则全在
   * tough-cookie 里，这里不做任何二次判断。
   */
  headerFor(requestUrl: string): string | undefined {
    let value: string
    try {
      value = this.jar.getCookieStringSync(requestUrl)
    } catch {
      // 地址不合法就不带任何 cookie（与"没有可用 cookie"同一个结果）
      return undefined
    }
    return value ? value : undefined
  }
}
