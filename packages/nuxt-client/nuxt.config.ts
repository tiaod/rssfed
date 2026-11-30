// https://nuxt.com/docs/api/configuration/nuxt-config
import { generateServiceWorkerManifest } from './build/generate-sw-manifest'

/**
 * 只有开发环境需要把 /api/site-settings/**、/api/files/** 代理到后端（见下方 routeRules）：
 * dev 前后端分端口，而 PWA 的 manifest / 图标必须同源，站点 logo 图片也被改写成同源路径。
 *
 * 判据是 NODE_ENV，且这个保证来自 nuxi 本身而不是 Dockerfile：`nuxi build` 会在加载
 * 本配置**之前**强制 `process.env.NODE_ENV = 'production'`（`nuxi dev` 则设 development，
 * 见 @nuxt/cli 的 overrideEnv），所以这条规则不会进入生产构建 —— 生产由 Caddy 把
 * /api/* 分流到 Hono，请求到不了 Nuxt，规则留着只会在「直连 web 容器排障」时表现为
 * 难以理解的 502。故构建镜像无需额外声明 NODE_ENV。
 *
 * 但若将来绕过 nuxi 改用编程式构建（@nuxt/kit 的 loadNuxt + build），NODE_ENV 不再被
 * 强制设置，需自行保证为 production，否则这条代理规则会被打进生产产物。
 */
const isDev = process.env.NODE_ENV !== 'production'
/** 后端地址：与 runtimeConfig.public.apiBaseUrl 的默认值保持一致 */
const backendBaseUrl = process.env.NUXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3001'
/**
 * 后端 origin（scheme + host + port），给 dev 的 CSP connect-src 用。
 *
 * 取不到（配置写错）时回退空串 —— 那时 connect-src 只剩 'self'，
 * 表现是开发环境登录不上而不是构建失败，与"配置写错不该让进程起不来"的口径一致。
 */
const backendOrigin = (() => {
  try {
    return new URL(backendBaseUrl).origin
  } catch {
    return ''
  }
})()

