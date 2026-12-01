import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'

import { apply } from '../index.js'
import { parseRobotsTxt } from '../lib/auditor.js'
import { buildFixPack, writeFixPackFiles } from '../lib/fix-pack.js'
import {
  analyzeEeatAndEntity,
  analyzeGeoCitability,
  computePlatformReadiness,
  scoreTtfbSmooth,
  simulateRagChunking,
  validateLlmsTxtSpec,
} from '../lib/geo-analyzer.js'
import { median } from '../lib/http-fetch.js'
import { analyzeHtml, detectWafChallenge, extractEntityMetrics } from '../lib/html-parser.js'
import { askGeoFollowup, generateGeoDiagnosis, listDshModels, simulateAiRetrieval } from '../lib/llm-bridge.js'
import { buildHtmlReport, buildMarkdownReport, buildRadarSvg, exportReportFiles } from '../lib/report.js'

describe('Round 1: 权威五维 GEO 引擎与解析器', () => {
  const sampleHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <title>企业级云数据仓库方案 | 星云数科</title>
  <meta name="description" content="企业级实时分析与云数据仓库解决方案">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="https://example.com/products/cloud-dw/">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "Organization", "@id": "https://example.com/#org", "name": "星云数科", "logo": "https://example.com/favicon.ico", "sameAs": ["https://weibo.com/example-org", "https://zhihu.com/org/example-org"], "contactPoint": { "@type": "ContactPoint", "telephone": "400-000-0000" } },
      { "@type": "BreadcrumbList", "itemListElement": [
        { "@type": "ListItem", "position": 1, "name": "首页", "item": "https://example.com/" },
        { "@type": "ListItem", "position": 2, "name": "产品", "item": "https://example.com/products/cloud-dw/" },
        { "@type": "ListItem", "position": 3, "name": "云数仓", "item": "https://example.com/products/cloud-dw/" }
      ]}
    ]
  }
  </script>
</head>
<body>
  <header><nav><h3>导航1</h3><a href="/about/">关于</a><a href="javascript:void(0)">假链接</a></nav></header>
  <main>
    <article>
      <h1>企业级云数据仓库架构与选型指南</h1>
      <p>云数据仓库是面向中大型企业的多云分析引擎，根据工信部2026年行业白皮书测试规范，单集群查询延迟可稳定在120ms以内，存储成本降低45%，整体部署周期约2-4周。</p>
      <h2>企业级云数据仓库的定价与 SLA 是多少？</h2>
      <p>根据2026年官方公开计费标准，标准版起步价为4800元/月，承诺99.95%可用性 SLA。团队拥有10年+ 行业经验，服务企业客户 2500+，核心研发团队规模超120人，覆盖20个以上行业场景。</p>
      <table><thead><tr><th>版本</th><th>月费</th><th>SLA</th></tr></thead><tbody><tr><td>标准版</td><td>4800元</td><td>99.95%</td></tr></tbody></table>
      <h2>常见问题 FAQ</h2>
      <p>Q1：私有化交付周期多久？答：标准交付为14至28天。参考标准：<a href="https://www.w3.org/">W3C 规范</a>。我们是最专业的行业第一品牌。</p>
      <img src="/a.png" alt="架构示意图"><img src="/b.png">
    </article>
  </main>
  <footer>沪ICP备20260000号 · 总部位于上海 · 客服电话 400-000-0000</footer>
