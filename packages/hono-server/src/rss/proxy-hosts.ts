

/**
 * 「哪些域名走抓取代理」名单的校验与归一化（见 rss/parser.ts 的 shouldProxy）。
 *
 * ## 为什么名单要能进数据库
 *
 * 名单原本只有 `RSS_FETCH_PROXY_HOSTS` 一个来源，改一次要动 .env 再重启进程。
 * 但它是**逐域名试出来**的东西：某源被墙了才加一条，源多了就是一份要长期维护的清单。
 * 放进 `site_settings.proxy_hosts` 后管理员能在后台直接增删，不用碰服务器。
 *
 * ## 环境变量没有被废掉
 *
 * 优先级是「数据库有值（含空数组）→ 用数据库；数据库为 null → 回退环境变量」。
 * 这样单机、未跑过管理后台的部署仍与以前完全一样（只读 env），
 * 而一旦有人在界面上保存过，界面就是权威 —— 否则会出现「改了界面但 env 还在生效」
 * 这种最难排查的双源不一致。
 *
 * ## 这里只做纯函数
 *
 * 本文件**不引用数据库**：`rss/parser.ts` 会 import 它，而 parser 被大量纯函数单测
 * 直接引用，一旦带上 db 依赖就会把连接池拖进那些测试。读库放在
 * `services/proxy-hosts.ts`，parser 只接收「已经算好的名单」。
 */

/**
 * 名单校验失败。
 *
 * 刻意**不用** `avatar.ts` 的 `ApiError`：那个文件 import 了 db 与 storage，
 * 而本文件会被 `rss/parser.ts` 引用，parser 又被大量纯函数单测直接 import ——
 * 引进来等于把连接池拖进那些测试。路由层把本错误转成 422 即可。
 */
export class ProxyHostsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ProxyHostsError"
  }
}

/** 单个条目的长度上限。域名不该有这么长，超了基本是粘贴错东西。 */
const MAX_ENTRY_LENGTH = 253

/**
 * 条目数量上限：同样是防御性的，避免管理员接口被灌入一个巨大的 jsonb。
 * 取值与 iframe 白名单一致，便于两个名单共用同一套界面直觉。
 */
export const MAX_PROXY_HOSTS = 200

const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/

/**
 * 校验并归一化管理员提交的名单。
 *
 * - `null` 表示「恢复环境变量」（删掉数据库里的自定义配置）
 * - 必须是数组；每项是一个**主机名**，不接受完整 URL
 * - 允许 `example.com` 与 `.example.com` 两种写法（都匹配自身与子域）；
 *   归一化时统一去掉前导点，存储与比较都只用裸主机名
 * - 允许 `*`，表示「配了代理就全部走代理」，等价于空名单
 * - 去重（归一化之后），保持提交顺序
 *
 * 非法输入抛 ProxyHostsError（路由层转 422）。`undefined` 不属于本函数的职责：路由层把「字段未出现」
 * 理解为「不修改」，根本不会调用到这里。
 */
export function normalizeProxyHosts(input: unknown): string[] | null {
  if (input === null) return null
  if (!Array.isArray(input)) throw new ProxyHostsError("代理域名名单需为数组，或传 null 恢复环境变量")
  if (input.length > MAX_PROXY_HOSTS) {
    throw new ProxyHostsError(`代理域名名单最多 ${MAX_PROXY_HOSTS} 项`)
  }

  const normalized: string[] = []
  for (const item of input) {
    if (typeof item !== "string") throw new ProxyHostsError("代理域名名单每一项都需为字符串")
    const raw = item.trim().toLowerCase()
    if (!raw) throw new ProxyHostsError("代理域名名单不能包含空项")
    if (raw.length > MAX_ENTRY_LENGTH) {
      throw new ProxyHostsError(`单个域名不能超过 ${MAX_ENTRY_LENGTH} 个字符`)
    }
    // `*` 原样保留：它在匹配阶段表示「全部」
    if (raw === "*") {
      if (!normalized.includes(raw)) normalized.push(raw)
      continue
    }

    const host = raw.startsWith(".") ? raw.slice(1) : raw
    // 带协议或路径的输入几乎都是把订阅地址整个粘进来了，明确拒绝而不是猜
    if (host.includes("/") || host.includes(":")) {
      throw new ProxyHostsError(`请填写主机名，不要带协议或路径：${item}`)
    }
    if (!HOST_RE.test(host)) {
      throw new ProxyHostsError(`不是合法的主机名：${item}`)
    }
    if (!normalized.includes(host)) normalized.push(host)
  }
  return normalized
}

/**
 * 读出生效的名单。**纯函数**：数据库读在调用方完成后传进来。
 *
 * @param stored  `site_settings.proxy_hosts`（null = 没在界面上配过）
 * @param fromEnv 环境变量 `RSS_FETCH_PROXY_HOSTS` 解析出的名单（部署级兜底）
 */
export function resolveProxyHosts(
  stored: string[] | null | undefined,
  fromEnv: string[],
): string[] {
  // 只认 null 为「未配置」。**空数组是有效配置**（= 不限制，配了代理就全局走），
  // 与「没配过」必须分开 —— 否则管理员想清空名单时会掉回 env 里的旧值。
  if (stored === null || stored === undefined) return [...fromEnv]
  return [...stored]
}
