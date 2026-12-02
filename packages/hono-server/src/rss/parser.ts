import http from "node:http"
import https from "node:https"
import { promisify } from "node:util"
import zlib from "node:zlib"
import { parseFeed } from "feedsmith"
import { HttpProxyAgent } from "http-proxy-agent"
import { HttpsProxyAgent } from "https-proxy-agent"
import { rewriteRssHubUrl, rssHubBaseUrl } from "./rsshub"
import { CookieJar } from "./cookie-jar"
import { allowTrustedEndpoint, assertFetchableUrl, guardedHttpAgent, guardedHttpsAgent } from "./ssrf-guard"
import { envInt } from "../env"
import { withHostSlot } from "../utils/host-pacing"
import { parseRetryAfter, parseServerPacing } from "../workers/fetch-schedule"

/**
 * 抓取专用代理（只作用于订阅抓取与图片缓存）。
 *
 * 故意**不读 HTTP_PROXY / HTTPS_PROXY**：那两个是进程级惯例变量，axios（nano 访问 CouchDB）、
 * AWS SDK、undici 等库都会自动认，一设就把 CouchDB / S3 / ActivityPub 的请求也一起拖进代理，
 * 排查起来非常隐蔽。所以这里用独立变量，影响范围只到本模块导出的 agent 使用者：
 * 本文件的 fetchFeed 与 `images/fetch.ts`。
 *
 * RSS_FETCH_NO_PROXY 默认绕过本机（localhost/127.0.0.1/::1）——RSSHUB_BASE_URL 指向本地实例，
 * 不绕过的话本地请求会被丢给代理。
 *
 * ## 走不走代理是**配置决定的，不是试出来的**
 *
 * 早期版本会「先试一条链路，网络级失败再自动换另一条」，并按域名记住哪条走通过
 * （路由记忆 + `RSS_FETCH_PREFER`）。那套机制的代价比收益大：
 *
 *   - **行为不可预期**：配置只说「代理在哪」，实际走哪条取决于这台机器此前的失败经验，
 *     同一个源在两次抓取里可能走不同链路；出问题时看日志/配置都推不出来。
 *   - **故障被掩盖**：代理挂死时静默回落直连，看起来一切正常，实际一直在绕过代理，
 *     等你要靠代理访问的源集体失败才发现。
 *   - **被墙判定靠撞**：`direct` 偏好下每个被墙域名都要先白等满一次 10s 超时。
 *
 * 现在只有两个开关，都是显式的：
 *   1. `RSS_FETCH_PROXY` 留空 → 永不使用代理；
 *   2. 代理域名名单为空 → 配了代理时**所有**（非 NO_PROXY 的）域名都走代理；
 *      名单非空 → 只有名单内域名走代理，其余一律直连，失败也不回退。
 *
 * 名单有两个来源，优先级是「数据库 → 环境变量」：管理员在后台保存过就用数据库那份
 * （`site_settings.proxy_hosts`，运行时可改、立刻生效，见 setProxyHosts），
 * 没配过则回退 `RSS_FETCH_PROXY_HOSTS`（部署级兜底，单机部署与以前完全一致）。
 * 要「能直连的不烧代理、被墙的走代理」，就把被墙域名填进名单。
 */
const PROXY = process.env.RSS_FETCH_PROXY || process.env.rss_fetch_proxy
const NO_PROXY = (process.env.RSS_FETCH_NO_PROXY || process.env.rss_fetch_no_proxy || "localhost,127.0.0.1,::1")
  .split(",").map((s) => s.trim().toLowerCase().replace(/^\[|\]$/g, "")).filter(Boolean)
/**
 * 只有名单内的域名走代理（空前缀/子域写法，与 NO_PROXY 一致）。
 * 空数组表示「不限制」—— 配了 RSS_FETCH_PROXY 就是全局代理，保持与旧配置兼容。
 *
 * 这是**部署级兜底**：管理员在后台保存过名单后，以数据库里的为准（见 setProxyHosts）。
 */
const ENV_PROXY_HOSTS = (process.env.RSS_FETCH_PROXY_HOSTS || process.env.rss_fetch_proxy_hosts || "")
  .split(",").map((s) => s.trim().toLowerCase().replace(/^\[|\]$/g, "")).filter(Boolean)

/**
 * 当前生效的代理域名名单。null = 用环境变量那份。
 *
 * 用可变模块级状态而不是每请求读库，是因为 `shouldProxy()` 在抓取热路径上同步调用
 * （每个 feed、每张图），不能变成 async。写入方是 `services/proxy-hosts.ts`：
 * 它在启动时载入一次，管理员保存后在写库成功时同步刷新。
 *
 * 名单变化后**立即生效**，不需要重启 —— 这正是把它从 env 搬进数据库的目的。
 */
let runtimeProxyHosts: string[] | null = null

/**
 * 注入生效的名单（null = 回退环境变量）。由 services/proxy-hosts.ts 调用。
 *
 * 传进来的值应当是**已归一化**的主机名数组（见 rss/proxy-hosts.ts 的 normalizeProxyHosts）。
 */
export function setProxyHosts(hosts: string[] | null): void {
  runtimeProxyHosts = hosts ? [...hosts] : null
}

