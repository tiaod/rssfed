import { customAlphabet } from "nanoid"

/**
 * 用户库里的 `subscription:{feedId}` 文档 —— 订阅关系的**唯一权威**。
 *
 * ## 为什么它带 `url`
 *
 * 旧模型里 `subscription:` 只存 `feedId`，真实地址在 PostgreSQL 的 `feeds` 注册表里。
 * 现在抓取按 **owner** 各自进行、直接写自己的库，没有注册表了 —— 调度读到订阅文档后
 * 必须能直接拿到抓取地址，否则抓什么就无从得知。
 *
 * ## `feedId` 是随机的，不是 url 的哈希
 *
 * 早先 `feedId = sha256(url)` 截断。那样有个好处：同一 URL 在任何地方派生同一个 id。
 * 但它把「身份」和「地址」焊死了，代价全是暗亏：
 *   - 带一个空格就派生出另一个 id，写路径与读路径的 trim 一旦不同步，订阅就永久不抓；
 *   - 改地址（换镜像、http→https、rsshub 实例搬迁）等于换一个源，只能退订重订；
 *   - 地址里能反推 id，池子在语义上不是「不透明标识」而是「内容的函数」。
 *
 * 现在 `feedId` 与 bot / api_token 等其它业务 id 一致：**随机生成、不含语义**。
 * 换来的代价必须显式补上，见下面「按 url 去重」。
 *
 * ## 为什么 `url` 来自客户端，却仍然安全
 *
 * 这份文档是**客户端也会写**的（PouchDB 双向同步），所以 `url` 属于不可信输入：
 * 写入时（`POST /api/feeds/discover`）校验过，但用户可以直接改本地 PouchDB 再同步上来。
 * 因此**每次抓取前都必须重新过 SSRF 闸门**（`fetchFeed` 内部的 `assertFetchableUrl`，
 * 含重定向逐跳校验），不能因为"写入时查过了"就跳过。这是本模型唯一的安全回退点，
 * 也是为什么 `services/owner-fetch.ts` 不做任何"可信 URL"的假设。
 *
 * 同理，`feedId` 也不再能被校验（它不再由 url 算出），所以**任何**形状合法的 `feedId`
 * 都得当作可信的引用使用 —— 它只用于拼文档 id，不再承载"这是哪个源"的证明。
 */

/** 订阅文档的 `type` 值（客户端也用同一个字面量，改动要两边同步） */
export const SUBSCRIPTION_TYPE = "subscription"

/** 订阅文档 id */
export function subscriptionDocId(feedId: string): string {
  return `subscription:${feedId}`
}

/**
 * feedId 的长度与字母表。
 *
 * 16 位、小写字母+数字：与存量 id 同长（`entry:{feedId}:{hash12}` 的总长不变、按前缀
 * 裁剪的写法不用改），且**不含 `_`** —— 顺手消掉了「约 1/64 的 id 以 `_` 开头、
 * CouchDB 拒绝作文档 id」那个坑（`doc-ids.ts` 的前缀逻辑只服务存量数据了）。
 */
export const FEED_ID_LENGTH = 16
const FEED_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
const generateFeedIdValue = customAlphabet(FEED_ID_ALPHABET, FEED_ID_LENGTH)

/**
 * 生成一个新的 feedId。
 *
 * 只在**创建订阅**时调用一次，之后 id 随订阅文档走、永不改变：它同时是
 * `subscription:{feedId}`、`feed:{feedId}`、`entry:{feedId}:{hash}` 与 `_local/schedule`
 * 的键，任何一处改了都等于这条订阅换了个身份。
 */
export function generateFeedId(): string {
  return generateFeedIdValue()
}

/**
 * 规范化订阅地址：去首尾空白。
 *
 * 虽然 id 不再是 url 的哈希，仍要统一清洗一遍：`" https://x/rss "` 与不带空白的串
 * 会被抓取层当成两个不同的请求（缓存 key 也不同），去重时也会被当成两个源。
 *
 * 不做别的「清洗」（补斜杠、大小写、去默认端口）：RSS 地址本来就是大小写/查询串敏感的。
 */
export function normalizeFeedUrl(url: string): string {
  return url.trim()
}

