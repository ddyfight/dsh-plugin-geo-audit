/**
 * GEO 官网全站深度体检引擎（v2.1 严格标尺 + 零漂移确定性版）
 *
 * 确定性与稳定性保障：
 * 1. 所有并发抓取全面采用 mapPool 保序结果 + URL 字典序稳定排序，彻底消除异步完成顺序漂移。
 * 2. TTFB 采用「1 次预热 + 5 次采样取中位数 P50」+ 连续平滑评分函数，彻底消除单包抖动与临界点悬崖跳分。
 * 3. 温和并发节流 + 指数退避重试，避免把源站打限流造成偶发漏检（并记录 stability 稳定性指标）。
 * 4. Soft-404 使用固定确定性路径；回退判定容忍动态 token 轻微字节波动（max(512B, 2%)）。
 *
 * 严格评分与熔断规则：
 * - A (90-100) / B (75-89) / C (55-74) / D (35-54) / F (0-34) 五级严格评级
 * - P0 致命项叠加扣分（-3/项，上限 -12）+ P1 重要项扣分（-1/项，上限 -6）
 * - 硬封顶红线：>=3 个 P0 封顶 <=34(F)；2 个 P0 封顶 <=46(D)；1 个 P0 封顶 <=62(C)；任意维度 <40 封顶 <=72(C)
 * - 透明输出 scoreBreakdown（基础加权分、扣分项、触发的熔断封顶规则）
 */
import {
  CRAWLER_MATRIX,
  DEFAULT_DESKTOP_UA,
  fetchHttp,
  mapPool,
  measureStableTtfb,
  median,
  normalizeUrl,
} from './http-fetch.js'
import {
  analyzeHtml,
  detectWafChallenge,
  quickExtractCanonical,
  quickExtractTitle,
} from './html-parser.js'
import {
  analyzeEeatAndEntity,
  analyzeGeoCitability,
  computePlatformReadiness,
  scoreTtfbSmooth,
  simulateRagChunking,
  validateLlmsTxtSpec,
} from './geo-analyzer.js'

const BOT_NAMES_TO_CHECK_IN_ROBOTS = [
  'Baiduspider',
  'Bytespider',
  'Sogou',
  'YisouSpider',
  'Bingbot',
  'OAI-SearchBot',
  'GPTBot',
  'PerplexityBot',
  'ClaudeBot',
]

const DETERMINISTIC_404_SLUG = 'geo-audit-nonexistent-probe-404-check'

function clamp(n, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** 容忍轻微动态 CSRF/时间戳抖动的大小近似判断 */
function sizeSimilar(a, b) {
  if (!a || !b) return false
  const tol = Math.max(512, Math.round(Math.max(a, b) * 0.02))
  return Math.abs(a - b) <= tol
}

export function parseRobotsTxt(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const groups = []
  let currentAgents = []
  let currentRules = []
  const sitemaps = []

  const flush = () => {
    if (currentAgents.length) groups.push({ agents: currentAgents, rules: currentRules })
    currentAgents = []
    currentRules = []
  }

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = line.slice(idx + 1).trim()
    if (key === 'user-agent') {
      if (currentRules.length) flush()
      currentAgents.push(val.toLowerCase())
    } else if (key === 'disallow' || key === 'allow') {
      currentRules.push({ type: key, path: val })
    } else if (key === 'sitemap' && val) {
      sitemaps.push(val)
    }
  }
  flush()

  const isRootBlockedFor = (botName) => {
    const lower = botName.toLowerCase()
    const specific = groups.filter((g) => g.agents.some((a) => a === lower || (a !== '*' && lower.includes(a))))
    const matched = specific.length ? specific : groups.filter((g) => g.agents.includes('*'))
    let blocked = false
    for (const g of matched) {
      for (const r of g.rules) {
        if (r.type === 'disallow' && r.path === '/') blocked = true
        if (r.type === 'allow' && r.path === '/') blocked = false
      }
    }
    return blocked
  }

  const blockedBots = BOT_NAMES_TO_CHECK_IN_ROBOTS.filter((b) => isRootBlockedFor(b))
  const searchBots = ['Baiduspider', 'Bytespider', 'Sogou', 'YisouSpider', 'Bingbot', 'OAI-SearchBot', 'PerplexityBot']
  const blockedSearchBots = blockedBots.filter((b) => searchBots.includes(b))
  const blockedTrainingBots = blockedBots.filter((b) => !searchBots.includes(b))
  const wildcardBlocked = isRootBlockedFor('*')

  return {
    sitemaps: [...new Set(sitemaps)].sort(),
    blockedBots,
    blockedSearchBots,
    blockedTrainingBots,
    wildcardBlocked,
    groupCount: groups.length,
  }
}

async function fetchSitemapUrls(origin, robotsSitemaps, signal) {
  const candidates = [...new Set([...robotsSitemaps, `${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`])]
  let foundUrl = null
  let rootXml = null

  for (const cand of candidates) {
    const res = await fetchHttp(cand, { timeoutMs: 11000, maxBytes: 4 * 1024 * 1024, retries: 2, signal })
    if (res.ok && /<(urlset|sitemapindex)\b/i.test(res.text)) {
      foundUrl = cand
      rootXml = res.text
      break
    }
  }

  if (!rootXml) {
    return { exists: false, url: `${origin}/sitemap.xml`, totalUrls: 0, urls: [], lastmodCount: 0, lastmodRatio: 0, groups: {}, dirtyUrls: [] }
  }

  const xmlDocs = [rootXml]
  if (/<sitemapindex\b/i.test(rootXml)) {
    const childLocs = [...new Set([...rootXml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].trim()))].sort().slice(0, 4)
    for (const child of childLocs) {
      const r = await fetchHttp(child, { timeoutMs: 11000, maxBytes: 4 * 1024 * 1024, retries: 2, signal })
      if (r.ok && /<urlset\b/i.test(r.text)) xmlDocs.push(r.text)
    }
  }

  const urls = []
  let lastmodCount = 0
  const seen = new Set()
  for (const xml of xmlDocs) {
    const urlBlocks = xml.match(/<url\b[\s\S]*?<\/url>/gi) || []
    for (const block of urlBlocks) {
      const loc = /<loc>\s*([^<\s]+)\s*<\/loc>/i.exec(block)?.[1]?.trim()
      if (!loc || seen.has(loc)) continue
      seen.add(loc)
      if (/<lastmod>\s*[^<\s]+\s*<\/lastmod>/i.test(block)) lastmodCount += 1
      urls.push(loc)
    }
  }

  const groups = {}
  const dirtyUrls = []
  for (const u of urls) {
    try {
      const p = new URL(u).pathname
      const seg = p.replace(/^\/+/, '').split('/')[0] || 'root'
      groups[seg] = (groups[seg] || 0) + 1
      if (/\/-\d+(\/|$)/.test(p) || /undefined|null|NaN/i.test(p)) dirtyUrls.push(u)
    } catch {
      dirtyUrls.push(u)
    }
  }

  return {
    exists: true,
    url: foundUrl,
    totalUrls: urls.length,
    urls,
    lastmodCount,
    lastmodRatio: urls.length ? Number((lastmodCount / urls.length).toFixed(3)) : 0,
    groups,
    dirtyUrls: dirtyUrls.sort(),
  }
}

/** 严格确定性地挑选最多 6 个代表内页 */
function pickRepresentativeInnerPages(origin, homepageUrl, sitemapUrls, homepageInternalUrls) {
  const homeNorm = homepageUrl.replace(/\/+$/, '')
  // 排序后再合并，确保每次挑选完全一致
  const pool = [...new Set([...sitemapUrls, ...homepageInternalUrls])]
    .filter((u) => {
      try {
        const parsed = new URL(u)
        if (parsed.origin !== origin || u.replace(/\/+$/, '') === homeNorm) return false
        if (/\/-\d+(\/|$)/.test(parsed.pathname)) return false
        return true
      } catch {
        return false
      }
    })
    .sort()

  const chosen = []
  const seenPrefix = new Set()
  const priorityPatterns = [
    /\/about\/?$/i,
    /\/news\/?$/i,
    /\/products?\/?$/i,
    /\/solutions?\/?$/i,
    /\/recommend\/?$/i,
    /\/faq\/?$/i,
    /\/detail\/[^/]+\/?$/i,
    /\/blog\/[^/]+\/?$/i,
    /\/news\/detail\//i,
  ]
  for (const pat of priorityPatterns) {
    const hit = pool.find((u) => pat.test(new URL(u).pathname) && !chosen.includes(u))
    if (hit) {
      chosen.push(hit)
      const prefix = new URL(hit).pathname.replace(/^\/+/, '').split('/')[0] || ''
      seenPrefix.add(prefix)
    }
    if (chosen.length >= 6) break
  }

  for (const u of pool) {
    if (chosen.length >= 6) break
    const prefix = new URL(u).pathname.replace(/^\/+/, '').split('/')[0] || ''
    if (!seenPrefix.has(prefix) && !chosen.includes(u)) {
      seenPrefix.add(prefix)
      chosen.push(u)
    }
  }

  return chosen.slice(0, 6)
}

function detectEntityConflicts(homePage, innerPages) {
  const conflicts = []
  const homeMap = new Map()
  for (const m of homePage.entityMetrics ?? []) {
    if (!homeMap.has(m.label)) homeMap.set(m.label, m)
  }

  for (const page of innerPages) {
    const pageMap = new Map()
    for (const m of page.entityMetrics ?? []) {
      if (!pageMap.has(m.label)) pageMap.set(m.label, m)
    }
    const diffs = []
    const ratios = []
    for (const [label, pm] of pageMap) {
      const hm = homeMap.get(label)
      if (hm && hm.number !== pm.number && hm.number > 0 && pm.number > 0) {
        const ratio = pm.number / hm.number
        diffs.push({ label, homeValue: hm.raw, pageValue: pm.raw, ratio: Number(ratio.toFixed(3)) })
        if (ratio > 0.05 && ratio < 0.95) ratios.push(ratio)
      }
    }

    const byLabel = new Map()
    for (const m of page.entityMetrics ?? []) {
      if (!byLabel.has(m.label)) byLabel.set(m.label, [])
      byLabel.get(m.label).push(m)
    }
    for (const [label, list] of byLabel) {
      if (list.length >= 2 && new Set(list.map((x) => x.number)).size > 1) {
        diffs.push({ label: `${label}（同页自相矛盾）`, homeValue: list[0].raw, pageValue: list[1].raw, ratio: null })
      }
    }

    if (diffs.length) {
      let likelyAnimationFreeze = false
      if (ratios.length >= 2) {
        const minR = Math.min(...ratios)
        const maxR = Math.max(...ratios)
        if (maxR - minR <= 0.12) likelyAnimationFreeze = true
      }
      conflicts.push({
        url: page.url,
        diffs,
        likelyAnimationFreeze,
        avgRatio: ratios.length ? Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(3)) : null,
      })
    }
  }
  return conflicts
}

