/**
 * 权威 GEO 评测分析核心模块（v2.1 严格标尺 + 确定性引擎版）
 *
 * 严格度升级要点：
 * 1. Princeton GEO 可引用度：提高量化数据（>=10条/千字满分）与权威引用门槛，对绝对化吹嘘词零容忍（每处严扣）。
 * 2. E-E-A-T 与实体图谱：无 Schema 硬封顶 <=25 分；跨页数字矛盾扣 22 分；预渲染截断动画扣 28 分且硬封顶 <=42 分。
 * 3. 六大 AI 平台适配：消除虚高 90+ 分，要求抓取、移动、预渲染、RAG、可引用度、E-E-A-T 全面达标才能拿高分。
 * 4. 所有集合均按确定性字典序排列，彻底消除跨次运行波动。
 */

const FLUFF_PATTERNS = [
  /最专业|最靠谱|最权威|最全面|最顶尖|最优|第一品牌|行业第一|全网第一|全球领先|绝对领先|唯一指定|100%通过|百分百成功|零风险|包过|顶级专家|无与伦比/g,
]

const STAT_PATTERN =
  /(?:\d+(?:\.\d+)?\s*(?:%|％|万|亿|千|元|美元|美金|欧元|英镑|港币|新币|年|个月|天|小时|ms|秒|倍|家|人|国|个|项|套|例|\+))|(?:(?:USD|EUR|GBP|HKD|SGD|RMB|￥|\$|€)\s*\d[\d,.]*)/gi

const CITATION_CUE_PATTERN =
  /根据|据.{1,16}(?:公布|发布|统计|显示|规定|法案|官网|报告|白皮书|数据)|主管部门|监管机构|工信部|商务部|国会|法案|条例|官方授权|白皮书|蓝皮书|研究报告|国家统计局|联合国|世界银行|ISO\s*\d+|According to|per\s+[A-Z]/gi

const QUOTE_PATTERN = /[“"「『][^”"」』]{10,160}[”"」』]/g

const QUESTION_HEADING_PATTERN =
  /[？?]$|^(?:什么是|如何|怎么|怎样|为什么|为何|哪些|多少|多久|是否|能否|能不能|适合|区别|对比|优势|条件|流程|费用|价格|常见问题|FAQ|How\b|What\b|Why\b|When\b|Which\b|Can\b)/i

const AUTHORITATIVE_DOMAINS = [
  /\.gov(?:\.[a-z]{2})?$/i,
  /\.edu(?:\.[a-z]{2})?$/i,
  /\.org$/i,
  /(?:wikipedia\.org|baike\.baidu\.com|github\.com|w3\.org|schema\.org|ietf\.org|iso\.org|europa\.eu)/i,
]

function clamp(n, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** 分档稳定的 TTFB 评分函数（0-100），宽容正常跨网抖动、避免连续两次实测因微小延迟波动而跳分 */
export function scoreTtfbSmooth(p50Ms) {
  const ms = Number(p50Ms)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  if (ms <= 200) return 100
  if (ms <= 350) return 82
  if (ms <= 500) return 60
  if (ms <= 900) return 35
  if (ms <= 1500) return 15
  return 5
}

function stripNoiseForRag(html) {
  let s = String(html ?? '')
  const mainMatches = [...s.matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/gi)].map((m) => m[1])
  if (mainMatches.length) {
    s = mainMatches.join('\n')
  } else {
    const artMatches = [...s.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map((m) => m[1])
    if (artMatches.length && artMatches.join('').length > 300) {
      s = artMatches.join('\n')
    } else {
      s = s
        .replace(/<header\b[^>]*>[\s\S]*?<\/header>/gi, ' ')
        .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, ' ')
        .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, ' ')
        .replace(/<aside\b[^>]*>[\s\S]*?<\/aside>/gi, ' ')
    }
  }
  return s
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
}

