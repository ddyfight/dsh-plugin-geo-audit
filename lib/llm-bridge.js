/**
 * 复用 DeepSeek Harness (DSH) 已有模型配置的 LLM 桥接层（v2.0）。
 *
 * - 完全复用宿主注入的 `ctx.get('llm')` 与 `ctx.get('agentDefaultModel')`，零额外 Key。
 * - 支持自动导入 DSH 中所有已配置的服务商和模型列表。
 * - 提供三大 LLM 驱动能力：
 *   1. generateGeoDiagnosis — 基于五大权威维度 + 六大 AI 平台实测证据生成专家级诊断与 3 周落地排期
 *   2. simulateAiRetrieval  — AI 模拟 RAG 召回与幻觉风险评测（模拟高意图 Prompt 命中率 + 可引用原句 + Before→After 改写示范）
 *   3. askGeoFollowup       — 基于实测证据的多轮专家追问
 */
import { randomUUID } from 'node:crypto'

const SESSION_ID = `dsh-geo-audit-${randomUUID()}`

function getService(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const s = ctx.get(name)
      if (s) return s
    } catch { /* ignore */ }
  }
  return ctx[name]
}

/** 读取 DSH 当前默认对话模型选择 */
export function getDefaultModelSelection(ctx) {
  try {
    const adm = getService(ctx, 'agentDefaultModel')
    const sel = adm?.currentSelection?.()
    if (sel?.provider && sel?.model) {
      return { provider: String(sel.provider), model: String(sel.model) }
    }
  } catch { /* ignore */ }
  return null
}

/** 列出 DSH 中所有已配置的服务商和模型（供面板下拉框导入） */
export async function listDshModels(ctx) {
  const llm = getService(ctx, 'llm')
  const activeDefault = getDefaultModelSelection(ctx)
  if (!llm) {
    return {
      available: false,
      defaultSelection: activeDefault,
      providers: [],
      note: '当前未连接到 DSH LLM 服务（请在 DeepSeek Harness 内运行）',
    }
  }

  const normalizeItem = (id, name) => {
    const pid = String(id ?? '').trim()
    return { id: pid, name: String(name ?? '').trim() || pid }
  }

  let providers = []
  try {
    if (typeof llm.listProviders === 'function') {
      providers = (llm.listProviders() ?? []).map((p) => normalizeItem(p?.id, p?.name))
    }
    if (!providers.length && typeof llm.listConfigurableProviders === 'function') {
      providers = (llm.listConfigurableProviders() ?? []).map((p) => normalizeItem(p?.provider ?? p?.id, p?.displayName ?? p?.name))
    }
  } catch { /* ignore */ }

  providers = providers.filter((p) => p.id)

  const catalog = await Promise.all(
    providers.map(async (p) => {
      let models = []
      try {
        if (typeof llm.listModels === 'function') {
          const raw = await llm.listModels(p.id)
          models = (Array.isArray(raw) ? raw : []).map((m) => normalizeItem(m?.id, m?.name)).filter((m) => m.id)
        }
      } catch { /* ignore single provider error */ }
      return { ...p, models }
    }),
  )

  return {
    available: true,
    defaultSelection: activeDefault,
    providers: catalog,
  }
}

/** 候选模型链：面板指定模型优先，其次跟随 DSH 当前默认模型 */
export function resolveModelCandidates(ctx, preferred) {
  const out = []
  const push = (sel) => {
    if (!sel?.provider || !sel?.model) return
    const p = String(sel.provider).trim()
    const m = String(sel.model).trim()
    if (!p || !m) return
    if (!out.some((x) => x.provider === p && x.model === m)) out.push({ provider: p, model: m })
  }
  push(preferred)
  push(getDefaultModelSelection(ctx))
  return out
}

/** 通过 DSH 宿主 LLM 服务发起调用（自动回落 + 流式回调） */
export async function callDshModel(ctx, { system, messages, maxTokens = 4500, preferred = null, onDelta = null, signal = null }) {
  const llm = getService(ctx, 'llm')
  if (!llm) {
    throw new Error('DSH 的 LLM 服务不可用，请确认插件运行在 DeepSeek Harness 环境中。')
  }
  const candidates = resolveModelCandidates(ctx, preferred)
  if (!candidates.length) {
    throw new Error('DSH 当前未配置默认模型，请先在 DeepSeek Harness 设置里配置至少一个模型服务商。')
  }

  let lastError = null
  for (const sel of candidates) {
    try {
      const text = await runSingleModelCall(llm, sel, { system, messages, maxTokens, onDelta, signal })
      if (text) return { text, provider: sel.provider, model: sel.model }
      lastError = new Error(`模型 ${sel.provider}/${sel.model} 未返回正文`)
    } catch (err) {
      if (signal?.aborted) throw err
      lastError = err
    }
  }
  throw lastError ?? new Error('模型调用失败')
}

