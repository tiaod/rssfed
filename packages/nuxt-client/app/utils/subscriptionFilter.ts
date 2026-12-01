/**
 * 订阅管理页的状态筛选取值。
 *
 * 抽成纯函数是为了两件事都能单测：地址栏那个 `?status=` 只该接受三种状态，
 * 拿到脏值（手改地址、旧链接、数组形式的同名参数）时退回「全部」——
 * 一个读不懂的参数不该把列表筛成空的，那看起来像「我的订阅都没了」。
 *
 * 当前唯一的深链入口是时间线右栏的「有源抓取失败」：它把用户送到这里并直接落在「错误」上，
 * 否则用户还得在 131 个源里自己找那 11 个坏掉的。
 */
import type { FeedStatus } from '~/types/rss'

export type SubscriptionStatusFilter = 'all' | FeedStatus

const STATUS_FILTERS: readonly SubscriptionStatusFilter[] = ['all', 'active', 'paused', 'error']

/** `?status=` → 筛选值；认不出就是「全部」 */
export function parseStatusFilter(value: unknown): SubscriptionStatusFilter {
  // 同名参数出现两次时路由给的是数组，取第一个（与「最显眼的那个」一致）
  const raw = Array.isArray(value) ? value[0] : value
  return typeof raw === 'string' && (STATUS_FILTERS as readonly string[]).includes(raw)
    ? raw as SubscriptionStatusFilter
    : 'all'
}