/** 严格五维评分模型 + 熔断封顶 + 透明扣分审计轨 */
function buildStrictEvaluation(data) {
  const {
    targetUrl,
    home,
    xRobotsDirectives,
    ttfb,
    variants,
    robots,
    crawlers,
    sitemap,
    sitemapScan,
    llms,
    soft404,
    mobileTrap,
    innerPages,
    entityConflicts,
    ragSummary,
    citability,
    eeat,
  } = data

  const findings = []
  const addFinding = (severity, pillar, category, title, detail, evidence, fix, curlCmd = null) => {
    findings.push({
      id: `F${findings.length + 1}`,
      severity,
      pillar,
      category,
      title,
      detail,
      evidence,
      fix,
      curlCmd,
    })
  }

  const allSampled = [home, ...innerPages]
  const fallbackCount = sitemapScan?.fallbackCount ?? 0
  const scannedCount = sitemapScan?.scannedCount ?? 0
  const fallbackRatio = scannedCount > 0 ? fallbackCount / scannedCount : 0
  const mobileSwallowedCount = mobileTrap?.swallowedPages?.length ?? 0
  const ttfbRefMs = ttfb.p50Ms ?? ttfb.avgMs

  // =========================================================================
  // 维度 1：抓取与代理接入（25%，严格标尺 + 硬封顶）
  // =========================================================================
  let jsStatus = 'pass'
  let jsSummary = `PC 首页可见正文 ${home.textStats.visibleTextChars} 字，已具备 HTML 直出能力`
  if (home.textStats.looksLikeCsrShell || home.textStats.visibleTextChars < 200) {
    jsStatus = 'fail'
    jsSummary = `首页疑似纯前端 JS 渲染空壳（原始 HTML 仅 ${home.textStats.visibleTextChars} 字），AI 爬虫几乎看不到正文`
    addFinding(
      'P0', 'crawl_access', 'JS 渲染检查',
      '首页为纯前端 JS 渲染空壳，AI 爬虫拿到白纸',
      `原始 HTML 可见文本仅 ${home.textStats.visibleTextChars} 字，且包含前端 SPA 挂载容器。国内大部分 AI 联网检索爬虫不执行或弱执行 JS。`,
      { visibleTextChars: home.textStats.visibleTextChars, techClues: home.techClues },
      '将官网核心页面改造为 SSR（Next.js/Nuxt.js）、SSG 静态化，或在 Nginx 层针对爬虫部署预渲染服务（Prerender）。',
      `curl -s "${targetUrl}" | head -c 1500`,
    )
  } else if (mobileSwallowedCount > 0 || fallbackCount > 0) {
    jsStatus = 'warn'
    const parts = []
    if (mobileSwallowedCount > 0) parts.push(`移动端 UA 访问 ${mobileSwallowedCount} 个内页全部回退到首页`)
    if (fallbackCount > 0) parts.push(`Sitemap 中 ${fallbackCount}/${scannedCount} 页未预渲染回退首页`)
    jsSummary = `PC 首页已预渲染，但存在重大缺口：${parts.join('；')}`
  }

  if (mobileSwallowedCount > 0) {
    const sampleUrl = mobileTrap.swallowedPages[0].url
    addFinding(
      'P0', 'crawl_access', '移动端适配 / AI 爬虫',
      '移动端 UA 访问内页全部被“吞”成首页（直接坑惨豆包 Bytespider 与百度移动爬虫）',
      `用 Bytespider（默认移动 UA）抓取 ${mobileTrap.testedCount} 个核心内页时，有 ${mobileSwallowedCount} 个页面虽然返回 200 OK，但内容全退化为同一份移动端首页 HTML（约 ${mobileTrap.mobileHomeSize} 字节）。`,
      { mobileHomeSize: mobileTrap.mobileHomeSize, mobileHomeTitle: mobileTrap.mobileHomeTitle, swallowedUrls: mobileTrap.swallowedPages.map((p) => p.url) },
      '排查 Nginx 的移动端 UA 分流规则：为 H5/移动端内页补齐预渲染，或在 Nginx 层对搜索/AI 爬虫 UA 统一路由至已完整预渲染的静态 HTML。',
      `curl -s -A "Mozilla/5.0 (Linux; Android 5.0) Mobile Safari/537.36 (compatible; Bytespider)" "${sampleUrl}" | grep -o "<title>.*</title>"`,
    )
  }

  if (fallbackCount > 0) {
    const pct = Math.round(fallbackRatio * 1000) / 10
    const sampleFallback = sitemapScan.fallbackUrls[0]
    addFinding(
      fallbackRatio >= 0.15 || fallbackCount >= 10 ? 'P0' : 'P1',
      'crawl_access', 'Sitemap / 预渲染覆盖率',
      `Sitemap 中 ${fallbackCount}/${scannedCount} 个页面（${pct}%）未预渲染，全部回退成首页 HTML`,
      `逐一核验 Sitemap 链接发现，大量内页（按栏目分布：${Object.entries(sitemapScan.fallbackGroups).map(([k, v]) => `${k} ${v}页`).join('、')}）在无 JS 抓取时均返回与首页相同的源码与标题，形成大面积站内重复页。`,
      { totalScanned: scannedCount, uniquePrerendered: sitemapScan.okCount, fallbackCount, fallbackGroups: sitemapScan.fallbackGroups, sampleFallbackUrls: sitemapScan.fallbackUrls.slice(0, 15) },
      '将所有资讯详情页和遗漏的产品/项目页纳入 SSG/预渲染构建队列，或切换为动态 SSR，确保每个 Sitemap URL 都能直出独立正文与独立 TDK。',
      `curl -s -r 0-2047 -i "${sampleFallback}"`,
    )
  }

  const richHomepageContent = home.textStats.visibleTextChars >= 1500 || (home.headings?.length ?? 0) >= 15
  const lowHomeLinks = richHomepageContent && home.links.internalUniqueCount <= 12 && (sitemap.totalUrls ?? 0) >= 25
  const newsListPage = innerPages.find((p) => /\/(news|blog|articles?)\/?$/i.test(new URL(p.url).pathname))
  const newsDetailHrefCount = newsListPage
    ? newsListPage.links.internalUrls.filter((u) => /\/(news|blog|articles?)\/.+/i.test(u)).length
    : null
  if (lowHomeLinks || (newsListPage && newsListPage.textStats.visibleTextChars >= 500 && newsDetailHrefCount === 0)) {
    addFinding(
      'P0', 'crawl_access', '站内内链结构',
      '站内导航或文章列表缺少真实 <a href> 超链接（疑似用 JS @click 跳转）',
      `首页原始 HTML 仅解析出 ${home.links.internalUniqueCount} 个唯一站内 <a href> 链接（全站 Sitemap 有 ${sitemap.totalUrls ?? 0} 页）${newsListPage && newsDetailHrefCount === 0 ? `；资讯列表页 ${newsListPage.url} 指向文章详情的 <a href> 为 0 个` : ''}。爬虫无法顺着站内链接爬行与传递权重。`,
      { homepageInternalHrefs: home.links.internalUniqueCount, sitemapTotalUrls: sitemap.totalUrls ?? 0, newsListUrl: newsListPage?.url ?? null, newsDetailHrefCount },
      '将 Vue/React 导航菜单、产品卡片和资讯列表的 @click="router.push(...)" 全部替换为语义化 <router-link> 或原生 <a href="..."> 标签。',
    )
  }

  const allRestrictiveDirectives = [...new Set([...(xRobotsDirectives ?? []), ...(home.restrictiveMetaDirectives ?? [])])]
  if (allRestrictiveDirectives.length > 0) {
    addFinding(
      'P0', 'crawl_access', 'AI 索引指令限制',
      `检测到阻止索引或 AI 摘录的指令（${allRestrictiveDirectives.join(', ')}）`,
      '响应头 X-Robots-Tag 或页面 <meta name="robots"> 包含限制性指令，可能导致搜索引擎或 AI 引擎跳过收录与摘要引用。',
      { xRobotsDirectives, metaDirectives: home.restrictiveMetaDirectives },
      '移除公开营销页面上的 noindex / nosnippet / noai 限制，仅在后台或登录页保留。',
    )
  }

  const blockedCrawlers = crawlers.filter((c) => c.blocked || c.status !== 200)
  let robotsStatus = 'pass'
  let robotsSummary = `robots.txt 规则正常，${crawlers.length} 家国内外爬虫全部返回 200 且无 WAF 拦截`
  if (!robots.exists) {
    robotsStatus = 'warn'
    robotsSummary = '未找到 robots.txt，建议补充并声明 Sitemap 地址'
    addFinding('P2', 'crawl_access', 'robots.txt 检查', '站点缺少 robots.txt 文件', '根目录未配置 robots.txt，建议明确声明放行规则与 Sitemap 入口。', { url: robots.url }, '在网站根目录新增 robots.txt，配置 Allow: / 与 Sitemap 地址。')
  } else if (robots.parsed.blockedSearchBots.length > 0 || robots.parsed.wildcardBlocked) {
    robotsStatus = 'fail'
    robotsSummary = `robots.txt 拦截了检索爬虫：${robots.parsed.wildcardBlocked ? '全部(*)' : robots.parsed.blockedSearchBots.join(', ')}`
    addFinding(
      'P0', 'crawl_access', 'robots.txt 检查',
      `robots.txt 误封了搜索/AI 检索爬虫（${robots.parsed.blockedSearchBots.join('、') || '*'}）`,
      '当前 robots.txt 对实时检索爬虫配置了 Disallow: /，会直接阻止官网在 AI 联网搜索中被召回。',
      { blockedSearchBots: robots.parsed.blockedSearchBots, blockedTrainingBots: robots.parsed.blockedTrainingBots },
      '修改 robots.txt：至少放行搜索检索爬虫（Baiduspider、Bytespider、Sogou、YisouSpider、Bingbot、OAI-SearchBot、PerplexityBot）。',
      `curl -s "${robots.url}"`,
    )
  } else if (blockedCrawlers.length > 0) {
    robotsStatus = 'fail'
    robotsSummary = `WAF/服务器拦截了 ${blockedCrawlers.length} 个爬虫：${blockedCrawlers.map((c) => `${c.name}(${c.status ?? 'ERR'})`).join('、')}`
    addFinding(
      'P0', 'crawl_access', 'AI 爬虫拦截 / WAF',
      `防火墙或服务器拦截了 ${blockedCrawlers.length} 家爬虫`,
      `实测以下爬虫被拒绝或触发人机验证：${blockedCrawlers.map((c) => `${c.name} [${c.status ?? 'ERR'} ${c.wafReasons.join('/')}]`).join('；')}`,
      { blockedCrawlers },
      '在 CDN / WAF / 宝塔防火墙白名单放行合法搜索与 AI 爬虫，对正常爬虫关闭 5 秒盾与 JS 滑块质询。',
    )
  }

  let ttfbStatus = 'pass'
  let ttfbSummary = `首页 TTFB 中位数(P50) ${ttfbRefMs}ms（采样 ${ttfb.minMs}~${ttfb.maxMs}ms），达到 ≤200ms 理想值`
  if (ttfbRefMs > 500) {
    ttfbStatus = 'fail'
    ttfbSummary = `首页 TTFB 中位数(P50) ${ttfbRefMs}ms，超过 500ms 红线，AI 实时联网检索极易超时放弃`
    addFinding(
      'P0', 'crawl_access', 'TTFB 响应速度',
      `首页 TTFB 过慢（中位数 P50 ${ttfbRefMs}ms > 500ms）`,
      `预热后 5 次实测 TTFB 为 [${ttfb.samples.join(', ')}]ms（中位数 ${ttfbRefMs}ms），AI 联网检索对单页响应延迟容忍度很低。`,
      ttfb,
      '接入国内 CDN 并开启 HTML 边缘静态缓存、开启 Brotli/Gzip 压缩、优化源站接口与数据库慢查询，将 P50 TTFB 压到 200ms 以内。',
    )
  } else if (ttfbRefMs > 300) {
    ttfbStatus = 'warn'
    ttfbSummary = `首页 TTFB 中位数(P50) ${ttfbRefMs}ms（介于 300~500ms），响应偏慢`
    addFinding('P1', 'crawl_access', 'TTFB 响应速度', `首页 TTFB 偏慢（中位数 P50 ${ttfbRefMs}ms > 300ms）`, `预热后实测 TTFB 为 [${ttfb.samples.join(', ')}]ms（中位数 ${ttfbRefMs}ms），建议压缩至 200ms 理想阈值以内。`, ttfb, '开启 CDN 页面边缘缓存与 Nginx 静态资源压缩。')
  } else if (ttfbRefMs > 200) {
    ttfbStatus = 'warn'
    ttfbSummary = `首页 TTFB 中位数(P50) ${ttfbRefMs}ms（介于 200~300ms），略有提速空间`
    addFinding('P2', 'crawl_access', 'TTFB 响应速度', `首页 TTFB 略高于理想值（中位数 P50 ${ttfbRefMs}ms）`, `预热后实测 TTFB 为 [${ttfb.samples.join(', ')}]ms（中位数 ${ttfbRefMs}ms），距 ≤200ms 理想值仍有优化空间。`, ttfb, '开启 CDN 页面缓存或就近边缘节点以将 P50 TTFB 压到 200ms 以内。')
  }
  const wwwVariant = variants.find((v) => v.label === 'www')
  if (wwwVariant && wwwVariant.ttfbMs > 800) {
    addFinding(
      'P2', 'crawl_access', '域名重定向性能',
      `www 域名跳转主站过慢（P50 ${wwwVariant.ttfbMs}ms）`,
      `${wwwVariant.url} 返回 ${wwwVariant.status} 跳转至 ${wwwVariant.location ?? wwwVariant.finalUrl} 耗时 ${wwwVariant.ttfbMs}ms，远慢于主域名（${ttfbRefMs}ms）。`,
      wwwVariant,
      '排查 www 子域名的 DNS 解析节点、SSL 握手或反代配置，尽量由边缘 CDN 直接完成 301 重定向。',
    )
  }

  let sitemapStatus = 'pass'
  let sitemapSummary = sitemap.exists
    ? `共 ${sitemap.totalUrls} 个 URL，${sitemap.lastmodCount} 个带 <lastmod>${sitemapScan ? `，独立预渲染 ${sitemapScan.okCount}/${sitemapScan.scannedCount}` : ''}`
    : '未找到 sitemap.xml'
  if (!sitemap.exists) {
    sitemapStatus = 'fail'
    addFinding('P1', 'crawl_access', 'Sitemap 检查', '缺少 sitemap.xml 网站地图', '未能访问到有效的 sitemap.xml 或 sitemap_index.xml。', { tried: sitemap.url }, '生成标准 sitemap.xml（含 <lastmod>），写入 robots.txt 并提交给百度/必应/搜狗站长平台。')
  } else {
    const smIssues = []
    if (sitemap.lastmodCount === 0) smIssues.push('0 个 URL 包含 <lastmod> 更新时间')
    if (sitemap.dirtyUrls.length > 0) smIssues.push(`混入 ${sitemap.dirtyUrls.length} 个异常 URL（如 ${sitemap.dirtyUrls.slice(0, 3).join('、')}）`)
    if (fallbackCount > 0) smIssues.push(`${fallbackCount} 个 URL 未预渲染回退首页`)
    if (llms.exists && llms.trailingSlashMismatches.length > 0) smIssues.push(`llms.txt 内 ${llms.trailingSlashMismatches.length} 条链接缺少尾斜杠触发 301`)
    if (smIssues.length > 0) {
      sitemapStatus = fallbackCount > 0 ? 'fail' : 'warn'
      sitemapSummary = `共 ${sitemap.totalUrls} 页，发现问题：${smIssues.join('；')}`
      if (sitemap.lastmodCount === 0 || sitemap.dirtyUrls.length > 0) {
        addFinding(
          'P1', 'crawl_access', 'Sitemap 质量',
          `sitemap.xml 缺少 <lastmod>${sitemap.dirtyUrls.length ? ` 且混入 ${sitemap.dirtyUrls.length} 个脏 URL` : ''}`,
          `共 ${sitemap.totalUrls} 个 URL，其中带 <lastmod> 为 ${sitemap.lastmodCount} 个${sitemap.dirtyUrls.length ? `；检测到异常路径：${sitemap.dirtyUrls.slice(0, 8).join('、')}` : ''}。`,
          { totalUrls: sitemap.totalUrls, lastmodCount: sitemap.lastmodCount, dirtyUrls: sitemap.dirtyUrls.slice(0, 15) },
          '在 Sitemap 生成脚本中剔除测试/负数 ID 等无效 URL，为每个有效页面写入真实的 ISO 日期 <lastmod>。',
        )
      }
    }
  }
  if (soft404?.isSoft404) {
    addFinding(
      'P1', 'crawl_access', 'Soft-404 隐患',
      '不存在的 URL 返回 HTTP 200 + 首页内容（Soft-404）',
      `请求固定死链探针 ${soft404.url} 返回状态码 ${soft404.status}，且页面体积与标题同首页一致，浪费爬虫配额并触发重复页惩罚。`,
      soft404,
      '在 Nginx 中仅对已知合法路由做 SPA 转发，未知路径返回真实 HTTP 404 状态码与 404 页面。',
      `curl -I "${soft404.url}"`,
    )
  }
  if (!llms.exists) {
    addFinding('P2', 'crawl_access', 'llms.txt 代理协议', '站点尚未部署 /llms.txt（及 /llms-full.txt）', '符合 llmstxt.org 标准的根目录 Markdown 索引可让 AI 代理绕过 HTML 噪音直接定位核心文档与业务页。', { url: llms.url }, '使用本插件「即用修复代码包」一键生成符合 llmstxt.org 规范的 /llms.txt 并放置于网站根目录。')
  } else if (llms.trailingSlashMismatches.length > 0 || !llms.spec.compliant) {
    addFinding(
      'P2', 'crawl_access', 'llms.txt 代理协议',
      `llms.txt 规范待完善（得分 ${llms.spec.score}/100${llms.trailingSlashMismatches.length ? `，含 ${llms.trailingSlashMismatches.length} 处 301 链接` : ''}）`,
      `${llms.trailingSlashMismatches.length ? `缺少尾斜杠触发 301 的链接：${llms.trailingSlashMismatches.join('、')}。` : ''}${!llms.spec.checks.hasLlmsFull ? '尚未提供 /llms-full.txt 全量知识摘要。' : ''}`,
      { spec: llms.spec, mismatches: llms.trailingSlashMismatches },
      '将 llms.txt 内所有路径统一为与 canonical 一致的规范 URL，并确保具备 # H1、> 摘要引用、## 分组与 Markdown 链接列表。',
    )
  }

  // 严格维度 1 计分（连续 TTFB + 严苛封顶）
  const prerenderRatio = scannedCount > 0 ? sitemapScan.okCount / scannedCount : home.textStats.looksLikeCsrShell ? 0 : 0.85
  const crawlerPassRatio = crawlers.length ? (crawlers.length - blockedCrawlers.length) / crawlers.length : 1
  const ttfbSmooth = scoreTtfbSmooth(ttfbRefMs)
  let crawlScore =
    (home.textStats.looksLikeCsrShell ? 0 : 12) +
    Math.round(prerenderRatio * 20) +
    (mobileSwallowedCount === 0 ? 16 : 0) +
    Math.round(crawlerPassRatio * 12) +
    Math.round((ttfbSmooth / 100) * 14) +
    (sitemap.exists && sitemap.lastmodRatio > 0.3 && sitemap.dirtyUrls.length === 0 ? 8 : sitemap.exists ? 3 : 0) +
    (soft404?.isSoft404 ? 0 : 6) +
    (lowHomeLinks ? 0 : 6) +
    Math.round(((llms.spec?.score ?? 0) / 100) * 6)

  const pillarCaps = []
  if (home.textStats.looksLikeCsrShell) {
    crawlScore = Math.min(crawlScore, 15)
    pillarCaps.push('维度1：首页纯 CSR 空壳，封顶 ≤15')
  }
  if (mobileSwallowedCount > 0 && fallbackRatio >= 0.5) {
    crawlScore = Math.min(crawlScore, 22)
    pillarCaps.push('维度1：同时命中移动吞内页与 >50% Sitemap 回退，封顶 ≤22')
  } else if (mobileSwallowedCount > 0) {
    crawlScore = Math.min(crawlScore, 32)
    pillarCaps.push('维度1：移动端 UA 吞内页，封顶 ≤32')
  } else if (fallbackRatio >= 0.5) {
    crawlScore = Math.min(crawlScore, 30)
    pillarCaps.push('维度1：Sitemap 回退率 ≥50%，封顶 ≤30')
  }
  if (allRestrictiveDirectives.length > 0 || robots.parsed.blockedSearchBots.length > 0 || robots.parsed.wildcardBlocked) {
    crawlScore = Math.min(crawlScore, 20)
    pillarCaps.push('维度1：存在阻断检索爬虫或 noindex/noai 指令，封顶 ≤20')
  }
  crawlScore = clamp(crawlScore)

  // =========================================================================
  // 维度 2：RAG 可切块与提取度（20%，严格标尺）
  // =========================================================================
  const zeroMainPages = allSampled.filter((p) => p.semanticCounts.main === 0)
  const zeroHeaderFooter = home.semanticCounts.header === 0 && home.semanticCounts.footer === 0
  let semanticStatus = 'pass'
  let semanticSummary = `已使用 <main> 包裹核心正文（首页 <main> 正文占比 ${Math.round(home.textStats.mainTextRatio * 100)}%）`
  if (zeroMainPages.length === allSampled.length) {
    semanticStatus = 'fail'
    semanticSummary = `抽检 ${allSampled.length} 个页面中 <main> 全部为 0${zeroHeaderFooter ? '，且 <header>/<nav>/<article>/<footer> 均为 0' : ''}`
    addFinding(
      'P1', 'rag_chunking', '语义标签',
      '全站缺少 HTML5 语义标签（<main> / <header> / <nav> / <article> / <footer> 为 0）',
      `抽检 ${allSampled.length} 个页面全部由 <div> 堆砌，未用 <main> 区分正文区域，RAG 解析器切块时容易把导航、弹窗、页脚混入核心语义。`,
      { homeSemanticCounts: home.semanticCounts, checkedPages: allSampled.length },
      '按标准 HTML5 结构重构布局外壳：页头用 <header><nav>，核心业务正文包裹进 <main><article>，页脚用 <footer>。',
    )
  } else if (zeroMainPages.length > 0 || home.textStats.mainTextRatio < 0.3) {
    semanticStatus = 'warn'
    semanticSummary = `${zeroMainPages.length}/${allSampled.length} 个页面缺少 <main> 或 <main> 正文占比偏低`
    addFinding('P1', 'rag_chunking', '语义标签', '部分页面缺少 <main> 正文包裹', `以下页面缺少 <main>：${zeroMainPages.map((p) => p.url).join('、')}`, { urls: zeroMainPages.map((p) => p.url) }, '在全局布局模板中统一使用 <main> 包裹页面主内容区。')
  }

  const totalTables = allSampled.reduce((acc, p) => acc + p.tableStats.table, 0)
  const totalLists = allSampled.reduce((acc, p) => acc + (p.tableStats.ul || 0) + (p.tableStats.ol || 0) + (p.tableStats.dl || 0), 0)
  const highMissingAlt = home.images.missingAlt >= 5 && home.images.total > 0 && home.images.missingAlt / home.images.total > 0.35
  let tableImgStatus = 'pass'
  let tableImgSummary = `抽检页含 ${totalTables} 个 HTML 表格，首页图片缺 alt 率 ${home.images.total ? Math.round((home.images.missingAlt / home.images.total) * 100) : 0}%`
  if (totalTables === 0 || highMissingAlt) {
    tableImgStatus = 'warn'
    tableImgSummary = `抽检页 HTML <table> 为 ${totalTables} 个；首页共 ${home.images.total} 张图，其中 ${home.images.missingAlt} 张缺失 alt`
    const issueTitle =
      totalTables === 0 && highMissingAlt
        ? `缺少结构化 HTML 表格（table=0），且大量图片缺失 alt（首页 ${home.images.missingAlt}/${home.images.total}）`
        : totalTables === 0
          ? '抽检页未包含结构化 HTML 表格（table=0）'
          : `大量图片缺失 alt 属性（首页 ${home.images.missingAlt}/${home.images.total}）`
    addFinding(
      highMissingAlt ? 'P1' : 'P2', 'rag_chunking', '图片与表格整改', issueTitle,
      `${totalTables === 0 ? '产品参数、价格/费用、周期对比等核心事实信息若仅以图片或零散文本呈现，RAG 提取保真度极低。' : ''}${highMissingAlt ? `首页预渲染了 ${home.images.total} 张图片（含 ${home.images.base64Count} 张 Base64 内联图，占 ${Math.round(home.images.base64Bytes / 1024)}KB），其中 ${home.images.missingAlt} 张缺少 alt 文本。` : ''}`,
      { totalTablesAcrossSampled: totalTables, totalListsAcrossSampled: totalLists, homeImages: { total: home.images.total, missingAlt: home.images.missingAlt, emptyAlt: home.images.emptyAlt, base64Count: home.images.base64Count, base64KB: Math.round(home.images.base64Bytes / 1024) } },
      '在核心产品/服务详情页及对比页使用标准 HTML <table>（含 <thead><th><td>）呈现关键指标与对比维度；为重要业务图片补充包含实体词的 alt 描述。',
    )
  }

  const hIssues = []
  if (home.h1List.length !== 1) hIssues.push(`首页 H1 数量为 ${home.h1List.length}（应唯一为 1）`)
  if (home.headingsBeforeFirstH1Count >= 5) hIssues.push(`首页主 H1 前出现 ${home.headingsBeforeFirstH1Count} 个前置标题（疑似导航滥用 H3）`)
  if (home.headingJumps.length > 0) hIssues.push(`首页存在标题跳级：${home.headingJumps.slice(0, 3).join('；')}`)
  if (home.emptyHeadingsCount > 0) hIssues.push(`首页存在 ${home.emptyHeadingsCount} 个空 H 标签`)
  const badInnerH1 = innerPages.filter((p) => p.h1List.length !== 1)
  if (badInnerH1.length > 0) {
    hIssues.push(`${badInnerH1.length}/${innerPages.length} 个抽检内页 H1 数量不为 1（${badInnerH1.map((p) => `${new URL(p.url).pathname}: ${p.h1List.length}个`).join('、')}）`)
  }
  let headingStatus = 'pass'
  let headingSummary = '每页唯一 H1，H2/H3 层级清晰无跳级'
  if (hIssues.length > 0) {
    headingStatus = home.h1List.length !== 1 || home.headingsBeforeFirstH1Count >= 10 || badInnerH1.length >= 2 ? 'fail' : 'warn'
    headingSummary = hIssues.slice(0, 2).join('；')
    addFinding(
      headingStatus === 'fail' ? 'P1' : 'P2', 'rag_chunking', 'H 标签层级',
      'H1 数量不规范或存在导航滥用 H 标签 / 层级跳级',
      hIssues.join('；') + '。RAG 系统切块高度依赖 H1→H2→H3 目录树，标签混乱会导致向量召回与问答上下文错位。',
      { homeH1Count: home.h1List.length, homeH1s: home.h1List.slice(0, 10), homeHeadingCounts: home.headingCounts, homeJumps: home.headingJumps, homeBeforeH1: home.headingsBeforeFirstH1Count, innerPageH1Counts: innerPages.map((p) => ({ url: p.url, h1Count: p.h1List.length, h1s: p.h1List.slice(0, 4) })) },
      '将顶部导航菜单、底部推荐卡片中的 <h1>/<h3> 改为 <div>/<span>；保证全站每页有且仅有 1 个主 <h1>，二级模块用 <h2>（优先采用自然问句式标题）、子项用 <h3> 且不跳级。',
    )
  }

  if (ragSummary.oversizedChunks >= 2 || (ragSummary.totalChunks > 0 && ragSummary.idealRatio < 0.4)) {
    addFinding(
      'P2', 'rag_chunking', 'RAG 切块密度',
      `正文语义切块粒度欠佳（理想块占比 ${Math.round(ragSummary.idealRatio * 100)}%，超长未分节块 ${ragSummary.oversizedChunks} 个）`,
      `模拟 RAG 按 H1-H4 标题切块共得 ${ragSummary.totalChunks} 块，平均每块 ${ragSummary.avgChunkChars} 字，问句型小标题 ${ragSummary.questionHeadingsCount} 个。超长文本墙会稀释向量相似度。`,
      { totalChunks: ragSummary.totalChunks, idealChunks: ragSummary.idealChunks, oversizedChunks: ragSummary.oversizedChunks, idealRatio: ragSummary.idealRatio },
      '将超过 650 字的长段按独立问题拆分为 H2/H3 小节，每节控制在 150–500 字内并自带清晰小标题与首句结论。',
    )
  }

  if (home.textStats.htmlSizeBytes > 250 * 1024 || home.textStats.nbspCount > 30) {
    addFinding(
      'P2', 'rag_chunking', '页面信噪比与体积',
      `首页原始 HTML 体积偏大（${Math.round(home.textStats.htmlSizeBytes / 1024)}KB），信噪比可优化`,
      `首页源码 ${Math.round(home.textStats.htmlSizeBytes / 1024)}KB（含 ${home.images.total} 张图、${home.textStats.inlineSvgCount} 个内联 SVG、${home.textStats.nbspCount} 个 &nbsp;），纯文本占比 ${(home.textStats.textToHtmlRatio * 100).toFixed(1)}%。`,
      { htmlKB: Math.round(home.textStats.htmlSizeBytes / 1024), textToHtmlRatio: home.textStats.textToHtmlRatio, nbspCount: home.textStats.nbspCount, inlineSvgKB: Math.round(home.textStats.inlineSvgBytes / 1024) },
      '精简全局下拉菜单冗余 DOM 和 Base64 内联图，使用 CSS 缩进替代 &nbsp;，提升 AI 解析正文效率。',
    )
  }

  const mainCoverageRatio = allSampled.length ? (allSampled.length - zeroMainPages.length) / allSampled.length : 0
  const mainRatioBonus = home.textStats.mainTextRatio >= 0.5 ? 6 : home.textStats.mainTextRatio >= 0.25 ? 3 : 0
  const headingScorePts = headingStatus === 'pass' ? 22 : headingStatus === 'warn' ? 11 : 3
  const tableListPts = (totalTables >= 2 ? 18 : totalTables === 1 ? 12 : 0) + (totalLists >= 4 ? 5 : totalLists >= 1 ? 2 : 0)
  const chunkPts = Math.max(
    0,
    Math.round(ragSummary.idealRatio * 20) +
      (ragSummary.questionHeadingsCount >= 3 ? 6 : ragSummary.questionHeadingsCount >= 1 ? 3 : 0) -
      Math.min(6, ragSummary.oversizedChunks * 2),
  )
  const snrPts = home.textStats.htmlSizeBytes <= 180 * 1024 && !highMissingAlt ? 9 : highMissingAlt ? 1 : 4
  const ragScore = clamp(Math.round(mainCoverageRatio * 14) + mainRatioBonus + headingScorePts + tableListPts + chunkPts + snrPts)

  // =========================================================================
  // 维度 3：内容可引用度（Princeton GEO, 20%）
  // =========================================================================
  if (citability.subScores.statistics < 50) {
    addFinding(
      'P1', 'citability', 'GEO 量化数据密度',
      `正文硬核量化数据偏少（约 ${citability.metrics.statsPer1k} 条/千字，建议 ≥10 条/千字）`,
      'Princeton GEO 实证表明，包含具体数字、费用区间、周期、百分比和对比指标的段落被 AI 引用的概率显著高于定性宣传文案。',
      { statsPer1k: citability.metrics.statsPer1k, samples: citability.samples.stats },
      '在核心产品与案例页补充精确量化指标（如价格区间、服务周期、SLA 指标、客户样本量、性能参数），尽量以 HTML 表格或要点列表呈现。',
    )
  }
  if (citability.subScores.citations < 40) {
    addFinding(
      'P2', 'citability', '权威引用与引语',
      `正文缺少权威出处引用或专家引语（约 ${citability.metrics.citationsPer1k} 处/千字）`,
      '大模型在生成高信任度回答时，明显偏爱带有官方政策依据、机构数据出处或专家直接引语的内容块。',
      { citationsCount: citability.metrics.citationsCount, quotesCount: citability.metrics.quotesCount },
      '在业务解读与资讯文章中显式标注数据来源（如“根据 XXX 官方 2026 年政策文件…”），并附带关键官方出处链接或资深顾问/持牌专家观点引语。',
    )
  }
  if (citability.metrics.fluffCount >= 2) {
    addFinding(
      citability.metrics.fluffCount >= 4 ? 'P1' : 'P2',
      'citability', '反吹嘘营销词 / 广告法风险',
      `正文检测到 ${citability.metrics.fluffCount} 处绝对化/空洞营销词（如：${citability.samples.fluffWords.slice(0, 5).join('、')}）`,
      'Princeton GEO 研究显示，堆砌“最专业/行业第一/全球领先/最优/包过”等无证据夸大词不仅触发广告法合规风险，还会被生成式引擎降权过滤。',
      { fluffCount: citability.metrics.fluffCount, fluffWords: citability.samples.fluffWords },
      '将绝对化形容词替换为客观可核验的事实数据（例如将“最靠谱/全球领先”改为“持有 XXX 资质、公开评测指标达 XX”）。',
    )
  }
  if (citability.subScores.answerFirst < 50) {
    addFinding(
      'P2', 'citability', '结论前置与 FAQ 问答',
      `核心页面结论前置与 FAQ 覆盖不足（直答页 ${citability.metrics.answerFirstPages}/${citability.analyzedPages}，FAQ 页 ${citability.metrics.faqSignalPages}/${citability.analyzedPages}）`,
      'AI 抽取摘要时通常优先读取页面或小节的前 50–120 字；如果开头全是抒情口号而非直接定义，很难被直接引用为答案。',
      { answerFirstRatio: citability.metrics.answerFirstRatio, faqCoverageRatio: citability.metrics.faqCoverageRatio },
      '每个核心业务页首段直接回答“是什么 + 适合谁 + 核心门槛/周期”，页尾固定放置 5–8 条真实客户高频问法的 Q&A 模块。',
    )
  }

  // =========================================================================
  // 维度 4：实体图谱与 E-E-A-T（20%）
  // =========================================================================
  const pagesWithSchema = allSampled.filter((p) => p.schemas.validCount > 0)
  const pagesWithoutSchema = allSampled.filter((p) => p.schemas.validCount === 0)
  const allSchemaIssues = [...new Set(allSampled.flatMap((p) => p.schemas.issues))].sort()
  let schemaStatus = 'pass'
  let schemaSummary = `首页已部署 ${home.schemas.types.join(' + ') || 'JSON-LD'}，抽检覆盖 ${pagesWithSchema.length}/${allSampled.length} 页`
  if (pagesWithSchema.length === 0) {
    schemaStatus = 'fail'
    schemaSummary = '全站未检测到任何有效的 JSON-LD Schema 结构化数据'
    addFinding(
      'P1', 'eeat_entity', 'Schema 结构化数据',
      '网站未部署 JSON-LD Schema 结构化标记',
      '未在网页 <head> 检测到有效的 application/ld+json，AI 只能纯靠自然语言猜测企业实体、产品属性和问答关系。',
      { checkedPages: allSampled.length },
      '首页补充 Organization + WebSite Schema（含 @id 与 sameAs），产品/服务页补充 Service/Product + FAQPage + BreadcrumbList，资讯页补充 Article/NewsArticle。',
    )
  } else if (pagesWithoutSchema.length > 0 || allSchemaIssues.length > 0 || !eeat.signals.hasAtIdLinking) {
    schemaStatus = 'warn'
    schemaSummary = `已覆盖 ${pagesWithSchema.length}/${allSampled.length} 页（类型：${eeat.schemaTypes.join(' / ')}），存在缺口或图谱关联可强化`
    addFinding(
      'P2', 'eeat_entity', 'Schema 结构化数据',
      `Schema 覆盖不全（${pagesWithoutSchema.length} 页缺失）${allSchemaIssues.length ? ' 且存在配置瑕疵' : ''}${!eeat.signals.hasAtIdLinking ? '，未建立 @id 实体图谱关联' : ''}`,
      `${pagesWithoutSchema.length ? `缺少 Schema 的页面：${pagesWithoutSchema.map((p) => new URL(p.url).pathname).join('、')}。` : ''}${allSchemaIssues.length ? `细节瑕疵：${allSchemaIssues.join('；')}。` : ''}`,
      { pagesWithSchema: pagesWithSchema.map((p) => ({ url: p.url, types: p.schemas.types })), pagesWithoutSchema: pagesWithoutSchema.map((p) => p.url), schemaIssues: allSchemaIssues, hasAtIdLinking: eeat.signals.hasAtIdLinking },
      '使用 @id 将 Organization、WebSite、Service、Article、Author 串成完整知识图谱；补全关于页与资讯页 Schema，修正 BreadcrumbList 重复 URL 与 Logo 图标格式。',
    )
  }

  if (entityConflicts.length > 0) {
    const animHit = entityConflicts.some((c) => c.likelyAnimationFreeze)
    addFinding(
      'P1', 'eeat_entity', '实体数据一致性',
      animHit
        ? '检测到跨页核心数据按同比例缩水（疑似“预渲染过早截图”冻住了数字滚动动画！）'
        : '官网不同页面的核心企业数字存在自相矛盾',
      entityConflicts
        .map((c) => `${new URL(c.url).pathname}：${c.diffs.map((d) => `${d.label}（首页 ${d.homeValue} vs 该页 ${d.pageValue}）`).join('；')}`)
        .join(' | '),
      entityConflicts,
      animHit
        ? '将数字滚动组件的初始值直接设为最终真实数字（不要从 0 开始），并在预渲染环境（如 window.__PRERENDER__）直接跳过滚动动画，避免爬虫抓到半路假数字。'
        : '全站核对并统一公司从业年限、团队规模、服务客户数、覆盖区域等核心事实口径，避免 AI 产生实体幻觉。',
    )
  }

  // =========================================================================
  // 维度 5：多 AI 平台生态适配（15%）
  // =========================================================================
  const platformReadiness = computePlatformReadiness({
    crawlers, ttfb, mobileTrap, sitemapScan, sitemap, soft404, llms, citability, eeat, ragScore, home,
  })
  const platformAvgScore = clamp(
    platformReadiness.reduce((acc, p) => acc + p.score, 0) / Math.max(1, platformReadiness.length),
  )

  const pillars = [
    {
      key: 'crawl_access', name: '抓取与代理接入', en: 'Crawl & Agent Access', weight: 25, score: crawlScore, standard: '爬虫协议 / SSR / llmstxt.org',
      summary: `P50 TTFB ${ttfbRefMs}ms · 爬虫放行 ${crawlers.length - blockedCrawlers.length}/${crawlers.length} · 预渲染 ${scannedCount ? `${sitemapScan.okCount}/${scannedCount}` : '已直出'}${mobileSwallowedCount ? ` · 移动吞内页 ${mobileSwallowedCount}个` : ''}`,
    },
    {
      key: 'rag_chunking', name: 'RAG 可切块与提取度', en: 'RAG Chunkability', weight: 20, score: ragScore, standard: 'RAG 切块工程 / HTML5 语义树',
      summary: `<main> 覆盖 ${allSampled.length - zeroMainPages.length}/${allSampled.length} 页 · 理想切块占比 ${Math.round(ragSummary.idealRatio * 100)}% · HTML 表格 ${totalTables} 个`,
    },
    {
      key: 'citability', name: '内容可引用度 (GEO)', en: 'Princeton GEO Citability', weight: 20, score: citability.score, standard: 'Princeton / KDD 2024 GEO',
      summary: `量化数据 ${citability.metrics.statsPer1k}/千字 · 权威引用 ${citability.metrics.citationsPer1k}/千字 · 直答/FAQ 覆盖 ${Math.round(citability.metrics.faqCoverageRatio * 100)}% · 吹嘘词 ${citability.metrics.fluffCount} 处`,
    },
    {
      key: 'eeat_entity', name: '实体图谱与 E-E-A-T', en: 'Entity Graph & E-E-A-T', weight: 20, score: eeat.score, standard: 'Google E-E-A-T / Schema.org',
      summary: `Schema 覆盖 ${Math.round(eeat.schemaCoverage * 100)}% · 信任信号 ${[eeat.signals.hasOrgSchema && 'Org', eeat.signals.hasIcpRecord && 'ICP', eeat.signals.hasPhoneOrContact && '联系方式', eeat.signals.hasLicenseOrQual && '资质'].filter(Boolean).join('/') || '偏少'}${entityConflicts.length ? ` · 发现 ${entityConflicts.length} 处数据矛盾` : ''}`,
    },
    {
      key: 'platform_readiness', name: '多 AI 平台生态适配', en: 'AI Ecosystem Readiness', weight: 15, score: platformAvgScore, standard: '国内 5 大 AI + 海外 AI 搜索',
      summary: `豆包 ${platformReadiness[0].score} · DeepSeek ${platformReadiness[1].score} · 元宝 ${platformReadiness[2].score} · Kimi/秘塔 ${platformReadiness[3].score} · 文心 ${platformReadiness[4].score} · 海外 ${platformReadiness[5].score}`,
    },
  ]

  const checklist = [
    { no: 1, key: 'js_render', name: 'JS 渲染检查', status: jsStatus, summary: jsSummary, priority: '红线' },
    { no: 2, key: 'robots', name: 'robots.txt 与爬虫放行', status: robotsStatus, summary: robotsSummary, priority: '红线' },
    { no: 3, key: 'ttfb', name: 'TTFB 响应检测', status: ttfbStatus, summary: ttfbSummary, priority: '红线' },
    { no: 4, key: 'semantic', name: '语义标签 (<main>)', status: semanticStatus, summary: semanticSummary, priority: '结构' },
    { no: 5, key: 'table_img', name: '图片与表格整改', status: tableImgStatus, summary: tableImgSummary, priority: '结构' },
    { no: 6, key: 'sitemap', name: 'Sitemap 与规范性', status: sitemapStatus, summary: sitemapSummary, priority: '索引' },
    { no: 7, key: 'headings', name: 'H 标签层级', status: headingStatus, summary: headingSummary, priority: '结构' },
    { no: 8, key: 'schema', name: 'Schema 结构化数据', status: schemaStatus, summary: schemaSummary, priority: '语义' },
  ]

  const sevOrder = { P0: 0, P1: 1, P2: 2 }
  findings.sort((a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9))

  // =========================================================================
  // 严格总分合成 + 叠加扣分 + 红线硬封顶（透明审计轨）
  // =========================================================================
  const p0Count = findings.filter((f) => f.severity === 'P0').length
  const p1Count = findings.filter((f) => f.severity === 'P1').length
  const baseWeighted = Number(pillars.reduce((acc, p) => acc + (p.score * p.weight) / 100, 0).toFixed(1))

  const p0Penalty = Math.min(12, p0Count * 3)
  const p1Penalty = Math.min(6, p1Count * 1)
  let rawScore = baseWeighted - p0Penalty - p1Penalty

  const hardCaps = [...pillarCaps, ...(eeat.capsApplied ?? [])]
  let appliedCap = null
  const minPillarScore = Math.min(...pillars.map((p) => p.score))

  if (p0Count >= 3) {
    appliedCap = 34
    hardCaps.push(`存在 ${p0Count} 项 P0 致命阻塞（≥3项），总分硬封顶 ≤34（强制 F 级）`)
  } else if (p0Count === 2) {
    appliedCap = 46
    hardCaps.push('存在 2 项 P0 致命阻塞，总分硬封顶 ≤46（最高 D 级）')
  } else if (p0Count === 1) {
    appliedCap = 62
    hardCaps.push('存在 1 项 P0 致命阻塞，总分硬封顶 ≤62（最高 C 级）')
  } else if (minPillarScore < 40) {
    appliedCap = 72
    hardCaps.push(`存在严重偏科维度（最低维仅 ${minPillarScore} 分 < 40），总分硬封顶 ≤72（最高 C 级）`)
  }

  if (appliedCap !== null && rawScore > appliedCap) rawScore = appliedCap
  const score = clamp(rawScore, 0, 100)

  // 严格五级评级：A (90-100) / B (75-89) / C (55-74) / D (35-54) / F (0-34)
  const grade =
    score >= 90 && p0Count === 0 && minPillarScore >= 75
      ? 'A'
      : score >= 75 && p0Count === 0 && minPillarScore >= 55
        ? 'B'
        : score >= 55
          ? 'C'
          : score >= 35
            ? 'D'
            : 'F'

  const scoreBreakdown = {
    mode: 'strict-v2.1',
    baseWeighted,
    p0Penalty,
    p1Penalty,
    appliedCap,
    hardCaps,
    finalScore: score,
    grade,
    gradeScale: 'A(90-100 标杆) · B(75-89 良好) · C(55-74 勉强) · D(35-54 受阻) · F(0-34 高危)',
  }

  return { score, grade, scoreBreakdown, pillars, platformReadiness, checklist, findings }
}

