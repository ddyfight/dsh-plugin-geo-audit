/**
 * 零依赖 HTML 语义、标题树、图片/表格、内链、Schema、WAF 与实体指标解析器。
 * 针对真实中文企业官网的常见 DOM 特征做了专项优化。
 */

const ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  copy: '©',
}

export function decodeEntities(str) {
  return String(str ?? '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-zA-Z]+);/g, (full, name) => ENTITY_MAP[name.toLowerCase()] ?? full)
}

function parseAttrs(attrText) {
  const attrs = {}
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(attrText))) {
    const key = m[1].toLowerCase()
    const val = m[2] ?? m[3] ?? m[4] ?? ''
    attrs[key] = decodeEntities(val)
  }
  return attrs
}

function stripTagsToText(html) {
  const withoutBlocks = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
  return decodeEntities(withoutBlocks.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

export function quickExtractTitle(html) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? ''))
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : ''
}

export function quickExtractCanonical(html) {
  const re = /<link\b([^>]+)>/gi
  let m
  while ((m = re.exec(String(html ?? '')))) {
    const attrs = parseAttrs(m[1])
    if (String(attrs.rel ?? '').toLowerCase().split(/\s+/).includes('canonical') && attrs.href) {
      return attrs.href.trim()
    }
  }
  return ''
}

/** 识别常见 WAF / 人机验证 / 5秒盾 / 拦截页 */
export function detectWafChallenge(status, html, title) {
  const sample = `${title} ${String(html ?? '').slice(0, 6000)}`.toLowerCase()
  const reasons = []
  if (status === 403) reasons.push('HTTP 403 拒绝访问')
  if (status === 429) reasons.push('HTTP 429 触发限流')
  if (status === 503 && /cloudflare|just a moment|ddos|checking your browser/i.test(sample)) {
    reasons.push('5秒盾 / 浏览器校验')
  }
  if (/just a moment\.\.\.|cf-browser-verification|challenge-platform/i.test(sample)) {
    reasons.push('Cloudflare 人机验证')
  }
  if (/安全狗|宝塔防火墙|雷池|aliyun.*waf|acw_sc__v2|人机验证|滑动验证|访问过于频繁|请完成安全验证/i.test(sample)) {
    reasons.push('国内 WAF / 滑块或 JS 质询拦截')
  }
  return { blocked: reasons.length > 0, reasons }
}

