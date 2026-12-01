/**
 * GEO 审计报告生成器（v2.0 权威五维交付版）：
 * - Markdown 报告（完整五维 + 六平台 + RAG/Princeton/EEAT + 八项自检 + 问题与复现命令 + AI 诊断与召回模拟）
 * - 独立单文件可视化 HTML 交付报告（内置 SVG 五维雷达图、六大 AI 平台适配卡、RAG 切块预览、折叠式即用修复代码包）
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildFixPack } from './fix-pack.js'

const STATUS_BADGE_MD = { pass: '✅ 通过', warn: '⚠️ 预警', fail: '❌ 不通过' }
const STATUS_BADGE_HTML = {
  pass: { label: '通过', cls: 'pass' },
  warn: { label: '预警', cls: 'warn' },
  fail: { label: '不通过', cls: 'fail' },
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 生成纯内联 SVG 五维雷达图（离线零依赖） */
export function buildRadarSvg(pillars) {
  const list = (pillars ?? []).slice(0, 5)
  if (list.length < 3) return ''
  const cx = 175
  const cy = 148
  const radius = 92
  const n = list.length

  const pointAt = (idx, ratio) => {
    const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / n
    return [cx + Math.cos(angle) * radius * ratio, cy + Math.sin(angle) * radius * ratio]
  }

  const rings = [0.25, 0.5, 0.75, 1]
    .map((r) => {
      const pts = Array.from({ length: n }, (_, i) => pointAt(i, r).map((v) => v.toFixed(1)).join(',')).join(' ')
      return `<polygon points="${pts}" fill="none" stroke="rgba(148,163,184,0.24)" stroke-width="1"/>`
    })
    .join('')

  const axes = Array.from({ length: n }, (_, i) => {
    const [x, y] = pointAt(i, 1)
    return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" stroke="rgba(148,163,184,0.24)" stroke-width="1"/>`
  }).join('')

  const dataPts = list.map((p, i) => pointAt(i, Math.max(0.06, (p.score ?? 0) / 100)))
  const polygonStr = dataPts.map((pt) => pt.map((v) => v.toFixed(1)).join(',')).join(' ')
  const dots = dataPts
    .map(([x, y]) => `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#60a5fa" stroke="#0f172a" stroke-width="1.5"/>`)
    .join('')

  const labels = list
    .map((p, i) => {
      const [lx, ly] = pointAt(i, 1.24)
      const anchor = Math.abs(lx - cx) < 12 ? 'middle' : lx > cx ? 'start' : 'end'
      return `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" fill="#cbd5e1" font-size="11.5" font-weight="600">${escapeHtml(p.name.slice(0, 8))} ${p.score}</text>`
    })
    .join('')

  return `<svg viewBox="0 0 350 296" width="320" height="270" role="img" aria-label="GEO 五维雷达图">${rings}${axes}<polygon points="${polygonStr}" fill="rgba(59,130,246,0.28)" stroke="#60a5fa" stroke-width="2.2"/>${dots}${labels}</svg>`
}