function cleanText(fragment) {
  return String(fragment ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 1. RAG 语义切块模拟器（按 H1-H4 标题边界切块，严格确定性）
 */
export function simulateRagChunking(rawHtml, pageUrl) {
  const cleanedHtml = stripNoiseForRag(rawHtml)
  const usedMainContainer = /<main\b/i.test(String(rawHtml ?? ''))
  const headingSplitRe = /(<h[1-4]\b[^>]*>[\s\S]*?<\/h[1-4]>)/gi
  const parts = cleanedHtml.split(headingSplitRe)

  const chunks = []
  let currentHeading = '页面导语 / 无标题区'
  let currentLevel = 0

  for (const part of parts) {
    if (!part) continue
    const hm = /^<(h([1-4]))\b[^>]*>([\s\S]*?)<\/\1>$/i.exec(part)
    if (hm) {
      currentLevel = Number(hm[2])
      currentHeading = cleanText(hm[3]).slice(0, 80) || '(空标题)'
      continue
    }
    const body = cleanText(part)
    if (body.length < 25) continue
    const charLen = body.length
    const quality = charLen >= 80 && charLen <= 650 ? 'ideal' : charLen < 80 ? 'fragment' : 'oversized'
    chunks.push({
      heading: currentHeading,
      level: currentLevel,
      charLen,
      quality,
      questionLed: QUESTION_HEADING_PATTERN.test(currentHeading),
      preview: body.slice(0, 220),
    })
  }

  if (!chunks.length) {
    const fallbackText = cleanText(cleanedHtml)
    if (fallbackText.length >= 25) {
      chunks.push({
        heading: '整页未分节文本',
        level: 0,
        charLen: fallbackText.length,
        quality: fallbackText.length <= 650 ? 'ideal' : 'oversized',
        questionLed: false,
        preview: fallbackText.slice(0, 220),
      })
    }
  }

  const totalChunks = chunks.length
  const idealChunks = chunks.filter((c) => c.quality === 'ideal').length
  const oversizedChunks = chunks.filter((c) => c.quality === 'oversized').length
  const fragmentChunks = chunks.filter((c) => c.quality === 'fragment').length
  const questionHeadingsCount = chunks.filter((c) => c.questionLed).length
  const idealRatio = totalChunks ? Number((idealChunks / totalChunks).toFixed(3)) : 0
  const avgChunkChars = totalChunks ? Math.round(chunks.reduce((acc, c) => acc + c.charLen, 0) / totalChunks) : 0

  return {
    url: pageUrl,
    usedMainContainer,
    totalChunks,
    idealChunks,
    oversizedChunks,
    fragmentChunks,
    idealRatio,
    avgChunkChars,
    questionHeadingsCount,
    sampleChunks: chunks.slice(0, 12),
  }
}

/**
 * 2. Princeton GEO 内容可引用度分析（严格标尺版）
 */
export function analyzeGeoCitability(pagesWithHtml, currentYear = new Date().getFullYear()) {
  const orderedPages = [...pagesWithHtml].sort((a, b) => String(a.url).localeCompare(String(b.url)))
  const combinedTexts = []
  let faqSignalPages = 0
  let answerFirstPages = 0
  let freshPages = 0
  let structuredClarityPages = 0
  let totalStats = 0
  let totalCitations = 0
  let totalQuotes = 0
  let totalFluff = 0
  const fluffHits = new Set()
  const statSamples = new Set()
  const citationSamples = new Set()
  const yearsFound = new Set()

  for (const item of orderedPages) {
    const cleaned = cleanText(stripNoiseForRag(item.html))
    if (!cleaned) continue
    combinedTexts.push(cleaned)

    const stats = cleaned.match(STAT_PATTERN) || []
    totalStats += stats.length
    for (const st of stats.slice(0, 8)) statSamples.add(st.trim())

    const cites = cleaned.match(CITATION_CUE_PATTERN) || []
    totalCitations += cites.length
    for (const c of cites.slice(0, 6)) citationSamples.add(c.trim())

    const quotes = cleaned.match(QUOTE_PATTERN) || []
    totalQuotes += quotes.length

    for (const pat of FLUFF_PATTERNS) {
      const fluffs = cleaned.match(pat) || []
      totalFluff += fluffs.length
      for (const fl of fluffs.slice(0, 8)) fluffHits.add(fl)
    }

    const lead = cleaned.slice(0, 260)
    if (/(?:是(?:一家|一种|指|由|面向|国内|全球)|旨在|主要用于|提供.{2,25}(?:服务|方案|系统|产品)|is a |provides |designed for )/i.test(lead)) {
      answerFirstPages += 1
    }

    const hasFaq =
      /常见问题|Q1[：:.]|问[：:]|FAQ|答[：:]/i.test(cleaned) ||
      (item.parsed?.schemas?.types ?? []).includes('FAQPage')
    if (hasFaq) faqSignalPages += 1

    const yrMatches = cleaned.match(/\b(202[0-9])\b/g) || []
    for (const y of yrMatches) yearsFound.add(Number(y))
    const hasRecentYear = yrMatches.some((y) => Number(y) >= currentYear - 1)
    const hasTimeTag = /<time\b[^>]*datetime=/i.test(item.html) || /dateModified|datePublished/i.test(item.html)
    if (hasRecentYear && hasTimeTag) freshPages += 1
    else if (hasRecentYear || hasTimeTag) freshPages += 0.5

    if (/<(table|pre|ol|dl)\b/i.test(item.html)) structuredClarityPages += 1
  }

  const totalChars = combinedTexts.reduce((acc, t) => acc + t.length, 0)
  const kChars = Math.max(0.8, totalChars / 1000)
  const pageCount = Math.max(1, orderedPages.length)

  const statsPer1k = Number((totalStats / kChars).toFixed(1))
  const citationsPer1k = Number(((totalCitations + totalQuotes) / kChars).toFixed(1))
  const fluffPer1k = Number((totalFluff / kChars).toFixed(1))
  const answerFirstRatio = Number((answerFirstPages / pageCount).toFixed(2))
  const faqCoverageRatio = Number((faqSignalPages / pageCount).toFixed(2))
  const freshnessRatio = Number((freshPages / pageCount).toFixed(2))

  // 严格标尺：量化数据 >= 12/千字满分，引用 >= 4/千字+引语满分，吹嘘词零容忍
  const statsScore = clamp(Math.min(100, statsPer1k * 7.2))
  const citationScore = clamp(Math.min(100, citationsPer1k * 20 + (totalQuotes >= 2 ? 12 : totalQuotes === 1 ? 6 : 0)))
  const answerScore = clamp(answerFirstRatio * 45 + faqCoverageRatio * 55)
  const clarityScore = clamp((structuredClarityPages / pageCount) * 100)
  const freshnessScore = clamp(freshnessRatio * 100)
  const antiFluffScore = clamp(100 - totalFluff * 10 - fluffPer1k * 15)

  let overallScore =
    statsScore * 0.28 +
    citationScore * 0.22 +
    answerScore * 0.22 +
    clarityScore * 0.10 +
    freshnessScore * 0.10 +
    antiFluffScore * 0.08

  // 严格处罚：全站 0 处统计数据或严重堆砌吹嘘词直接封顶
  if (totalStats === 0) overallScore = Math.min(overallScore, 32)
  if (totalFluff >= 3) overallScore -= Math.min(15, totalFluff * 3)

  return {
    score: clamp(overallScore),
    analyzedPages: orderedPages.length,
    totalCleanChars: totalChars,
    metrics: {
      statsCount: totalStats,
      statsPer1k,
      citationsCount: totalCitations,
      quotesCount: totalQuotes,
      citationsPer1k,
      fluffCount: totalFluff,
      fluffPer1k,
      answerFirstPages,
      answerFirstRatio,
      faqSignalPages,
      faqCoverageRatio,
      freshPages: Number(freshPages.toFixed(1)),
      freshnessRatio,
    },
    subScores: {
      statistics: statsScore,
      citations: citationScore,
      answerFirst: answerScore,
      clarity: clarityScore,
      freshness: freshnessScore,
      antiFluff: antiFluffScore,
    },
    samples: {
      stats: [...statSamples].sort().slice(0, 12),
      citations: [...citationSamples].sort().slice(0, 8),
      fluffWords: [...fluffHits].sort().slice(0, 10),
      yearsFound: [...yearsFound].sort((a, b) => b - a).slice(0, 6),
    },
  }
}

/**
 * 3. E-E-A-T 可信度与实体图谱深度分析（严格标尺 + 硬封顶）
 */
export function analyzeEeatAndEntity(allSampledPages, rawHtmlByUrl, entityConflicts) {
  const ordered = [...allSampledPages].sort((a, b) => String(a.url).localeCompare(String(b.url)))
  const schemaTypesAll = new Set()
  let hasOrg = false
  let hasSameAs = false
  let sameAsCount = 0
  let hasContactPoint = false
  let hasArticleDate = false
  let hasAuthorSignal = false
  let hasAtIdLinking = false
  let hasIcpRecord = false
  let hasPhoneOrContact = false
  let hasAddressOrGeo = false
  let hasLicenseOrQual = false
  let schemaIssueCount = 0
  const authoritativeOutlinks = new Set()

  for (const page of ordered) {
    const html = rawHtmlByUrl.get(page.url) || ''
    const text = cleanText(html)
    schemaIssueCount += page.schemas?.issues?.length ?? 0

    for (const t of page.schemas?.types ?? []) schemaTypesAll.add(t)

    const ldRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
    let m
    while ((m = ldRe.exec(html))) {
      try {
        const raw = m[1]
        if (/"@id"\s*:/.test(raw)) hasAtIdLinking = true
        const parsed = JSON.parse(raw)
        const nodes = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.['@graph'])
            ? parsed['@graph']
            : [parsed]
        for (const n of nodes) {
          if (!n || typeof n !== 'object') continue
          const types = Array.isArray(n['@type']) ? n['@type'] : [n['@type']]
          if (types.includes('Organization') || types.includes('LocalBusiness') || types.includes('Corporation')) {
            hasOrg = true
            if (Array.isArray(n.sameAs) && n.sameAs.length) {
              hasSameAs = true
              sameAsCount = Math.max(sameAsCount, n.sameAs.length)
            }
            if (n.contactPoint || n.telephone) hasContactPoint = true
            if (n.address) hasAddressOrGeo = true
          }
          if (types.some((t) => ['Article', 'NewsArticle', 'BlogPosting'].includes(t))) {
            if (n.datePublished || n.dateModified) hasArticleDate = true
            if (n.author) hasAuthorSignal = true
          }
          if (types.includes('Person')) hasAuthorSignal = true
        }
      } catch { /* ignore */ }
    }

    const visibleText = cleanText(
      String(html)
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
        .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' '),
    )

    if (/[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼]ICP备\d+号|公网安备\d+号/i.test(visibleText)) {
      hasIcpRecord = true
    }
    if (/(?:400[-\s]\d{3}[-\s]\d{4}|0\d{2,3}-\d{7,8}|联系电话|客服电话|服务热线|contact@|info@)/i.test(visibleText)) {
      hasPhoneOrContact = true
    }
    if (/(?:总部位于|公司地址|地址[：:]|直营公司|分公司|大厦|路\d+号|广场|A座|B座)/i.test(visibleText)) {
      hasAddressOrGeo = true
    }
    if (/(?:资质|许可证|认证|官方授权|专利|ISO\s*\d+|律师团队|顾问团队|专家团队|创始人|作者[：:]|编辑[：:])/i.test(visibleText)) {
      hasLicenseOrQual = true
    }
    if (/(?:作者[：:]|撰稿|审核专家|资深顾问|持牌律师|Author:)/i.test(visibleText)) {
      hasAuthorSignal = true
    }

    const hrefs = [...html.matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)].map((x) => x[1])
    for (const h of hrefs) {
      try {
        const host = new URL(h).hostname
        if (AUTHORITATIVE_DOMAINS.some((p) => p.test(host))) authoritativeOutlinks.add(host)
      } catch { /* ignore */ }
    }
  }

  const schemaCoverage = ordered.length
    ? ordered.filter((p) => (p.schemas?.validCount ?? 0) > 0).length / ordered.length
    : 0

  // 严格评分：结构化图谱占 60 分，页面真实信任背书占 40 分
  let score = 0
  score += Math.round(schemaCoverage * 24)
  if (hasOrg) score += 10
  if (hasSameAs) score += Math.min(8, 2 + sameAsCount * 2)
  if (hasAtIdLinking) score += 10
  if (hasArticleDate) score += 8

  if (hasContactPoint || hasPhoneOrContact) score += 7
  if (hasIcpRecord) score += 7
  if (hasAddressOrGeo) score += 5
  if (hasLicenseOrQual) score += 6
  if (hasAuthorSignal) score += 7
  if (authoritativeOutlinks.size > 0) score += Math.min(8, 3 + authoritativeOutlinks.size)

  if (schemaIssueCount > 0) score -= Math.min(10, schemaIssueCount * 4)

  const capsApplied = []
  // 严格硬封顶 1：全站 0 Schema，实体图谱分绝对不超过 25
  if (schemaCoverage === 0) {
    score = Math.min(score, 25)
    capsApplied.push('全站 0 Schema，E-E-A-T 图谱得分封顶 ≤25')
  }
  // 严格硬封顶 2：官网存在实体数据自相矛盾或预渲染截断动画假数字
  if (entityConflicts?.length) {
    const hasFreeze = entityConflicts.some((c) => c.likelyAnimationFreeze)
    score -= hasFreeze ? 28 : 20
    const cap = hasFreeze ? 42 : 52
    if (score > cap) score = cap
    capsApplied.push(hasFreeze ? '检测到预渲染冻住滚动动画导致假数字，E-E-A-T 封顶 ≤42' : '存在跨页实体数据矛盾，E-E-A-T 封顶 ≤52')
  }

  return {
    score: clamp(score),
    schemaCoverage: Number(schemaCoverage.toFixed(2)),
    schemaTypes: [...schemaTypesAll].sort(),
    capsApplied,
    signals: {
      hasOrgSchema: hasOrg,
      hasSameAs,
      sameAsCount,
      hasAtIdLinking,
      hasContactPoint,
      hasArticleDate,
      hasAuthorSignal,
      hasIcpRecord,
      hasPhoneOrContact,
      hasAddressOrGeo,
      hasLicenseOrQual,
      authoritativeOutlinksCount: authoritativeOutlinks.size,
      authoritativeOutlinks: [...authoritativeOutlinks].sort().slice(0, 8),
      entityConflictsCount: entityConflicts?.length ?? 0,
    },
  }
}