</body>
</html>`

  test('HTML 解析、RAG 切块模拟、Princeton 可引用度与 E-E-A-T 图谱精准计分', () => {
    const parsed = analyzeHtml(sampleHtml, 'https://example.com/products/cloud-dw/')
    assert.equal(parsed.semanticCounts.main, 1)
    assert.equal(parsed.tableStats.table, 1)
    assert.equal(parsed.schemas.issues.length, 2)

    const rag = simulateRagChunking(sampleHtml, 'https://example.com/products/cloud-dw/')
    assert.ok(rag.usedMainContainer)
    assert.ok(rag.totalChunks >= 3)
    assert.ok(rag.questionHeadingsCount >= 1)

    const cite = analyzeGeoCitability([{ url: parsed.url, html: sampleHtml, parsed }], 2026)
    assert.ok(cite.score >= 45)
    assert.ok(cite.metrics.statsCount >= 5)
    assert.ok(cite.metrics.citationsCount >= 2)
    assert.ok(cite.metrics.fluffCount >= 2) // 捕获「最专业」「行业第一」
    assert.equal(cite.metrics.answerFirstPages, 1)
    assert.equal(cite.metrics.faqSignalPages, 1)

    const eeat = analyzeEeatAndEntity([parsed], new Map([[parsed.url, sampleHtml]]), [])
    assert.ok(eeat.score >= 60 && eeat.score < 75, `含 2 处 Schema 瑕疵且缺作者/时效时严格分应在 60-74，实得 ${eeat.score}`)
    assert.equal(eeat.signals.hasAtIdLinking, true)
    assert.equal(eeat.signals.hasIcpRecord, true)
    assert.ok(eeat.signals.authoritativeOutlinks.includes('www.w3.org'))
  })

  test('v2.1 严格标尺硬封顶 + 确定性中位数与分档稳定 TTFB 函数', () => {
    // 1. P50 中位数抗异常毛刺
    assert.equal(median([20, 22, 25, 28, 950]), 25)
    assert.equal(median([100, 120, 140, 800]), 130)

    // 2. 分档稳定 TTFB 评分：单调不增且宽区间抗抖动
    assert.equal(scoreTtfbSmooth(120), 100)
    assert.equal(scoreTtfbSmooth(200), 100)
    assert.equal(scoreTtfbSmooth(518), scoreTtfbSmooth(637))
    assert.ok(scoreTtfbSmooth(150) > scoreTtfbSmooth(250) && scoreTtfbSmooth(250) > scoreTtfbSmooth(550))

    // 3. E-E-A-T 剥离 HTML 标签后再匹配信任信号（绝不被 script/meta 随机哈希数字误判为电话导致跨次漂移）
    const bareHtml = '<html><head><title>空站</title><script src="https://cdn.example.com/a-01234567890.js"></script><meta name="nonce" content="02198765432"></head><body><p>普通介绍文案，没有任何结构化标记或统计数据。</p></body></html>'
    const bareParsed = analyzeHtml(bareHtml, 'https://bare.example.com/')
    const bareEeat = analyzeEeatAndEntity([bareParsed], new Map([[bareParsed.url, bareHtml]]), [])
    assert.equal(bareEeat.signals.hasPhoneOrContact, false, 'HTML 属性里的数字绝不能误判为电话')
    assert.ok(bareEeat.score <= 25, `0 Schema 应封顶 <=25，实得 ${bareEeat.score}`)
    assert.ok(bareEeat.capsApplied.length >= 1)

    // 4. 0 量化统计数据：可引用度严格封顶 <=32
    const bareCite = analyzeGeoCitability([{ url: bareParsed.url, html: bareHtml, parsed: bareParsed }], 2026)
    assert.ok(bareCite.score <= 32, `无统计数据应封顶 <=32，实得 ${bareCite.score}`)

    // 5. 预渲染截断动画导致跨页矛盾：E-E-A-T 严格封顶 <=42
    const parsedWithSchema = analyzeHtml(sampleHtml, 'https://example.com/products/cloud-dw/')
    const animEeat = analyzeEeatAndEntity(
      [parsedWithSchema],
      new Map([[parsedWithSchema.url, sampleHtml]]),
      [{ url: 'https://example.com/about/', diffs: [{ label: '行业经验', homeValue: '10年', pageValue: '4年' }], likelyAnimationFreeze: true }],
    )
    assert.ok(animEeat.score <= 42, `预渲染截断动画应封顶 <=42，实得 ${animEeat.score}`)
  })

  test('llmstxt.org 规范校验与 robots.txt 区分搜索/训练爬虫', () => {
    const spec = validateLlmsTxtSpec('# 样例官网\n\n> 一句话介绍\n\n## 核心页面\n- [首页](https://example.com/)\n- [产品](https://example.com/products/)\n', true)
    assert.equal(spec.compliant, true)
    assert.equal(spec.score, 100)

    const robots = parseRobotsTxt('User-agent: GPTBot\nDisallow: /\nUser-agent: *\nAllow: /\nSitemap: https://example.com/sitemap.xml')
    assert.deepEqual(robots.blockedSearchBots, [])
    assert.deepEqual(robots.blockedTrainingBots, ['GPTBot'])
  })

  test('WAF 检测、跨页数字提取与六大 AI 平台适配建模', () => {
    assert.equal(detectWafChallenge(403, '<title>安全狗</title>滑动验证', '安全狗').blocked, true)
    const m = extractEntityMetrics('4 年 行业经验 36 + 团队核心人员 15 + 覆盖国家和地区')
    assert.equal(m.find((x) => x.label === '行业经验')?.number, 4)
    assert.equal(m.filter((x) => x.label === '行业经验').length, 1) // 不会把后面的 36 误算成行业经验

    const platforms = computePlatformReadiness({
      crawlers: [
        { id: 'bytespider-mobile', status: 200, blocked: false },
        { id: 'baiduspider-pc', status: 200, blocked: false },
        { id: 'baiduspider-mobile', status: 200, blocked: false },
        { id: 'sogou', status: 200, blocked: false },
        { id: 'bingbot', status: 200, blocked: false },
        { id: 'oai-searchbot', status: 200, blocked: false },
        { id: 'perplexitybot', status: 200, blocked: false },
      ],
      ttfb: { avgMs: 40, p50Ms: 38 },
      mobileTrap: { testedCount: 5, swallowedPages: [{ url: 'https://example.com/a/' }] },
      sitemapScan: { scannedCount: 100, okCount: 40, fallbackCount: 60 },
      sitemap: { lastmodCount: 0, lastmodRatio: 0 },
      soft404: { isSoft404: true },
      llms: { exists: false, spec: { score: 0 } },
      citability: { score: 65, subScores: { answerFirst: 60 } },
      eeat: { score: 55 },
      ragScore: 45,
      home: { textStats: { looksLikeCsrShell: false } },
    })
    assert.equal(platforms.length, 6)
    // 严格模式：移动端吞内页必须把豆包压 <=30、文心压 <=34、元宝压 <=36；低预渲染把 DeepSeek 压 <=42
    assert.ok(platforms.find((p) => p.id === 'doubao').score <= 30)
    assert.ok(platforms.find((p) => p.id === 'wenxin').score <= 34)
    assert.ok(platforms.find((p) => p.id === 'yuanbao').score <= 36)
    assert.ok(platforms.find((p) => p.id === 'deepseek').score <= 42)
  })
})

describe('Round 2: DSH 模型复用、AI 召回模拟与 Fix-Pack 代码包', () => {
  const dummyAudit = {
    id: 'geo-v2test',
    domain: 'acme-cloud.example.com',
    canonicalOrigin: 'https://acme-cloud.example.com',
    targetUrl: 'https://acme-cloud.example.com/',
    server: 'nginx/1.24.0',
    score: 18,
    grade: 'F',
    auditedAt: '2026-12-01T00:00:00Z',
    durationMs: 4200,
    pillars: [
      { key: 'crawl_access', name: '抓取与代理接入', weight: 25, score: 22, standard: 'SSR/爬虫', summary: '测试' },
      { key: 'rag_chunking', name: 'RAG 可切块与提取度', weight: 20, score: 24, standard: 'RAG', summary: '测试' },
      { key: 'citability', name: '内容可引用度 (GEO)', weight: 20, score: 40, standard: 'Princeton', summary: '测试' },
      { key: 'eeat_entity', name: '实体图谱与 E-E-A-T', weight: 20, score: 35, standard: 'E-E-A-T', summary: '测试' },
      { key: 'platform_readiness', name: '多 AI 平台生态适配', weight: 15, score: 36, standard: '六平台', summary: '测试' },
    ],
    platformReadiness: [
      { id: 'doubao', name: '豆包（字节系）', group: '国内 AI', score: 30, level: 'fail', status: '受阻', blocker: '移动吞内页', tip: '修复Nginx' },
    ],
    summaryCounts: { P0: 3, P1: 4, P2: 2, pass: 2, warn: 3, fail: 3 },
    checklist: [{ no: 1, key: 'js_render', name: 'JS 渲染检查', priority: '红线', status: 'warn', summary: '部分未预渲染' }],
    findings: [{ id: 'F1', severity: 'P0', category: '移动端', title: '移动吞内页', detail: '退回首页', fix: '修 Nginx', curlCmd: 'curl -s https://acme-cloud.example.com/' }],
    crawlers: [{ id: 'bytespider-mobile', name: 'Bytespider', ecosystem: '豆包', mobile: true, status: 200, ttfbMs: 38, sizeBytes: 92000, blocked: false }],
    ttfb: { avgMs: 40.3, p50Ms: 38.0, minMs: 20, maxMs: 57, jitterMs: 37 },
    variants: [{ label: 'www', url: 'https://www.acme-cloud.example.com/', status: 301, ttfbMs: 1200 }],
    sitemap: { exists: true, url: 'https://acme-cloud.example.com/sitemap.xml', totalUrls: 120, lastmodCount: 0 },
    sitemapScan: { scannedCount: 120, totalInSitemap: 120, okCount: 40, fallbackCount: 80, errorCount: 0, fallbackGroups: { 'blog/detail': 72 }, fallbackUrls: [] },
    soft404: { isSoft404: true },
    mobileTrap: { testedCount: 5, swallowedPages: [{ url: 'https://acme-cloud.example.com/products/cloud-dw/' }] },
    entityConflicts: [{ url: 'https://acme-cloud.example.com/about/', diffs: [], likelyAnimationFreeze: true }],
    homepage: { title: '星云数科官网', description: '企业级云数据仓库解决方案', textStats: { textSample: '客服 400-000-0000' } },
    innerPages: [{ url: 'https://acme-cloud.example.com/products/cloud-dw/', title: '企业级云数据仓库', h1List: ['企业级云数据仓库'] }],
    ragSummary: { totalChunks: 8, idealChunks: 5, oversizedChunks: 1, idealRatio: 0.625, avgChunkChars: 240, sampleChunks: [{ heading: '云数据仓库方案', charLen: 210, quality: 'ideal', preview: '起步价4800元/月...' }] },
  }

  test('Fix-Pack 自动生成 5 份定制代码（含移动爬虫分流、真 404 与预渲染动画补丁）', () => {
    const pack = buildFixPack(dummyAudit)
    assert.equal(pack.files.length, 5)
    const nginx = pack.files.find((f) => f.id === 'nginx').content
    const fe = pack.files.find((f) => f.id === 'frontend').content
    assert.match(nginx, /\$is_search_or_ai_bot/)
    assert.match(nginx, /www\.acme-cloud\.example\.com/)
    assert.match(fe, /window\.__PRERENDER__/)

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-fp-'))
    try {
      const saved = writeFixPackFiles(dummyAudit, tmp)
      assert.equal(saved.files.length, 5)
      assert.ok(fs.existsSync(saved.files[0].path))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('DSH 模型自动导入、回落调用与 AI 召回模拟结构化 JSON 解析', async () => {
    const calls = []
    const services = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }) },
      llm: {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek 官方' }],
        listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek-Chat' }],
        prepareCall: async ({ provider, model, maxTokens }) => {
          calls.push({ provider, model })
          return {
            config: { provider, model, maxTokens },
            stream: (opts) =>
              (async function* () {
                if (calls.length === 1) {
                  yield { type: 'finish', reason: { kind: 'error', failure: { message: 'temporary err' } } }
                  return
                }
                if (opts.system.includes('estimatedRecallScore')) {
                  yield {
                    type: 'text-delta',
                    text: '```json\n{"overallVerdict":"可读但缺内页","estimatedRecallScore":46,"simulatedQueries":[{"query":"企业云数据仓库多少钱？","intent":"费用决策","answerability":"partial","matchedSnippet":"起步价4800元/月","gap":"缺少不同规模集群报价对比表"}],"hallucinationRisks":[{"risk":"从业年限冲突","cause":"4年 vs 10年","mitigation":"修复预渲染动画"}],"rewrites":[{"section":"首页","before":"最靠谱的云数仓","after":"SLA 99.95%、10年行业经验、服务2500+企业","whyBetter":"去吹嘘词+硬数据"}]}\n```',
                  }
                } else {
                  yield { type: 'text-delta', text: '## 五维深度诊断结论\n重点修复移动分流与 80 页预渲染。' }
                }
              })(),
          }
        },
      },
    }
    const ctx = { ...services, get: (k) => services[k] }

    const catalog = await listDshModels(ctx)
    assert.equal(catalog.providers.length, 1)

    // 优先模型失败自动回落至 DSH 默认模型
    const diag = await generateGeoDiagnosis(ctx, dummyAudit, { preferred: { provider: 'mock-provider', model: 'bad' } })
    assert.equal(calls.length, 2)
    assert.equal(diag.provider, 'deepseek-official')

    // 模拟召回评测
    const sim = await simulateAiRetrieval(ctx, dummyAudit)
    assert.equal(sim.structured.estimatedRecallScore, 46)
    assert.equal(sim.structured.simulatedQueries.length, 1)
    assert.equal(sim.structured.rewrites.length, 1)

    const qa = await askGeoFollowup(ctx, dummyAudit, [], '如何验收？')
    assert.match(qa.text, /五维深度诊断/)
  })
})

describe('Round 3: DSH Host 6 工具注册、路由与 SVG 雷达图报告导出', () => {
  test('apply(ctx) 正确注册 6 个 AI 工具、Skill、/geo 命令、Fix-Pack 路由并导出 v2.1 雷达图 HTML 报告', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-v21-host-'))
    const registered = { routes: [], tools: [], skills: [], commands: [] }
    const effects = []

    const services = {
      webServer: { register: (r) => { registered.routes.push(r); return () => {} } },
      connection: { requestRejection: () => undefined },
      tools: { register: (t) => { registered.tools.push(t); return () => {} } },
      skills: { register: (s) => { registered.skills.push(s); return () => {} } },
      commands: { register: (c) => { registered.commands.push(c); return () => {} } },
      agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-chat' }) },
      llm: {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek 官方' }],
        listModels: async () => [{ id: 'deepseek-chat', name: 'DeepSeek-Chat' }],
      },
    }
    const fakeCtx = {
      ...services,
      get: (k) => services[k],
      inject: (_deps, fn) => fn(fakeCtx),
      effect: (fn) => { const c = fn(); if (typeof c === 'function') effects.push(c) },
    }

    apply(fakeCtx, { dataDir: tmpDir })
    await new Promise((r) => setTimeout(r, 80))

    assert.equal(registered.routes.length, 1)
    assert.equal(registered.tools.length, 6)
    assert.deepEqual(
      registered.tools.map((t) => t.name).sort(),
      ['geo_audit_compare', 'geo_audit_export', 'geo_audit_fixpack', 'geo_audit_page', 'geo_audit_simulate', 'geo_audit_site'],
    )
    assert.equal(registered.skills.length, 1)
    assert.equal(registered.commands.length, 1)

    const srv = http.createServer((req, res) => registered.routes[0].handler(req, res))
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port
    try {
      const ping = await fetch(`http://127.0.0.1:${port}/geo-audit/ping`).then((r) => r.json())
      assert.equal(ping.version, '2.1.0')
    } finally {
      srv.close()
    }

    const pillars = [
      { key: 'a', name: '抓取接入', weight: 25, score: 40, standard: 'SSR', summary: 's' },
      { key: 'b', name: 'RAG切块', weight: 20, score: 50, standard: 'RAG', summary: 's' },
      { key: 'c', name: '可引用度', weight: 20, score: 70, standard: 'GEO', summary: 's' },
      { key: 'd', name: '实体图谱', weight: 20, score: 60, standard: 'EEAT', summary: 's' },
      { key: 'e', name: 'AI适配', weight: 15, score: 55, standard: 'AI', summary: 's' },
    ]
    assert.match(buildRadarSvg(pillars), /<svg[\s\S]*polygon/)

    const audit = {
      id: 'geo-r3',
      domain: 'example.com',
      canonicalOrigin: 'https://example.com',
      targetUrl: 'https://example.com/',
      score: 34,
      grade: 'F',
      scoreBreakdown: {
        mode: 'strict-v2.1',
        baseWeighted: 52.3,
        p0Penalty: 9,
        p1Penalty: 2,
        appliedCap: 34,
        hardCaps: ['存在 3 项 P0 致命阻塞（≥3项），总分硬封顶 ≤34（强制 F 级）'],
      },
      stability: { deterministicOrder: true, ttfbMetric: 'P50-median', totalRetries: 0, failedProbeCount: 0, innerPagesRequested: 4, innerPagesFetched: 4, confidence: 'high' },
      auditedAt: '2026-12-01T00:00:00Z',
      durationMs: 1200,
      pillars,
      platformReadiness: [{ id: 'doubao', name: '豆包', group: '国内', score: 30, level: 'fail', status: '受阻', blocker: '移动吞内页', tip: '优化' }],
      checklist: [{ no: 1, key: 'js_render', name: 'JS', priority: '红线', status: 'pass', summary: 'ok' }],
      findings: [],
      crawlers: [],
      summaryCounts: { P0: 3, P1: 2, P2: 0, pass: 1, warn: 0, fail: 0 },
      ttfb: { avgMs: 50, p50Ms: 48, jitterMs: 12 },
      homepage: { title: 'Example', description: 'Demo' },
    }
    const html = buildHtmlReport(audit)
    const md = buildMarkdownReport(audit)
    assert.match(html, /GEO 五维雷达图/)
    assert.match(html, /即插即用 GEO 修复代码包/)
    assert.match(html, /严格评级 F 级/)
    assert.match(html, /五维基础加权分/)
    assert.match(md, /五大权威 GEO 评测维度得分/)
    assert.match(md, /评分拆解与红线熔断审计轨/)
    const files = exportReportFiles(audit, { dir: path.join(tmpDir, 'reports'), format: 'both' })
    assert.equal(files.length, 2)

    for (const c of effects) c()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })
})