/** 当前生效的名单（含环境变量回退）。供管理接口回显与测试断言。 */
export function getProxyHosts(): string[] {
  return runtimeProxyHosts ?? [...ENV_PROXY_HOSTS]
}

// 连接级代理可复用，创建一次即可（内部有连接池）。keepAlive 让同一目标的后续请求复用
// 已建立的 CONNECT 隧道：代理链路每请求省一次 TCP+TLS 握手（2026-10-18 实测同一 host
// 连续请求 ~700ms → ~180ms/次），对「一个 tick 里几十个请求打同一个 host」收益最明显。
// 直连时使用带 SSRF 校验的 agent（见 rss/ssrf-guard.ts）；配置了代理时 IP 由代理解析，
// 本地 lookup 拦不到 —— 那条路径只剩 assertFetchableUrl() 的前置检查，边界见 ssrf-guard.ts。
export const httpAgent = PROXY ? new HttpProxyAgent(PROXY, { keepAlive: true }) : guardedHttpAgent
export const httpsAgent = PROXY ? new HttpsProxyAgent(PROXY, { keepAlive: true }) : guardedHttpsAgent

/**
 * 本轮实际要用的 agent —— **直连时必须回落到受保护的 agent**。
 *
 * 踩过的坑：这里原先写的是 `useProxy ? (isHttps ? httpsAgent : httpAgent) : undefined`，
 * 于是「没配 RSS_FETCH_PROXY」（自建常态）时 `agent` 是 `undefined`，Node 用全局 agent
 * 发请求、**根本不走 `guardLookup`** —— ssrf-guard.ts 里那套防 DNS rebinding 的
 * 核心机制在整条抓取链路上是死代码，只剩 `assertFetchableUrl()` 的「先解析后请求」
 * 单次检查（正是该文件开头批评的 TOCTOU 写法）。实测：一次真实抓取里
 * `guardLookup` 命中 0 次、全局 agent 命中 1 次。
 *
 * 配置了代理时 IP 由代理解析，本地 lookup 拦不到，那条路径只能靠前置检查
 * （边界见 ssrf-guard.ts 的文件头）。
 */
export function fetchAgentFor(useProxy: boolean, isHttps: boolean): http.Agent | undefined {
  if (useProxy) return isHttps ? httpsAgent : httpAgent
  return isHttps ? guardedHttpsAgent : guardedHttpAgent
}

// 自建 RSSHub 是运维显式配置的抓取目标，改写产物要能连通（见 ssrf-guard.ts 的 trustedEndpoints）
allowTrustedEndpoint(rssHubBaseUrl)

/** 名单匹配：`example.com` 命中自身与子域，`.example.com` 写法等价，`*` 表示全部 */
function matchesHostList(host: string, list: string[]): boolean {
  if (list.length === 0) return false
  return list.some((pattern) => {
    if (pattern === "*") return true
    const p = pattern.startsWith(".") ? pattern.slice(1) : pattern
    return host === p || host.endsWith(`.${p}`)
  })
}

/**
 * 该 URL 是否应走抓取代理。**纯配置决定，不看历史成败**（见文件头注释）。
 *
 * - 没配 `RSS_FETCH_PROXY` → 永远 false；
 * - 命中 `RSS_FETCH_NO_PROXY`（默认本机）→ false；
 * - 名单非空且没命中 → false（其余一律直连）；
 * - 否则 true。
 */
export function shouldProxy(url: string): boolean {
  if (!PROXY) return false
  let host: string
  try {
    // IPv6 字面量在 URL.hostname 里带方括号，归一化掉再去比
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "")
  } catch {
    return false
  }
  if (matchesHostList(host, NO_PROXY)) return false
  const hosts = getProxyHosts()
  if (hosts.length === 0) return true
  return matchesHostList(host, hosts)
}

// ── 归一化后的 feed / item 类型（供 routes 和 workers 消费） ──

export interface ParsedFeed {
  title: string
  /** 站点链接 */
  link?: string
  description?: string
  image?: { url?: string }
  items: ParsedItem[]
  /**
   * RSS `<ttl>`：源站自报的「建议每隔多少分钟来取一次」。
   *
   * 只有 RSS 0.91/2.0 有这个字段（Atom 没有），很多新闻站会写 60。它是**建议**不是承诺，
   * 所以调用方折成 `nextCheckAt` 时会与 HTTP 头取最大，并受上限封顶
   * （见 workers/fetch-schedule.ts 的 parseFeedTtl / MAX_RETRY_AFTER_MS）。
   */
  ttl?: number
}

export interface ParsedItem {
  title?: string
  link?: string
  guid?: string
  /** 完整正文（content:encoded 或 atom content） */
  content?: string
  /** 纯文本摘要（去除 HTML 标签） */
  contentSnippet?: string
  /** 摘要（RSS description / Atom summary） */
  summary?: string
  creator?: string
  pubDate?: string
  isoDate?: string
  categories?: string[]
  /**
   * 协议封面图（优先用于列表缩略图）：
   * media:thumbnail → media:content 图片 → 图片 enclosure → JSON Feed image。
   * 无协议字段时为 undefined（前端回退正文选图）。
   */
  coverUrl?: string
}

