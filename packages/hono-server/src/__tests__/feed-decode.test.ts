import { describe, expect, it } from "vitest"
import {
  charsetFromContentType,
  charsetFromXmlDeclaration,
  decodeFeedBody,
  safeLink,
} from "../rss/parser"

/**
 * 订阅源正文的**编码识别与解码**，以及条目链接的**协议过滤**。
 *
 * 后半部分（safeLink 相关用例）对应的故障是：条目 link 原样透传，客户端直接当
 * href 用且不经过 DOMPurify（净化只作用于 content 那段 HTML），于是 javascript:
 * 能进到同源上下文。
 *
 * `body.toString("utf-8")` 无视 `Content-Type` 与 XML 声明的编码，GBK/GB2312 的中文源
 * 整篇解成乱码，而且**入库后不可逆**（`content` 已经是坏的了）。
 *
 * feedsmith 不做编码转换：它底层是 fast-xml-parser，`parse` 的入参就是 JS 字符串
 * （`parserConfig` 里全是 `trimValues` / `processEntities` 这类解析选项，没有任何
 * 编码相关的项）。字节 → 字符串这一步在它之前、由调用方负责 —— 对照 Miniflux 有独立的
 * `internal/reader/encoding` 包，在交给 XML 解码器之前就把 reader 包成了正确字符集。
 */

describe("charsetFromContentType", () => {
  it("取 charset 参数（大小写、引号、空格都容忍）", () => {
    expect(charsetFromContentType("text/xml; charset=GBK")).toBe("GBK")
    expect(charsetFromContentType('application/rss+xml; charset="gb2312"')).toBe("gb2312")
    expect(charsetFromContentType("text/xml;charset= utf-8 ")).toBe("utf-8")
  })

  it("没有 charset 参数时返回 null", () => {
    expect(charsetFromContentType("text/xml")).toBeNull()
    expect(charsetFromContentType(undefined)).toBeNull()
    expect(charsetFromContentType("")).toBeNull()
  })

  it("不被值里的 charset 字样误命中", () => {
    // 只认 `; charset=` 形式的参数，不是全串 includes
    expect(charsetFromContentType('text/xml; profile="charset=gbk"')).toBeNull()
  })
})

describe("charsetFromXmlDeclaration", () => {
  it("从 XML 声明里取 encoding", () => {
    expect(charsetFromXmlDeclaration(Buffer.from('<?xml version="1.0" encoding="gb2312"?><rss/>'))).toBe("gb2312")
    expect(charsetFromXmlDeclaration(Buffer.from("<?xml version='1.0' encoding='GBK'?><rss/>"))).toBe("GBK")
  })

  it("没有声明（JSON Feed / 裸 XML）时返回 null", () => {
    expect(charsetFromXmlDeclaration(Buffer.from('{"version":"https://jsonfeed.org/version/1"}'))).toBeNull()
    expect(charsetFromXmlDeclaration(Buffer.from("<rss/>"))).toBeNull()
  })

  it("只在开头 1KB 里找，不会为声明扫整个文档", () => {
    const padding = " ".repeat(2048)
    expect(charsetFromXmlDeclaration(Buffer.from(`<rss>${padding}<?xml encoding="gbk"?>`))).toBeNull()
  })
})