function renderSimpleMarkdown(md) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  let inCode = false
  let codeLines = []
  let inList = false

  const flushList = () => {
    if (inList) {
      out.push('</ul>')
      inList = false
    }
  }
  const inline = (text) =>
    escapeHtml(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')

  for (const raw of lines) {
    if (raw.trim().startsWith('```')) {
      flushList()
      if (!inCode) {
        inCode = true
        codeLines = []
      } else {
        out.push(`<pre class="code-block"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
        inCode = false
      }
      continue
    }
    if (inCode) {
      codeLines.push(raw)
      continue
    }
    const line = raw.trimEnd()
    if (!line.trim()) {
      flushList()
      continue
    }
    const hMatch = /^(#{1,4})\s+(.*)$/.exec(line)
    if (hMatch) {
      flushList()
      const lvl = Math.min(4, hMatch[1].length + 1)
      out.push(`<h${lvl} class="ai-h${lvl}">${inline(hMatch[2])}</h${lvl}>`)
      continue
    }
    const liMatch = /^\s*[-*•]\s+(.*)$/.exec(line)
    if (liMatch) {
      if (!inList) {
        out.push('<ul class="ai-list">')
        inList = true
      }
      out.push(`<li>${inline(liMatch[1])}</li>`)
      continue
    }
    const numMatch = /^\s*(\d+)\.\s+(.*)$/.exec(line)
    if (numMatch) {
      if (!inList) {
        out.push('<ul class="ai-list">')
        inList = true
      }
      out.push(`<li><strong>${numMatch[1]}.</strong> ${inline(numMatch[2])}</li>`)
      continue
    }
    flushList()
    out.push(`<p class="ai-p">${inline(line)}</p>`)
  }
  flushList()
  if (inCode) out.push(`<pre class="code-block"><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
  return out.join('\n')
}

/** 生成专业 Markdown 诊断报告（v2.1 严格五维 + 确定性标尺版） */
export function buildMarkdownReport(audit) {
  const lines = []
  const ttfbP50 = audit.ttfb?.p50Ms ?? audit.ttfb?.avgMs ?? '-'
  lines.push(`# GEO 官网权威五维体检报告：${audit.domain}`)
  lines.push('')
  lines.push(`- **检测网址**：${audit.targetUrl}`)
  lines.push(`- **综合得分**：**${audit.score} / 100（${audit.grade} 级）**（严格标尺：A 90-100 · B 75-89 · C 55-74 · D 35-54 · F 0-34）`)
  lines.push(`- **问题分布**：P0 致命 ${audit.summaryCounts.P0} 项 ｜ P1 重要 ${audit.summaryCounts.P1} 项 ｜ P2 优化 ${audit.summaryCounts.P2} 项`)
  lines.push(`- **响应与稳定性**：TTFB P50 中位数 **${ttfbP50}ms**${audit.ttfb?.jitterMs !== undefined ? `（抖动 ${audit.ttfb.jitterMs}ms）` : ''}${audit.stability ? ` ｜ 保序内页 ${audit.stability.innerPagesFetched}/${audit.stability.innerPagesRequested} ｜ 重试 ${audit.stability.totalRetries} 次 ｜ 置信度 ${audit.stability.confidence}` : ''}`)
  lines.push(`- **检测时间**：${audit.auditedAt}（耗时 ${(audit.durationMs / 1000).toFixed(1)}s，服务器：${audit.server || '未知'}）`)
  lines.push('')

  if (audit.scoreBreakdown) {
    const bd = audit.scoreBreakdown
    lines.push('## 评分拆解与红线熔断审计轨')
    lines.push('')
    lines.push(`- **五维基础加权分**：${bd.baseWeighted} 分`)
    lines.push(`- **严重问题叠加扣分**：P0 扣 **-${bd.p0Penalty}** 分（每项 -3，上限 -12）｜ P1 扣 **-${bd.p1Penalty}** 分（每项 -1，上限 -6）`)
    lines.push(`- **总分硬封顶**：${bd.appliedCap !== null && bd.appliedCap !== undefined ? `已触发（封顶 ≤ ${bd.appliedCap} 分）` : '未触发'}`)
    if (bd.hardCaps?.length) {
      for (const cap of bd.hardCaps) lines.push(`  - ⚠️ ${cap}`)
    }
    lines.push('')
  }

  if (audit.pillars?.length) {
    lines.push('## 一、五大权威 GEO 评测维度得分')
    lines.push('')
    lines.push('| 评测维度 | 权威标准依据 | 权重 | 得分 | 实测摘要 |')
    lines.push('| :--- | :--- | :-: | :-: | :--- |')
    for (const p of audit.pillars) {
      lines.push(`| **${p.name}** | ${p.standard} | ${p.weight}% | **${p.score}/100** | ${p.summary} |`)
    }
    lines.push('')
  }

  if (audit.platformReadiness?.length) {
    lines.push('## 二、六大主流 AI 平台生态适配度')
    lines.push('')
    lines.push('| AI 平台 | 生态 | 适配分 | 状态 | 头号卡点 | 优化重心 |')
    lines.push('| :--- | :-: | :-: | :-: | :--- | :--- |')
    for (const pl of audit.platformReadiness) {
      lines.push(`| **${pl.name}** | ${pl.group} | **${pl.score}** | ${pl.status} | ${pl.blocker} | ${pl.tip} |`)
    }
    lines.push('')
  }

  lines.push('## 三、八项快速自检总览')
  lines.push('')
  lines.push('| # | 检查项 | 优先级 | 状态 | 实测结论 |')
  lines.push('| :-: | :--- | :-: | :-: | :--- |')
  for (const item of audit.checklist ?? []) {
    lines.push(`| ${item.no} | **${item.name}** | ${item.priority} | ${STATUS_BADGE_MD[item.status] || item.status} | ${item.summary} |`)
  }
  lines.push('')

  lines.push('## 四、问题定位与整改建议清单（按优先级排序）')
  lines.push('')
  if (!audit.findings?.length) {
    lines.push('本次未检测到明显技术红灯，网站 GEO 技术基建表现优秀。')
  } else {
    for (const f of audit.findings) {
      lines.push(`### [${f.severity}] ${f.title}`)
      lines.push(`- **分类**：${f.category}`)
      lines.push(`- **问题定位**：${f.detail}`)
      lines.push(`- **整改建议**：${f.fix}`)
      if (f.curlCmd) {
        lines.push('- **一键复现命令**：')
        lines.push('```bash')
        lines.push(f.curlCmd)
        lines.push('```')
      }
      lines.push('')
    }
  }

  if (audit.citability) {
    const c = audit.citability
    lines.push('## 五、Princeton GEO 内容可引用度与 RAG 切块指标')
    lines.push('')
    lines.push(`- **可引用度综合分**：**${c.score}/100**（统计数据 ${c.subScores.statistics} · 权威引用 ${c.subScores.citations} · 结论前置/FAQ ${c.subScores.answerFirst} · 时效性 ${c.subScores.freshness} · 反吹嘘营销 ${c.subScores.antiFluff}）`)
    lines.push(`- 量化数据密度：**${c.metrics.statsPer1k} 条/千字**（样本：${(c.samples.stats ?? []).slice(0, 6).join('、') || '无'}）`)
    lines.push(`- 绝对化/吹嘘营销词：**${c.metrics.fluffCount} 处**${c.samples.fluffWords?.length ? `（${c.samples.fluffWords.join('、')}）` : ''}`)
    if (audit.ragSummary) {
      lines.push(`- RAG 语义切块：共切出 **${audit.ragSummary.totalChunks}** 块，理想块占比 **${Math.round(audit.ragSummary.idealRatio * 100)}%**，超长未分节块 **${audit.ragSummary.oversizedChunks}** 个，平均 **${audit.ragSummary.avgChunkChars}** 字/块`)
    }
    lines.push('')
  }

  lines.push('## 六、11 大国内外搜索与 AI 爬虫实测矩阵')
  lines.push('')
  lines.push('| 爬虫名称 | 对应 AI 生态 | 端型 | 状态码 | TTFB | 返回字节 | 拦截/异常 |')
  lines.push('| :--- | :--- | :-: | :-: | :-: | :-: | :--- |')
  for (const c of audit.crawlers ?? []) {
    lines.push(`| ${c.name} | ${c.ecosystem} | ${c.mobile ? '移动' : '桌面'} | ${c.status ?? 'ERR'} | ${c.ttfbMs}ms | ${c.sizeBytes}B | ${c.blocked ? (c.wafReasons?.join('/') || c.error || '异常') : '正常放行'} |`)
  }
  lines.push('')

  if (audit.aiAnalysis?.text) {
    lines.push('## 七、AI 深度诊断与可执行整改方案')
    lines.push(`> 由 DSH 已配置模型 \`${audit.aiAnalysis.provider}/${audit.aiAnalysis.model}\` 基于上述实测数据生成（${audit.aiAnalysis.generatedAt}）`)
    lines.push('')
    lines.push(audit.aiAnalysis.text)
    lines.push('')
  }

  if (audit.retrievalSim?.structured) {
    const sim = audit.retrievalSim.structured
    lines.push('## 八、AI 搜索引擎模拟召回与幻觉风险评测')
    lines.push(`> 模拟总评（预估召回分 **${sim.estimatedRecallScore ?? '-'}/100**）：${sim.overallVerdict || ''}`)
    lines.push('')
    for (const q of sim.simulatedQueries ?? []) {
      lines.push(`- **提问**：${q.query}（意图：${q.intent}｜可答度：${q.answerability}）`)
      if (q.matchedSnippet) lines.push(`  - 可引用原句：${q.matchedSnippet}`)
      lines.push(`  - 信息盲区：${q.gap}`)
    }
    lines.push('')
  }

  return lines.join('\n')
}

/** 生成独立单文件 HTML 交付报告（含 SVG 五维雷达图、严格评分熔断审计轨、六大 AI 平台卡与可折叠即用修复代码包） */
export function buildHtmlReport(audit) {
  const scoreColor =
    audit.grade === 'A' ? '#16a34a' : audit.grade === 'B' ? '#2563eb' : audit.grade === 'C' ? '#d97706' : audit.grade === 'D' ? '#ea580c' : '#dc2626'
  const ttfbP50 = audit.ttfb?.p50Ms ?? audit.ttfb?.avgMs ?? '-'
  const radarSvg = buildRadarSvg(audit.pillars)
  const fixPack = buildFixPack(audit)

  const breakdownHtml = audit.scoreBreakdown
    ? `<div class="bd-box">
        <div class="bd-row">
          <span>五维基础加权分：<strong>${audit.scoreBreakdown.baseWeighted}</strong></span>
          <span>P0 叠加扣分：<strong style="color:#f87171">-${audit.scoreBreakdown.p0Penalty}</strong></span>
          <span>P1 叠加扣分：<strong style="color:#fbbf24">-${audit.scoreBreakdown.p1Penalty}</strong></span>
          <span>红线总分封顶：<strong>${audit.scoreBreakdown.appliedCap !== null && audit.scoreBreakdown.appliedCap !== undefined ? `≤ ${audit.scoreBreakdown.appliedCap} 分` : '未触发'}</strong></span>
          <span>最终定级：<strong style="color:${scoreColor}">${audit.score} 分（${escapeHtml(audit.grade)} 级）</strong></span>
        </div>
        ${audit.scoreBreakdown.hardCaps?.length ? `<ul class="bd-caps">${audit.scoreBreakdown.hardCaps.map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>` : '<div class="sub" style="margin-top:6px">未触发任何维度封顶或总分红线熔断。</div>'}
      </div>`
    : ''

  const pillarBarsHtml = (audit.pillars ?? [])
    .map((p) => {
      const c = p.score >= 80 ? '#16a34a' : p.score >= 55 ? '#d97706' : '#dc2626'
      return `<div class="pillar-row">
        <div class="pillar-top">
          <span><strong>${escapeHtml(p.name)}</strong> <small class="muted">(${p.weight}% · ${escapeHtml(p.standard)})</small></span>
          <strong style="color:${c}">${p.score} / 100</strong>
        </div>
        <div class="bar-bg"><i style="width:${p.score}%;background:${c}"></i></div>
        <div class="pillar-sub">${escapeHtml(p.summary)}</div>
      </div>`
    })
    .join('\n')

  const platformHtml = (audit.platformReadiness ?? [])
    .map((pl) => {
      const c = pl.score >= 80 ? '#16a34a' : pl.score >= 55 ? '#d97706' : '#dc2626'
      return `<div class="plat-card ${pl.level}">
        <div class="plat-top">
          <span><strong>${escapeHtml(pl.name)}</strong> <span class="tag">${escapeHtml(pl.group)}</span></span>
          <span class="plat-score" style="color:${c}">${pl.score}</span>
        </div>
        <div class="bar-bg"><i style="width:${pl.score}%;background:${c}"></i></div>
        <div class="plat-blocker"><strong>卡点：</strong>${escapeHtml(pl.blocker)}</div>
        <div class="plat-tip">${escapeHtml(pl.tip)}</div>
      </div>`
    })
    .join('\n')

  const checklistHtml = (audit.checklist ?? [])
    .map((c) => {
      const b = STATUS_BADGE_HTML[c.status] || { label: c.status, cls: 'warn' }
      return `<div class="check-card ${b.cls}">
        <div class="check-top">
          <span>#${c.no} ${escapeHtml(c.name)}</span>
          <span class="pill ${b.cls}">${b.label}</span>
        </div>
        <div class="check-desc">${escapeHtml(c.summary)}</div>
      </div>`
    })
    .join('\n')

  const findingsHtml = audit.findings?.length
    ? audit.findings
        .map(
          (f) => `<div class="finding ${f.severity.toLowerCase()}">
          <div class="finding-head">
            <span class="sev ${f.severity.toLowerCase()}">${escapeHtml(f.severity)}</span>
            <span class="finding-cat">${escapeHtml(f.category)}</span>
            <h3>${escapeHtml(f.title)}</h3>
          </div>
          <p><strong>定位：</strong>${escapeHtml(f.detail)}</p>
          <p><strong>建议：</strong>${escapeHtml(f.fix)}</p>
          ${f.curlCmd ? `<pre class="code-block"><code>${escapeHtml(f.curlCmd)}</code></pre>` : ''}
        </div>`,
        )
        .join('\n')
    : '<p class="muted">未发现明显 GEO 技术问题。</p>'

  const crawlerRows = (audit.crawlers ?? [])
    .map(
      (c) => `<tr>
      <td><strong>${escapeHtml(c.name)}</strong></td>
      <td>${escapeHtml(c.ecosystem)}</td>
      <td>${c.mobile ? '移动' : '桌面'}</td>
      <td>${escapeHtml(String(c.status ?? 'ERR'))}</td>
      <td>${c.ttfbMs}ms</td>
      <td>${Number(c.sizeBytes).toLocaleString()}B</td>
      <td><span class="pill ${c.blocked ? 'fail' : 'pass'}">${c.blocked ? escapeHtml(c.wafReasons?.join('/') || c.error || '异常') : '正常'}</span></td>
    </tr>`,
    )
    .join('\n')

  const ragChunksHtml = (audit.ragSummary?.sampleChunks ?? [])
    .slice(0, 8)
    .map(
      (ch) => `<div class="chunk-card ${ch.quality}">
        <div class="chunk-head">
          <strong>${escapeHtml(ch.heading)}</strong>
          <span class="pill ${ch.quality === 'ideal' ? 'pass' : ch.quality === 'oversized' ? 'fail' : 'warn'}">${ch.charLen} 字 · ${ch.quality === 'ideal' ? '理想切块' : ch.quality === 'oversized' ? '过长需拆分' : '偏短碎片'}</span>
        </div>
        <div class="chunk-text">${escapeHtml(ch.preview)}</div>
      </div>`,
    )
    .join('\n')

  const fixPackHtml = fixPack.files
    .map(
      (f) => `<details class="fix-item">
        <summary><strong>${escapeHtml(f.filename)}</strong> — <span class="muted">${escapeHtml(f.title)}</span></summary>
        <pre class="code-block"><code>${escapeHtml(f.content)}</code></pre>
      </details>`,
    )
    .join('\n')

  const aiHtml = audit.aiAnalysis?.text
    ? `<section class="panel">
        <h2>AI 深度诊断与落地整改方案</h2>
        <p class="sub">模型复用自 DSH：<code>${escapeHtml(audit.aiAnalysis.provider)}/${escapeHtml(audit.aiAnalysis.model)}</code> · 生成于 ${escapeHtml(audit.aiAnalysis.generatedAt)}</p>
        <div class="ai-body">${renderSimpleMarkdown(audit.aiAnalysis.text)}</div>
      </section>`
    : ''

  const simHtml = audit.retrievalSim?.structured
    ? `<section class="panel">
        <h2>AI 搜索引擎模拟 RAG 召回与幻觉风险评测</h2>
        <p class="sub">${escapeHtml(audit.retrievalSim.structured.overallVerdict || '')}（预估召回分：<strong>${audit.retrievalSim.structured.estimatedRecallScore ?? '-'}/100</strong>）</p>
        ${(audit.retrievalSim.structured.simulatedQueries ?? [])
          .map(
            (q) => `<div class="finding ${q.answerability === 'high' ? 'p2' : q.answerability === 'partial' ? 'p1' : 'p0'}">
            <div class="finding-head"><span class="sev ${q.answerability === 'high' ? 'p2' : q.answerability === 'partial' ? 'p1' : 'p0'}">${escapeHtml(q.answerability)}</span><h3>${escapeHtml(q.query)}</h3></div>
            ${q.matchedSnippet ? `<p><strong>可引用原句：</strong>${escapeHtml(q.matchedSnippet)}</p>` : ''}
            <p><strong>信息盲区：</strong>${escapeHtml(q.gap)}</p>
          </div>`,
          )
          .join('\n')}
      </section>`
    : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>GEO 五维权威体检报告 - ${escapeHtml(audit.domain)}</title>
<style>
  :root{--bg:#0b1120;--card:#131c31;--card2:#0f172a;--fg:#f1f5f9;--fg2:#94a3b8;--line:#26334d;--pass:#16a34a;--warn:#d97706;--fail:#dc2626;--accent:#3b82f6}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:28px 16px}
  .wrap{max-width:1100px;margin:0 auto}
  .hero{background:linear-gradient(135deg,#172542,#0f172a);border:1px solid var(--line);border-radius:18px;padding:26px 28px;display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;margin-bottom:20px}
  .hero h1{margin:0 0 6px;font-size:24px}
  .sub,.muted{color:var(--fg2);font-size:13px}
  .score-box{text-align:center;min-width:136px;padding:16px 22px;border-radius:14px;background:rgba(255,255,255,.04);border:2px solid ${scoreColor}}
  .score-num{font-size:44px;font-weight:800;line-height:1;color:${scoreColor}}
  .score-grade{font-size:13px;color:var(--fg2);margin-top:6px}
  .stats{display:flex;gap:10px;flex-wrap:wrap;margin-top:12px}
  .stat{background:rgba(255,255,255,.05);padding:5px 11px;border-radius:8px;font-size:12px}
  .panel{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:22px;margin-bottom:18px}
  .panel h2{margin:0 0 14px;font-size:18px}
  .pillar-layout{display:grid;grid-template-columns:320px 1fr;gap:22px;align-items:center}
  @media(max-width:820px){.pillar-layout{grid-template-columns:1fr}}
  .radar-wrap{display:flex;justify-content:center;align-items:center;background:var(--card2);border:1px solid var(--line);border-radius:12px;padding:8px}
  .pillar-row{margin-bottom:12px}
  .pillar-top{display:flex;justify-content:space-between;gap:8px;font-size:13px;margin-bottom:4px}
  .pillar-sub{font-size:12px;color:var(--fg2);margin-top:4px}
  .bar-bg{height:7px;border-radius:999px;background:rgba(148,163,184,.18);overflow:hidden}
  .bar-bg > i{display:block;height:100%;border-radius:999px}
  .plat-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
  .plat-card{background:var(--card2);border:1px solid var(--line);border-radius:12px;padding:13px 15px}
  .plat-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:7px}
  .plat-score{font-size:20px;font-weight:800}
  .tag{font-size:11px;padding:1px 6px;border-radius:5px;background:rgba(59,130,246,.16);color:#93c5fd;margin-left:5px}
  .plat-blocker{font-size:12.5px;margin-top:8px}
  .plat-tip{font-size:12px;color:var(--fg2);margin-top:4px}
  .check-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(235px,1fr));gap:10px}
  .check-card{background:var(--card2);border:1px solid var(--line);border-left:4px solid var(--line);border-radius:10px;padding:11px 13px}
  .check-card.pass{border-left-color:var(--pass)}
  .check-card.warn{border-left-color:var(--warn)}
  .check-card.fail{border-left-color:var(--fail)}
  .check-top{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;font-weight:600;font-size:13px}
  .check-desc{font-size:12px;color:var(--fg2)}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600}
  .pill.pass{background:rgba(22,163,74,.2);color:#4ade80}
  .pill.warn{background:rgba(217,119,6,.2);color:#fbbf24}
  .pill.fail{background:rgba(220,38,38,.22);color:#f87171}
  .finding{border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:10px;padding:13px 16px;margin-bottom:11px;background:var(--card2)}
  .finding.p0{border-left-color:var(--fail)}
  .finding.p1{border-left-color:var(--warn)}
  .finding-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px}
  .finding-head h3{margin:0;font-size:14.5px}
  .sev{padding:2px 8px;border-radius:6px;font-size:11px;font-weight:700}
  .sev.p0{background:var(--fail);color:#fff}
  .sev.p1{background:var(--warn);color:#fff}
  .sev.p2{background:var(--accent);color:#fff}
  .finding-cat{font-size:12px;color:var(--fg2)}
  .finding p{margin:5px 0;font-size:13px}
  .chunk-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}
  .chunk-card{background:var(--card2);border:1px solid var(--line);border-radius:10px;padding:11px 13px}
  .chunk-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;font-size:12.5px}
  .chunk-text{font-size:12px;color:var(--fg2)}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left}
  th{color:var(--fg2);font-weight:600;background:rgba(15,23,42,.5)}
  .code-block{background:#020617;color:#e2e8f0;padding:10px 12px;border-radius:8px;overflow:auto;font:12px/1.5 Consolas,monospace;border:1px solid var(--line);margin:8px 0 0}
  code{background:rgba(148,163,184,.16);padding:1px 5px;border-radius:4px;font-family:Consolas,monospace;font-size:12px}
  .code-block code{background:none;padding:0}
  .fix-item{background:var(--card2);border:1px solid var(--line);border-radius:10px;padding:10px 14px;margin-bottom:10px}
  .fix-item summary{cursor:pointer;font-size:13.5px}
  .ai-body .ai-h2,.ai-body .ai-h3{margin:16px 0 8px;color:#93c5fd}
  .ai-list{margin:6px 0 10px;padding-left:20px}
  .ai-p{margin:6px 0}
  .bd-box{margin-top:14px;padding:12px 14px;border-radius:10px;background:var(--card2);border:1px solid var(--line)}
  .bd-row{display:flex;gap:14px;flex-wrap:wrap;font-size:12.5px}
  .bd-caps{margin:8px 0 0;padding-left:18px;font-size:12px;color:#fca5a5}
  footer{text-align:center;color:var(--fg2);font-size:12px;margin-top:24px}
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <div>
      <h1>GEO 权威五维官网体检报告 · ${escapeHtml(audit.domain)}</h1>
      <div class="sub">检测地址：${escapeHtml(audit.targetUrl)} ｜ 服务器：${escapeHtml(audit.server || '未知')} ｜ 耗时：${(audit.durationMs / 1000).toFixed(1)}s</div>
      <div class="sub">评测标准：Princeton GEO × RAG 切块工程 × Google E-E-A-T × llmstxt.org × 六大 AI 生态</div>
      <div class="stats">
        <span class="stat">P0 致命：<strong>${audit.summaryCounts.P0}</strong></span>
        <span class="stat">P1 重要：<strong>${audit.summaryCounts.P1}</strong></span>
        <span class="stat">P2 优化：<strong>${audit.summaryCounts.P2}</strong></span>
        <span class="stat">TTFB P50：<strong>${ttfbP50}ms</strong></span>
        ${audit.stability ? `<span class="stat">稳定性：<strong>${audit.stability.confidence === 'high' ? '高置信(零漂移)' : '中置信'}</strong></span>` : ''}
        ${audit.sitemapScan ? `<span class="stat">Sitemap 预渲染：<strong>${audit.sitemapScan.okCount}/${audit.sitemapScan.scannedCount}</strong></span>` : ''}
      </div>
    </div>
    <div class="score-box">
      <div class="score-num">${audit.score}</div>
      <div class="score-grade">严格评级 ${escapeHtml(audit.grade)} 级</div>
    </div>
  </div>

  <section class="panel">
    <h2>五大权威 GEO 评测维度与严格评分审计轨</h2>
    <div class="pillar-layout">
      <div class="radar-wrap">${radarSvg}</div>
      <div>${pillarBarsHtml}</div>
    </div>
    ${breakdownHtml}
  </section>

  <section class="panel">
    <h2>六大主流 AI 平台生态适配度</h2>
    <div class="plat-grid">${platformHtml}</div>
  </section>

  <section class="panel">
    <h2>八项 GEO 快速自检</h2>
    <div class="check-grid">${checklistHtml}</div>
  </section>

  <section class="panel">
    <h2>问题定位与可执行建议（共 ${audit.findings.length} 项）</h2>
    ${findingsHtml}
  </section>

  ${ragChunksHtml ? `<section class="panel"><h2>AI 爬虫视角 RAG 语义切块抽样（理想块占比 ${Math.round((audit.ragSummary?.idealRatio ?? 0) * 100)}%）</h2><div class="chunk-grid">${ragChunksHtml}</div></section>` : ''}

  <section class="panel">
    <h2>11 大国内外搜索与 AI 爬虫实测矩阵</h2>
    <div style="overflow:auto">
      <table>
        <thead><tr><th>爬虫名称</th><th>对应 AI 生态</th><th>端型</th><th>状态码</th><th>TTFB</th><th>响应体积</th><th>状态</th></tr></thead>
        <tbody>${crawlerRows}</tbody>
      </table>
    </div>
  </section>

  ${aiHtml}
  ${simHtml}

  <section class="panel">
    <h2>即插即用 GEO 修复代码包（点击展开复制交付给开发）</h2>
    ${fixPackHtml}
  </section>

  <footer>由 DeepSeek Harness · GEO 官网体检专家 v2.1（dsh-plugin-geo-audit · 严格标尺 + 零漂移引擎）生成</footer>
</div>
</body>
</html>`
}

function safeFileStem(domain) {
  return String(domain ?? 'site').replace(/[^a-zA-Z0-9.-]/g, '_').slice(0, 60)
}

export function exportReportFiles(audit, { dir, format = 'both' }) {
  fs.mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().slice(0, 10)
  const stem = `GEO体检_${safeFileStem(audit.domain)}_${stamp}_${audit.id.slice(-4)}`
  const written = []

  if (format === 'markdown' || format === 'both') {
    const mdPath = path.join(dir, `${stem}.md`)
    fs.writeFileSync(mdPath, buildMarkdownReport(audit), 'utf8')
    written.push({ format: 'markdown', name: path.basename(mdPath), path: mdPath })
  }
  if (format === 'html' || format === 'both') {
    const htmlPath = path.join(dir, `${stem}.html`)
    fs.writeFileSync(htmlPath, buildHtmlReport(audit), 'utf8')
    written.push({ format: 'html', name: path.basename(htmlPath), path: htmlPath })
  }
  return written
}
