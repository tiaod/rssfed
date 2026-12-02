import { eq } from "drizzle-orm"
import { db, siteSettings } from "../db"
import { getProxyHosts, setProxyHosts } from "../rss/parser"
import { resolveProxyHosts } from "../rss/proxy-hosts"

/**
 * 代理域名名单的读写（数据库 ↔ 抓取热路径）。
 *
 * 拆成独立 service 的原因见 `rss/proxy-hosts.ts` 的说明：校验/归一化是**纯函数**，
 * 抓取侧同步判定需要的是「已经算好的数组」，两边都不能直接摸数据库。
 * 这里负责把三者接起来：
 *
 *   site_settings.proxy_hosts（persist）
 *          ↓ loadProxyHosts()
 *   rss/parser.ts 的 runtimeProxyHosts（每个抓取请求同步读）
 *
 * ## 为什么不做 TTL 缓存
 *
 * 名单只在两处变化：启动时载入一次、管理员保存时刷新一次。没有第二个写入方，
 * 所以不需要轮询/过期重读 —— 那反而会引入「刚改完 30 秒内不生效」的困惑。
 * 读取时机由写入方控制，行为可预期。
 *
 * ## 失败不能拖垮启动
 *
 * 启动时数据库可能还没就绪（`pnpm db:push` 之前、或迁移未跑）。载入失败就保持
 * 「用环境变量那份」—— 与本次改动之前的行为完全一致 —— 而不是让进程起不来。
 */

/** 站点配置恒为单行 */
const SITE_ID = "site"

/**
 * 从数据库载入名单并注入抓取层。
 *
 * 返回真正生效的名单（便于启动日志回显）。注意「数据库没配」时生效的是**环境变量**
 * 那份，所以这里必须回读 getProxyHosts() 而不是返回空数组 —— 否则启动日志会把
 * 「正在按 env 的名单工作」误报成「不限制」，排查时被误导（第一次实现踩过）。
 */
export async function loadProxyHosts(): Promise<string[]> {
  let stored: string[] | null = null
  try {
    const [row] = await db
      .select({ proxyHosts: siteSettings.proxyHosts })
      .from(siteSettings)
      .where(eq(siteSettings.id, SITE_ID))
      .limit(1)
    stored = row?.proxyHosts ?? null
  } catch (err) {
    // 表不存在 / 数据库还没起来：保持环境变量兜底，不让抓取起不来
    console.warn("[ProxyHosts] 读取数据库失败，暂用环境变量 RSS_FETCH_PROXY_HOSTS:", err instanceof Error ? err.message : err)
    stored = null
  }

  // 两条分支都以 getProxyHosts() 为最终事实来源：stored 为 null 时它返回环境变量那份
  setProxyHosts(stored === null ? null : resolveProxyHosts(stored, []))
  return getProxyHosts()
}

/**
 * 管理员保存后刷新抓取层的名单。
 *
 * 必须在**写库成功之后**调用：先刷新内存再写库，一旦写库失败就会出现
 * 「界面上看到旧值、实际按新值抓取」的错位。
 */
export function applyProxyHosts(stored: string[] | null): void {
  setProxyHosts(stored === null ? null : resolveProxyHosts(stored, []))
}
