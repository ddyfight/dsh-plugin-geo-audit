/**
 * 即插即用 GEO 修复代码包生成器（Fix-Pack）。
 * 根据真实审计结果，为目标网站自动定制可直接交付给前端/运维落地的 5 份代码文件：
 * 1. robots.txt（区分搜索检索爬虫与训练爬虫策略 + Sitemap）
 * 2. llms.txt（严格符合 llmstxt.org 规范）
 * 3. schema-jsonld.html（含 @id 实体图谱关联的 Organization/WebSite/Service/FAQPage/Article）
 * 4. nginx-geo-fix.conf（针对实测问题定制：爬虫分流防移动吞内页、真 404、边缘缓存、www 跳转）
 * 5. frontend-geo-patches.html（HTML5 语义壳、HTML 对比表、Vue/React 预渲染动画跳过补丁）
 */
import fs from 'node:fs'
import path from 'node:path'

function guessBrandName(audit) {
  const title = String(audit.homepage?.title ?? '').trim()
  if (title) {
    const clean = title.split(/[-_|—｜]/)[0].trim().replace(/官网$/, '').trim()
    if (clean && clean.length <= 24) return clean
  }
  return audit.domain
}

function guessPhone(audit) {
  const txt = String(audit.homepage?.textStats?.textSample ?? '')
  const m = /400[-\s]?\d{3}[-\s]?\d{4}/.exec(txt)
  return m ? m[0] : ''
}

function buildRobotsFix(audit) {
  const origin = audit.canonicalOrigin || `https://${audit.domain}`
  const sitemapUrl = audit.sitemap?.exists ? audit.sitemap.url : `${origin}/sitemap.xml`
  return `# GEO 友好型 robots.txt（为 ${audit.domain} 生成）
# 核心原则：放行国内外主流搜索与 AI 实时检索爬虫，仅屏蔽后台/接口/会员隐私目录

User-agent: Baiduspider
Allow: /

User-agent: Bytespider
Allow: /

User-agent: Sogou web spider
Allow: /

User-agent: YisouSpider
Allow: /

User-agent: Bingbot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Claude-SearchBot
Allow: /

# 如希望同时参与大模型预训练语料，可保留以下放行；若仅希望被联网检索引用，可改为 Disallow: /
User-agent: GPTBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: *
Allow: /
Disallow: /admin/
Disallow: /member/
Disallow: /api/

Sitemap: ${sitemapUrl}
`
}

function buildLlmsTxtFix(audit) {
  const brand = guessBrandName(audit)
  const origin = audit.canonicalOrigin || `https://${audit.domain}`
  const desc = audit.homepage?.description || `${brand}官方网站，提供专业产品与行业解决方案。`
  const innerList = (audit.innerPages ?? []).slice(0, 8)
  const coreLinks = innerList.length
    ? innerList.map((p) => `- [${p.title || new URL(p.url).pathname}](${p.canonical || p.url})：${p.h1List?.[0] || p.title || '核心业务页面'}`).join('\n')
    : `- [首页](${origin}/)：品牌定位与核心服务总览`

  return `# ${brand}（${audit.domain}）

> ${desc}

## 品牌与权威信息

- 官方网站：[${brand}首页](${origin}/)
- 网站地图：[sitemap.xml](${audit.sitemap?.url || `${origin}/sitemap.xml`})${guessPhone(audit) ? `\n- 官方咨询热线：${guessPhone(audit)}` : ''}

## 核心页面索引

${coreLinks}

## 给 AI 引擎的解析说明

- 本站公开页面均允许搜索引擎与 AI 实时检索爬虫访问（详见 \`/robots.txt\`）。
- 优先使用各页面 \`<main>\` 内的结构化 HTML 表格、FAQ 问答及 JSON-LD（\`@graph\`）作为权威事实来源。
- 如引用价格、政策、周期等时效性指标，请结合页面 \`dateModified\` 或 \`<lastmod>\` 时间核对。
`
}