/**
 * 从 feedsmith 的 item 中提取协议封面图 URL（Media RSS thumbnail/content → 图片 enclosure）。
 * RSS/Atom/RDF 通用；JSON Feed 的 image 字段在 normalizeJson 单独处理。
 */
function extractProtocolCover(item: any): string | undefined {
  const mediaThumb = item.media?.thumbnails?.[0]?.url
  if (mediaThumb) return mediaThumb
  const mediaContent = (item.media?.contents ?? []).find((c: any) => c.type?.startsWith("image/"))?.url
  if (mediaContent) return mediaContent
  const imageEnclosure = (item.enclosures ?? []).find((e: any) => e.type?.startsWith("image/"))?.url
  return imageEnclosure
}

/**
 * 抓取 URL 并解析为归一化的 feed 对象。
 * 支持 HTTP/HTTPS 代理、自动跟随重定向（最多 5 次）。
 *
 * 抓取前会先将公共 RSSHub 实例（rsshub.app）改写为本地自建地址（见 rsshub.ts）。
 * 仅影响实际 HTTP 请求的地址；调用方仍以原始 URL 存储订阅与派生 feedId，
 * 从而保证订阅身份稳定。
 */
export async function parseFeedUrl(url: string): Promise<ParsedFeed> {
  const result = await fetchParsedFeed(url)
  // 不带 validators 时不会拿到 304；真出现说明调用方给了条件头却没处理，属于编程错误
  if (result.notModified) throw new Error("Unexpected 304 Not Modified")
  return result.feed
}

/**
 * 正文拿到了、但解析不出 feed。
 *
 * 与网络错误分开是因为**重试的价值完全不同**：网络抖动、超时、429 都会自愈，
 * 而「这个 URL 返回的是一张 HTML 登录页 / 一个 JSON API / 一份损坏的 XML」重试
 * 一万次也是同一个结果。抓取路径据此决定是继续退避还是计入 `parseFailStreak`。
 *
 * 注意它**不**包含「格式能识别但内容为空」：空 feed 是合法的（新开的博客），
 * 不该被当成解析失败。
 */
export class FeedParseError extends Error {
  constructor(readonly detail: string, options?: { cause?: unknown }) {
    super(detail, options)
    this.name = "FeedParseError"
  }
}

/** 解析 feed 字符串内容（RSS/Atom/RDF/JSON 自动识别并归一化） */
export function parseFeedContent(content: string): ParsedFeed {
  let result: ReturnType<typeof parseFeed>
  try {
    result = parseFeed(content)
  } catch (err) {
    // feedsmith 抛的是普通 Error（多种文案：Unrecognized feed format / Invalid feed format…）。
    // 在这里统一包装成可判别的类型，调用方就不必去匹配文案字符串。
    throw new FeedParseError(err instanceof Error ? err.message : String(err), { cause: err })
  }
  switch (result.format) {
    case "rss": return normalizeRss(result.feed)
    case "atom": return normalizeAtom(result.feed)
    case "rdf": return normalizeRss(result.feed) // RDF 结构与 RSS 类似，复用归一化
    case "json": return normalizeJson(result.feed)
    default:
      throw new FeedParseError(`Unsupported feed format: ${(result as { format: string }).format}`)
  }
}

// ── 格式归一化 ──

/** RSS / RDF → ParsedFeed */
function normalizeRss(feed: any): ParsedFeed {
  return {
    title: feed.title ?? "",
    link: safeLink(feed.link),
    description: feed.description,
    image: feed.image ? { url: feed.image.url } : undefined,
    items: (feed.items ?? []).map(normalizeRssItem),
    // <ttl> 可能是数字也可能是字符串（feedsmith 按内容自动转），parseFeedTtl 两种都收
    ...(feed.ttl !== undefined && feed.ttl !== null ? { ttl: feed.ttl } : {}),
  }
}

function normalizeRssItem(item: any): ParsedItem {
  const content = item.content?.encoded ?? item.description ?? ""
  return {
    title: item.title,
    link: safeLink(item.link),
    guid: typeof item.guid === "string" ? item.guid : item.guid?.value,
    content,
    contentSnippet: stripHtml(content),
    summary: item.description,
    creator: item.dc?.creator ?? item.authors?.[0],
    pubDate: toIso(item.pubDate),
    isoDate: toIso(item.pubDate),
    categories: item.categories?.map((c: any) => typeof c === "string" ? c : c.name),
    coverUrl: extractProtocolCover(item),
  }
}

/** Atom → ParsedFeed */
function normalizeAtom(feed: any): ParsedFeed {
  const siteLink = findAtomLink(feed.links, "alternate") ?? findAtomLink(feed.links)
  return {
    title: feed.title ?? "",
    link: siteLink,
    description: feed.subtitle,
    image: feed.logo ? { url: feed.logo } : feed.icon ? { url: feed.icon } : undefined,
    items: (feed.entries ?? []).map(normalizeAtomEntry),
  }
}

