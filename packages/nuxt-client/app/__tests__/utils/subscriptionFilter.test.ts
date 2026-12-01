import { describe, expect, it } from 'vitest'
import { parseStatusFilter } from '../../utils/subscriptionFilter'

/**
 * 地址栏 `?status=` 的解析。
 *
 * 这个函数只有一个职责：**别把列表筛空**。时间线右栏的「有源抓取失败」是它唯一的深链来源，
 * 一次手改地址或一条过期链接如果被当成合法状态，用户会看到一个空列表 ——
 * 那比「没筛」糟糕得多，因为它看起来像订阅丢了。
 */
describe('parseStatusFilter', () => {
  it('认三种状态，其余一律回到「全部」', () => {
    expect(parseStatusFilter('error')).toBe('error')
    expect(parseStatusFilter('active')).toBe('active')
    expect(parseStatusFilter('paused')).toBe('paused')
    expect(parseStatusFilter('all')).toBe('all')
  })

  it('脏值不筛：空串 / undefined / 任意字符串都退回「全部」', () => {
    for (const junk of ['', 'ERROR', 'failed', '0', undefined, null, 42, {}]) {
      expect(parseStatusFilter(junk)).toBe('all')
    }
  })

  it('同名参数出现多次时取第一个（路由给的是数组）', () => {
    expect(parseStatusFilter(['error', 'active'])).toBe('error')
    // 第一个认不出时也只看第一个：不要偷偷从数组里挑一个能用的
    expect(parseStatusFilter(['bogus', 'error'])).toBe('all')
  })
})
