/**
 * GEO 官网体检专家 v2.1 — DeepSeek Harness (DSH) Host 半侧入口。
 *
 * 能力装配：
 * 1. 挂载 `/geo-audit/*` 前缀路由到 DSH 宿主 webServer（复用 connection 鉴权）
 * 2. 零漂移确定性探测引擎 + 严格 A–F 五级评分与红线熔断封顶
 * 3. 复用 DSH 已有模型配置（`ctx.get('llm')` + `ctx.get('agentDefaultModel')`），提供五维 AI 诊断、AI 召回模拟与多轮追问
 * 4. 提供即插即用 Fix-Pack 修复代码包生成与多站横向对比 API
 * 5. 注册 6 个 DSH 对话 AI 工具、内置技能 geo-site-audit 与 `/geo` 斜杠命令
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditSinglePage, auditSite, compareSites } from './lib/auditor.js'
import { buildFixPack, writeFixPackFiles } from './lib/fix-pack.js'
import {
  askGeoFollowup,
  generateGeoDiagnosis,
  getDefaultModelSelection,
  listDshModels,
  simulateAiRetrieval,
} from './lib/llm-bridge.js'
import { exportReportFiles } from './lib/report.js'
import { createStore } from './lib/store.js'
import { buildToolOptions, registerSkill, registerTools } from './lib/tools.js'

export const name = 'geo-audit-panel'
export const VERSION = '2.1.0'
export const ROUTE_PREFIX = '/geo-audit'
export const inject = ['webServer', 'connection']

const SKILL_DIR = fileURLToPath(new URL('./skill/', import.meta.url))
const MAX_JSON_BYTES = 512 * 1024

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(data))
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_JSON_BYTES) throw Object.assign(new Error('请求体过大'), { status: 413 })
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求体不是有效 JSON'), { status: 400 })
  }
}

function openLocalPath(filePath, reveal = false) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['explorer.exe', reveal ? [`/select,${filePath}`] : [filePath]]
      : process.platform === 'darwin'
        ? ['open', reveal ? ['-R', filePath] : [filePath]]
        : ['xdg-open', [reveal ? path.dirname(filePath) : filePath]]
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch { /* ignore */ }
}

export function checkRequestAuth(ctx, req) {
  const connection = ctx?.get?.('connection') ?? ctx?.connection
  if (typeof connection?.requestRejection !== 'function') return undefined
  return connection.requestRejection({ headers: req.headers })
}

