/**
 * CouchDB 文档 id 的取值规则。
 *
 * **存量** feedId 派生自 URL 的 base64url，约 1/64 含前导 `_`，而 CouchDB 保留 `_` 开头的
 * 文档 id —— 这类源的 FeedDoc 永远写不进去，而 `updateFeedDoc` 跑在写条目之前且没有
 * try/catch，于是整轮抓取每次都失败（现象与排查见 `docs/troubleshooting/couchdb.md` 的
 * 「约 1/64 的源『订阅在、队列在跑、这个源永远抓不动』」）。
 *
 * 新订阅的 feedId 是随机生成的（见 subscription-doc.ts 的 `generateFeedId`，字母表不含 `_`），
 * 这个坑不会再出现在新数据上；但这层前缀不能删 —— 存量订阅还在用旧 id，删了那批源立刻复发。
 *
 * 所以给它们加 `feed` 前缀：加完长度 20，与未加前缀的 12/16 位不可能撞车；不以 `_` 开头的
 * 原样返回，存量文档不受影响，因此不需要迁移。
 *
 * 前端 `packages/nuxt-client/app/utils/feedDocId.ts` 有一份同样的实现，改动时两处必须同步。
 */
export function feedDocId(feedId: string): string {
  return feedId.startsWith("_") ? `feed${feedId}` : feedId
}
