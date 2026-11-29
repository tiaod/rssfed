import { safeLink, type ParsedFeed } from "../rss/parser"

/**
 * CouchDB FeedDoc（源元信息文档）的写入规则。
 *
 * ## 这份文档为什么特殊
 *
 * FeedDoc 现在就写在 **owner 自己的库**里（用户库 / Bot 库），经 live pull 同步到每个浏览器。
 * 也就是说：FeedDoc 每多一个修订，就是「这个库的每个在线客户端收一次变更」。
 *
 * 所以它只该装**客户端离线渲染需要、且很少变化**的展示字段：
 * title / description / siteUrl / image（外加图标附件 `imageCached`）。
 *
 * 抓取簿记（ETag / Last-Modified / 验证器来源 URL / 最后抓取时间 / 错误信息）**不能放这里**：
 *   - 它们每轮抓取都可能变，客户端一个都不读（权威在 owner 库的 `_local/schedule`）；
 *   - 旧模型里同一个源只写一次、靠复制器扇出到各用户库，那时每轮重写一版 FeedDoc
 *     实测能累计上千个修订、一个 129 订阅的账号 11.4 万版（~90MB 死空间）—— 现在
 *     虽然是一库一份，但同理没必要为客户端不读的字段制造变更。
 *
 * 现在：`shouldWriteFeedDoc` 只在展示字段真的变化时返回 true，`buildFeedDoc` 构造出的文档
 * 还会顺手清掉旧版遗留的簿记字段（存量文档下一次写入时完成一次性迁移）。
 */

/** FeedDoc 里允许存在的展示字段（`url` 是源地址，创建后一般不变） */
export interface FeedDocDisplay {
  title: string
  description?: string
  siteUrl?: string
  image?: string
  url: string
}

/**
 * 旧版 FeedDoc 里混进来的抓取簿记字段。
 *
 * 不迁移存量文档：下一次该源抓取成功、展示字段有变化（或这些键还在）时会重写一次，
 * 自然把它们清掉。`shouldWriteFeedDoc` 把「还带着遗留簿记」也当成需要重写的条件，
 * 保证每个源在升级后至少被清理一次，不会永远留在库里。
 */
const LEGACY_FETCH_BOOKKEEPING = [
  "lastFetchedAt",
  "errorMessage",
  "fetchEtag",
  "fetchLastModified",
  "fetchValidatorUrl",
] as const

/** 从解析结果合并出下一次的展示字段；解析不到的字段沿用旧值 */
export function mergeFeedDocDisplay(
  existing: Record<string, any> | null | undefined,
  parsed: ParsedFeed,
  feedUrl: string,
): FeedDocDisplay {
  return {
    // 标题为空串时也回退（部分源会给出空 <title>）
    title: parsed.title || existing?.title || feedUrl,
    description: parsed.description ?? existing?.description,
    siteUrl: parsed.link ?? existing?.siteUrl,
    // image 与 siteUrl 同一口径：只放行 http/https。
    //
    // siteUrl 在上游已经被 safeLink 过滤过（normalizeRss/Atom/Json 都把 feed.link 过了它），
    // 而 image 走的是 `parsed.image?.url`，那条路径**没过** —— 实测一个
    // `<image><url>javascript:alert(1)</url></image>` 会原样落进 FeedDoc，再被客户端
    // 三处 `<UAvatar :src>` 消费（EntrySocialItem / EntryAttribution / EntryList）。
    //
    // 危害比条目 link 低（`<img src="javascript:">` 现代浏览器不执行脚本），但这条值会
    // 同步给每个浏览器并长期留在库里：将来任何一个把 feed.image 当 href 用的新组件都会中招。
    // 在入口置空比逐处补白名单可靠 —— 与 safeLink 的文件头同一个理由。
    image: safeLink(parsed.image?.url) ?? existing?.image,
    // url 取订阅文档里那个地址（调用方传进来的就是 **存库的抓取地址**，不是重定向后的地址：
    // 重定向在 fetchFeed 内部消化掉了）。早先写的是 `existing?.url ?? feedUrl`，让旧文档
    // 永久胜出 —— 重定向本来就不会走到这里，结果只有「改源地址」被吞掉：
    // 订阅文档已经是新地址、FeedDoc 还是旧的，前端编辑弹窗（读 FeedDoc）继续显示旧地址。
    url: feedUrl,
  }
}

/**
 * 展示字段真的变了吗？
 *
 * 与 `shouldWriteFeedDoc` 分开是因为两者用途不同：清理遗留簿记也要写文档，但**不该**
 * 被当成"内容有变化"（那只是把旧字段抹掉，客户端看不到任何展示上的差别）。
 */
export function feedDocDisplayChanged(
  existing: Record<string, any> | null | undefined,
  next: FeedDocDisplay,
): boolean {
  if (!existing) return true
  return existing.title !== next.title
    || existing.description !== next.description
    || existing.siteUrl !== next.siteUrl
    || existing.image !== next.image
    // url 也要比：改了源地址之后它变了，而客户端编辑弹窗展示的正是这个字段
    // （见 usePouchDb.getFeedUrl），不重写文档就等于旧地址永远留在界面上。
    || existing.url !== next.url
}

/** 该 FeedDoc 现在需要重写吗？（展示字段没变、也没遗留簿记 → 不写，避免产生无意义修订） */
export function shouldWriteFeedDoc(
  existing: Record<string, any> | null | undefined,
  next: FeedDocDisplay,
): boolean {
  if (!existing) return true
  // 存量文档还带着旧版簿记：写一次把它们清掉（一次性迁移）
  if (LEGACY_FETCH_BOOKKEEPING.some((key) => key in existing)) return true
  return feedDocDisplayChanged(existing, next)
}

/**
 * 图标附件需要重做吗？（URL 变了、没有缓存、或压缩参数版本升级）
 *
 * 版本判断不能省：附件名固定为 `feed-image.avif`，光比 URL 发现不了参数变化。
 * 版本号由调用方传入（`FEED_ICON_CACHE_VERSION`），保持这个模块不依赖图片管线。
 */
export function shouldCacheFeedIcon(
  existing: Record<string, any> | null | undefined,
  imageUrl: string | undefined,
  cacheVersion: number,
): boolean {
  if (!imageUrl) return false
  const cached = existing?.imageCached
  return !cached || imageUrl !== cached.url || cached.v !== cacheVersion
}

/**
 * 构造要写回 CouchDB 的 FeedDoc。
 *
 * - 更新时保留 `_id` / `_rev` / `createdAt` / `imageCached` 与其它未知字段（只剔除遗留簿记）；
 * - 首次创建时补 `_id` / `type` / `createdAt`；
 * - `imageCached`（图标附件）由调用方在图标缓存成功时另行合并，不在这里判断。
 */
export function buildFeedDoc(
  existing: Record<string, any> | null | undefined,
  next: FeedDocDisplay,
  docId: string,
  nowIso: string,
): Record<string, any> {
  if (!existing) {
    return {
      _id: docId,
      type: "feed",
      ...next,
      createdAt: nowIso,
    }
  }
  const base: Record<string, any> = { ...existing }
  for (const key of LEGACY_FETCH_BOOKKEEPING) delete base[key]
  return { ...base, ...next }
}