export function createGeoAuditController(ctx, config = {}) {
  const store = createStore(config.dataDir)
  const defaultMaxSitemap = Number(config.maxSitemapUrls) || 300
  const concurrency = Number(config.concurrency) || 5

  const runtime = {
    job: null,
    jobAbort: null,
    aiJob: null,
    aiAbort: null,
    simJob: null,
    simAbort: null,
    activeAuditId: null,
    lastComparison: null,
  }

  function currentPreferredModel() {
    return store.readSettings().modelOverride
  }

  function publicState() {
    const settings = store.readSettings()
    const history = store.listAudits()
    const defaultSel = getDefaultModelSelection(ctx)
    const activeAuditId = runtime.activeAuditId || history[0]?.id || null
    return {
      ok: true,
      version: VERSION,
      activeAuditId,
      job: runtime.job,
      aiJob: runtime.aiJob,
      simJob: runtime.simJob,
      history,
      reports: store.listReports().slice(0, 25),
      lastComparison: runtime.lastComparison,
      model: {
        override: settings.modelOverride,
        dshDefault: defaultSel,
        effective: settings.modelOverride ?? defaultSel,
        llmReady: Boolean(ctx?.get?.('llm') ?? ctx?.llm),
      },
    }
  }

  function startAiDiagnosis(auditId, { focusNote = '', preferred = null } = {}) {
    if (runtime.aiJob?.status === 'running') {
      throw Object.assign(new Error('已有 AI 深度诊断正在生成中，请稍候。'), { status: 409 })
    }
    const audit = store.loadAudit(auditId)
    if (!audit) throw Object.assign(new Error('未找到对应的体检记录'), { status: 404 })

    const abort = new AbortController()
    runtime.aiAbort = abort
    runtime.aiJob = {
      auditId,
      status: 'running',
      startedAt: Date.now(),
      streamText: '',
      provider: null,
      model: null,
      error: null,
    }

    const useModel = preferred ?? currentPreferredModel()
    ;(async () => {
      try {
        const res = await generateGeoDiagnosis(ctx, audit, {
          preferred: useModel,
          focusNote,
          signal: abort.signal,
          onDelta: (delta) => {
            if (runtime.aiJob && runtime.aiJob.auditId === auditId) {
              runtime.aiJob.streamText += delta
            }
          },
        })
        audit.aiAnalysis = {
          text: res.text,
          provider: res.provider,
          model: res.model,
          focusNote,
          generatedAt: new Date().toISOString(),
        }
        store.saveAudit(audit)
        runtime.aiJob = {
          auditId,
          status: 'done',
          startedAt: runtime.aiJob.startedAt,
          finishedAt: Date.now(),
          streamText: res.text,
          provider: res.provider,
          model: res.model,
          error: null,
        }
      } catch (err) {
        runtime.aiJob = {
          auditId,
          status: abort.signal.aborted ? 'cancelled' : 'error',
          startedAt: runtime.aiJob?.startedAt ?? Date.now(),
          finishedAt: Date.now(),
          streamText: runtime.aiJob?.streamText ?? '',
          error: err?.message ?? String(err),
        }
      } finally {
        if (runtime.aiAbort === abort) runtime.aiAbort = null
      }
    })()

    return runtime.aiJob
  }

  function startRetrievalSim(auditId, { preferred = null } = {}) {
    if (runtime.simJob?.status === 'running') {
      throw Object.assign(new Error('已有 AI 召回模拟正在运行，请稍候。'), { status: 409 })
    }
    const audit = store.loadAudit(auditId)
    if (!audit) throw Object.assign(new Error('未找到对应的体检记录'), { status: 404 })

    const abort = new AbortController()
    runtime.simAbort = abort
    runtime.simJob = {
      auditId,
      status: 'running',
      startedAt: Date.now(),
      error: null,
    }

    const useModel = preferred ?? currentPreferredModel()
    ;(async () => {
      try {
        const sim = await simulateAiRetrieval(ctx, audit, { preferred: useModel, signal: abort.signal })
        audit.retrievalSim = sim
        store.saveAudit(audit)
        runtime.simJob = {
          auditId,
          status: 'done',
          startedAt: runtime.simJob.startedAt,
          finishedAt: Date.now(),
          provider: sim.provider,
          model: sim.model,
          error: null,
        }
      } catch (err) {
        runtime.simJob = {
          auditId,
          status: abort.signal.aborted ? 'cancelled' : 'error',
          startedAt: runtime.simJob?.startedAt ?? Date.now(),
          finishedAt: Date.now(),
          error: err?.message ?? String(err),
        }
      } finally {
        if (runtime.simAbort === abort) runtime.simAbort = null
      }
    })()

    return runtime.simJob
  }

  function startSiteAuditJob({ url, mode = 'full', maxSitemapUrls, autoAi = false, focusNote = '' }) {
    if (runtime.job?.status === 'running') {
      throw Object.assign(new Error('已有检测任务正在运行，请等待完成或先取消。'), { status: 409 })
    }
    const cleanUrl = String(url ?? '').trim()
    if (!cleanUrl) throw Object.assign(new Error('请输入要检测的官网网址'), { status: 400 })

    const abort = new AbortController()
    runtime.jobAbort = abort
    runtime.job = {
      url: cleanUrl,
      mode: mode === 'quick' ? 'quick' : 'full',
      status: 'running',
      stage: 'init',
      pct: 5,
      message: `准备检测 ${cleanUrl}…`,
      startedAt: Date.now(),
      auditId: null,
      error: null,
    }

    ;(async () => {
      try {
        const audit = await auditSite(cleanUrl, {
          mode: runtime.job.mode,
          maxSitemapUrls: Math.max(10, Math.min(1000, Number(maxSitemapUrls) || defaultMaxSitemap)),
          concurrency,
          signal: abort.signal,
          onProgress: ({ stage, pct, message }) => {
            if (runtime.job) {
              runtime.job.stage = stage
              runtime.job.pct = pct
              runtime.job.message = message
            }
          },
        })
        store.saveAudit(audit)
        runtime.activeAuditId = audit.id
        runtime.job = {
          ...runtime.job,
          status: 'done',
          pct: 100,
          message: `五维体检完成：综合得分 ${audit.score}/100（${audit.grade} 级）`,
          finishedAt: Date.now(),
          auditId: audit.id,
        }
        if (autoAi && (ctx?.get?.('llm') ?? ctx?.llm)) {
          try { startAiDiagnosis(audit.id, { focusNote }) } catch { /* ignore */ }
        }
      } catch (err) {
        runtime.job = {
          ...runtime.job,
          status: abort.signal.aborted ? 'cancelled' : 'error',
          finishedAt: Date.now(),
          error: err?.message ?? String(err),
          message: abort.signal.aborted ? '已取消检测' : `检测失败：${err?.message ?? err}`,
        }
      } finally {
        if (runtime.jobAbort === abort) runtime.jobAbort = null
      }
    })()

    return runtime.job
  }

  async function handleRequest(req, res) {
    const rejection = checkRequestAuth(ctx, req)
    if (rejection) {
      sendJson(res, rejection, { ok: false, error: '未授权请求' })
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sub = parsed.pathname.replace(/^\/geo-audit\/?/, '').replace(/^\/+|\/+$/g, '')

    if (sub === 'ping' && method === 'GET') {
      sendJson(res, 200, { ok: true, plugin: name, version: VERSION })
      return
    }
    if (sub === 'state' && method === 'GET') {
      sendJson(res, 200, publicState())
      return
    }
    if (sub === 'models' && method === 'GET') {
      const catalog = await listDshModels(ctx)
      const settings = store.readSettings()
      sendJson(res, 200, { ok: true, ...catalog, override: settings.modelOverride })
      return
    }
    if (sub === 'model' && method === 'POST') {
      const body = await readJsonBody(req)
      const provider = String(body?.provider ?? '').trim()
      const model = String(body?.model ?? '').trim()
      const saved = store.saveSettings({
        modelOverride: provider && model ? { provider, model } : null,
      })
      sendJson(res, 200, { ok: true, modelOverride: saved.modelOverride })
      return
    }
    if (sub === 'run' && method === 'POST') {
      const body = await readJsonBody(req)
      const job = startSiteAuditJob(body)
      sendJson(res, 200, { ok: true, job })
      return
    }
    if (sub === 'cancel' && method === 'POST') {
      runtime.jobAbort?.abort()
      runtime.aiAbort?.abort()
      runtime.simAbort?.abort()
      sendJson(res, 200, { ok: true })
      return
    }
    if (sub === 'page' && method === 'POST') {
      const body = await readJsonBody(req)
      const result = await auditSinglePage(body?.url)
      sendJson(res, 200, { ok: true, page: result })
      return
    }
    if (sub === 'compare' && method === 'POST') {
      const body = await readJsonBody(req)
      const urls = Array.isArray(body?.urls) ? body.urls.map((u) => String(u).trim()).filter(Boolean) : []
      if (urls.length < 2) throw Object.assign(new Error('请至少提供 2 个网址进行对比'), { status: 400 })
      const cmp = await compareSites(urls)
      for (const r of cmp.results) {
        if (r.ok && r.audit) store.saveAudit(r.audit)
      }
      runtime.lastComparison = {
        comparedAt: cmp.comparedAt,
        rows: cmp.results.map((r) =>
          r.ok
            ? {
                ok: true,
                id: r.audit.id,
                domain: r.audit.domain,
                targetUrl: r.audit.targetUrl,
                score: r.audit.score,
                grade: r.audit.grade,
                scoreBreakdown: r.audit.scoreBreakdown,
                ttfbP50Ms: r.audit.ttfb?.p50Ms ?? r.audit.ttfb?.avgMs,
                ttfbAvgMs: r.audit.ttfb?.avgMs,
                stability: r.audit.stability,
                summaryCounts: r.audit.summaryCounts,
                pillars: r.audit.pillars,
                platformReadiness: r.audit.platformReadiness,
              }
            : { ok: false, url: r.url, error: r.error },
        ),
      }
      sendJson(res, 200, { ok: true, comparison: runtime.lastComparison })
      return
    }

    const auditMatch = /^audits\/([a-zA-Z0-9_-]+)(?:\/(analyze|simulate|ask|export|fixpack(?:\/export)?))?$/.exec(sub)
    if (auditMatch) {
      const [, auditId, action] = auditMatch
      if (!action && method === 'GET') {
        const audit = store.loadAudit(auditId)
        if (!audit) {
          sendJson(res, 404, { ok: false, error: '未找到该体检记录' })
          return
        }
        runtime.activeAuditId = audit.id
        sendJson(res, 200, { ok: true, audit })
        return
      }
      if (!action && method === 'DELETE') {
        const removed = store.deleteAudit(auditId)
        if (runtime.activeAuditId === auditId) runtime.activeAuditId = null
        sendJson(res, 200, { ok: true, removed })
        return
      }
      if (action === 'analyze' && method === 'POST') {
        const body = await readJsonBody(req)
        const aiJob = startAiDiagnosis(auditId, {
          focusNote: String(body?.focusNote ?? '').trim(),
          preferred: body?.preferred ?? null,
        })
        sendJson(res, 200, { ok: true, aiJob })
        return
      }
      if (action === 'simulate' && method === 'POST') {
        const body = await readJsonBody(req)
        const simJob = startRetrievalSim(auditId, { preferred: body?.preferred ?? null })
        sendJson(res, 200, { ok: true, simJob })
        return
      }
      if (action === 'fixpack' && method === 'GET') {
        const audit = store.loadAudit(auditId)
        if (!audit) {
          sendJson(res, 404, { ok: false, error: '未找到该体检记录' })
          return
        }
        sendJson(res, 200, { ok: true, fixPack: buildFixPack(audit) })
        return
      }
      if (action === 'fixpack/export' && method === 'POST') {
        const audit = store.loadAudit(auditId)
        if (!audit) {
          sendJson(res, 404, { ok: false, error: '未找到该体检记录' })
          return
        }
        const saved = writeFixPackFiles(audit, store.reportsDir)
        openLocalPath(saved.dir, false)
        sendJson(res, 200, { ok: true, dir: saved.dir, files: saved.files })
        return
      }
      if (action === 'ask' && method === 'POST') {
        const body = await readJsonBody(req)
        const question = String(body?.question ?? '').trim()
        if (!question) throw Object.assign(new Error('请输入要追问的问题'), { status: 400 })
        const audit = store.loadAudit(auditId)
        if (!audit) throw Object.assign(new Error('未找到该体检记录'), { status: 404 })
        const history = Array.isArray(audit.qaHistory) ? audit.qaHistory : []
        const answer = await askGeoFollowup(ctx, audit, history, question, {
          preferred: currentPreferredModel(),
          signal: AbortSignal.timeout(120_000),
        })
        const nextHistory = [
          ...history,
          { role: 'user', content: question, ts: Date.now() },
          { role: 'assistant', content: answer.text, provider: answer.provider, model: answer.model, ts: Date.now() },
        ].slice(-20)
        audit.qaHistory = nextHistory
        store.saveAudit(audit)
        sendJson(res, 200, { ok: true, answer, qaHistory: nextHistory })
        return
      }
      if (action === 'export' && method === 'POST') {
        const body = await readJsonBody(req)
        const audit = store.loadAudit(auditId)
        if (!audit) throw Object.assign(new Error('未找到该体检记录'), { status: 404 })
        const format = ['markdown', 'html', 'both'].includes(body?.format) ? body.format : 'both'
        const files = exportReportFiles(audit, { dir: store.reportsDir, format })
        sendJson(res, 200, { ok: true, files, reports: store.listReports().slice(0, 25) })
        return
      }
    }

    if (sub === 'reports/open' && method === 'POST') {
      const body = await readJsonBody(req)
      const fullPath = store.resolveReportPath(body?.name)
      openLocalPath(fullPath, Boolean(body?.reveal))
      sendJson(res, 200, { ok: true, path: fullPath })
      return
    }

    sendJson(res, 404, { ok: false, error: '接口不存在' })
  }

  function dispose() {
    runtime.jobAbort?.abort()
    runtime.aiAbort?.abort()
    runtime.simAbort?.abort()
  }

  return {
    store,
    runtime,
    publicState,
    startSiteAuditJob,
    startAiDiagnosis,
    startRetrievalSim,
    handleRequest,
    dispose,
  }
}

export function apply(ctx, config = {}) {
  const controller = createGeoAuditController(ctx, config)

  ctx.effect(() => {
    const webServer = ctx.get?.('webServer') ?? ctx.webServer
    if (typeof webServer?.register !== 'function') return () => controller.dispose()
    const unregister = webServer.register({
      kind: 'prefix',
      path: ROUTE_PREFIX,
      handler: async (req, res) => {
        try {
          await controller.handleRequest(req, res)
        } catch (err) {
          if (!res.headersSent) {
            sendJson(res, err?.status || 500, { ok: false, error: err?.message ?? String(err) })
          }
        }
      },
    })
    return () => {
      try { unregister?.() } catch { /* ignore */ }
      controller.dispose()
    }
  }, 'geo-audit-panel: web routes')

  const mountTools = (targetCtx) => {
    let disposed = false
    const disposers = []
    targetCtx.effect(() => {
      registerTools(
        targetCtx,
        buildToolOptions({
          ctx: targetCtx,
          store: controller.store,
          config,
          onAuditSaved: (audit) => {
            controller.runtime.activeAuditId = audit.id
          },
        }),
      )
        .then((list) => {
          if (disposed) list.forEach((d) => d())
          else disposers.push(...list)
        })
        .catch((err) => console.error('[geo-audit-panel] register tools failed:', err?.message ?? err))
      return () => {
        disposed = true
        for (const d of disposers.reverse()) {
          try { d() } catch { /* ignore */ }
        }
      }
    }, 'geo-audit-panel: ai tools')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['tools'], mountTools)
  else mountTools(ctx)

  const mountSkill = (targetCtx) => {
    targetCtx.effect(() => registerSkill(targetCtx, SKILL_DIR), 'geo-audit-panel: bundled skill')
  }
  if (typeof ctx.inject === 'function') ctx.inject(['skills'], mountSkill)
  else mountSkill(ctx)

  const mountCommand = (targetCtx) => {
    const commands = targetCtx.get?.('commands') ?? targetCtx.commands
    if (typeof commands?.register !== 'function') return
    targetCtx.effect(
      () =>
        commands.register({
          name: 'geo',
          description: '对指定官网执行权威五维 GEO 体检：/geo https://example.com [quick|full]',
          input: { hint: '<官网地址> [quick|full]' },
          handler: ({ rawInput }) => {
            const parts = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
            const url = parts[0]
            if (!url) return { kind: 'error', text: '用法：/geo https://example.com [quick|full]' }
            const mode = parts[1] === 'quick' ? 'quick' : 'full'
            try {
              controller.startSiteAuditJob({ url, mode, autoAi: true })
              return {
                kind: 'success',
                text: `已启动 ${url} 的 GEO 五维${mode === 'quick' ? '快速' : '全量'}体检（完成后自动调用 DSH 当前模型生成诊断方案），请在左侧「GEO 体检」面板或右侧栏查看实时进度。`,
              }
            } catch (err) {
              return { kind: 'error', text: err?.message ?? String(err) }
            }
          },
        }),
      'geo-audit-panel: /geo command',
    )
  }
  if (typeof ctx.inject === 'function') ctx.inject(['commands'], mountCommand)
  else mountCommand(ctx)
}

export default { name, inject, apply }
