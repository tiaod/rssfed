import pLimit from "p-limit"
import type { LimitFunction } from "p-limit"
import { envInt } from "../env"

/**
 * **按目标主机**的进程级并发闸门。
 *
 * ## 它解决的问题
 *
 * `FETCH_CONCURRENCY`（默认 4）限制的是「同时跑几个 job」，但**不限制打谁**：
 * 一个 tick 里到期的几百个源里，完全可能有 4 个都指向同一台服务器
 * （同一个站点的多个栏目、或者两个用户订了同一批源）。
 * 那 4 个 job 会在同一秒对同一 host 打出 4 个请求 —— 对源站不友好，
 * 也更容易触发限流（而限流又要靠 Retry-After 退避，等于自己制造问题）。
 *
 * 对照 Miniflux 的 `POLLING_LIMIT_PER_HOST`（默认 0 = 关闭，但它是明确提供的旋钮）。
 *
 * ## 为什么是进程内
 *
 * 与图片并发闸门同理：部署是单副本（抓取调度本身就在进程内，见 Caddyfile 注释），
 * 跨副本合并要引入 Redis 信号量，复杂度远超收益。多副本时这里会退化成
 * 「每个副本各限 N 个」，是已知边界。
 *
 * ## 为什么默认 1 而不是 2
 *
 * 目标不是"稍微少打一点"，而是**让同一 host 的请求完全串行**。理由：
 *   - 同一 host 的多个源往往出自同一套后端，串行反而更快（省掉连接竞争与 TLS 握手抖动）；
 *   - 排队成本可忽略：`FETCH_CONCURRENCY`=4 时最多 3 个在等，而单个请求最长 10s 超时；
 *   - 真正需要并行的是**不同 host**，那一层没有被这个闸门影响。
 *
 * 想放宽时用 `FETCH_PER_HOST_CONCURRENCY=2`；设 0 关闭（回到不限）。
 */

/** 每个 host 同时最多几个请求（0 = 关闭本闸门） */
const PER_HOST_LIMIT = envInt("FETCH_PER_HOST_CONCURRENCY", 1, { min: 0 })

/** host → 该 host 的名额；首次请求时惰性创建 */
const perHost = new Map<string, LimitFunction>()

/**
 * 从 URL 取用于分组的主机键。
 *
 * 只取 hostname（**不含端口**）：`example.com:8080` 与 `example.com:443` 是同一台机器上的
 * 同一套服务，按 hostname 分组才符合「别同时打一个站」的意图。
 * 取不到（URL 非法）时返回空串 —— 空串会落进同一个桶里串行，这在异常输入下是安全的默认。
 */
export function pacingHostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ""
  }
}

/** 该 host 的名额（惰性创建，进程内复用） */
function limiterFor(host: string, limit: number): LimitFunction {
  let existing = perHost.get(host)
  if (!existing) {
    existing = pLimit(limit)
    perHost.set(host, existing)
  }
  return existing
}

/**
 * 在「该目标的 host 名额」内执行一次网络请求。
 *
 * 闸门关闭（limit<=0）时直接执行，零开销。
 *
 * 注意：名额按 **host** 共享，所以 `getCompressedImage` 的图片下载与 feed 抓取会
 * 共用同一个 host 的队列 —— 这正是想要的（别让"抓 feed"和"下这张图"同时打同一个站）。
 */
export function withHostSlot<T>(url: string, fn: () => Promise<T>): Promise<T> {
  if (PER_HOST_LIMIT <= 0) return fn()
  return limiterFor(pacingHostOf(url), PER_HOST_LIMIT)(fn)
}

/** 测试用：清空 host → 名额表（否则用例之间会共享同一批 limiter） */
export function resetHostLimiters(): void {
  perHost.clear()
}

/** 生效的每主机并发上限（供日志/诊断） */
export const HOST_CONCURRENCY = PER_HOST_LIMIT