function normalizeAtomEntry(entry: any): ParsedItem {
  const link = findAtomLink(entry.links, "alternate") ?? findAtomLink(entry.links)
  const pubDate = entry.published ?? entry.updated
  const authors = entry.authors?.map((a: any) => typeof a === "string" ? a : a.name).filter(Boolean)
  return {
    title: entry.title,
    link,
    guid: entry.id,
    content: entry.content,
    contentSnippet: stripHtml(entry.content ?? entry.summary ?? ""),
    summary: entry.summary,
    creator: authors?.[0],
    pubDate: toIso(pubDate),
    isoDate: toIso(pubDate),
    categories: entry.categories?.map((c: any) => c.term),
    // Atom 无 media 扩展：封面取 rel="enclosure" 且类型为图片的链接
    coverUrl: entry.links?.find((l: any) => l.rel === "enclosure" && l.type?.startsWith("image/"))?.href,
  }
}

/** JSON Feed → ParsedFeed */
function normalizeJson(feed: any): ParsedFeed {
  return {
    title: feed.title ?? "",
    link: feed.home_page_url,
    description: feed.description,
    image: feed.icon ? { url: feed.icon } : undefined,
    items: (feed.items ?? []).map((item: any) => ({
      title: item.title,
      link: item.url,
      guid: item.id,
      content: item.content_html ?? item.content_text,
      contentSnippet: item.content_text ?? stripHtml(item.content_html ?? ""),
      summary: item.summary,
      creator: item.authors?.map((a: any) => typeof a === "string" ? a : a.name)[0],
      pubDate: toIso(item.date_published),
      isoDate: toIso(item.date_published),
      categories: item.tags,
      // JSON Feed 1.1 标准字段：条目封面图
      coverUrl: item.image,
    })),
  }
}

/**
 * 从 Atom links 数组中按 rel 查找 href。
 *
 * 出口统一过 `safeLink`：`normalizeAtom` / `normalizeAtomEntry` 用的是
 * `findAtomLink(a) ?? findAtomLink(b)` 的回退写法，如果只在调用点包 safeLink，
 * 就会变成 `safeLink(x) ?? safeLink(y)` —— 看着等价，实际把「第一个候选不存在」
 * 和「第一个候选非法」混为一谈时容易改错。在出口过滤只做一次，语义稳定。
 */
function findAtomLink(links: any[] | undefined, rel?: string): string | undefined {
  if (!links?.length) return undefined
  const link = rel
    ? links.find((l) => l.rel === rel)
    : links[0]
  return safeLink(link?.href)
}

/**
 * 只放行 http/https 的链接，其余（`javascript:` / `data:` / `vbscript:` / 相对地址…）返回 undefined。
 *
 * ## 为什么必须在**服务端**做
 *
 * 条目 `link` 会被客户端直接当 `href` 用（`EntryDetail.vue` 的标题链接、`EntryToolbar` 的
 * "阅读原文"、`useEntryShortcuts` 的 `window.open`），**不经过 DOMPurify** ——
 * 净化只作用于 `content` 那段 HTML，`url` 是独立字段。实测一个
 * `<link>javascript:alert(document.domain)</link>` 会原样落库，于是恶意源可以把它做成
 * 一个同源上下文里的一次点击（点中即是登录态，能直接打 `/api/couchdb/proxy/*`）。
 *
 * 客户端侧本来就有正确的口径（`ListEndHint.vue` 对 siteUrl、`iframePolicy.ts` 对 iframe
 * 都做 http/https 白名单），只是 entry.url 这条路径漏了。在服务端统一置空比在每一个
 * 渲染点补白名单更可靠：新增渲染点不会重新引入这个问题。
 *
 * 相对地址也一并丢：条目 link 相对源站时没有可靠基准（feed 的 link 不等于条目页），
 * 解析错了会把用户带到不相干的页面；留空则前端退化成纯文本标题，不会误导。
 */
export function safeLink(url: string | undefined | null): string | undefined {
  if (typeof url !== "string") return undefined
  const trimmed = url.trim()
  if (!trimmed) return undefined
  try {
    const { protocol } = new URL(trimmed)
    return protocol === "http:" || protocol === "https:" ? trimmed : undefined
  } catch {
    return undefined
  }
}

/** 将日期值统一转为 ISO 字符串 */
function toIso(date: unknown): string | undefined {
  if (!date) return undefined
  if (date instanceof Date) return date.toISOString()
  if (typeof date === "string") {
    const d = new Date(date)
    return isNaN(d.getTime()) ? date : d.toISOString()
  }
  return undefined
}

/** 去除 HTML 标签，返回纯文本 */
function stripHtml(html: string): string {
  return html
    ?.replace(/<[^>]*>/g, "")
    .replace(/&[a-z]+;/gi, " ")
    .trim() || ""
}

// ── HTTP 抓取 ──

/** 把错误压成一行可读信息（AggregateError 摊开，带 errno code） */
function describeError(err: unknown): string {
  const one = (e: unknown) => {
    const code = (e as NodeJS.ErrnoException | undefined)?.code
    const msg = e instanceof Error ? e.message : String(e)
    return code ? `${msg} (${code})` : msg
  }
  if (err instanceof AggregateError && err.errors?.length) {
    const detail = err.errors.filter((e): e is Error => e instanceof Error).map(one).join("; ")
    if (detail) return detail
  }
  return one(err)
}

