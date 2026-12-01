/**
 * 注册到 DeepSeek Harness (DSH) 对话 Agent 的 6 个 AI 工具与内置 Skill（v2.0）。
 *
 * - geo_audit_site     : 全站五维权威 GEO 体检（抓取接入/RAG切块/Princeton可引用度/实体E-E-A-T/六大AI平台适配 + 八项自检）
 * - geo_audit_page     : 单页深度源码/RAG 切块/Princeton 可引用度/移动PC对比调试
 * - geo_audit_compare  : 2-5 个官网五维 + 六平台横向竞品对比
 * - geo_audit_fixpack  : 一键生成可直接交付开发的 5 份即用修复代码包（robots/llms/Schema/Nginx/前端补丁）
 * - geo_audit_simulate : 复用 DSH 模型执行“AI 搜索引擎真实 RAG 召回与幻觉风险模拟评测”
 * - geo_audit_export   : 导出完整 Markdown + 带 5 维雷达图的可视化交互 HTML 交付报告
 */
import fs from 'node:fs'
import path from 'node:path'
import { auditSinglePage, auditSite, compareSites } from './auditor.js'
import { buildFixPack, writeFixPackFiles } from './fix-pack.js'
import { compactAuditEvidence, simulateAiRetrieval } from './llm-bridge.js'
import { exportReportFiles } from './report.js'

const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean' },
      auditId: { type: 'string' },
      score: { type: 'integer' },
      text: { type: 'string', required: true },
      paths: { type: 'array', items: { type: 'string' } },
    },
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function formatSiteToolSummary(audit) {
  const bd = audit.scoreBreakdown
  const stab = audit.stability
  const ttfbP50 = audit.ttfb?.p50Ms ?? audit.ttfb?.avgMs ?? '-'
  const breakdownLines = bd
    ? [
        `评分拆解（${bd.mode}）：基础加权 ${bd.baseWeighted} 分 ｜ P0 扣分 -${bd.p0Penalty} ｜ P1 扣分 -${bd.p1Penalty}${bd.appliedCap !== null ? ` ｜ 触发红线封顶 ≤${bd.appliedCap}` : ''}`,
        ...(bd.hardCaps?.length ? bd.hardCaps.map((c) => `  - 熔断/封顶：${c}`) : ['  - 未触发红线熔断封顶']),
      ]
    : []
  const stabilityLine = stab
    ? `采样稳定性：TTFB P50=${ttfbP50}ms（抖动 ${audit.ttfb?.jitterMs ?? 0}ms）｜ 保序抓取内页 ${stab.innerPagesFetched}/${stab.innerPagesRequested} ｜ 重试 ${stab.totalRetries} 次 ｜ 置信度 ${stab.confidence}`
    : ''
  const lines = [
    `已完成 ${audit.targetUrl} 的 GEO 五维严格体检（auditId: ${audit.id}，模式: ${audit.mode}，耗时 ${(audit.durationMs / 1000).toFixed(1)}s）`,
    `综合评分：**${audit.score}/100（${audit.grade} 级）**｜ P0 致命 ${audit.summaryCounts.P0} 项 ｜ P1 重要 ${audit.summaryCounts.P1} 项 ｜ P2 优化 ${audit.summaryCounts.P2} 项`,
    ...breakdownLines,
    ...(stabilityLine ? [stabilityLine] : []),
    '',
    '【五大权威维度得分】',
    ...(audit.pillars ?? []).map((p) => `- ${p.name}（权重 ${p.weight}%｜${p.standard}）：**${p.score}/100** — ${p.summary}`),
    '',
    '【六大 AI 平台适配度】',
    ...(audit.platformReadiness ?? []).map((pl) => `- ${pl.name}：**${pl.score}/100**（${pl.status}）｜卡点：${pl.blocker}`),
    '',
    '【八项快速自检】',
    ...audit.checklist.map((c) => `- #${c.no} ${c.name} [${c.status.toUpperCase()}]：${c.summary}`),
    '',
    '【核心问题定位】',
    ...(audit.findings.length
      ? audit.findings.map((f) => `- [${f.severity}][${f.category}] ${f.title}\n  定位：${f.detail}\n  建议：${f.fix}${f.curlCmd ? `\n  复现：${f.curlCmd}` : ''}`)
      : ['- 未发现明显技术缺陷']),
    '',
    '【实测证据 JSON（严格引用，禁止编造）】',
    JSON.stringify(compactAuditEvidence(audit)),
  ]
  const joined = lines.join('\n')
  return joined.length > 29000 ? `${joined.slice(0, 28900)}\n...(已截断，完整记录已落盘 auditId=${audit.id})` : joined
}