export default defineNuxtConfig({
  modules: [
    '@nuxt/eslint',
    '@nuxt/ui',
    '@pinia/nuxt',
    '@vueuse/nuxt',
    'nuxt-security'
  ],

  devtools: {
    enabled: true
  },

  css: ['~/assets/css/main.css'],

  ui: {
    fonts: false
  },

  runtimeConfig: {
    public: {
      // better-auth 直连 Hono 后端（同源 Cookie 由 CORS + credentials 处理）
      authBaseUrl: 'http://localhost:3001/api/auth',
      // Hono 后端地址，前端直连
      apiBaseUrl: 'http://localhost:3001'
    }
  },

  // 监听 0.0.0.0，方便局域网（手机）访问开发服务器
  devServer: {
    host: '0.0.0.0'
  },

  compatibilityDate: '2025-01-15',

  nitro: {
    // 离线外壳预渲染成静态 HTML：Service Worker 在断网且没有同路径缓存时返回它
    // （见 public/sw.js 与 app/pages/offline.vue）
    prerender: {
      routes: ['/offline']
    },
    routeRules: {
      // PWA 的 manifest 与图标必须是**同源**路径：manifest 里的 start_url / scope 语义
      // 基于它所在的 origin，用跨域地址（http://localhost:3001）会让浏览器拒绝或按
      // 错误的 origin 处理，iOS Safari 更是基本不认。
      //
      // 但开发环境前后端分端口（前端 3000、后端 3001），/api/site-settings/* 会打到
      // Nuxt 上 404 —— 手机上通过局域网访问 dev 时「添加到主屏幕」就读不到 manifest。
      // 故只在这一条前缀上做代理，且**仅限开发环境**（生产由 Caddy 分流，见文件头 isDev）。
      //
      // ⚠️ 必须是精确前缀，不能写成 /api/**:那会连着 /api/_nuxt_icon/* 一起转给 Hono，
      // 于是线上图标整片空白（见下方注释与 deploy/Caddyfile）。
      ...(isDev
        ? {
            '/api/site-settings/**': { proxy: `${backendBaseUrl}/api/site-settings/**` },
            // 动态 favicon 的后端实现（内容按站点配置生成）：dev 下不代理时请求会落到
            // Nuxt（没有这条路由），浏览器拿不到按配置生成的 ICO。
            '/favicon.ico': { proxy: `${backendBaseUrl}/favicon.ico` },
            // 站点 logo / 图标的上传文件：服务端下发时已统一改写为同源 /api/files/*
            // （见 app/utils/siteAssetUrl.ts）。生产由 Caddy 把 /api/* 分流到 Hono；
            // dev 缺这条代理时请求打在本服务上 404，AppLogo 会静默回退到内置 logo
            // （外观上像是「设置了 logo 却不生效」）。
            '/api/files/**': { proxy: `${backendBaseUrl}/api/files/**` }
          }
        : {})
      // 注意：不要在这里添加 /api/** 的全局代理规则，
      // 否则会覆盖 @nuxt/icon 等模块的服务端路由。
      // 生产反代同理：/api/_nuxt_icon/* 必须留在 Nuxt 上，不能跟着 /api/* 转给后端，
      // 否则线上图标整片空白（见 deploy/Caddyfile 与 docs/troubleshooting/reverse-proxy.md）。
    }
  },

  hooks: {
    // 静态资源都落到 .output/public 之后，生成 SW 的预缓存清单并把构建号写进 sw.js
    'nitro:build:public-assets': async (nitro) => {
      const { version, count } = await generateServiceWorkerManifest(nitro.options.output.publicDir)
      console.log(`[sw] 预缓存清单已生成：${count} 个资源，版本 ${version}`)
    }
  },

  eslint: {
    config: {
      stylistic: {
        commaDangle: 'never',
        braceStyle: '1tbs'
      }
    }
  },

  // 离线优先：把图标数据随客户端 bundle 一起下发（编译期内联进 JS，不是运行时再发请求）。
  // 客户端 loadIcon() 会先 initClientBundle(addIcon) 注册本地数据，命中后就不访问
  // /api/_nuxt_icon —— 断网可用，也不再依赖反代放行该路径。
  icon: {
    clientBundle: {
      // 扫描源码里写死的 i-lucide-xxx（去重后约 70 个，未压缩 20KB 左右）。
      //
      // ⚠️ 不能只写 scan: true：它的默认 glob 只含 `vue/jsx/tsx/md/yml`，**不含 .ts**，
      // 于是写在 .ts 里的图标名（如 utils/listViews.ts 的六个版式图标）不会进 bundle，
      // 线上又没有可用的 /api/_nuxt_icon 兜底（被反代分流给后端），图标就整片空白——
      // 只有同名图标恰好也出现在某个 .vue 里时才看得见（博客视图的 newspaper 就是这样）。
      // 故显式补上 ts/mts/js/mjs。
      scan: {
        globInclude: ['**/*.{vue,ts,mts,js,mjs,jsx,tsx,md,mdc,mdx,yml,yaml}']
      },
      // Nuxt UI 组件内部的默认图标不写在项目源码里，scan 也扫不到
      // （默认排除 node_modules，扫描也进不到 @nuxt/ui 的 dist/*.mjs），
      // 必须显式列出，否则模态框关闭、主题切换、下拉箭头这类图标在离线时会空白。
      // 清单取自 @nuxt/ui 的默认 ui.icons 表；与扫描结果重复的部分内部用 Set 去重，不额外占体积。
      icons: [
        'lucide:arrow-down',
        'lucide:arrow-left',
        'lucide:arrow-right',
        'lucide:arrow-up',
        'lucide:arrow-up-right',
        'lucide:check',
        'lucide:chevron-down',
        'lucide:chevron-left',
        'lucide:chevron-right',
        'lucide:chevron-up',
        'lucide:chevrons-left',
        'lucide:chevrons-right',
        'lucide:circle-alert',
        'lucide:circle-check',
        'lucide:circle-x',
        'lucide:copy',
        'lucide:copy-check',
        'lucide:ellipsis',
        'lucide:eye',
        'lucide:eye-off',
        'lucide:file',
        'lucide:folder',
        'lucide:folder-open',
        'lucide:grip-vertical',
        'lucide:hash',
        'lucide:info',
        'lucide:lightbulb',
        'lucide:loader-circle',
        'lucide:menu',
        'lucide:minus',
        'lucide:monitor',
        'lucide:moon',
        'lucide:panel-left-close',
        'lucide:panel-left-open',
        'lucide:plus',
        'lucide:rotate-ccw',
        'lucide:search',
        'lucide:square',
        'lucide:sun',
        'lucide:terminal',
        'lucide:triangle-alert',
        'lucide:upload',
        'lucide:x'
      ]
    }
  },

  /**
   * 内容安全策略 —— 用 nuxt-security 在 **Nitro 层**注入 nonce，替代 Caddyfile 里那条
   * `script-src 'self' 'unsafe-inline'`。
   *
   * ## 为什么需要它（Caddy 那条 CSP 的已知弱点）
   *
   * Nuxt SSR 每页输出 6 个内联可执行脚本（site-settings 预读、devtools metric、
   * color-mode、`__NUXT__` config）。Caddy 是流式反代、拿不到渲染上下文，没法给它们
   * 打 nonce，只能放行 `'unsafe-inline'` —— 而那等于**脚本防护基本没生效**
   * （正文是订阅源任意 HTML，这里的价值主要是 base-uri / object-src）。
   *
   * nuxt-security 的 `40-cspSsrNonce` 插件挂在 `render:html` 上，正好能在 HTML 生成时
   * 给每个 `<script>` / `<style>` / `<link>` 打 nonce，并把同一个值写进 CSP 头。
   * 于是在服务端就完成了 Caddy 做不到的那一步。
   *
   * ## 关键：nonce 存在时浏览器**忽略** 'unsafe-inline'
   *
   * 按 CSP3 规定，`script-src` 里只要出现 `'nonce-xxx'`，`'unsafe-inline'` 就被忽略。
   * 所以这里**不写** 'unsafe-inline'，但也**不该**依赖"写了也没用"——
   * 显式不写，读代码的人才知道意图。
   *
   * ## 与 Caddyfile 的关系（两处都留着，不要删）
   *
   * - Caddy 的 CSP 覆盖**全部**页面响应，包括 Nuxt 渲染失败的边缘情况；
   * - nuxt-security 的 CSP 覆盖 Nuxt 渲染出的 HTML，且带 nonce。
   * 浏览器对**多个** CSP 头取**交集**，所以两者叠加是更严而不是互相覆盖 ——
   * （Caddy `header` 指令对同一个响应头是覆盖语义，那是 Caddy 内部的事，
   * 这里说的是浏览器同时收到两个 CSP 头的行为。）
   * 前提是两边的指令集不能互相矛盾，所以下面所有取值都与 Caddyfile 对齐。
   */
  security: {
    // 只保留 CSP / nonce 相关能力，其余默认值逐个关掉。
    //
    // 为什么要关：nuxt-security 默认会开 rateLimiter（150 请求/5 分钟/IP）、
    // requestSizeLimiter、xssValidator、CSRF、SRI 等。本项目的：
    //   - 限流已在反代层考虑，Nuxt 只服务页面与 PouchDB 代理，
    //     在 Nuxt 层再加一层内存 LRU 限流会在多副本时失真、且影响离线同步的大量小请求；
    //   - 上传/表单走 Hono（/api/*），到不了 Nuxt；
    //   - SRI 会给静态资源算哈希，而 SW 预缓存清单与 /_nuxt/* 的版本号策略已经由
    //     build/generate-sw-manifest.ts 管着，两套机制叠加容易在发版后互相打架。
    // 关掉它们让这个模块**只做一件事**：给 HTML 打 nonce + 下发 CSP 头。
    headers: {
      contentSecurityPolicy: {
        'default-src': ['\'self\''],
        // nonce 由 40-cspSsrNonce 在 render:html 时注入到每个 <script> 上。
        // 不写 'unsafe-inline'：见上面 CSP3 的说明。
        // 'strict-dynamic' 会忽略 host 白名单、只信任被 nonce 脚本动态加载的脚本 ——
        // Nuxt 的 entry.async.js 正是由带 nonce 的 <script type=module> 加载的，
        // 所以它能工作；但 PouchDB / better-auth 有些动态注入路径，先不开，
        // 等验证过再考虑收紧。
        //
        // ⚠️ 'unsafe-eval' **不能删**：PouchDB 的 map view 把 map 函数以**字符串**存在
        // 设计文档里，复制到本地后必须 `new Function` 现场编译（pouchdb 的 scopeEval，
        // 见 node_modules 里 pouchdb-browser 的 evalFunctionWithEval）。没有这一项时
        // 浏览器抛 EvalError，而本地视图是时间线/单源/分组/未读扫描**唯一**的取数通道 ——
        // 表现是「本地库有几千条、列表却是空态」（这个组合骗过了很久：同步计数在涨、
        // 右栏库体积正常，只有列表空）。nonce 管不到这种编译，只能显式放行 eval。
        //
        // 风险取舍：eval 的 XSS 价值前提是「攻击者已经能在页面里跑脚本」，而本页面
        // 唯一的不可信输入是订阅源正文，它经 useSafeHtml 清洗后进 sandbox iframe / v-html，
        // 拿不到执行上下文。所以这里放行 eval 换来的是离线阅读能力，代价可接受。
        'script-src': ['\'self\'', '\'nonce-{{nonce}}\'', '\'unsafe-eval\''],
        // 内联 style 属性（图片占位、iframe 尺寸）与 Nuxt UI 注入的样式需要它。
        // nonce 管不到 `style=""` 这类**属性**，所以这里确实需要 unsafe-inline。
        'style-src': ['\'self\'', '\'unsafe-inline\''],
        // blob: 是必需的：正文图与源图标都经 URL.createObjectURL 换成 blob URL（离线图片）。
        // https: 是因为正文图片可能直连外站（未缓存时回退原 URL）。
        'img-src': ['\'self\'', 'data:', 'blob:', 'https:'],
        // 同上：<video>/<audio> 的封面与直链。
        'media-src': ['\'self\'', 'blob:', 'https:'],
        'font-src': ['\'self\'', 'data:'],
        // PouchDB 复制走同源 HTTP；生产 NUXT_PUBLIC_API_BASE_URL = PUBLIC_URL（同域），
        // 所以生产只需要 'self'。
        //
        // dev 例外：前后端分端口（3000 / 3001），登录态查询与 PouchDB 代理都直连 3001。
        // 不加这一条的话开发环境会**登录不上**（实测 better-auth 的
        // /api/auth/get-session 被 connect-src 拒绝，登录按钮点了没反应）。
        // 只在 isDev 时追加，生产产物里不会出现这个 origin。
        'connect-src': isDev ? ['\'self\'', backendOrigin] : ['\'self\''],
        // 正文里的 iframe 播放器。白名单由管理员在后台维护、会变，写死会漂移；
        // 实际拦截已在前端 resolveIframeSrc 完成（见 app/utils/iframePolicy.ts）。
        'frame-src': ['https:'],
        'object-src': ['\'none\''],
        // 防 <base> 劫持页面内所有相对地址 —— 对 XSS 是实打实的加成。
        'base-uri': ['\'self\''],
        'form-action': ['\'self\''],
        // 与 Caddyfile 一致：不允许被任何上游 iframe（点击劫持）。
        // 默认值是 'self'，对带管理台的应用太宽。
        'frame-ancestors': ['\'none\''],
        // ⚠️ 必须**显式关掉**：nuxt-security 的默认 config 里它是 true，而这里传的
        // contentSecurityPolicy 对象是**浅合并**进默认值的 —— 不写就继承 true。
        // 后果：本地用 http 试跑时浏览器把同源资源全升级成 https，整站打不开
        // （第一次验证时漏了这条，CSP 头里确实带着 upgrade-insecure-requests）。
        'upgrade-insecure-requests': false
      },
      // 其余安全头交给 Caddyfile 统一管理，避免两处各自下发、值不一致时以哪个为准说不清。
      // 例外：这几个留着无害且 nuxt-security 默认为合理值，但显式关掉更清楚。
      crossOriginEmbedderPolicy: false,
      crossOriginOpenerPolicy: false,
      crossOriginResourcePolicy: false,
      originAgentCluster: false,
      strictTransportSecurity: false,
      xFrameOptions: false,
      xXSSProtection: false,
      xDNSPrefetchControl: false,
      xDownloadOptions: false,
      xPermittedCrossDomainPolicies: false,
      referrerPolicy: false,
      permissionsPolicy: false
    },
    // 下面这些都是"默认开"，本项目不需要（理由见上面 headers 的注释）。
    // 选项名以 ModuleOptions 为准：SRI 那个是 `sri`，不是 subresourceIntegrity
    // （写错会过 tsc 吗？不会 —— 它会让 nuxt typecheck 报 TS2353，别凭印象写）。
    enabled: true,
    rateLimiter: false,
    requestSizeLimiter: false,
    xssValidator: false,
    sri: false,
    csrf: false,
    corsHandler: false,
    allowedMethodsRestricter: false,
    // nonce 是本模块存在的**唯一理由**，必须开
    nonce: true,
    hidePoweredBy: true
  }
})