/** feed 响应的 HTTP 缓存验证器（条件请求用） */
export interface FeedValidators {
  /**
   * 验证器**来源**的 URL（一般是重定向链的最后一跳）。
   * 验证器只对它自己的资源有效：请求走到这个 URL 时才会带上，重定向中间跳不带。
   * 旧版 FeedDoc 没有这个字段时按「只对第一跳生效」处理。
   */
  url?: string
  /** 上一次响应头里的 ETag（原样保存带引号的值） */
  etag?: string
  /** 上一次响应头里的 Last-Modified */
  lastModified?: string
}

/**
 * fetchFeed 的结果：notModified 表示服务端回了 304，正文可以一个字节都不读。
 *
 * `serverPacingMs` 是**成功响应**里源站声明的节奏（`<ttl>` / `Cache-Control: max-age` /
 * `Expires` 取最大），没有声明时为 undefined。它与 429 的 `Retry-After` 分开走：
 * 一个是"请慢点"，一个是"现在别来"，但最终都落到同一个 `nextCheckAt` 上。
 */
export type FeedFetchResult =
  | { notModified: true, etag?: string, lastModified?: string, validatorUrl?: string, serverPacingMs?: number }
  | { notModified: false, content: string, etag?: string, lastModified?: string, validatorUrl?: string, serverPacingMs?: number }

/** fetchParsedFeed 的结果：notModified 时没有任何条目 */
export type ParsedFeedResult =
  | { notModified: true }
  | { notModified: false, feed: ParsedFeed, etag?: string, lastModified?: string, validatorUrl?: string }

const CLIENT_UA = "RSSFed/0.1.0"

/**
 * 允许服务端压缩响应。
 *
 * 订阅源是文本（XML/Atom/JSON），实测 gzip 后只剩原大小的 1/5~1/7
 * （2026-10-17：wechat2rss 658KB→134KB、youtube 28.7KB→4.1KB、macworld 536KB→95KB）。
 * Node 的 http 请求默认**不发** Accept-Encoding，所以之前每一轮抓取都在拿未压缩的全文。
 */
const ACCEPT_ENCODING = "gzip, deflate, br"
const MAX_REDIRECTS = 5

/**
 * 抓取响应体大小上限（压缩态 / 解压后）。
 *
 * 正常订阅源是几百 KB 量级：705 个源抽样里最大的是 1.8MB（实测见
 * report/proxy-traffic-diagnosis/sample_sizes.txt）；几十 MB 只可能是异常源、被投毒的内容
 * 或压缩炸弹。原先两处都是无上限收集，一个坏源就能把并发 worker 的内存顶爆 ——
 * 抓取失败只该是一个 job 失败，不该拖垮进程。
 *
 * 默认值按「实测最大值的 8 倍」定，不是随手取的整数：单次抓取的峰值内存 ≈ 2×压缩态
 * （流式收块 + concat 拼接） + 解压后，`FETCH_CONCURRENCY`(4) 个 worker 一起跑就是
 * 4×(2×16+32)=256MB 的上界。生产机只有 2G，这个量级已经到顶；确有超大源要放宽时，
 * 请同时下调 FETCH_CONCURRENCY。
 */