/**
 * 4. llmstxt.org 规范校验
 */
export function validateLlmsTxtSpec(llmsRawText, hasLlmsFull) {
  if (!llmsRawText) {
    return {
      compliant: false,
      score: 0,
      markdownLinksCount: 0,
      checks: { hasH1: false, hasBlockquote: false, hasH2: false, hasMarkdownLinks: false, hasLlmsFull: Boolean(hasLlmsFull) },
    }
  }
  const hasH1 = /^#\s+\S+/m.test(llmsRawText)
  const hasBlockquote = /^>\s+\S+/m.test(llmsRawText)
  const hasH2 = /^##\s+\S+/m.test(llmsRawText)
  const mdLinks = llmsRawText.match(/\[[^\]]+\]\(https?:\/\/[^)]+\)/g) || []
  const hasMarkdownLinks = mdLinks.length >= 2

  let score = 15
  if (hasH1) score += 20
  if (hasBlockquote) score += 20
  if (hasH2) score += 15
  if (hasMarkdownLinks) score += 15
  if (hasLlmsFull) score += 15

  return {
    compliant: hasH1 && hasBlockquote && hasMarkdownLinks,
    score: clamp(score),
    markdownLinksCount: mdLinks.length,
    checks: { hasH1, hasBlockquote, hasH2, hasMarkdownLinks, hasLlmsFull: Boolean(hasLlmsFull) },
  }
}