export function buildToolOptions({ ctx, store, config, onAuditSaved }) {
  const defaultMaxSitemap = Number(config?.maxSitemapUrls) || 300
  const concurrency = Number(config?.concurrency) || 5

  return [
    {
      name: 'geo_audit_site',
      description:
        '对企业官网执行权威五维 GEO 深度体检（抓取与代理接入 25%、RAG 可切块与提取度 20%、Princeton 内容可引用度 20%、实体图谱与 E-E-A-T 20%、六大 AI 平台生态适配 15%），并同步覆盖八项自检、11 大国内外爬虫矩阵、移动端吞内页、Sitemap 预渲染全量轻扫、Soft-404 与实体数据一致性/动画截断侦测。',
      parameters: {
        url: { type: 'string', required: true, description: '目标网站域名或首页地址，如 https://example.com/' },
        mode: { type: 'string', enum: ['quick', 'full'], description: 'quick（快速扫描前 40 个 Sitemap 页）或 full（全量扫描，默认 full）' },
        max_sitemap_urls: { type: 'integer', description: `Sitemap 最大扫描 URL 数，默认 ${defaultMaxSitemap}` },
      },
      output: OUTPUT,
      timeoutMs: 3 * 60 * 1000,
      async execute(args, exec) {
        const audit = await auditSite(args.url, {
          mode: args.mode === 'quick' ? 'quick' : 'full',
          maxSitemapUrls: Math.max(10, Math.min(1000, Number(args.max_sitemap_urls) || defaultMaxSitemap)),
          concurrency,
          signal: exec?.signal,
        })
        store.saveAudit(audit)
        onAuditSaved?.(audit)
        return { ok: true, auditId: audit.id, score: audit.score, text: formatSiteToolSummary(audit) }
      },
    },
    {
      name: 'geo_audit_page',
      description:
        '对单个页面 URL 执行深度 RAG 与 GEO 源码调试：输出 AI 爬虫视角切出来的 RAG 语义块、Princeton 可引用度评分、PC 与移动端（豆包 Bytespider）返回对照、TDK/canonical/X-Robots-Tag、语义标签、H1-H6 树、HTML 表格、图片 alt 与 JSON-LD Schema。',
      parameters: {
        url: { type: 'string', required: true, description: '要检测的完整页面 URL' },
      },
      output: OUTPUT,
      timeoutMs: 60 * 1000,
      async execute(args, exec) {
        const page = await auditSinglePage(args.url, { signal: exec?.signal })
        const compact = {
          ...page,
          desktop: {
            ...page.desktop,
            links: { ...page.desktop.links, internalUrls: page.desktop.links.internalUrls.slice(0, 15) },
          },
        }
        return { ok: true, text: JSON.stringify(compact, null, 2).slice(0, 28000) }
      },
    },
    {
      name: 'geo_audit_compare',
      description:
        '横向对比 2-5 个官网（如我方官网 vs 竞品官网）在五大权威 GEO 维度、六大 AI 平台适配度、TTFB、预渲染覆盖率与内容可引用度上的差距。',
      parameters: {
        urls: { type: 'array', items: { type: 'string' }, required: true, description: '要对比的 2-5 个网站地址列表' },
      },
      output: OUTPUT,
      timeoutMs: 4 * 60 * 1000,
      async execute(args, exec) {
        const list = Array.isArray(args.urls) ? args.urls.slice(0, 5) : []
        if (list.length < 2) return { ok: false, text: '请至少提供 2 个网址进行横向对比。' }
        const cmp = await compareSites(list, { signal: exec?.signal })
        const lines = ['【多站五维 GEO 横向对比】', '']
        for (const row of cmp.results) {
          if (!row.ok) {
            lines.push(`- ${row.url}：检测失败（${row.error}）`)
            continue
          }
          const a = row.audit
          store.saveAudit(a)
          onAuditSaved?.(a)
          const pStr = (a.pillars ?? []).map((p) => `${p.name}:${p.score}`).join('｜')
          const platStr = (a.platformReadiness ?? []).slice(0, 4).map((p) => `${p.name.slice(0, 4)}:${p.score}`).join(' ')
          lines.push(
            `- **${a.domain}**（auditId=${a.id}）：总分 **${a.score}/100 (${a.grade})**｜TTFB P50 ${a.ttfb?.p50Ms ?? a.ttfb?.avgMs}ms｜P0=${a.summaryCounts.P0} P1=${a.summaryCounts.P1}${a.scoreBreakdown?.appliedCap !== null && a.scoreBreakdown?.appliedCap !== undefined ? `｜封顶≤${a.scoreBreakdown.appliedCap}` : ''}\n  五维：${pStr}\n  平台：${platStr}`,
          )
        }
        return { ok: true, text: lines.join('\n') }
      },
    },
    {
      name: 'geo_audit_fixpack',
      description:
        '基于已完成体检的 audit_id，一键生成可直接交付给前端与运维落地的 5 份定制修复代码包（robots.txt、llms.txt、含 @id 实体图谱的 JSON-LD Schema、Nginx 爬虫分流/真404配置、HTML5 语义壳与动画防截断补丁），可选直接写入磁盘文件夹。',
      parameters: {
        audit_id: { type: 'string', required: true, description: 'geo_audit_site 返回的 auditId' },
        write_files: { type: 'boolean', description: '是否同时把 5 份代码文件落盘到工作目录的 GEO修复代码包 文件夹，默认 true' },
      },
      output: OUTPUT,
      async execute(args, exec) {
        const audit = store.loadAudit(args.audit_id)
        if (!audit) return { ok: false, text: `未找到审计记录 ${args.audit_id}，请先调用 geo_audit_site。` }
        const shouldWrite = args.write_files !== false
        let paths = []
        let dirNote = ''
        if (shouldWrite) {
          const cwd = exec?.agent?.session?.header?.cwd
          const baseDir = cwd ? path.join(cwd, 'GEO检测报告') : store.reportsDir
          const saved = writeFixPackFiles(audit, baseDir)
          paths = saved.files.map((f) => f.path)
          dirNote = `已将 5 份即用修复代码写入目录：${saved.dir}\n\n`
        }
        const pack = buildFixPack(audit)
        const body = pack.files
          .map((f) => `### ${f.filename}（${f.title}）\n\`\`\`${f.language}\n${f.content}\n\`\`\``)
          .join('\n\n')
        return { ok: true, auditId: audit.id, paths, text: `${dirNote}${body}`.slice(0, 28000) }
      },
    },
    {
      name: 'geo_audit_simulate',
      description:
        '调用 DSH 已配置模型，扮演真实 AI 搜索引擎对官网实测抓回的 RAG 切块执行“召回命中率与幻觉风险模拟评测”：输出 5 个高意图商业模拟提问能否被直接回答、可引用原句、信息盲区、AI 幻觉陷阱，以及 3 组 Princeton GEO 标准的 Before→After 改写范例。',
      parameters: {
        audit_id: { type: 'string', required: true, description: 'geo_audit_site 返回的 auditId' },
      },
      output: OUTPUT,
      timeoutMs: 3 * 60 * 1000,
      async execute(args, exec) {
        const audit = store.loadAudit(args.audit_id)
        if (!audit) return { ok: false, text: `未找到审计记录 ${args.audit_id}，请先调用 geo_audit_site。` }
        const sim = await simulateAiRetrieval(ctx, audit, {
          preferred: store.readSettings().modelOverride,
          signal: exec?.signal,
        })
        audit.retrievalSim = sim
        store.saveAudit(audit)
        return {
          ok: true,
          auditId: audit.id,
          text: `已完成 AI 搜索引擎 RAG 召回模拟评测（模型：${sim.provider}/${sim.model}）：\n\n${sim.structured ? JSON.stringify(sim.structured, null, 2) : sim.rawText}`.slice(0, 28000),
        }
      },
    },
    {
      name: 'geo_audit_export',
      description:
        '将已完成的五维 GEO 体检结果（可附带 AI 深度诊断总结与模拟召回结果）导出为 Markdown 报告与带 SVG 五维雷达图的独立可视化 HTML 交付报告，支持同时打包即用修复代码包。',
      parameters: {
        audit_id: { type: 'string', required: true, description: 'geo_audit_site 返回的 auditId' },
        format: { type: 'string', enum: ['markdown', 'html', 'both'], description: '导出格式，默认 both' },
        include_fixpack: { type: 'boolean', description: '是否同时导出 5 份修复代码文件，默认 false' },
        ai_summary: { type: 'string', description: '可选：把你生成的深度诊断与整改方案写入报告正文' },
      },
      output: OUTPUT,
      async execute(args, exec) {
        const audit = store.loadAudit(args.audit_id)
        if (!audit) return { ok: false, text: `未找到审计记录 ${args.audit_id}，请先调用 geo_audit_site。` }
        if (typeof args.ai_summary === 'string' && args.ai_summary.trim()) {
          audit.aiAnalysis = {
            text: args.ai_summary.trim(),
            provider: 'dsh-chat',
            model: '当前对话模型',
            generatedAt: new Date().toISOString(),
          }
          store.saveAudit(audit)
        }
        const fmt = ['markdown', 'html', 'both'].includes(args.format) ? args.format : 'both'
        const savedInPlugin = exportReportFiles(audit, { dir: store.reportsDir, format: fmt })
        const cwd = exec?.agent?.session?.header?.cwd
        const targetDir = cwd ? path.join(cwd, 'GEO检测报告') : store.reportsDir
        const savedInCwd = cwd ? exportReportFiles(audit, { dir: targetDir, format: fmt }) : []
        const primary = savedInCwd.length ? savedInCwd : savedInPlugin
        const paths = primary.map((f) => f.path)
        if (args.include_fixpack) {
          const fp = writeFixPackFiles(audit, targetDir)
          paths.push(...fp.files.map((f) => f.path))
        }
        return {
          ok: true,
          auditId: audit.id,
          paths,
          text: [`已导出五维 GEO 交付报告（${audit.domain}，综合得分 ${audit.score}/100）：`, ...paths.map((p) => `- ${p}`)].join('\n'),
        }
      },
    },
  ]
}