describe("decodeFeedBody", () => {
  const gbkXml = Buffer.from(
    "3c3f786d6c2076657273696f6e3d22312e302220656e636f64696e673d22676232333132223f3e"
    + "3c7273733e3c6368616e6e656c3e3c7469746c653ed6d0cec4b1eacce23c2f7469746c653e3c2f6368616e6e656c3e3c2f7273733e",
    "hex",
  )
  // 上面那串里的 GBK 字节 d6d0 cec4 b1ea cce2 = "中文标题"（由 "中文标题".encode("gbk") 得出）

  it("按 XML 声明解出 GBK 中文（原先 toString('utf-8') 得到乱码）", () => {
    const decoded = decodeFeedBody(gbkXml, "application/rss+xml")
    expect(decoded).toContain("<title>中文标题</title>")
    // 反面证据：硬解 UTF-8 会得到替换字符
    expect(gbkXml.toString("utf-8")).not.toContain("中文标题")
  })

  it("Content-Type 的 charset 优先于 XML 声明", () => {
    // 声明写 gb2312、头写 utf-8：按 HTTP 头（RFC 7231）解
    const utf8 = Buffer.from('<?xml version="1.0" encoding="gb2312"?><rss><title>中文</title></rss>', "utf-8")
    expect(decodeFeedBody(utf8, "text/xml; charset=utf-8")).toContain("中文")
  })

  it("JSON Feed 强制 UTF-8，忽略头部声明的其它编码", () => {
    const json = Buffer.from('{"version":"https://jsonfeed.org/version/1.1","title":"中文"}', "utf-8")
    // 头部误报 gbk 时不能把 UTF-8 的 JSON 解坏
    expect(decodeFeedBody(json, "application/feed+json; charset=gbk")).toContain("中文")
  })

  it("没有编码信息时按 UTF-8", () => {
    const utf8 = Buffer.from("<rss><title>中文</title></rss>", "utf-8")
    expect(decodeFeedBody(utf8, "text/xml")).toContain("中文")
  })

  it("不认识的编码名退回 UTF-8 而不是让抓取失败", () => {
    const utf8 = Buffer.from("<rss><title>中文</title></rss>", "utf-8")
    expect(decodeFeedBody(utf8, "text/xml; charset=x-not-a-real-charset")).toContain("中文")
  })

  it("非法字节不抛错（TextDecoder 非 fatal）", () => {
    const broken = Buffer.concat([Buffer.from("<rss><title>"), Buffer.from([0xff, 0xfe]), Buffer.from("</title></rss>")])
    expect(() => decodeFeedBody(broken, "text/xml; charset=gbk")).not.toThrow()
  })
})

describe("safeLink", () => {
  it("放行 http/https", () => {
    expect(safeLink("https://example.com/post")).toBe("https://example.com/post")
    expect(safeLink("http://example.com/post")).toBe("http://example.com/post")
    expect(safeLink("  https://example.com/post  ")).toBe("https://example.com/post")
  })

  it("拒绝 javascript: / data: / vbscript: / file:", () => {
    // 这是本条防线存在的原因：条目 link 直接进 <a href>，不经 DOMPurify
    expect(safeLink("javascript:alert(document.domain)")).toBeUndefined()
    expect(safeLink("JavaScript:alert(1)")).toBeUndefined()
    expect(safeLink("data:text/html;base64,PHNjcmlwdD4=")).toBeUndefined()
    expect(safeLink("vbscript:msgbox(1)")).toBeUndefined()
    expect(safeLink("file:///etc/passwd")).toBeUndefined()
  })

  it("空值/相对地址/无法解析的串都返回 undefined（前端退化成纯文本）", () => {
    expect(safeLink(undefined)).toBeUndefined()
    expect(safeLink(null)).toBeUndefined()
    expect(safeLink("")).toBeUndefined()
    expect(safeLink("   ")).toBeUndefined()
    expect(safeLink("/relative/path")).toBeUndefined()
    expect(safeLink("not a url")).toBeUndefined()
  })
})

describe("解析结果里的 link 已经被过滤", () => {
  it("恶意 link 不会落进 ParsedItem.link", async () => {
    const { parseFeedContent } = await import("../rss/parser")
    const xml = '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>'
      + "<item><title>x</title><link>javascript:alert(1)</link><guid>g1</guid>"
      + "<description>d</description></item></channel></rss>"
    const feed = parseFeedContent(xml)
    expect(feed.items[0]?.link).toBeUndefined()
  })

  it("正常 link 原样保留", async () => {
    const { parseFeedContent } = await import("../rss/parser")
    const xml = '<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>'
      + "<item><title>x</title><link>https://example.com/a</link><guid>g1</guid>"
      + "<description>d</description></item></channel></rss>"
    expect(parseFeedContent(xml).items[0]?.link).toBe("https://example.com/a")
  })

  it("Atom 的 alternate 链接同样被过滤", async () => {
    const { parseFeedContent } = await import("../rss/parser")
    const xml = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>'
      + '<entry><title>x</title><id>i1</id><link rel="alternate" href="javascript:alert(1)"/>'
      + "<summary>s</summary></entry></feed>"
    expect(parseFeedContent(xml).items[0]?.link).toBeUndefined()
  })
})