/**
 * 5. 六大 AI 平台专属适配度建模（严格防虚高版）
 */
export function computePlatformReadiness(ctx) {
  const { crawlers, ttfb, mobileTrap, sitemapScan, sitemap, soft404, llms, citability, eeat, ragScore, home } = ctx

  const botOf = (id) => crawlers.find((c) => c.id === id)
  const botOk = (id) => {
    const b = botOf(id)
    return Boolean(b && !b.blocked && b.status === 200)
  }

  const prerenderRatio = sitemapScan?.scannedCount
    ? sitemapScan.okCount / sitemapScan.scannedCount
    : home.textStats.looksLikeCsrShell
      ? 0
      : 0.85
  const mobileOk = (mobileTrap?.swallowedPages?.length ?? 0) === 0
  const ttfbScore = scoreTtfbSmooth(ttfb.p50Ms ?? ttfb.avgMs)

  const buildPlatform = (id, name, group, score, status, blocker, tip) => {
    const s = clamp(score)
    return {
      id,
      name,
      group,
      score: s,
      level: s >= 78 ? 'pass' : s >= 52 ? 'warn' : 'fail',
      status,
      blocker,
      tip,
    }
  }

  // 1. 豆包（字节跳动：Bytespider 移动 UA + 移动内页一致 + 预渲染 + TTFB + 内容可引用 + 实体背书）
  const byteOk = botOk('bytespider-mobile')
  let doubaoScore =
    (byteOk ? 18 : 0) +
    (mobileOk ? 18 : 0) +
    prerenderRatio * 18 +
    (ttfbScore / 100) * 10 +
    (citability.score / 100) * 20 +
    (eeat.score / 100) * 16
  if (!byteOk) doubaoScore = Math.min(doubaoScore, 22)
  else if (!mobileOk) doubaoScore = Math.min(doubaoScore, 30)
  const doubaoBlocker = !byteOk
    ? 'Bytespider 被封禁或拦截'
    : !mobileOk
      ? `Bytespider 移动 UA 抓内页全被吞回首页（${mobileTrap.swallowedPages.length}/${mobileTrap.testedCount}）`
      : prerenderRatio < 0.7
        ? `Sitemap 预渲染覆盖率仅 ${Math.round(prerenderRatio * 100)}%`
        : citability.score < 50 || eeat.score < 45
          ? '抓取畅通，但内容可引用度或 Schema/实体信任分偏低'
          : '基础抓取与结构良好，可强化抖音/头条号与官网实体联动'

  // 2. DeepSeek 联网（Bing/Sogou + 预渲染 + RAG 切块 + 内容量化数据 + E-E-A-T）
  const dsBotOk = botOk('bingbot') || botOk('sogou')
  let deepseekScore =
    (dsBotOk ? 14 : 0) +
    prerenderRatio * 20 +
    (ragScore / 100) * 24 +
    (citability.score / 100) * 24 +
    (eeat.score / 100) * 18
  if (prerenderRatio < 0.5) deepseekScore = Math.min(deepseekScore, 42)
  const deepseekBlocker = !dsBotOk
    ? 'Bingbot/搜狗底层索引爬虫受阻'
    : prerenderRatio < 0.7
      ? `大量内页未预渲染（${sitemapScan.fallbackCount} 页退回首页），联网召回池严重缺水`
      : ragScore < 55
        ? '缺少 <main>/H2-H3 语义切块与 HTML 表格，长文摘取精度低'
        : eeat.score < 40 || citability.score < 45
          ? '缺少 JSON-LD Schema 或硬核量化数据/FAQ，首推竞争力不足'
          : '检索与内容结构良好，建议持续更新带权威数据的深度专题'

  // 3. 腾讯元宝（搜狗 + 移动端一致 + 预渲染 + E-E-A-T + 直答/FAQ）
  const sogouOk = botOk('sogou')
  let yuanbaoScore =
    (sogouOk ? 16 : 0) +
    (mobileOk ? 16 : 0) +
    prerenderRatio * 18 +
    (eeat.score / 100) * 26 +
    (citability.subScores.answerFirst / 100) * 24
  if (!mobileOk) yuanbaoScore = Math.min(yuanbaoScore, 36)
  const yuanbaoBlocker = !sogouOk
    ? '搜狗爬虫受阻'
    : !mobileOk
      ? '移动端内页退回首页，严重影响微信/元宝移动检索'
      : eeat.score < 50
        ? 'E-E-A-T 实体信任与 Schema 覆盖不足，建议同步铺设官方公众号内容'
        : '官网基础就绪，配合微信公众号矩阵同步输出可显著拉升元宝引用率'

  // 4. Kimi / 秘塔（纯文本信噪比 + RAG 切块 + HTML 表格 + 内容可引用 + 预渲染）
  const kimiBotOk = botOk('bingbot') && botOk('baiduspider-pc')
  let kimiScore =
    (kimiBotOk ? 12 : 4) +
    prerenderRatio * 20 +
    (ragScore / 100) * 28 +
    (citability.score / 100) * 28 +
    (ttfbScore / 100) * 12
  if (prerenderRatio < 0.5) kimiScore = Math.min(kimiScore, 40)
  const kimiBlocker =
    prerenderRatio < 0.7
      ? '资讯/深度长文未预渲染，秘塔与 Kimi 无法读取正文'
      : ragScore < 55
        ? 'HTML 噪音大或无标准表格，正文切块信噪比偏低'
        : citability.score < 45
          ? '正文量化数据与权威引用偏少，深度检索易被竞品压制'
          : '内容可解析度良好，增加带出处数据的行业长文更易获引'

  // 5. 文心 / 百度 AI（百度 PC+移动双爬虫 + 移动一致 + 预渲染 + lastmod + Soft-404 + E-E-A-T + 可引用度）
  const baiduPcOk = botOk('baiduspider-pc')
  const baiduMobOk = botOk('baiduspider-mobile')
  let wenxinScore =
    (baiduPcOk ? 12 : 0) +
    (baiduMobOk ? 12 : 0) +
    (mobileOk ? 16 : 0) +
    prerenderRatio * 18 +
    (sitemap.lastmodRatio > 0.3 ? 8 : 0) +
    (soft404?.isSoft404 ? 0 : 6) +
    (eeat.score / 100) * 16 +
    (citability.score / 100) * 12
  if (!mobileOk) wenxinScore = Math.min(wenxinScore, 34)
  const wenxinIssues = []
  if (!baiduMobOk) wenxinIssues.push('百度移动爬虫被拦截')
  else if (!mobileOk) wenxinIssues.push('百度移动优先抓取内页全退回首页')
  if (sitemap.lastmodCount === 0) wenxinIssues.push('Sitemap 缺少 <lastmod>')
  if (soft404?.isSoft404) wenxinIssues.push('存在 Soft-404 假 200')
  if ((sitemapScan?.fallbackCount ?? 0) > 0) wenxinIssues.push(`${sitemapScan.fallbackCount} 页未预渲染回退首页`)
  if (!wenxinIssues.length && eeat.score < 45) wenxinIssues.push('缺少 Schema 实体图谱与百科交叉印证')
  const wenxinBlocker = wenxinIssues.length ? wenxinIssues.join('；') : '百度基础盘稳健，配合百度搜索资源平台推送效果更佳'

  // 6. ChatGPT / Perplexity / Google AI（OAI/Perplexity/Bing + 预渲染 + llms.txt + E-E-A-T + 可引用度）
  const oaiOk = botOk('oai-searchbot')
  const pplxOk = botOk('perplexitybot')
  const bingOk = botOk('bingbot')
  let globalScore =
    (oaiOk ? 10 : 0) +
    (pplxOk ? 10 : 0) +
    (bingOk ? 8 : 0) +
    prerenderRatio * 16 +
    ((llms?.spec?.score ?? 0) / 100) * 12 +
    (eeat.score / 100) * 24 +
    (citability.score / 100) * 20
  if (!oaiOk || !pplxOk) globalScore = Math.min(globalScore, 35)
  const globalBlocker =
    !oaiOk || !pplxOk
      ? 'OAI-SearchBot 或 PerplexityBot 被拦截'
      : !llms?.exists
        ? '未部署 /llms.txt，且需补全 Schema 实体图谱与权威引用'
        : eeat.score < 55
          ? 'JSON-LD 实体图谱或跨页数据一致性存在短板'
          : '海外 AI 搜索抓取与图谱基础较好，可进一步强化英文/权威引用'

  return [
    buildPlatform('doubao', '豆包（字节系）', '国内 AI', doubaoScore, byteOk && mobileOk ? '可抓' : '受阻', doubaoBlocker, '保障 Bytespider 移动 UA 拿完整内页 + 头条/抖音百科联动'),
    buildPlatform('deepseek', 'DeepSeek 联网', '国内 AI', deepseekScore, dsBotOk && prerenderRatio >= 0.7 ? '可抓' : '受限', deepseekBlocker, '强化独立预渲染 + HTML 参数表格 + 量化事实密度'),
    buildPlatform('yuanbao', '腾讯元宝', '国内 AI', yuanbaoScore, sogouOk && mobileOk ? '可抓' : '受阻', yuanbaoBlocker, '搜狗索引 + 官方公众号高频同步 + FAQ 结构化问答'),
    buildPlatform('kimi-metaso', 'Kimi / 秘塔搜索', '国内 AI', kimiScore, ragScore >= 55 && prerenderRatio >= 0.7 ? '可抓' : '受限', kimiBlocker, '精简 HTML 噪音 + <main> 语义切块 + 权威数据长文'),
    buildPlatform('wenxin', '文心 / 百度 AI', '国内 AI', wenxinScore, baiduPcOk && baiduMobOk && mobileOk ? '可抓' : '受阻', wenxinBlocker, '修复移动内页一致 + Sitemap lastmod + 真实 404'),
    buildPlatform('global-ai', 'ChatGPT / Perplexity', '海外 AI', globalScore, oaiOk && pplxOk ? '可抓' : '受阻', globalBlocker, '完善 llms.txt + Schema 实体图谱 + 权威外链引用'),
  ]
}