export async function auditSinglePage(rawUrl, options = {}) {
  const targetUrl = normalizeUrl(rawUrl)
  const signal = options.signal ?? null

  const [pcRes, mobRes] = await Promise.all([
    fetchHttp(targetUrl, { ua: DEFAULT_DESKTOP_UA, timeoutMs: 13000, retries: 2, signal }),
    fetchHttp(targetUrl, { ua: CRAWLER_MATRIX.find((c) => c.id === 'bytespider-mobile').ua, timeoutMs: 13000, retries: 2, signal }),
  ])

  if (!pcRes.ok && !pcRes.text) {
    throw new Error(`无法抓取目标页面（状态码：${pcRes.status ?? '无响应'}，错误：${pcRes.error ?? '未知'}）`)
  }

  const finalUrl = pcRes.finalUrl || targetUrl
  const pc = analyzeHtml(pcRes.text, finalUrl)
  const mob = mobRes.text ? analyzeHtml(mobRes.text, mobRes.finalUrl || targetUrl) : null
  const pcWaf = detectWafChallenge(pcRes.status, pcRes.text, pc.title)
  const mobWaf = mob ? detectWafChallenge(mobRes.status, mobRes.text, mob.title) : { blocked: true, reasons: [mobRes.error || '无响应'] }
  const rag = simulateRagChunking(pcRes.text, finalUrl)
  const citability = analyzeGeoCitability([{ url: finalUrl, html: pcRes.text, parsed: pc }])
  const xRobotsTag = String(pcRes.headers?.['x-robots-tag'] ?? '')

  return {
    type: 'page',
    auditedAt: new Date().toISOString(),
    url: targetUrl,
    finalUrl,
    status: pcRes.status,
    ttfbMs: pcRes.ttfbMs,
    totalMs: pcRes.totalMs,
    redirects: pcRes.redirects,
    server: pcRes.headers?.server || '',
    xRobotsTag,
    waf: pcWaf,
    desktop: pc,
    rag,
    citability,
    mobileBytespider: mob
      ? {
          status: mobRes.status,
          ttfbMs: mobRes.ttfbMs,
          htmlSizeBytes: mobRes.rawSize || mob.textStats.htmlSizeBytes,
          visibleTextChars: mob.textStats.visibleTextChars,
          title: mob.title,
          h1List: mob.h1List,
          schemaTypes: mob.schemas.types,
          waf: mobWaf,
          titleDiffFromDesktop: Boolean(pc.title && mob.title && pc.title !== mob.title),
        }
      : { status: mobRes.status, error: mobRes.error },
  }
}