async function runSingleModelCall(llm, sel, { system, messages, maxTokens, onDelta, signal }) {
  const formattedMessages = messages.map((msg) => ({
    role: msg.role,
    content: [{ type: 'text', text: String(msg.content ?? '') }],
    source: msg.role === 'assistant' ? { provider: sel.provider, model: sel.model } : { kind: 'user' },
  }))

  let streamIterable
  if (typeof llm.prepareCall === 'function') {
    const prepared = await llm.prepareCall(
      { provider: sel.provider, model: sel.model, maxTokens },
      signal ?? undefined,
      (controls) => ({ ...controls }),
    )
    streamIterable = prepared.stream({
      ...prepared.config,
      system,
      messages: formattedMessages,
      sessionId: SESSION_ID,
      signal: signal ?? undefined,
    })
  } else if (typeof llm.stream === 'function') {
    streamIterable = llm.stream({
      provider: sel.provider,
      model: sel.model,
      sessionId: SESSION_ID,
      system,
      messages: formattedMessages,
      maxTokens,
      signal: signal ?? undefined,
    })
  } else {
    throw new Error('DSH LLM 服务缺少 prepareCall / stream 接口')
  }

  let text = ''
  for await (const chunk of streamIterable) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
      onDelta?.(chunk.text)
    } else if (chunk.type === 'text' && typeof chunk.text === 'string') {
      text += chunk.text
      onDelta?.(chunk.text)
    } else if (chunk.type === 'finish' && ['error', 'aborted'].includes(chunk.reason?.kind)) {
      throw new Error(chunk.reason?.failure?.message || `模型流异常结束（${chunk.reason?.kind}）`)
    }
  }
  return text.trim()
}