/** 订阅文档（服务端读到的形状；字段都可选，历史/脏文档要能兜住） */
export interface SubscriptionDoc {
  _id: string
  _rev?: string
  type?: string
  feedId: string
  /** 抓取地址。老文档（重构前写入的）没有这个字段 —— 见 parseSubscription */
  url?: string
  title?: string
  siteUrl?: string
  description?: string
  image?: string
  category?: string
  /** 用户暂停了这个源（不抓、但保留已抓到的内容） */
  paused?: boolean
  createdAt?: string
}

export type ParsedSubscription =
  | { ok: true, feedId: string, url: string, title: string, paused: boolean }
  | { ok: false, reason: "missing-feed-id" | "invalid-feed-id" | "missing-url" | "bot-subscription" }

/** 拒绝原因的给人看的一句话（同步日志 / 订阅列表都用它，避免各处各写一版） */
export function describeSubscriptionReject(reason: Exclude<ParsedSubscription, { ok: true }>["reason"]): string {
  switch (reason) {
    case "missing-url":
      return "订阅文档缺少抓取地址（重构前的老数据），需要重新订阅"
    case "missing-feed-id":
      return "订阅文档缺少源编号，需要重新订阅"
    case "invalid-feed-id":
      return "订阅文档的源编号非法（本地数据被改过），需要重新订阅"
    case "bot-subscription":
      return "Bot 订阅不是 RSS 源"
  }
}

/**
 * feedId 是否形状合法。
 *
 * id 不再由 url 算出，所以校验口径从「等于哈希」变成「落在允许的字符集与长度里」——
 * 它会被拼进 `subscription:` / `entry:` / `feed:` 三种文档 id，含 `/`、`:`、`_` 或空白的值
 * 会破坏前缀裁剪与 CouchDB 的 id 规则（`_` 开头的只能是保留文档）。
 *
 * 存量 id 是 `sha256(url).base64url` 的前 16 位，**可能含 `-` 和 `_`**，所以这里必须放行它们，
 * 否则升级后所有老订阅会一起变脏。
 */
const FEED_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export function isValidFeedId(feedId: string): boolean {
  return FEED_ID_RE.test(feedId)
}

/**
 * 校验并规范化一条订阅文档。
 *
 * 各条拒绝理由都对应一类真实的坏状态，所以返回枚举而不是布尔：调用方要能记日志、
 * 也要能在统计里区分"没人订阅"和"订阅写坏了"。
 * 并且**必须让用户看见**（同步日志的 `dirtySources` + 订阅列表的 error 状态）——
 * 静默跳过等于「订阅在、时间线不动」，比报错更难排查。
 *
 * `kind === 'bot'` 的订阅文档（用户订阅了某个 Bot）不是 RSS 源，没有 url 也不该抓。
 *
 * 这里**不校验地址能不能访问**：网络可达性与 SSRF 那道闸门在每次抓取前跑
 * （`rss/parser.ts` → `assertFetchableUrl`），那才是检查「即将连接的 IP」的地方。
 * 本函数只管文档自洽（有 id、有 url、形状对）。
 */
export function parseSubscription(
  doc: Partial<SubscriptionDoc> & { kind?: unknown } | null | undefined,
): ParsedSubscription {
  if (!doc) return { ok: false, reason: "missing-feed-id" }
  if (doc.kind === "bot") return { ok: false, reason: "bot-subscription" }
  const feedId = typeof doc.feedId === "string" ? doc.feedId : ""
  if (!feedId) return { ok: false, reason: "missing-feed-id" }
  // id 进文档 id，形状不对就必须拒（客户端可写，能写出任意字符串）
  if (!isValidFeedId(feedId)) return { ok: false, reason: "invalid-feed-id" }
  const url = typeof doc.url === "string" ? normalizeFeedUrl(doc.url) : ""
  if (!url) return { ok: false, reason: "missing-url" }
  // 标题只用于展示：首尾空白会被界面渲染成"空标题"，所以 trim 后再判空
  const title = typeof doc.title === "string" ? doc.title.trim() : ""
  return {
    ok: true,
    feedId,
    url,
    title: title.length > 0 ? title : url,
    paused: doc.paused === true,
  }
}