/** 执行全站深度 GEO 体检（v2.1 零漂移确定性 + 严格评分版） */
export async function auditSite(rawUrl, options = {}) {
  const startedAt = Date.now()
  const {
    mode = 'full',
    maxSitemapUrls = 300,
    concurrency = 5, // 温和并发，防止源站 Nginx/WAF 偶发限流丢包
    onProgress = null,
    signal = null,
  } = options

  let totalRetries = 0
  let failedProbeCount = 0
  const track = (res) => {
    if (res?.retriesUsed) totalRetries += res.retriesUsed
    if (res && res.status === null) failedProbeCount += 1
    return res
  }

  const progress = (stage, pct, message) => {
    try { onProgress?.({ stage, pct, message }) } catch { /* ignore */ }
  }

  const inputUrl = normalizeUrl(rawUrl)
  const inputParsed = new URL(inputUrl)
  const rootUrl = `${inputParsed.origin}/`
  const bareHost = inputParsed.hostname.replace(/^www\./i, '')

  progress('connect', 8, `正在连接 ${rootUrl} 并进行预热与 TTFB 中位数采样…`)

  // 1. 首次抓取首页（兼做 DNS/TLS 预热）
  const homeFirst = track(await fetchHttp(rootUrl, { ua: DEFAULT_DESKTOP_UA, timeoutMs: 14000, retries: 2, signal }))
  if (!homeFirst.ok && !homeFirst.text) {
    throw new Error(`无法访问 ${rootUrl}：${homeFirst.error ?? `HTTP ${homeFirst.status}`}`)
  }

  const canonicalOrigin = new URL(homeFirst.finalUrl || rootUrl).origin
  const canonicalHomeUrl = `${canonicalOrigin}/`
  const home = analyzeHtml(homeFirst.text, homeFirst.finalUrl || canonicalHomeUrl)
  const homeRawSize = homeFirst.rawSize || home.textStats.htmlSizeBytes

  const xRobotsRaw = String(homeFirst.headers?.['x-robots-tag'] ?? '')
  const xRobotsDirectives = xRobotsRaw
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter((d) => ['noindex', 'nosnippet', 'noai', 'noimageai', 'max-snippet:0'].includes(d))

  // 2. 基于 Keep-Alive 长连接预热后采 7 次真实 HTTP TTFB 取 P50 中位数（剥离冷 TLS 握手抖动与单包毛刺）
  const ttfbMeasured = await measureStableTtfb(canonicalHomeUrl, { samples: 7, ua: DEFAULT_DESKTOP_UA, signal })
  const ttfb = ttfbMeasured.samples.length
    ? ttfbMeasured
    : {
        samples: [homeFirst.ttfbMs],
        p50Ms: homeFirst.ttfbMs,
        minMs: homeFirst.ttfbMs,
        maxMs: homeFirst.ttfbMs,
        avgMs: homeFirst.ttfbMs,
        jitterMs: 0,
        coldMs: homeFirst.ttfbMs,
      }

  // 3. http / www 变体检测（三级及以上子域名跳过无效 www.sub.domain 探测，不计入 failedProbeCount）
  const isApexHost = bareHost.split('.').length === 2 || /\.(?:com|net|org|gov|edu)\.cn$/i.test(bareHost)
  const variantTargets = [
    { label: 'http', url: `http://${bareHost}/` },
    ...(isApexHost ? [{ label: 'www', url: `https://www.${bareHost}/` }] : []),
    { label: 'https', url: `https://${bareHost}/` },
  ]
  const variants = await mapPool(
    variantTargets,
    3,
    async (v) => {
      const r1 = await fetchHttp(v.url, { followRedirects: false, method: 'GET', rangeBytes: 1024, timeoutMs: 10000, retries: 1, signal })
      const r2 = await fetchHttp(v.url, { followRedirects: false, method: 'GET', rangeBytes: 1024, timeoutMs: 10000, retries: 1, signal })
      const stableTtfb = r1.status && r2.status ? median([r1.ttfbMs, r2.ttfbMs]) : (r1.ttfbMs || r2.ttfbMs)
      const best = r2.status ? r2 : r1
      return {
        label: v.label,
        url: v.url,
        status: best.status,
        ttfbMs: stableTtfb,
        location: best.headers?.location || null,
        server: best.headers?.server || '',
        error: best.error || null,
      }
    },
    signal,
  )

  progress('crawlers', 20, '正在用 11 大国内外搜索与 AI 爬虫 UA 矩阵温和实测抓取…')

  // 4. 爬虫矩阵（温和并发 3 + 50ms 间隔 + 重试，彻底避免把 Nginx 打断连）
  const crawlers = await mapPool(
    CRAWLER_MATRIX,
    3,
    async (bot) => {
      const r = track(await fetchHttp(canonicalHomeUrl, { ua: bot.ua, timeoutMs: 13000, acceptEncoding: false, retries: 2, signal }))
      const title = quickExtractTitle(r.text)
      const waf = detectWafChallenge(r.status, r.text, title)
      return {
        id: bot.id,
        name: bot.name,
        ecosystem: bot.ecosystem,
        mobile: bot.mobile,
        status: r.status,
        ttfbMs: r.ttfbMs,
        sizeBytes: r.rawSize || r.decodedSize || 0,
        title,
        blocked: waf.blocked || r.status !== 200,
        wafReasons: waf.reasons,
        error: r.error || null,
      }
    },
    signal,
    40,
  )

  progress('files', 34, '正在核查 robots.txt、sitemap.xml、llms.txt/llms-full.txt 与 Soft-404…')

  // 5. 串行/低并发探测根目录规范文件 + 固定确定性 404 探针（避免瞬间并发丢包）
  const robotsRes = track(await fetchHttp(`${canonicalOrigin}/robots.txt`, { timeoutMs: 10000, retries: 2, signal }))
  const llmsRes = track(await fetchHttp(`${canonicalOrigin}/llms.txt`, { timeoutMs: 10000, retries: 2, signal }))
  const llmsFullRes = track(await fetchHttp(`${canonicalOrigin}/llms-full.txt`, { timeoutMs: 10000, rangeBytes: 2048, retries: 2, signal }))
  const soft404Res = track(await fetchHttp(`${canonicalOrigin}/${DETERMINISTIC_404_SLUG}/`, { timeoutMs: 10000, retries: 2, signal }))

  const robotsIsText = robotsRes.ok && !/^\s*<!doctype\s+html|<html\b/i.test(robotsRes.text)
  const robots = {
    exists: robotsIsText,
    url: `${canonicalOrigin}/robots.txt`,
    status: robotsRes.status,
    raw: robotsIsText ? robotsRes.text : '',
    parsed: robotsIsText
      ? parseRobotsTxt(robotsRes.text)
      : { sitemaps: [], blockedBots: [], blockedSearchBots: [], blockedTrainingBots: [], wildcardBlocked: false, groupCount: 0 },
  }

  const llmsIsText = llmsRes.ok && !/^\s*<!doctype\s+html|<html\b/i.test(llmsRes.text)
  const llmsFullIsText = (llmsFullRes.status === 200 || llmsFullRes.status === 206) && !/^\s*<!doctype\s+html|<html\b/i.test(llmsFullRes.text)
  const llmsLinks = llmsIsText
    ? [...new Set([...llmsRes.text.matchAll(/https?:\/\/[^\s)>\]]+/gi)].map((m) => m[0].replace(/[.,;]+$/, '')))].sort()
    : []
  const sampleLlms = llmsIsText ? llmsLinks.filter((u) => u.startsWith(canonicalOrigin) && u !== canonicalHomeUrl).slice(0, 6) : []
  const llmsRedirectChecks = await mapPool(
    sampleLlms,
    3,
    async (u) => {
      const r = track(await fetchHttp(u, { followRedirects: false, method: 'HEAD', timeoutMs: 8000, retries: 1, signal }))
      if (
        [301, 302, 308].includes(r.status) &&
        r.headers?.location &&
        r.headers.location.replace(/^https?:\/\/[^/]+/, '') === `${new URL(u).pathname}/`
      ) {
        return u
      }
      return null
    },
    signal,
  )
  const llmsTrailingMismatches = llmsRedirectChecks.filter(Boolean).sort()

  const llms = {
    exists: llmsIsText,
    hasLlmsFull: llmsFullIsText,
    url: `${canonicalOrigin}/llms.txt`,
    status: llmsRes.status,
    sizeBytes: llmsIsText ? Buffer.byteLength(llmsRes.text, 'utf8') : 0,
    preview: llmsIsText ? llmsRes.text.slice(0, 1400) : '',
    linksCount: llmsLinks.length,
    trailingSlashMismatches: llmsTrailingMismatches,
    spec: validateLlmsTxtSpec(llmsIsText ? llmsRes.text : '', llmsFullIsText),
  }

  const soft404Title = quickExtractTitle(soft404Res.text)
  const soft404Size = soft404Res.rawSize || soft404Res.decodedSize || 0
  const soft404 = {
    url: `${canonicalOrigin}/${DETERMINISTIC_404_SLUG}/`,
    status: soft404Res.status,
    sizeBytes: soft404Size,
    title: soft404Title,
    isSoft404:
      soft404Res.status === 200 &&
      (sizeSimilar(soft404Size, homeRawSize) || (home.title && soft404Title === home.title)),
  }

  const sitemap = await fetchSitemapUrls(canonicalOrigin, robots.parsed.sitemaps, signal)

  // 6. Sitemap 全量 Range 轻扫（保序 + 重试 + 容忍动态 token 大小波动）
  let sitemapScan = null
  if (sitemap.exists && sitemap.urls.length > 0) {
    const limit = mode === 'quick' ? Math.min(40, maxSitemapUrls) : maxSitemapUrls
    const scanList = sitemap.urls.slice(0, limit)
    progress('sitemap', 50, `正在并发轻扫 Sitemap（${scanList.length}/${sitemap.urls.length} 页）核验预渲染覆盖率…`)

    const scanResults = await mapPool(
      scanList,
      Math.min(6, concurrency),
      async (u) => {
        const r = track(await fetchHttp(u, { rangeBytes: 2048, timeoutMs: 10000, retries: 2, signal }))
        const title = quickExtractTitle(r.text)
        const canonical = quickExtractCanonical(r.text)
        const size = r.rawSize || r.decodedSize || 0
        const isSelfHome = u.replace(/\/+$/, '') === canonicalHomeUrl.replace(/\/+$/, '')
        const sameSizeAsHome = sizeSimilar(size, homeRawSize)
        const sameTitleAsHome = Boolean(home.title && title && title === home.title)
        const canonicalPointsHome = Boolean(canonical && canonical.replace(/\/+$/, '') === canonicalHomeUrl.replace(/\/+$/, ''))
        const fellBackToHome =
          !isSelfHome &&
          r.status >= 200 &&
          r.status < 300 &&
          ((sameSizeAsHome && sameTitleAsHome) || (sameTitleAsHome && canonicalPointsHome))
        return { url: u, status: r.status, size, title, fellBackToHome, error: r.error || null }
      },
      signal,
    )

    const fallbackEntries = scanResults.filter((x) => x?.fellBackToHome)
    const errorEntries = scanResults.filter((x) => !x || !x.status || x.status >= 400)
    const fallbackGroups = {}
    for (const f of fallbackEntries) {
      const p = new URL(f.url).pathname.replace(/^\/+/, '')
      const parts = p.split('/')
      const key = parts.length >= 2 && parts[1] === 'detail' ? `${parts[0]}/detail` : parts[0] || 'root'
      fallbackGroups[key] = (fallbackGroups[key] || 0) + 1
    }

    sitemapScan = {
      scannedCount: scanList.length,
      totalInSitemap: sitemap.urls.length,
      okCount: scanList.length - fallbackEntries.length - errorEntries.length,
      fallbackCount: fallbackEntries.length,
      errorCount: errorEntries.length,
      fallbackGroups,
      fallbackUrls: fallbackEntries.map((x) => x.url),
      errorUrls: errorEntries.map((x) => ({ url: x?.url, status: x?.status, error: x?.error })).slice(0, 15),
    }
  }

  progress('inner', 70, '正在保序抽检代表内页、模拟 RAG 切块与评测移动端一致性…')

  // 7. 严格保序抓取代表内页（直接使用 mapPool 返回的保序数组，禁止异步 .push()！）
  const innerUrls = pickRepresentativeInnerPages(canonicalOrigin, canonicalHomeUrl, sitemap.urls, home.links.internalUrls)
  const fetchedInner = await mapPool(
    innerUrls,
    3,
    async (u) => {
      const r = track(await fetchHttp(u, { ua: DEFAULT_DESKTOP_UA, timeoutMs: 13000, retries: 2, signal }))
      if (!r.ok || !r.text) return null
      const finalU = r.finalUrl || u
      const parsed = analyzeHtml(r.text, finalU)
      parsed.ttfbMs = r.ttfbMs
      parsed.status = r.status
      return { url: parsed.url, html: r.text, parsed }
    },
    signal,
    30,
  )

  const validInner = fetchedInner.filter(Boolean)
  const innerPages = validInner.map((x) => x.parsed)
  const rawHtmlByUrl = new Map([[canonicalHomeUrl, homeFirst.text]])
  const pagesWithHtml = [{ url: canonicalHomeUrl, html: homeFirst.text, parsed: home }]
  for (const item of validInner) {
    rawHtmlByUrl.set(item.url, item.html)
    pagesWithHtml.push(item)
  }

  // 8. 移动端 UA 吞内页检测（温和并发 + 重试 + 保序）
  const bytespiderMobUa = CRAWLER_MATRIX.find((c) => c.id === 'bytespider-mobile').ua
  const mobileHomeRes = track(await fetchHttp(canonicalHomeUrl, { ua: bytespiderMobUa, timeoutMs: 12000, acceptEncoding: false, retries: 2, signal }))
  const mobileHomeSize = mobileHomeRes.rawSize || mobileHomeRes.decodedSize || 0
  const mobileHomeTitle = quickExtractTitle(mobileHomeRes.text)
  const mobileHomeDiffersFromPc = !sizeSimilar(mobileHomeSize, homeRawSize)

  const mobileInnerChecks = await mapPool(
    innerUrls.slice(0, 5),
    3,
    async (u) => {
      const r = track(await fetchHttp(u, { ua: bytespiderMobUa, timeoutMs: 12000, acceptEncoding: false, retries: 2, signal }))
      const size = r.rawSize || r.decodedSize || 0
      const title = quickExtractTitle(r.text)
      const pcMatch = innerPages.find((p) => p.url === u)
      const pcHasOwnTitle = Boolean(pcMatch?.title && home.title && pcMatch.title !== home.title)
      const swallowed =
        r.status === 200 &&
        mobileHomeSize > 0 &&
        sizeSimilar(size, mobileHomeSize) &&
        title === mobileHomeTitle &&
        (pcHasOwnTitle || mobileHomeDiffersFromPc)
      return { url: u, status: r.status, mobileSize: size, mobileTitle: title, pcTitle: pcMatch?.title || '', swallowed }
    },
    signal,
    30,
  )

  const mobileTrap = {
    mobileHomeSize,
    mobileHomeTitle,
    pcHomeSize: homeRawSize,
    mobileDiffersFromPc: mobileHomeDiffersFromPc,
    testedCount: mobileInnerChecks.length,
    swallowedPages: mobileInnerChecks.filter((c) => c.swallowed),
    checks: mobileInnerChecks,
  }

  progress('analyze', 88, '正在执行严格五维评分、红线熔断校验与六大 AI 平台建模…')

  // 9. 全量分析所有确定性抓取页（不再随意 .slice(0, 5) 截断！）
  const ragPerPage = pagesWithHtml.map((p) => simulateRagChunking(p.html, p.url))
  const allSampleChunks = ragPerPage.flatMap((r) => r.sampleChunks.map((c) => ({ ...c, pageUrl: r.url })))
  const totalRagChunks = ragPerPage.reduce((a, r) => a + r.totalChunks, 0)
  const idealRagChunks = ragPerPage.reduce((a, r) => a + r.idealChunks, 0)
  const oversizedRagChunks = ragPerPage.reduce((a, r) => a + r.oversizedChunks, 0)
  const questionHeadingsCount = ragPerPage.reduce((a, r) => a + r.questionHeadingsCount, 0)
  const ragSummary = {
    analyzedPages: ragPerPage.length,
    totalChunks: totalRagChunks,
    idealChunks: idealRagChunks,
    oversizedChunks: oversizedRagChunks,
    idealRatio: totalRagChunks ? Number((idealRagChunks / totalRagChunks).toFixed(3)) : 0,
    avgChunkChars: totalRagChunks
      ? Math.round(ragPerPage.reduce((a, r) => a + r.avgChunkChars * r.totalChunks, 0) / totalRagChunks)
      : 0,
    questionHeadingsCount,
    sampleChunks: allSampleChunks.slice(0, 16),
  }

  const entityConflicts = detectEntityConflicts(home, innerPages)
  const citability = analyzeGeoCitability(pagesWithHtml)
  const eeat = analyzeEeatAndEntity([home, ...innerPages], rawHtmlByUrl, entityConflicts)

  const evalResult = buildStrictEvaluation({
    targetUrl: canonicalHomeUrl,
    home,
    xRobotsDirectives,
    ttfb,
    variants,
    robots,
    crawlers,
    sitemap,
    sitemapScan,
    llms,
    soft404,
    mobileTrap,
    innerPages,
    entityConflicts,
    ragSummary,
    citability,
    eeat,
  })

  progress('done', 100, '全站 GEO 严格五维体检完成')

  return {
    id: `geo-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    schemaVersion: 2.1,
    type: 'site',
    mode,
    auditedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    inputUrl: rawUrl,
    canonicalOrigin,
    targetUrl: canonicalHomeUrl,
    domain: bareHost,
    server: homeFirst.headers?.server || '',
    xRobotsRaw,
    xRobotsDirectives,
    score: evalResult.score,
    grade: evalResult.grade,
    scoreBreakdown: evalResult.scoreBreakdown,
    stability: {
      deterministicOrder: true,
      ttfbMetric: 'P50-median',
      totalRetries,
      failedProbeCount,
      innerPagesRequested: innerUrls.length,
      innerPagesFetched: innerPages.length,
      confidence: failedProbeCount === 0 && innerPages.length === innerUrls.length ? 'high' : 'medium',
    },
    pillars: evalResult.pillars,
    platformReadiness: evalResult.platformReadiness,
    checklist: evalResult.checklist,
    findings: evalResult.findings,
    ragSummary,
    citability,
    eeat,
    summaryCounts: {
      P0: evalResult.findings.filter((f) => f.severity === 'P0').length,
      P1: evalResult.findings.filter((f) => f.severity === 'P1').length,
      P2: evalResult.findings.filter((f) => f.severity === 'P2').length,
      pass: evalResult.checklist.filter((c) => c.status === 'pass').length,
      warn: evalResult.checklist.filter((c) => c.status === 'warn').length,
      fail: evalResult.checklist.filter((c) => c.status === 'fail').length,
    },
    ttfb,
    variants,
    robots: {
      exists: robots.exists,
      url: robots.url,
      status: robots.status,
      blockedBots: robots.parsed.blockedBots,
      blockedSearchBots: robots.parsed.blockedSearchBots,
      blockedTrainingBots: robots.parsed.blockedTrainingBots,
      wildcardBlocked: robots.parsed.wildcardBlocked,
      sitemaps: robots.parsed.sitemaps,
      raw: robots.raw.slice(0, 1000),
    },
    crawlers,
    sitemap: {
      exists: sitemap.exists,
      url: sitemap.url,
      totalUrls: sitemap.totalUrls ?? 0,
      lastmodCount: sitemap.lastmodCount ?? 0,
      lastmodRatio: sitemap.lastmodRatio ?? 0,
      groups: sitemap.groups ?? {},
      dirtyUrls: (sitemap.dirtyUrls ?? []).slice(0, 20),
    },
    sitemapScan,
    llms,
    soft404,
    mobileTrap,
    entityConflicts,
    homepage: {
      ...home,
      links: { ...home.links, internalUrls: home.links.internalUrls.slice(0, 30) },
    },
    innerPages: innerPages.map((p) => ({
      url: p.url,
      status: p.status,
      ttfbMs: p.ttfbMs,
      title: p.title,
      canonical: p.canonical,
      htmlSizeBytes: p.textStats.htmlSizeBytes,
      visibleTextChars: p.textStats.visibleTextChars,
      mainTextChars: p.textStats.mainTextChars,
      semanticCounts: p.semanticCounts,
      tableStats: p.tableStats,
      headingCounts: p.headingCounts,
      h1List: p.h1List,
      headingJumps: p.headingJumps,
      headingsBeforeFirstH1Count: p.headingsBeforeFirstH1Count,
      images: { total: p.images.total, missingAlt: p.images.missingAlt, emptyAlt: p.images.emptyAlt },
      internalHrefsCount: p.links.internalUniqueCount,
      schemas: { count: p.schemas.count, validCount: p.schemas.validCount, types: p.schemas.types, issues: p.schemas.issues },
      entityMetrics: p.entityMetrics,
    })),
  }
}

export async function compareSites(urls, options = {}) {
  const list = urls.slice(0, 5)
  const results = []
  for (const u of list) {
    try {
      const r = await auditSite(u, { mode: 'quick', maxSitemapUrls: 40, concurrency: 5, signal: options.signal })
      results.push({ ok: true, audit: r })
    } catch (err) {
      results.push({ ok: false, url: u, error: err.message })
    }
  }
  return {
    comparedAt: new Date().toISOString(),
    results,
  }
}
