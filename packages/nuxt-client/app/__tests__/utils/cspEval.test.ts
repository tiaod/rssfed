import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { LOCAL_VIEWS } from '~/utils/localViews'

/**
 * CSP 必须放行 `'unsafe-eval'`，否则离线列表全空。
 *
 * ## 为什么这条约束必须有测试
 *
 * 本地条目列表（时间线 / 单源 / 分组 / 「只看未读」扫描）**只**走 PouchDB 的 map view，
 * 而 map 函数在设计文档里是**字符串**，复制到浏览器后必须用 `new Function` 现场编译
 * （pouchdb 的 `scopeEval`，见 pouchdb-browser 的 `evalFunctionWithEval`）。
 *
 * CSP 不放行 eval 时，编译抛 `EvalError`，而 `queryViewFrom` 的 catch 把它吞成空数组 ——
 * 于是「本地库有几千条」与「列表空态」在界面上完全一样，同步计数还在涨、右栏体积也正常。
 * 这个组合极难自查，实测就是靠 `_design` 建了两个索引库、`document-store` 却全是 0 行
 * 才定位到（见 docs/troubleshooting/security-and-csp.md）。
 *
 * 所以这里对**两处** CSP 做字面量断言：浏览器对多个 CSP 头取**交集**，
 * 只改 nuxt.config 而漏了 Caddyfile，结论仍然是「被拦」—— 改一处等于没改。
 */

// 用 cwd 而不是 import.meta.url：vitest 跑在 happy-dom 环境里，import.meta.url 不是 file: 协议
const NUXT_CONFIG_PATH = resolve(process.cwd(), 'nuxt.config.ts')
const CADDYFILE_PATH = resolve(process.cwd(), '../../deploy/Caddyfile')

/** nuxt.config.ts 里 script-src 那一行（把源码里的 `\'` 转义还原成实际下发的引号） */
function nuxtScriptSrcLine(): string {
  const source = readFileSync(NUXT_CONFIG_PATH, 'utf8')
  const match = /'script-src':\s*\[([^\]]*)\]/.exec(source)
  if (!match) throw new Error('nuxt.config.ts 里找不到 script-src')
  return match[1]!.replace(/\\'/g, '\'')
}

/** Caddyfile 里页面那条 CSP 的 script-src 段 */
function caddyScriptSrc(): string {
  const source = readFileSync(CADDYFILE_PATH, 'utf8')
  const match = /header @nuxt_pages Content-Security-Policy "([^"]*)"/.exec(source)
  if (!match) throw new Error('Caddyfile 里找不到 @nuxt_pages 的 CSP')
  const directive = /script-src ([^;]*)/.exec(match[1]!)
  if (!directive) throw new Error('Caddyfile 的页面 CSP 里找不到 script-src')
  return directive[1]!
}

describe('CSP 放行 unsafe-eval（PouchDB map view 的前提）', () => {
  it('nuxt.config.ts 的 script-src 含 unsafe-eval', () => {
    expect(nuxtScriptSrcLine()).toContain('\'unsafe-eval\'')
  })

  it('Caddyfile 的页面 CSP 也含 unsafe-eval（多条策略取交集，漏一处即失效）', () => {
    expect(caddyScriptSrc()).toContain('\'unsafe-eval\'')
  })

  it('PouchDB 的 map 函数确实是字符串（所以非 eval 不可）', () => {
    // 这两个视图的值是字符串源码而不是函数：PouchDB 会把它存进设计文档再复制到本地，
    // 本地只能靠 eval 编译。改成函数指针的话这里会失败 —— 那时才该重新评估 unsafe-eval。
    for (const view of Object.values(LOCAL_VIEWS.views)) {
      expect(typeof view.map).toBe('string')
      expect(view.map).toContain('function')
    }
  })
})