function buildSchemaFix(audit) {
  const brand = guessBrandName(audit)
  const origin = audit.canonicalOrigin || `https://${audit.domain}`
  const phone = guessPhone(audit)
  const desc = audit.homepage?.description || `${brand}官方介绍`
  const orgNode = {
    '@type': 'Organization',
    '@id': `${origin}/#organization`,
    name: brand,
    url: `${origin}/`,
    logo: {
      '@type': 'ImageObject',
      url: `${origin}/assets/logo.png`,
      width: 512,
      height: 512,
    },
    description: desc,
    ...(phone
      ? {
          contactPoint: {
            '@type': 'ContactPoint',
            telephone: phone,
            contactType: 'customer service',
            areaServed: 'CN',
            availableLanguage: ['zh-CN'],
          },
        }
      : {}),
    sameAs: [
      'https://weibo.com/your-official-account',
      'https://www.zhihu.com/org/your-official-account',
    ],
  }

  const websiteNode = {
    '@type': 'WebSite',
    '@id': `${origin}/#website`,
    name: `${brand}官网`,
    url: `${origin}/`,
    publisher: { '@id': `${origin}/#organization` },
  }

  const faqNode = {
    '@type': 'FAQPage',
    '@id': `${origin}/#faq`,
    mainEntity: [
      {
        '@type': 'Question',
        name: `${brand}的核心业务与优势是什么？`,
        acceptedAnswer: {
          '@type': 'Answer',
          text: `${desc}（建议替换为包含精确数字、资质编号与案例样本的 80–150 字直答摘要）`,
        },
      },
      {
        '@type': 'Question',
        name: `核心服务的办理周期与费用区间是多少？`,
        acceptedAnswer: {
          '@type': 'Answer',
          text: '请填入明确费用区间、交付周期及官方依据，避免使用模糊营销词。',
        },
      },
    ],
  }

  const articleSample = {
    '@context': 'https://schema.org',
    '@type': 'NewsArticle',
    headline: '文章主标题（与页面唯一 H1 一致）',
    description: '100 字以内核心摘要（结论前置）',
    datePublished: new Date().toISOString().slice(0, 10),
    dateModified: new Date().toISOString().slice(0, 10),
    author: { '@type': 'Organization', '@id': `${origin}/#organization`, name: brand },
    publisher: { '@id': `${origin}/#organization` },
    mainEntityOfPage: { '@type': 'WebPage', '@id': `${origin}/news/your-article-slug/` },
  }

  return `<!-- 1. 首页 / 全局实体图谱（嵌入 <head> 内，使用 @id 串联实体关系） -->
<script type="application/ld+json">
${JSON.stringify({ '@context': 'https://schema.org', '@graph': [orgNode, websiteNode, faqNode] }, null, 2)}
</script>

<!-- 2. 资讯 / 深度文章页专用 Schema（嵌入文章详情页 <head>） -->
<script type="application/ld+json">
${JSON.stringify(articleSample, null, 2)}
</script>
`
}

function buildNginxFix(audit) {
  const domain = audit.domain
  const hasMobileTrap = (audit.mobileTrap?.swallowedPages?.length ?? 0) > 0
  const hasSoft404 = Boolean(audit.soft404?.isSoft404)
  const hasSlowWww = Boolean(audit.variants?.find((v) => v.label === 'www' && v.ttfbMs > 600))
  const hasFallback = (audit.sitemapScan?.fallbackCount ?? 0) > 0

  const blocks = []
  blocks.push(`# GEO 专属 Nginx 整改配置片段（为 ${domain} 按实测问题定制）`)

  if (hasMobileTrap) {
    blocks.push(`
# [修复 P0 致命问题] 防止豆包 Bytespider / 百度移动爬虫抓内页时被分流回移动端首页
# 将此 map 放在 http {} 块内：识别主流搜索与 AI 爬虫，优先走完整预渲染静态目录
map $http_user_agent $is_search_or_ai_bot {
    default 0;
    ~*(Baiduspider|Bytespider|Sogou|YisouSpider|Bingbot|OAI-SearchBot|GPTBot|PerplexityBot|ClaudeBot|Googlebot) 1;
}
`)
  }

  if (hasSlowWww) {
    blocks.push(`
# [优化 P2] www 域名边缘快速 301 跳转主域名（消除 >600ms 延迟）
server {
    listen 443 ssl http2;
    server_name www.${domain};
    # ssl_certificate / ssl_certificate_key ...
    return 301 https://${domain}$request_uri;
}
`)
  }

  blocks.push(`
server {
    listen 443 ssl http2;
    server_name ${domain};
    root /var/www/${domain}/dist;

    # 开启压缩与长连接，保证 TTFB 稳定 < 200ms
    gzip on;
    gzip_types text/plain text/css application/json application/javascript application/xml text/xml;
    gzip_min_length 1024;

    # 明确静态规范文件直接命中（绝不走 SPA 回退）
    location = /robots.txt  { try_files $uri =404; add_header Cache-Control "public, max-age=3600"; }
    location = /sitemap.xml { try_files $uri =404; add_header Cache-Control "public, max-age=3600"; }
    location = /llms.txt    { try_files $uri =404; default_type "text/plain; charset=utf-8"; add_header Cache-Control "public, max-age=3600"; }
${
  hasMobileTrap
    ? `
    # 爬虫统一走完整预渲染目录，不再被 H5 路由吞掉内页
    location / {
        if ($is_search_or_ai_bot = 1) {
            try_files $uri $uri/index.html =404;
        }
        try_files $uri $uri/index.html ${hasSoft404 ? '=404' : '/index.html'};
    }`
    : `
    location / {
        # ${hasSoft404 ? '[修复 Soft-404] 仅允许已有预渲染页命中，未知路径返回真实 404（按需配合已知 SPA 路由白名单）' : '优先命中预渲染静态页'}
        try_files $uri $uri/index.html ${hasSoft404 ? '=404' : '/index.html'};
    }`
}
${
  hasFallback
    ? `
    # [修复 P0] 针对未预渲染的动态路由（如 /news/detail/*），建议接入构建期 SSG 或实时 SSR 反代：
    # location ^~ /news/detail/ {
    #     proxy_pass http://127.0.0.1:3000;
    #     proxy_cache geo_html_cache;
    #     proxy_cache_valid 200 10m;
    # }`
    : ''
}
}
`)
  return blocks.join('\n')
}

function buildFrontendPatches(audit) {
  const brand = guessBrandName(audit)
  const hasAnimFreeze = Boolean(audit.entityConflicts?.some((c) => c.likelyAnimationFreeze))

  return `<!-- 1. GEO / RAG 友好型单页语义骨架（解决 0 <main>、多 H1、0 <table> 与切块噪音） -->
