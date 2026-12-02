// 站点品牌/外观配置的类型定义（对应后端 /api/site-settings 系列接口）

/** 管理员可更新的品牌字段（null 表示恢复默认；缺省字段不更新） */
export interface SiteSettingsUpdate {
  siteTitle?: string | null
  description?: string | null
  primaryColor?: string | null
  skin?: string | null
  // PWA 专项配置：留空（null）时由后端按「站点品牌 → 内置默认」逐级回退
  /** 主屏幕图标下的短名（≤30 字符，建议 ≤12） */
  pwaShortName?: string | null
  /** 显示模式：standalone | minimal-ui | fullscreen | browser */
  pwaDisplay?: string | null
  /** manifest 的 theme_color（hex）；留空回退 primaryColor */
  pwaThemeColor?: string | null
  /** manifest 的 background_color 与图标底色（hex）；留空回退 primaryColor */
  pwaBackgroundColor?: string | null
  /**
   * 正文 <iframe> 的第三方地址前缀白名单。
   * null = 恢复内置默认；空数组 = 不放行任何第三方嵌入（与订阅源同源的嵌入不受影响）。
   */
  iframeWhitelist?: string[] | null
  /**
   * 只有名单内的域名走抓取代理。
   * null = 删掉数据库配置、回退环境变量 RSS_FETCH_PROXY_HOSTS；
   * 空数组 = 不限制（配了代理则所有域名都走）。
   */
  proxyHosts?: string[] | null
}

/** PWA 显示模式的合法取值（与后端 DISPLAY_MODES 一致） */
export const PWA_DISPLAY_MODES = [
  { value: 'standalone', label: '独立窗口（推荐）', description: '隐藏浏览器地址栏，最接近原生应用' },
  { value: 'minimal-ui', label: '最小化界面', description: '保留少量浏览器控件' },
  { value: 'fullscreen', label: '全屏', description: '完全占满屏幕，无系统状态栏' },
  { value: 'browser', label: '浏览器标签页', description: '与普通网页一致，仅作为快捷方式' }
] as const

/** 公开读取的安全子集（免登录，前端渲染与服务端/本地缓存用它） */
export interface SiteSettingsPublic {
  siteTitle?: string | null
  description?: string | null
  logoUrl?: string | null
  /** 深色模式专用 Logo；未配置时深色模式沿用 logoUrl */
  logoDarkUrl?: string | null
  primaryColor?: string | null
  skin?: string | null
  pwaShortName?: string | null
  pwaDisplay?: string | null
  pwaThemeColor?: string | null
  pwaBackgroundColor?: string | null
  /** PWA 方形图标 URL；为空时图标由站点 logo 裁剪或内置默认图形生成 */
  pwaIconUrl?: string | null
  /** 品牌配置版本号：换图标或改主题色后变化，前端用它给图标 URL 打 ?v= 破除短缓存 */
  version?: string | null
  /**
   * 生效的正文 iframe 白名单（未配置时为内置默认）。
   * 渲染层据此过滤第三方嵌入，见 utils/iframePolicy.ts。
   */
  iframeWhitelist?: string[]
}

/** 管理员读取的完整视图（含内部扩展与更新时间） */
export interface SiteSettingsFull extends SiteSettingsPublic {
  /** 生效的白名单：管理员界面直接编辑这一份 */
  iframeWhitelist: string[]
  /** 内置默认白名单：用于「恢复默认」以及判断当前是否仍是默认 */
  iframeWhitelistDefaults: string[]
  /** 数据库里存的原值：null = 没在界面上配过（抓取用环境变量那份） */
  proxyHosts?: string[] | null
  /** 抓取层当前实际生效的名单（含环境变量回退），用于回显「真正在用的规则」 */
  proxyHostsEffective?: string[]
  extras?: Record<string, unknown>
  createdAt: string
  updatedAt: string
}