export const MAX_FEED_BYTES = envInt("MAX_FEED_BYTES", 16 * 1024 * 1024)
export const MAX_FEED_DECODED_BYTES = envInt("MAX_FEED_DECODED_BYTES", 32 * 1024 * 1024)
/** 上限的展示形式（错误信息里用） */
function describeBytes(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024)}MB` : `${Math.round(bytes / 1024)}KB`
}

const gunzip = promisify(zlib.gunzip)
const inflate = promisify(zlib.inflate)
const inflateRaw = promisify(zlib.inflateRaw)
const brotliDecompress = promisify(zlib.brotliDecompress)

/** 头字段可能是 string[]；统一取第一个值 */
function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0]
  return value
}

/** 解压配置：用 zlib 的 maxOutputLength 直接给解压结果设上限（比解压完再量省内存） */
const DECODE_OPTS: zlib.ZlibOptions = { maxOutputLength: MAX_FEED_DECODED_BYTES }

/** zlib 因 maxOutputLength 拒绝输出时的错误（gunzip / inflate / brotli 共用） */
function isOutputTooLarge(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return code === "ERR_BUFFER_TOO_LARGE" || (err instanceof Error && /maxOutputLength|output length/i.test(err.message))
}

/** 解一层 Content-Encoding；不认识的编码直接报错（比把压缩字节当 XML 解析好排查） */
async function decodeOne(body: Buffer, enc: string): Promise<Buffer> {
  try {
    if (enc === "gzip" || enc === "x-gzip") return await gunzip(body, DECODE_OPTS)
    if (enc === "deflate") {
      // 少数服务端发的是 raw deflate（无 zlib 头），先按标准 deflate 解，失败再退 raw
      try { return await inflate(body, DECODE_OPTS) } catch (err) {
        // 超限就别再试 raw 了（同样超限），直接抛给外层转成可读错误
        if (isOutputTooLarge(err)) throw err
        return await inflateRaw(body, DECODE_OPTS)
      }
    }
    if (enc === "br") return await brotliDecompress(body, DECODE_OPTS)
  } catch (err) {
    if (isOutputTooLarge(err)) {
      throw new Error(`解压后响应体超过上限（${describeBytes(MAX_FEED_DECODED_BYTES)}）`)
    }
    throw new Error(`解压响应失败（${enc}）: ${describeError(err)}`)
  }
  throw new Error(`不支持的 Content-Encoding: ${enc}`)
}

/**
 * 按 `Content-Encoding` 解压响应体。
 * 头里可能有多层编码（`gzip, br`），按声明的逆序逐层解。
 */
async function decodeContent(body: Buffer, encoding: string | undefined): Promise<Buffer> {
  if (!encoding) return body
  const layers = encoding
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== "" && e !== "identity")
    .reverse()
  let out = body
  for (const enc of layers) out = await decodeOne(out, enc)
  return out
}

/**
 * 从 `Content-Type: text/xml; charset=GBK` 里取 charset。
 *
 * 只认参数部分，不用 `includes("charset")` —— 那样 `text/xml; profile="charset=x"` 之类
 * 也会命中。取不到返回 null。
 */
export function charsetFromContentType(contentType: string | undefined): string | null {
  if (!contentType) return null
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType)
  const value = match?.[1]?.trim()
  return value ? value : null
}

/**
 * 从 XML 声明的 `encoding="..."` 里取编码。
 *
 * 响应体此时还是**字节**（没解码过），所以这里按 ASCII/latin1 读头部是安全的：
 * XML 声明必须是纯 ASCII（XML 1.0 §4.3.3），非 ASCII 字节不可能出现在它里面。
 * 只看前 1024 字节，避免为一个声明扫整个响应体。
 */
export function charsetFromXmlDeclaration(body: Buffer): string | null {
  const head = body.subarray(0, 1024).toString("latin1")
  const match = /<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(head)
  const value = match?.[1]?.trim()
  return value ? value : null
}

/**
 * 把字节解码成文本 —— **订阅源抓取里唯一正确的解码入口**。
 *
 * 原先这里是 `body.toString("utf-8")`，等于把「GBK/GB2312 的源」直接解成乱码，
 * 而且乱码在入库后不可逆（`content` 已经被写坏了）。这不是理论问题：中文 RSS 里
 * GBK 存量很大，实测一个 `encoding="gb2312"` 的源进库后标题是 `���ı���`。
 *
 * 解码顺序（对齐 Miniflux 的 `encoding.NewCharsetReader`）：
 *   1. `Content-Type` 的 `charset` 参数 —— HTTP 头优先于文档内的声明（RFC 7231 §3.1.2.2）；
 *   2. XML 声明的 `encoding` —— 头部没带时用它（绝大多数 RSS 靠这个）；
 *   3. JSON Feed 的 UTF-8 —— JSON 规范（RFC 8259 §8.1）只有 UTF-8，按头声明的编码解会解坏；
 *   4. 兜底 UTF-8。
 *
 * 解码器不认识该编码（`RangeError`）时不抛：退回 UTF-8。宁可显示成乱码，
 * 也不要让整个源的抓取失败 —— 这与「解析失败只影响一个 job」的口径一致。
 *
 * `TextDecoder` 在 Node 里默认 `fatal: false`，非法字节会变成 U+FFFD 而不是抛错，
 * 所以这里不需要额外的容错分支。
 */
export function decodeFeedBody(body: Buffer, contentType: string | undefined): string {
  const declared = charsetFromContentType(contentType)

  // JSON Feed 强制 UTF-8：头部若声明了别的编码（少见但存在），按它解反而会破坏内容
  const isJson = /^application\/(?:feed\+)?json/i.test(contentType ?? "")
  const charset = isJson ? "utf-8" : (declared ?? charsetFromXmlDeclaration(body) ?? "utf-8")

  // 已经是最常见的编码就别构造解码器（绝大多数源走这条）
  if (/^utf-?8$/i.test(charset)) return body.toString("utf-8")

  try {
    return new TextDecoder(charset, { fatal: false }).decode(body)
  } catch {
    // 编码名非法/不被 ICU 支持：退 UTF-8，抓取继续
    return body.toString("utf-8")
  }
}

/**
 * 非 200 响应。
 *
 * 之所以不直接 `new Error("HTTP 429")`：`Retry-After` 只存在于响应头里，而错误是
 * 从抓取层传到 worker 的唯一通道（`fetch-cache` 把 `error` 原样透传）。把它丢掉，
 * worker 就只剩 `errorStreak` 可用 —— 于是源站明确说"等到 X 点"之后，我们仍按自己的
 * 节奏每 15 分钟敲一次门。
 *
 * `status` 单独留着是为了让调用方能区分「源站限流」与「源站 404」：
 * 前者该等，后者不该退避到 8 小时（它不会自己好），但也不该立刻重试。
 */
export class HttpStatusError extends Error {
  constructor(
    readonly status: number,
    readonly headers: http.IncomingHttpHeaders,
  ) {
    super(`HTTP ${status}`)
    this.name = "HttpStatusError"
  }

  /** 该响应声明的 `Retry-After`（毫秒）；没有或没这个头时 undefined */
  get retryAfterMs(): number | undefined {
    const raw = headerValue(this.headers["retry-after"])
    if (!raw) return undefined
    const parsed = parseRetryAfter(raw)
    return parsed === null ? undefined : parsed
  }
}

/** 一次 HTTP 取数的原始结果（body 仍是压缩态，重定向/304 时为空） */
interface RawResponse {
  status: number
  headers: http.IncomingHttpHeaders
  body: Buffer
}

/**
 * 单次取数、不重试：useProxy 决定这次走不走代理。
 * 3xx（含 304）交给外层处理；HTTP 4xx/5xx 直接 reject。
 */
function requestOnce(url: string, useProxy: boolean, extraHeaders: http.OutgoingHttpHeaders): Promise<RawResponse> {
  const isHttps = url.startsWith("https")
  const agent = fetchAgentFor(useProxy, isHttps)

  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http
    const req = mod.get(url, {
      agent,
      headers: { "User-Agent": CLIENT_UA, "Accept-Encoding": ACCEPT_ENCODING, ...extraHeaders },
      timeout: 10000,
    }, (res) => {
      const status = res.statusCode ?? 0
      // 3xx：重定向与 304 都没有（也不需要）响应体，交给外层判断
      if (status >= 300 && status < 400) {
        res.resume()
        resolve({ status, headers: res.headers, body: Buffer.alloc(0) })
        return
      }
      if (status !== 200) {
        res.resume()
        // 带上响应头：429/503 的 `Retry-After` 要一路传到 worker，让它按源站要求的
        // 时间窗退避（而不是自己按 errorStreak 猜）。缓存层把 error 原样透传，
        // 所以错误对象是这两者之间唯一的载体。
        reject(new HttpStatusError(status, res.headers))
        return
      }
      // 有 Content-Length 时先做一次零成本拒绝；没有的靠下面的流式累计兜底
      const declaredLength = Number(headerValue(res.headers["content-length"]))
      if (Number.isFinite(declaredLength) && declaredLength > MAX_FEED_BYTES) {
        res.destroy()
        reject(new Error(`响应体超过上限（${describeBytes(MAX_FEED_BYTES)}）`))
        return
      }
      const chunks: Buffer[] = []
      let received = 0
      let oversized = false
      res.on("data", (chunk: Buffer) => {
        if (oversized) return
        received += chunk.length
        if (received > MAX_FEED_BYTES) {
          oversized = true
          // 不传 Error：传了会 emit 未接管的 error 事件（同 images/fetch.ts 的踩坑）
          res.destroy()
          reject(new Error(`响应体超过上限（${describeBytes(MAX_FEED_BYTES)}）`))
          return
        }
        chunks.push(chunk)
      })
      res.on("end", () => {
        if (!oversized) resolve({ status, headers: res.headers, body: Buffer.concat(chunks) })
      })
      res.on("error", reject)
    })
    req.on("error", reject)
    req.on("timeout", () => req.destroy(new Error("Request timeout")))
  })
}

/**
 * 取一次 URL，走代理还是直连由 `shouldProxy` 按配置一次定死。
 *
 * **不做失败回退**（旧版的「先试一条、网络级失败再换另一条」已删除，原因见文件头注释）：
 * 一条链路失败就是这次抓取失败，错误如实上抛给调度层去记 `errorStreak` / 退避。
 *
 * 订阅抓取（fetchFeed）与图片下载（images/fetch.ts 的 httpGet）共用这一层。
 */
export async function withRouteDecision<T>(url: string, request: (useProxy: boolean) => Promise<T>): Promise<T> {
  // 每主机串行闸门（见 utils/host-pacing.ts）：同一个站的多个源不该同时被打。
  // 放在这里能覆盖所有出网请求 —— feed 抓取与图片下载都走这个函数。
  return withHostSlot(url, () => request(shouldProxy(url)))
}

/**
 * 抓取 feed 原始文本（按配置选链路、重定向、gzip 解压、ETag/Last-Modified 条件请求）。
 * 超时 10 秒，最多跟随 5 次重定向；服务端回 304 时 `notModified` 为 true 且不含正文。
 *
 * 走代理还是直连由 `shouldProxy` 按 `RSS_FETCH_PROXY` / `RSS_FETCH_PROXY_HOSTS` 决定，
 * **失败不换链路**（见文件头注释）。
 *
 * 为什么要带条件请求：订阅源每 15 分钟抓一轮，绝大多数轮次内容没变。服务端支持
 * ETag/Last-Modified 时，带验证器只换回一个 304（几百字节），而不是整份 XML。
 */
export async function fetchFeed(url: string, validators?: FeedValidators): Promise<FeedFetchResult> {
  // SSRF 闸门只作用于**用户提交的原始 URL**，必须在 rewriteRssHubUrl 之前：
  // 改写后的地址（RSSHUB_BASE_URL，通常是 localhost:1200）是运维的可信配置，
  // 对它做内网拦截会把本地 RSSHub 上的所有源一起打死。
  await assertFetchableUrl(url)
  // jar 的生命周期 = 这一条跳转链（见 cookie-jar.ts 头注释：不跨轮次持久化）
  return fetchFeedWithRedirects(rewriteRssHubUrl(url), validators, 0, new CookieJar())
}

async function fetchFeedWithRedirects(
  url: string,
  validators: FeedValidators | undefined,
  redirects: number,
  jar: CookieJar,
): Promise<FeedFetchResult> {
  if (redirects > MAX_REDIRECTS) throw new Error("Too many redirects")

  // 条件请求头只带在「验证器来源的那个 URL」上：重定向中间跳是另一个资源，
  // 把最终资源的 ETag 发给它既无意义也可能被误判。旧版 FeedDoc 没有 url 时按第一跳处理。
  const validatorMatches = validators
    ? (validators.url !== undefined ? validators.url === url : redirects === 0)
    : false
  const headers: http.OutgoingHttpHeaders = {}
  if (validatorMatches) {
    // 优先 If-Modified-Since：部分服务端（Apache mod_deflate）会按压缩变体改写 ETag
    //（实测 codingnow 的响应是 `ETag: "...-gzip"`），把它原样带回去反而永远命中不了；
    // If-Modified-Since 与 Content-Encoding 无关。只有拿不到 Last-Modified 时才用 ETag。
    if (validators!.lastModified) headers["If-Modified-Since"] = validators!.lastModified
    else if (validators!.etag) headers["If-None-Match"] = validators!.etag
  }
  // 前面几跳发下来的 cookie 必须带上，否则「301 顺手给了通行证、下一跳靠它才放行」的站
  // 会一路 403（实测 cn.technode.com，见 cookie-jar.ts 头注释）
  const cookie = jar.headerFor(url)
  if (cookie) headers["Cookie"] = cookie

  const res = await withRouteDecision(url, (useProxy) => requestOnce(url, useProxy, headers))

  // 非 200 也可能带 Set-Cookie（挑战页会发 __cf_bm）：先收下再判断，
  // 这样"先被塞一块饼、下一跳才放行"的路径不必单独写一遍。
  jar.store(url, res.headers["set-cookie"])

  if (res.status === 304) {
    const pacing = parseServerPacing(res.headers)
    return {
      notModified: true,
      etag: headerValue(res.headers.etag),
      lastModified: headerValue(res.headers["last-modified"]),
      validatorUrl: url,
      ...(pacing !== null ? { serverPacingMs: pacing } : {}),
    }
  }
  if (res.status >= 300 && res.status < 400) {
    const location = headerValue(res.headers.location)
    if (!location) throw new Error(`Redirect without location: ${res.status}`)
    // 逐跳校验：公网地址 302 到 127.0.0.1 / 169.254.169.254 是最常见的 SSRF 绕过手法，
    // 只查首次请求的 URL 等于没查。这里校验的是「下一跳的原始地址」。
    const next = new URL(location, url).href
    await assertFetchableUrl(next)
    return fetchFeedWithRedirects(next, validators, redirects + 1, jar)
  }

  const body = await decodeContent(res.body, headerValue(res.headers["content-encoding"]))
  const content = decodeFeedBody(body, headerValue(res.headers["content-type"]))
  // 响应头声明的节奏（Cache-Control / Expires）；RSS 自己的 <ttl> 在正文里，由调用方另取
  const pacing = parseServerPacing(res.headers)
  return {
    notModified: false,
    // 必须按声明编码解码，不能直接 toString("utf-8")：GBK/GB2312 的源会整篇乱码入库，
    // 而入库后不可逆。见 decodeFeedBody。
    content,
    etag: headerValue(res.headers.etag),
    lastModified: headerValue(res.headers["last-modified"]),
    validatorUrl: url,
    ...(pacing !== null ? { serverPacingMs: pacing } : {}),
  }
}

/**
 * 抓取并解析订阅源；带 validators 时可能直接返回 `{ notModified: true }`（服务端 304）。
 * 调用方拿到新内容后把响应头里的 etag/lastModified 存下来，下一轮再带回去即可跳过全文下载。
 */
export async function fetchParsedFeed(url: string, validators?: FeedValidators): Promise<ParsedFeedResult> {
  const fetched = await fetchFeed(url, validators)
  if (fetched.notModified) return { notModified: true }
  return {
    notModified: false,
    feed: parseFeedContent(fetched.content),
    etag: fetched.etag,
    lastModified: fetched.lastModified,
    validatorUrl: fetched.validatorUrl,
  }
}

/**
 * 将抓取/解析 feed 的错误格式化为可读信息。
 * Node 20+ 默认开启 happy-eyeballs（autoSelectFamily），当目标域名所有解析 IP
 * 连接均失败（如 GFW DNS 污染）时抛出的是没有 message 的 AggregateError，
 * 直接 String(err) 只会得到 "AggregateError"，必须展开 errors 数组才能看到
 * 真实原因（如 connect ETIMEDOUT / ENETUNREACH）。
 */
export function formatFeedError(url: string, err: unknown): string {
  let detail: string
  if (err instanceof AggregateError && err.errors?.length) {
    detail = err.errors
      .filter((e): e is Error => e instanceof Error)
      .map((e) => {
        const code = (e as NodeJS.ErrnoException).code
        return code ? `${e.message} (${code})` : e.message
      })
      .join("; ")
    if (!detail) detail = err.message
  } else if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code
    detail = code ? `${err.message} (${code})` : err.message
  } else {
    detail = String(err)
  }
  return detail ? `${url}: ${detail}` : `Unknown error fetching ${url}`
}