/** 容错提取模型返回的 JSON */
export function extractJsonSafe(text) {
  const raw = String(text ?? '')
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  const body = fenced ? fenced[1] : raw
  const start = body.search(/[{[]/)
  const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'))
  if (start < 0 || end < start) return null
  try {
    return JSON.parse(body.slice(start, end + 1))
  } catch {
    return null
  }
}

/** 压缩审计结果为高信噪比证据包（涵盖 5 大权威维度 + 6 大 AI 平台 + RAG 切块） */
export function compactAuditEvidence(audit) {
  return {
    targetUrl: audit.targetUrl,
    domain: audit.domain,
    server: audit.server,
    score: audit.score,
    grade: audit.grade,
    scoreBreakdown: audit.scoreBreakdown,
    stability: audit.stability,
    auditedAt: audit.auditedAt,
    pillars: audit.pillars,
    platformReadiness: audit.platformReadiness,
    summaryCounts: audit.summaryCounts,
    checklist: audit.checklist,
    findings: audit.findings,
    citability: audit.citability,
    eeat: audit.eeat,
    ragSummary: audit.ragSummary
      ? {
          analyzedPages: audit.ragSummary.analyzedPages,
          totalChunks: audit.ragSummary.totalChunks,
          idealChunks: audit.ragSummary.idealChunks,
          oversizedChunks: audit.ragSummary.oversizedChunks,
          idealRatio: audit.ragSummary.idealRatio,
          avgChunkChars: audit.ragSummary.avgChunkChars,
          questionHeadingsCount: audit.ragSummary.questionHeadingsCount,
          sampleChunks: (audit.ragSummary.sampleChunks ?? []).slice(0, 10),
        }
      : null,
    ttfb: audit.ttfb,
    variants: audit.variants,
    robots: audit.robots,
    crawlers: audit.crawlers,
    sitemap: audit.sitemap,
    sitemapScan: audit.sitemapScan
      ? {
          scannedCount: audit.sitemapScan.scannedCount,
          totalInSitemap: audit.sitemapScan.totalInSitemap,
          okCount: audit.sitemapScan.okCount,
          fallbackCount: audit.sitemapScan.fallbackCount,
          errorCount: audit.sitemapScan.errorCount,
          fallbackGroups: audit.sitemapScan.fallbackGroups,
          sampleFallbackUrls: (audit.sitemapScan.fallbackUrls ?? []).slice(0, 12),
        }
      : null,
    llms: {
      exists: audit.llms?.exists,
      hasLlmsFull: audit.llms?.hasLlmsFull,
      spec: audit.llms?.spec,
      trailingSlashMismatches: audit.llms?.trailingSlashMismatches,
    },
    soft404: audit.soft404,
    mobileTrap: audit.mobileTrap,
    entityConflicts: audit.entityConflicts,
    homepage: {
      title: audit.homepage?.title,
      description: audit.homepage?.description,
      canonical: audit.homepage?.canonical,
      techClues: audit.homepage?.techClues,
      semanticCounts: audit.homepage?.semanticCounts,
      tableStats: audit.homepage?.tableStats,
      headingCounts: audit.homepage?.headingCounts,
      h1List: audit.homepage?.h1List?.slice(0, 8),
      headingJumps: audit.homepage?.headingJumps?.slice(0, 6),
      headingsBeforeFirstH1Count: audit.homepage?.headingsBeforeFirstH1Count,
      images: {
        total: audit.homepage?.images?.total,
        missingAlt: audit.homepage?.images?.missingAlt,
        base64Count: audit.homepage?.images?.base64Count,
      },
      internalHrefsCount: audit.homepage?.links?.internalUniqueCount,
      schemas: audit.homepage?.schemas,
      textStats: {
        htmlSizeBytes: audit.homepage?.textStats?.htmlSizeBytes,
        visibleTextChars: audit.homepage?.textStats?.visibleTextChars,
        mainTextRatio: audit.homepage?.textStats?.mainTextRatio,
        textToHtmlRatio: audit.homepage?.textStats?.textToHtmlRatio,
        looksLikeCsrShell: audit.homepage?.textStats?.looksLikeCsrShell,
      },
    },
    innerPages: (audit.innerPages ?? []).slice(0, 6),
  }
}

const GEO_DIAGNOSIS_SYSTEM = `你是资深 GEO（生成式引擎优化）权威架构师与增长顾问，深谙 Princeton/KDD GEO 实证标准、RAG 向量切块工程、Google E-E-A-T 与 Schema 知识图谱、llmstxt.org 协议，以及国内 5 大 AI 平台（豆包、DeepSeek、腾讯元宝、Kimi/秘塔、文心）与海外（ChatGPT/Perplexity）的底层检索召回机制。

下面用户会提供一份真实爬虫探测生成的网站五维 GEO 体检 JSON 证据。请严格基于实测数据输出一份**专业、犀利、可直接交付给企业老板与研发/运营团队**的深度诊断报告（Markdown 格式）：

1. **执行摘要与五维严格定级**（3-5 句直击本质：对照 A/B/C/D/F 严格评级与 \`scoreBreakdown\` 熔断扣分明细，先肯定做对的基建，再指明触发封顶或扣分最惨的短板及对国内 AI 曝光的直接损失）
2. **P0 致命暗雷根因定位**（逐条给出：实测现象 → 底层架构根因 → 对豆包/DeepSeek/元宝/百度等具体平台的影响）
3. **五大权威维度深度剖析**：
   - 抓取与代理接入（Crawl & Agent Access）
   - RAG 可切块与提取度（RAG Chunkability）
   - 内容可引用度（Princeton GEO：统计密度 / 权威引用 / 结论前置 / 反吹嘘营销词）
   - 实体图谱与 E-E-A-T 可信度（Schema 图谱深度 / 实体一致性 / 资质与时效）
   - 六大 AI 平台差异化突围建议（豆包字节生态、DeepSeek、元宝微信生态、Kimi/秘塔、文心、海外）
4. **分角色可执行改造方案（附精准代码示例）**：
   - 运维 / Nginx 侧改造要点
   - 前端开发侧改造要点（语义标签 \`<main>\`、H1-H3、HTML \`<table>\`、\`<a href>\`、Schema \`@id\`、动画防截断等）
   - GEO 内容与全网信源联动策略（如何用第三方高权重信源 + 官网交叉印证拉升品牌提及率与官网直引率）
5. **按 ROI 排序的 3 周落地排期表**

严格约束：
- **严禁编造 JSON 证据中不存在的数字或 URL**。
- 语言干练，重点加粗，直接可落地。`

/** 1. 用 DSH 当前模型生成完整的五维 GEO 专家诊断报告 */
export async function generateGeoDiagnosis(ctx, audit, { preferred = null, focusNote = '', onDelta = null, signal = null } = {}) {
  const evidence = compactAuditEvidence(audit)
  const userPrompt = [
    `请基于以下真实五维 GEO 技术探测证据，为网站 ${audit.targetUrl} 生成深度诊断与可执行整改方案：`,
    focusNote ? `\n用户额外关注重点：${focusNote}\n` : '',
    '\n```json',
    JSON.stringify(evidence, null, 2),
    '```',
  ].join('\n')

  return callDshModel(ctx, {
    system: GEO_DIAGNOSIS_SYSTEM,
    messages: [{ role: 'user', content: userPrompt }],
    maxTokens: 4800,
    preferred,
    onDelta,
    signal,
  })
}

const RETRIEVAL_SIM_SYSTEM = `你现在扮演一个真实的 AI 搜索引擎（融合豆包、DeepSeek 联网搜索与 Perplexity 的 RAG 检索重排与引用合成机制）。
用户会提供某官网通过真实爬虫抓取并切块后的 RAG 段落样本、标题、描述、实体矛盾和可引用度统计。

请严格基于这些**真实抓到的文本**（绝不脑补官网里没写的内容），完成一次「AI 真实召回与幻觉风险模拟评测」，**只输出一个合法 JSON 对象**（可用 \`\`\`json 包裹），字段严格如下：
{
  "overallVerdict": "一句话总评：如果今天用户在豆包/DeepSeek/Perplexity 搜这个行业的采购/选型问题，当前官网原文的可引用水平如何",
  "estimatedRecallScore": 0到100的整数,
  "simulatedQueries": [
    {
      "query": "高商业意图的真实用户提问（如选型、价格、条件、周期、对比、靠谱吗）",
      "intent": "品牌认知 | 费用决策 | 方案选型 | 竞品对比 | 政策条件",
      "answerability": "high | partial | low",
      "matchedSnippet": "从实测文本中能直接引用的原句或数据（若完全无法回答则填 null）",
      "gap": "当前官网缺什么信息，导致 AI 可能会跳过官网去引用知乎/公众号/竞品"
    }
  ],
  "hallucinationRisks": [
    {
      "risk": "AI 读完当前源码最可能胡说或误读的具体风险点",
      "cause": "引发误读的源码/数据证据（如数字自相矛盾、缺少更新年份、模糊宣传语）",
      "mitigation": "如何一句话修改文案彻底消除该幻觉风险"
    }
  ],
  "rewrites": [
    {
      "section": "要改写的页面或模块名",
      "before": "当前实测文本里存在的低引用度/空洞/难抽取表述",
      "after": "按 Princeton GEO 标准（结论前置 + 量化数据 + 权威依据 + 去吹嘘词）改写后的示范段落",
      "whyBetter": "为什么改完后 AI 引用概率会显著提升"
    }
  ]
}
要求：simulatedQueries 固定给 5 条，hallucinationRisks 给 3 条，rewrites 给 3 条。所有分析紧扣实测材料，禁止编造未出现的事实数字（需要企业补充真实数据的地方用【待填实数】占位）。`

/** 2. AI 模拟 RAG 召回与幻觉风险评测（真正由 DSH LLM 驱动的语义层 GEO 评测） */
export async function simulateAiRetrieval(ctx, audit, { preferred = null, signal = null } = {}) {
  const payload = {
    domain: audit.domain,
    targetUrl: audit.targetUrl,
    homepageTitle: audit.homepage?.title,
    homepageDescription: audit.homepage?.description,
    homepageTextSample: audit.homepage?.textStats?.textSample,
    citability: audit.citability,
    entityConflicts: audit.entityConflicts,
    mobileSwallowedCount: audit.mobileTrap?.swallowedPages?.length ?? 0,
    sitemapFallbackCount: audit.sitemapScan?.fallbackCount ?? 0,
    ragSampleChunks: (audit.ragSummary?.sampleChunks ?? []).slice(0, 12),
    innerPageTitles: (audit.innerPages ?? []).map((p) => ({ url: p.url, title: p.title, h1: p.h1List?.[0] || '' })),
  }

  const res = await callDshModel(ctx, {
    system: RETRIEVAL_SIM_SYSTEM,
    messages: [{ role: 'user', content: `请对以下官网爬虫抓取结果执行 AI 召回与幻觉风险模拟评测：\n\n${JSON.stringify(payload, null, 2)}` }],
    maxTokens: 3600,
    preferred,
    signal,
  })

  const parsed = extractJsonSafe(res.text)
  return {
    provider: res.provider,
    model: res.model,
    generatedAt: new Date().toISOString(),
    structured: parsed,
    rawText: res.text,
  }
}

/** 3. 基于实测证据继续多轮专家追问 */
export async function askGeoFollowup(ctx, audit, history, question, { preferred = null, onDelta = null, signal = null } = {}) {
  const evidence = compactAuditEvidence(audit)
  const system = `你是 GEO 网站技术诊断顾问，正在围绕网站 ${audit.targetUrl} 的真实五维 GEO 体检结果回答用户追问。所有回答必须紧扣下面的实测数据，直接给出精准定位、代码示例或业务落地方案，不编造数据。\n\n实测证据：\n${JSON.stringify(evidence)}`
  const trimmedHistory = (Array.isArray(history) ? history : []).slice(-8).map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content ?? ''),
  }))
  return callDshModel(ctx, {
    system,
    messages: [...trimmedHistory, { role: 'user', content: String(question ?? '').trim() }],
    maxTokens: 3500,
    preferred,
    onDelta,
    signal,
  })
}