/** 从可见文本中提取“数字 + 单位 + 业务标签”用于跨页一致性核查 */
export function extractEntityMetrics(visibleText) {
  const text = String(visibleText ?? '')
  const metrics = []
  const labels = [
    '行业经验', '年经验', '从业经验', '成立',
    '团队核心人员', '团队规模', '专业团队', '员工',
    '覆盖国家和地区', '覆盖国家', '服务国家',
    '核心项目', '服务项目', '合作项目', '解决方案', '产品',
    '服务客户', '成功案例', '客户案例', '企业客户',
  ]
  for (const label of labels) {
    // 匹配 “10年+ 行业经验” 或 “5 年 行业经验”
    const beforeRe = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(年|万|家|个|人|\\+|%)*\\s*${label}`, 'g')
    let m
    while ((m = beforeRe.exec(text))) {
      metrics.push({ label, number: Number(m[1]), raw: m[0].trim() })
    }
    // 后置数字必须带明确连接词（：/:/超/达/约/超过），避免误把相邻指标卡的数字串在一起
    const afterRe = new RegExp(`${label}\\s*[：:超达约超过]+\\s*(\\d+(?:\\.\\d+)?)\\s*(年|万|家|个|人|\\+|%)*`, 'g')
    while ((m = afterRe.exec(text))) {
      metrics.push({ label, number: Number(m[1]), raw: m[0].trim() })
    }
  }
  // 去重
  const seen = new Set()
  return metrics.filter((item) => {
    const key = `${item.label}:${item.number}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * 完整解析单个 HTML 页面
 */
export function analyzeHtml(html, pageUrl) {
  const source = String(html ?? '')
  const parsedUrl = (() => {
    try { return new URL(pageUrl) } catch { return null }
  })()
  const host = parsedUrl?.hostname?.replace(/^www\./i, '').toLowerCase() ?? ''

  // 1. html lang
  const htmlTag = /<html\b([^>]*)>/i.exec(source)
  const htmlLang = htmlTag ? (parseAttrs(htmlTag[1]).lang || '') : ''

  // 2. title & meta & canonical & OG
  const title = quickExtractTitle(source)
  let description = ''
  let keywords = ''
  let robotsMeta = ''
  let viewport = ''
  const ogTags = {}
  const metaRe = /<meta\b([^>]+)>/gi
  let m
  while ((m = metaRe.exec(source))) {
    const a = parseAttrs(m[1])
    const name = String(a.name ?? '').toLowerCase()
    const prop = String(a.property ?? '').toLowerCase()
    const content = a.content ?? ''
    if (name === 'description' && !description) description = content
    else if (name === 'keywords' && !keywords) keywords = content
    else if (name === 'robots') robotsMeta = content
    else if (name === 'viewport') viewport = content
    if (prop.startsWith('og:')) ogTags[prop] = content
  }

  const canonical = quickExtractCanonical(source)

  // 3. 语义标签与表格计数
  const countTag = (tag) => (source.match(new RegExp(`<${tag}\\b`, 'gi')) || []).length
  const semanticCounts = {
    header: countTag('header'),
    nav: countTag('nav'),
    main: countTag('main'),
    article: countTag('article'),
    section: countTag('section'),
    aside: countTag('aside'),
    footer: countTag('footer'),
  }
  const tableStats = {
    table: countTag('table'),
    thead: countTag('thead'),
    th: countTag('th'),
    tr: countTag('tr'),
    ul: countTag('ul'),
    ol: countTag('ol'),
    dl: countTag('dl'),
    time: countTag('time'),
  }

  // 检查 meta robots 中的 AI/索引限制指令（noindex / nosnippet / noai / noimageai）
  const robotsDirectives = String(robotsMeta || '')
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean)
  const restrictiveMetaDirectives = robotsDirectives.filter((d) =>
    ['noindex', 'nosnippet', 'noai', 'noimageai', 'max-snippet:0'].includes(d),
  )

  // 4. 正文文本与 <main> 内正文占比
  const visibleText = stripTagsToText(source)
  const mainBlocks = []
  const mainRe = /<main\b[^>]*>([\s\S]*?)<\/main>/gi
  while ((m = mainRe.exec(source))) mainBlocks.push(stripTagsToText(m[1]))
  const mainText = mainBlocks.join(' ').trim()
  const mainTextRatio = visibleText.length ? Number((mainText.length / visibleText.length).toFixed(3)) : 0

  // 5. H1-H6 层级树、跳级、空标题、H1 前的前置标题（常见导航滥用 H3）
  const headings = []
  const headingCounts = { h1: 0, h2: 0, h3: 0, h4: 0, h5: 0, h6: 0 }
  const hRe = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi
  while ((m = hRe.exec(source))) {
    const tag = m[1].toLowerCase()
    const level = Number(tag[1])
    const txt = stripTagsToText(m[2]).slice(0, 120)
    headingCounts[tag] += 1
    headings.push({ tag, level, text: txt })
  }
  const h1List = headings.filter((h) => h.level === 1).map((h) => h.text)
  const emptyHeadings = headings.filter((h) => !h.text).map((h) => h.tag)
  const headingJumps = []
  let prevLvl = null
  for (const h of headings) {
    if (prevLvl !== null && h.level > prevLvl + 1) {
      headingJumps.push(`h${prevLvl} -> h${h.level}${h.text ? ` (${h.text.slice(0, 28)})` : ''}`)
    }
    prevLvl = h.level
  }
  const firstH1Index = headings.findIndex((h) => h.level === 1)
  const headingsBeforeFirstH1 = firstH1Index > 0 ? headings.slice(0, firstH1Index) : []

  // 6. 图片与 Base64 统计
  const images = []
  const imgRe = /<img\b([^>]+)>/gi
  let missingAlt = 0
  let emptyAlt = 0
  let base64Count = 0
  let base64Bytes = 0
  while ((m = imgRe.exec(source))) {
    const a = parseAttrs(m[1])
    const src = a.src || a['data-src'] || ''
    const hasAltAttr = /\balt\s*=/i.test(m[1])
    if (!hasAltAttr) missingAlt += 1
    else if (!String(a.alt ?? '').trim()) emptyAlt += 1
    if (/^data:image\//i.test(src)) {
      base64Count += 1
      base64Bytes += src.length
    }
    if (images.length < 30) {
      images.push({ src: src.slice(0, 180), alt: hasAltAttr ? a.alt : null })
    }
  }
  const totalImages = (source.match(/<img\b/gi) || []).length

  // 7. 站内/站外超链接分析（定位 Vue @click 假链接问题）
  const internalLinks = new Set()
  const externalLinks = new Set()
  let totalAnchors = 0
  let jsOrHashAnchors = 0
  const aRe = /<a\b([^>]+)>/gi
  while ((m = aRe.exec(source))) {
    totalAnchors += 1
    const a = parseAttrs(m[1])
    const href = String(a.href ?? '').trim()
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) {
      jsOrHashAnchors += 1
      continue
    }
    if (/^(mailto:|tel:)/i.test(href)) continue
    if (!parsedUrl) continue
    try {
      const abs = new URL(href, parsedUrl)
      abs.hash = ''
      const absHost = abs.hostname.replace(/^www\./i, '').toLowerCase()
      if (absHost === host) {
        const clean = abs.href.replace(/\/+$/, '') || abs.origin
        const selfClean = parsedUrl.href.split('#')[0].replace(/\/+$/, '') || parsedUrl.origin
        if (clean !== selfClean) internalLinks.add(abs.href)
      } else if (/^https?:$/.test(abs.protocol)) {
        externalLinks.add(abs.href)
      }
    } catch { /* ignore invalid href */ }
  }

  // 8. Schema (JSON-LD) 与 Microdata
  const schemas = []
  const schemaIssues = []
  const schemaTypes = []
  const ldRe = /<script\b([^>]*type=["']application\/ld\+json["'][^>]*)>([\s\S]*?)<\/script>/gi
  while ((m = ldRe.exec(source))) {
    const raw = m[2].trim()
    try {
      const parsed = JSON.parse(raw)
      const nodes = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed]
      const types = []
      for (const node of nodes) {
        if (!node || typeof node !== 'object') continue
        const t = node['@type']
        if (Array.isArray(t)) types.push(...t)
        else if (t) types.push(String(t))

        // 检查常见 Schema 质量问题
        if (t === 'Organization' && typeof node.logo === 'string' && /\.ico(\?|$)/i.test(node.logo)) {
          schemaIssues.push('Organization.logo 指向了 .ico 图标，建议替换为高清 PNG/SVG Logo')
        }
        if (t === 'BreadcrumbList' && Array.isArray(node.itemListElement)) {
          const urls = node.itemListElement.map((el) => el?.item).filter(Boolean)
          if (urls.length >= 2 && new Set(urls).size < urls.length) {
            schemaIssues.push('BreadcrumbList 存在重复的层级 item URL')
          }
        }
      }
      schemaTypes.push(...types)
      schemas.push({ valid: true, types, size: raw.length, raw })
    } catch (err) {
      schemas.push({ valid: false, types: [], size: raw.length, error: err.message })
      schemaIssues.push(`JSON-LD 语法解析失败：${err.message}`)
    }
  }

  const microdata = [...new Set([...source.matchAll(/itemtype=["']([^"']+)["']/gi)].map((x) => x[1]))]

  // 9. 资源开销与信噪比指标
  const inlineSvgs = source.match(/<svg\b[\s\S]*?<\/svg>/gi) || []
  const inlineSvgBytes = inlineSvgs.reduce((acc, s) => acc + s.length, 0)
  const inlineStyles = source.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) || []
  const inlineStyleBytes = inlineStyles.reduce((acc, s) => acc + s.length, 0)
  const nbspCount = (source.match(/&nbsp;/gi) || []).length
  const textToHtmlRatio = source.length ? Number((visibleText.length / source.length).toFixed(4)) : 0

  // 10. 前端框架 / CMS / 统计脚本线索
  const techClues = []
  const clueRules = [
    [/wp-content|wp-includes/i, 'WordPress'],
    [/__NEXT_DATA__|_next\/static/i, 'Next.js'],
    [/__NUXT__|_nuxt\//i, 'Nuxt.js'],
    [/data-v-[0-9a-f]{6,}/i, 'Vue'],
    [/id=["']root["']|reactroot|__REACT/i, 'React'],
    [/element-ui|el-button|el-input/i, 'ElementUI'],
    [/ant-btn|antd/i, 'Ant Design'],
    [/pbootcms/i, 'PbootCMS'],
    [/eyoucms/i, 'EyouCMS'],
    [/dede|plus\/view/i, 'DedeCMS'],
    [/hm\.baidu\.com/i, '百度统计'],
    [/googletagmanager|gtag\(/i, 'GA/GTM'],
    [/51\.la/i, '51LA 统计'],
    [/cnzz\.com/i, '友盟/CNZZ'],
  ]
  for (const [pat, label] of clueRules) {
    if (pat.test(source)) techClues.push(label)
  }

  // 检查是否纯 CSR 空壳（如 <div id="app"></div> 且正文极少）
  const hasSpaRoot = /<div\b[^>]*id=["'](app|root|__next|__nuxt)["'][^>]*>/i.test(source)
  const scriptSrcs = [...source.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/gi)].map((x) => x[1])
  const looksLikeCsrShell = hasSpaRoot && visibleText.length < 250 && scriptSrcs.length > 0

  const entityMetrics = extractEntityMetrics(visibleText)

  return {
    url: pageUrl,
    htmlLang,
    title,
    description,
    keywords,
    robotsMeta,
    restrictiveMetaDirectives,
    viewport,
    canonical,
    ogTags,
    semanticCounts,
    tableStats,
    headings: headings.slice(0, 40),
    headingCounts,
    h1List,
    emptyHeadingsCount: emptyHeadings.length,
    headingJumps,
    headingsBeforeFirstH1Count: headingsBeforeFirstH1.length,
    images: {
      total: totalImages,
      missingAlt,
      emptyAlt,
      base64Count,
      base64Bytes,
      sample: images.slice(0, 10),
    },
    links: {
      totalAnchors,
      jsOrHashAnchors,
      internalUniqueCount: internalLinks.size,
      externalUniqueCount: externalLinks.size,
      internalUrls: [...internalLinks].sort(),
    },
    schemas: {
      count: schemas.length,
      validCount: schemas.filter((s) => s.valid).length,
      types: [...new Set(schemaTypes)].sort(),
      issues: [...new Set(schemaIssues)].sort(),
      microdata: microdata.sort(),
    },
    textStats: {
      htmlSizeBytes: Buffer.byteLength(source, 'utf8'),
      visibleTextChars: visibleText.length,
      mainTextChars: mainText.length,
      mainTextRatio,
      textToHtmlRatio,
      inlineSvgCount: inlineSvgs.length,
      inlineSvgBytes,
      inlineStyleBytes,
      nbspCount,
      looksLikeCsrShell,
      textSample: visibleText.slice(0, 450),
    },
    techClues,
    scriptSrcs: scriptSrcs.slice(0, 15),
    entityMetrics,
  }
}