function toSchema(spec) {
  if (!spec || typeof spec !== 'object') return {}
  const { required: _req, properties, items, ...rest } = spec
  if (spec.type === 'object') {
    const schema = { additionalProperties: false, ...rest, type: 'object', properties: {} }
    const needed = []
    for (const [k, v] of Object.entries(properties ?? {})) {
      schema.properties[k] = toSchema(v)
      if (v?.required) needed.push(k)
    }
    if (needed.length) schema.required = needed
    return schema
  }
  if (spec.type === 'array') return { ...rest, type: 'array', items: toSchema(items) }
  return rest
}

export function defineToolLite(options) {
  const parameters = toSchema({ type: 'object', additionalProperties: false, properties: options.parameters })
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: toSchema(options.output.schema),
      render: (args, value) => options.output.render(args, value),
    },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    async execute(args, exec) {
      const missing = (parameters.required ?? []).filter((k) => args?.[k] === undefined)
      if (missing.length) throw new Error(`缺少必填参数：${missing.join('、')}`)
      return options.execute(args, exec)
    },
  }
}

export async function registerTools(ctx, optionsList) {
  const toolsSvc = ctx?.get?.('tools') ?? ctx?.tools
  if (typeof toolsSvc?.register !== 'function') return []
  let define = defineToolLite
  try {
    const mod = await import('@deepseek-ai/dsh-tools')
    if (typeof mod.defineTool === 'function') define = mod.defineTool
  } catch { /* 本地 link 插件在外部目录时使用兼容实现 */ }

  return optionsList.map((opt) => {
    let def
    try {
      def = define(opt)
    } catch {
      def = defineToolLite(opt)
    }
    const dispose = toolsSvc.register(def)
    return typeof dispose === 'function' ? dispose : () => {}
  })
}

export function registerSkill(ctx, skillDir) {
  let skills
  try { skills = ctx?.get?.('skills') ?? ctx?.skills } catch { skills = undefined }
  if (typeof skills?.register !== 'function') return () => {}
  const content = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8')
  const dispose = skills.register({
    name: 'geo-site-audit',
    description: '基于权威五维 GEO 评测模型（抓取接入、RAG 切块、Princeton 可引用度、实体图谱与 E-E-A-T、六大 AI 平台适配）体检企业官网，模拟 AI 召回并输出可交付报告与即用修复代码包。',
    content,
    source: 'bundled',
    resourceBase: { kind: 'directory', path: skillDir },
  })
  return typeof dispose === 'function' ? dispose : () => {}
}