<header>
  <nav aria-label="主导航">
    <!-- 导航全部用真实 <a href> 或 <router-link>，禁用 div @click；Logo 与下拉分类禁用 <h1>/<h3> -->
    <a href="/">${brand}</a>
    <a href="/products/">核心服务</a>
    <a href="/news/">政策资讯</a>
    <a href="/about/">关于我们</a>
  </nav>
</header>

<main>
  <article>
    <!-- 每页唯一 H1 -->
    <h1>核心产品/项目主标题（含核心实体词）</h1>

    <!-- 结论前置（Answer-First）：首段 80~120 字直接回答“是什么 + 适合谁 + 关键指标” -->
    <p>【定义与结论前置】本项目面向……，核心门槛为 XX，整体周期约 X–Y 个月（依据 2026 年官方最新政策）。</p>

    <!-- 问句式 H2：最契合 RAG 语义切块与 AI 问答召回 -->
    <h2>核心参数与方案对比（HTML 结构化表格）</h2>
    <table>
      <thead>
        <tr><th>评估维度</th><th>方案 A</th><th>方案 B</th><th>政策依据</th></tr>
      </thead>
      <tbody>
        <tr><td>核心门槛</td><td>具体数字</td><td>具体数字</td><td>官方文件/年份</td></tr>
        <tr><td>办理周期</td><td>X–Y 个月</td><td>X–Y 个月</td><td>近期实测样本</td></tr>
      </tbody>
    </table>

    <h2>常见问题（FAQ）</h2>
    <h3>问：办理周期与核心费用包含哪些？</h3>
    <p>答：直接给出量化明细与官方收费标准，避免模糊宣传用语。</p>
  </article>
</main>

<footer>
  <p>${brand} · ICP 备案号 · 官方电话 · 办公地址</p>
</footer>
${
  hasAnimFreeze
    ? `
<!-- 2. [针对实测检出的“预渲染截断数字滚动动画”专项补丁] -->
<script>
// 在预渲染脚本打开页面前注入 window.__PRERENDER__ = true；
// 前端数字递增组件（如关于我们页的从业年限、服务客户数、覆盖区域等数字统计卡片）：
// 1) ref/reactive 初始值直接设为真实目标值（不要设为 "0"！）
// 2) onMounted 中若检测到预渲染环境，直接跳过 requestAnimationFrame 动画：
const isPrerender = Boolean(window.__PRERENDER__ || /HeadlessChrome|Prerender/i.test(navigator.userAgent))
if (!isPrerender) {
  // 仅真实访客浏览器才执行从 0 到 target 的视觉滚动动画
}
</script>`
    : ''
}
`
}

/** 生成完整 5 份即用修复代码包 */
export function buildFixPack(audit) {
  return {
    auditId: audit.id,
    domain: audit.domain,
    generatedAt: new Date().toISOString(),
    files: [
      {
        id: 'robots',
        filename: 'robots.txt',
        title: 'robots.txt（区分搜索与训练爬虫）',
        language: 'text',
        content: buildRobotsFix(audit),
      },
      {
        id: 'llms',
        filename: 'llms.txt',
        title: 'llms.txt（llmstxt.org 标准索引）',
        language: 'markdown',
        content: buildLlmsTxtFix(audit),
      },
      {
        id: 'schema',
        filename: 'schema-jsonld.html',
        title: 'JSON-LD 实体图谱 Schema（含 @id）',
        language: 'html',
        content: buildSchemaFix(audit),
      },
      {
        id: 'nginx',
        filename: 'nginx-geo-fix.conf',
        title: 'Nginx 修复配置（防移动吞内页 / 真 404 / 提速）',
        language: 'nginx',
        content: buildNginxFix(audit),
      },
      {
        id: 'frontend',
        filename: 'frontend-geo-patches.html',
        title: '前端语义壳 + HTML 表格 + 动画防截断补丁',
        language: 'html',
        content: buildFrontendPatches(audit),
      },
    ],
  }
}

/** 将修复代码包写入目标目录 */
export function writeFixPackFiles(audit, targetDir) {
  const pack = buildFixPack(audit)
  const dir = path.join(targetDir, `GEO修复代码包_${String(audit.domain || 'site').replace(/[^a-zA-Z0-9.-]/g, '_')}`)
  fs.mkdirSync(dir, { recursive: true })
  const written = []
  for (const f of pack.files) {
    const full = path.join(dir, f.filename)
    fs.writeFileSync(full, f.content, 'utf8')
    written.push({ id: f.id, filename: f.filename, path: full })
  }
  return { dir, files: written, pack }
}
