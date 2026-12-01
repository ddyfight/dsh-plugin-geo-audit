/**
 * GEO 官网体检专家 v2.0 — DeepSeek Harness (DSH) Client 工作台。
 *
 * 6 个视图页签：
 * 1. 五维总览（SVG 五维雷达图 + 五大权威维度 + 六大 AI 平台适配卡 + 八项自检 + P0/P1/P2 问题定位）
 * 2. RAG 与信号（Princeton GEO 可引用度 + E-E-A-T + RAG 语义切块预览 + 11 大爬虫 + 移动吞内页 + Sitemap）
 * 3. AI 深度诊断 & 召回模拟（复用 DSH 模型：专家方案 + 模拟 AI 搜索引擎召回/幻觉风险/Before→After 改写 + 多轮追问）
 * 4. 即用修复代码包（robots.txt / llms.txt / JSON-LD Schema / Nginx / 前端与动画补丁一键复制与导出）
 * 5. 竞品横评 & 单页调试（2-5 站五维横向对比 + 单页 RAG 源码调试器）
 * 6. 历史与报告（历史体检切换 + 一键打开/定位导出的 HTML & Markdown 交付报告）
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-geo-audit',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PLUGIN_ID = 'dsh-plugin-geo-audit'
    const PANEL_ID = 'geo-audit'
    const TAB_ID = `${PLUGIN_ID}/tab`
    const TAB_KIND = 'geoAudit'
    const LABEL = 'GEO 体检'
    const TITLE = 'GEO 官网体检专家'
    const ROUTE_SEG = '/geo-audit'

    function routeBase() {
      try {
        if (typeof document !== 'undefined' && document.baseURI) {
          const u = new URL(document.baseURI)
          if (u.protocol === 'http:' || u.protocol === 'https:') {
            return u.pathname.replace(/\/+$/, '') + ROUTE_SEG
          }
        }
      } catch { /* ignore */ }
      return ROUTE_SEG
    }

    async function api(path, options) {
      const url = `${routeBase()}${path}`
      const res = await fetch(url, {
        method: options?.method ?? 'GET',
        headers: options?.body ? { 'content-type': 'application/json' } : undefined,
        body: options?.body ? JSON.stringify(options.body) : undefined,
        cache: 'no-store',
      })
      const payload = await res.json().catch(() => ({}))
      if (!res.ok || payload?.ok === false) {
        throw new Error(payload?.error ?? `请求失败（HTTP ${res.status}）`)
      }
      return payload
    }

    /* ------------------------------------------------------------------ */
    /* Shared store                                                         */
    /* ------------------------------------------------------------------ */

    const hub = {
      state: {
        connected: null,
        version: '',
        activeAuditId: null,
        activeAudit: null,
        fixPack: null,
        job: null,
        aiJob: null,
        simJob: null,
        history: [],
        reports: [],
        lastComparison: null,
        model: { override: null, dshDefault: null, effective: null, llmReady: false },
        catalog: { available: false, providers: [], defaultSelection: null },
      },
      listeners: new Set(),
      views: 0,
      timer: null,
      inflight: null,
      lastLoadedAuditId: null,

      set(patch) {
        this.state = { ...this.state, ...patch }
        for (const fn of this.listeners) fn(this.state)
      },

      async loadModels() {
        try {
          const res = await api('/models')
          this.set({
            catalog: {
              available: Boolean(res.available),
              providers: res.providers ?? [],
              defaultSelection: res.defaultSelection ?? null,
            },
          })
        } catch { /* ignore */ }
      },

      async loadFixPack(id) {
        if (!id) return
        try {
          const res = await api(`/audits/${encodeURIComponent(id)}/fixpack`)
          this.set({ fixPack: res.fixPack ?? null })
        } catch { /* ignore */ }
      },

      async loadAuditDetail(id, force = false) {
        if (!id) {
          this.lastLoadedAuditId = null
          this.set({ activeAuditId: null, activeAudit: null, fixPack: null })
          return
        }
        if (!force && this.lastLoadedAuditId === id && this.state.activeAudit?.id === id) return
        try {
          const res = await api(`/audits/${encodeURIComponent(id)}`)
          this.lastLoadedAuditId = id
          this.set({ activeAuditId: id, activeAudit: res.audit, fixPack: null })
        } catch { /* ignore */ }
      },

      refresh() {
        if (this.inflight) return this.inflight
        this.inflight = (async () => {
          try {
            const prevJob = this.state.job?.status
            const prevAi = this.state.aiJob?.status
            const prevSim = this.state.simJob?.status
            const payload = await api('/state')
            const finishedAudit = prevJob === 'running' && payload.job?.status === 'done' && payload.job?.auditId
            const finishedAi = prevAi === 'running' && payload.aiJob?.status === 'done'
            const finishedSim = prevSim === 'running' && payload.simJob?.status === 'done'
            const targetId = finishedAudit ? payload.job.auditId : (this.state.activeAuditId || payload.activeAuditId || payload.history?.[0]?.id || null)

            this.set({
              connected: true,
              version: payload.version ?? '',
              job: payload.job ?? null,
              aiJob: payload.aiJob ?? null,
              simJob: payload.simJob ?? null,
              history: payload.history ?? [],
              reports: payload.reports ?? [],
              lastComparison: payload.lastComparison ?? this.state.lastComparison,
              model: payload.model ?? this.state.model,
              activeAuditId: targetId,
            })

            if (targetId && (finishedAudit || finishedAi || finishedSim || this.state.activeAudit?.id !== targetId)) {
              await this.loadAuditDetail(targetId, true)
            }
          } catch {
            this.set({ connected: false })
          } finally {
            this.inflight = null
            this.schedule()
          }
        })()
        return this.inflight
      },

      interval() {
        const { connected, job, aiJob, simJob } = this.state
        if (!connected) return this.views ? 5000 : 30000
        if (job?.status === 'running' || aiJob?.status === 'running' || simJob?.status === 'running') return 900
        return this.views ? 7000 : 20000
      },

      schedule() {
        clearTimeout(this.timer)
        if (!this.listeners.size) return
        this.timer = setTimeout(() => {
          if (typeof document !== 'undefined' && document.hidden) this.schedule()
          else void this.refresh()
        }, this.interval())
      },

      subscribe(listener, { view = false } = {}) {
        this.listeners.add(listener)
        if (view) this.views += 1
        if (this.state.connected === null || view) {
          void this.refresh()
          if (view && !this.state.catalog.providers.length) void this.loadModels()
        } else {
          listener(this.state)
        }
        return () => {
          this.listeners.delete(listener)
          if (view) this.views -= 1
          if (!this.listeners.size) clearTimeout(this.timer)
        }
      },
    }

    function useHub(opts) {
      const [s, setS] = React.useState(hub.state)
      React.useEffect(() => hub.subscribe(setS, opts), [])
      return s
    }

    /* ------------------------------------------------------------------ */
    /* Scoped CSS                                                           */
    /* ------------------------------------------------------------------ */

    const CSS = `
.gap-root{
  --fg:var(--dsw-alias-label-primary,#1f2329);
  --fg2:var(--dsw-alias-label-secondary,#646a73);
  --fg3:var(--dsw-alias-label-tertiary,#8f959e);
  --line:var(--dsw-alias-border-l2,rgba(127,127,127,.22));
  --card:var(--dsw-alias-card-fill,rgba(127,127,127,.06));
  --card-h:var(--dsw-alias-card-fill-hover,rgba(127,127,127,.10));
  --btn:var(--dsw-static-deepseek-500,#4176e6);
  --btn-h:var(--dsw-static-deepseek-600,#3362c7);
  --ok:var(--dsw-alias-state-success-primary,#16a34a);
  --warn:#d97706;
  --err:var(--dsw-alias-state-error-primary,#dc2626);
  color:var(--fg);font-size:13px;line-height:1.55;height:100%;overflow-y:auto;padding:18px 20px 40px;box-sizing:border-box;
}
.gap-root.is-tab{padding:12px 12px 30px}
.gap-wrap{max-width:1120px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.gap-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.gap-title{margin:0;font-size:19px;font-weight:700;display:flex;align-items:center;gap:8px}
.gap-ver{font-size:11px;padding:1px 6px;border-radius:6px;background:rgba(65,118,230,.14);color:var(--btn);font-weight:600}
.gap-sub{margin:3px 0 0;color:var(--fg2);font-size:12.5px}
.gap-model-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 10px}
.gap-model-bar label{font-size:12px;color:var(--fg2);white-space:nowrap}
.gap-select,.gap-input,.gap-textarea{
  background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font-size:13px;outline:none;font-family:inherit;box-sizing:border-box;
}
.gap-select:focus,.gap-input:focus,.gap-textarea:focus{border-color:var(--btn)}
.gap-select option{background:#1e293b;color:#f1f5f9}
.gap-card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.gap-form-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.gap-form-row .gap-input{flex:1;min-width:210px}
.gap-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:7px 13px;border-radius:8px;border:1px solid var(--line);
  background:transparent;color:var(--fg);font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap;transition:background .15s;
}
.gap-btn:hover:not(:disabled){background:var(--card-h)}
.gap-btn.primary{background:var(--btn);border-color:var(--btn);color:#fff}
.gap-btn.primary:hover:not(:disabled){background:var(--btn-h)}
.gap-btn.danger{color:var(--err);border-color:rgba(220,38,38,.35)}
.gap-btn:disabled{opacity:.5;cursor:not-allowed}
.gap-btn.sm{padding:4px 9px;font-size:12px}
.gap-check-inline{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--fg2);cursor:pointer;user-select:none}
.gap-progress{height:6px;border-radius:999px;background:rgba(127,127,127,.18);overflow:hidden;margin-top:8px}
.gap-progress > i{display:block;height:100%;background:var(--btn);transition:width .25s ease}
.gap-tabs{display:flex;gap:6px;border-bottom:1px solid var(--line);padding-bottom:8px;flex-wrap:wrap}
.gap-tab{padding:6px 11px;border-radius:8px;border:1px solid transparent;background:transparent;color:var(--fg2);cursor:pointer;font-size:12.5px;font-weight:600}
.gap-tab[aria-selected="true"]{background:var(--card-h);border-color:var(--line);color:var(--fg)}
.gap-hero{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.gap-score-ring{min-width:106px;text-align:center;padding:12px 16px;border-radius:12px;border:2px solid var(--btn);background:rgba(65,118,230,.08)}
.gap-score-ring.ok{border-color:var(--ok);background:rgba(22,163,74,.08)}
.gap-score-ring.warn{border-color:var(--warn);background:rgba(217,119,6,.08)}
.gap-score-ring.err{border-color:var(--err);background:rgba(220,38,38,.08)}
.gap-score-num{font-size:34px;font-weight:800;line-height:1}
.gap-pills{display:flex;gap:7px;flex-wrap:wrap;margin-top:8px}
.gap-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11.5px;font-weight:600;border:1px solid var(--line)}
.gap-pill.pass,.gap-pill.high{color:var(--ok);border-color:rgba(22,163,74,.35);background:rgba(22,163,74,.1)}
.gap-pill.warn,.gap-pill.partial{color:var(--warn);border-color:rgba(217,119,6,.35);background:rgba(217,119,6,.1)}
.gap-pill.fail,.gap-pill.p0,.gap-pill.low{color:var(--err);border-color:rgba(220,38,38,.4);background:rgba(220,38,38,.12)}
.gap-pill.p1{color:var(--warn);border-color:rgba(217,119,6,.4);background:rgba(217,119,6,.12)}
.gap-pill.p2{color:var(--btn);border-color:rgba(65,118,230,.4);background:rgba(65,118,230,.12)}
.gap-pillar-layout{display:grid;grid-template-columns:280px 1fr;gap:18px;align-items:center}
@media(max-width:760px){.gap-pillar-layout{grid-template-columns:1fr}}
.gap-bar{height:7px;border-radius:999px;background:rgba(127,127,127,.18);overflow:hidden;margin:4px 0}
.gap-bar > i{display:block;height:100%;border-radius:999px}
.gap-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px}
.gap-grid-wide{display:grid;grid-template-columns:repeat(auto-fill,minmax(285px,1fr));gap:10px}
.gap-ck{border:1px solid var(--line);border-left:4px solid var(--line);border-radius:10px;padding:10px 12px;background:var(--card)}
.gap-ck.pass{border-left-color:var(--ok)}
.gap-ck.warn{border-left-color:var(--warn)}
.gap-ck.fail{border-left-color:var(--err)}
.gap-ck-top{display:flex;justify-content:space-between;align-items:center;gap:6px;font-weight:600;margin-bottom:4px}
.gap-ck-desc{font-size:12px;color:var(--fg2)}
.gap-finding{border:1px solid var(--line);border-left:4px solid var(--btn);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.gap-finding.p0{border-left-color:var(--err)}
.gap-finding.p1{border-left-color:var(--warn)}
.gap-finding-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-weight:700;margin-bottom:6px}
.gap-pre{background:rgba(0,0,0,.28);border:1px solid var(--line);border-radius:8px;padding:9px 11px;font:12px/1.48 Consolas,monospace;overflow-x:auto;white-space:pre-wrap;word-break:break-all;margin:6px 0 0;max-height:420px}
.gap-table-wrap{overflow-x:auto}
.gap-table{width:100%;border-collapse:collapse;font-size:12.5px}
.gap-table th,.gap-table td{padding:7px 9px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.gap-table th{color:var(--fg2);font-weight:600}
.gap-ai-box{white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.7;padding:12px 14px;border-radius:10px;background:rgba(127,127,127,.05);border:1px solid var(--line);max-height:520px;overflow-y:auto}
.gap-alert{padding:10px 12px;border-radius:10px;font-size:12.5px;border:1px solid var(--line)}
.gap-alert.err{border-color:rgba(220,38,38,.4);background:rgba(220,38,38,.1);color:var(--err)}
.gap-alert.ok{border-color:rgba(22,163,74,.4);background:rgba(22,163,74,.1);color:var(--ok)}
.gap-dot{position:absolute;top:-2px;right:-2px;width:7px;height:7px;border-radius:50%;background:var(--btn)}
.gap-entry{position:relative;display:inline-flex;align-items:center;justify-content:center}
.gap-hist-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 10px;border-bottom:1px solid var(--line);cursor:pointer;border-radius:8px}
.gap-hist-row:hover,.gap-hist-row.active{background:var(--card-h)}
.gap-qa-item{padding:10px 12px;border-radius:10px;border:1px solid var(--line);margin-bottom:8px;white-space:pre-wrap;word-break:break-word}
.gap-qa-item.user{background:rgba(65,118,230,.08)}
.gap-rewrite{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:6px}
@media(max-width:720px){.gap-rewrite{grid-template-columns:1fr}}
`

    function ensureStyles() {
      if (typeof document === 'undefined') return
      if (document.querySelector(`style[data-plugin-css="${PLUGIN_ID}"]`)) return
      const el = document.createElement('style')
      el.setAttribute('data-plugin-css', PLUGIN_ID)
      el.textContent = CSS
      document.head.appendChild(el)
    }

    function scoreColorOf(score) {
      return score >= 80 ? 'var(--ok)' : score >= 55 ? 'var(--warn)' : 'var(--err)'
    }

    function RadarGlyph({ size = 18 }) {
      return h(
        'svg',
        {
          width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
        },
        h('circle', { cx: 12, cy: 12, r: 9 }),
        h('circle', { cx: 12, cy: 12, r: 4.5 }),
        h('path', { d: 'M12 12L18.5 5.5' }),
        h('circle', { cx: 12, cy: 12, r: 1.2, fill: 'currentColor' }),
      )
    }

    /** 实时 SVG 五维雷达图组件 */
    function PillarRadarChart({ pillars }) {
      const list = (pillars ?? []).slice(0, 5)
      if (list.length < 3) return null
      const cx = 140
      const cy = 122
      const r = 74
      const n = list.length
      const pt = (idx, ratio) => {
        const a = -Math.PI / 2 + (idx * 2 * Math.PI) / n
        return [cx + Math.cos(a) * r * ratio, cy + Math.sin(a) * r * ratio]
      }
      const dataPts = list.map((p, i) => pt(i, Math.max(0.08, (p.score ?? 0) / 100)))
      return h(
        'svg',
        { viewBox: '0 0 280 244', width: '100%', style: { maxWidth: 280, display: 'block', margin: '0 auto' } },
        [0.25, 0.5, 0.75, 1].map((lv) =>
          h('polygon', {
            key: lv,
            points: Array.from({ length: n }, (_, i) => pt(i, lv).map((v) => v.toFixed(1)).join(',')).join(' '),
            fill: 'none', stroke: 'rgba(127,127,127,.26)', strokeWidth: 1,
          }),
        ),
        Array.from({ length: n }, (_, i) => {
          const [x, y] = pt(i, 1)
          return h('line', { key: `ax-${i}`, x1: cx, y1: cy, x2: x.toFixed(1), y2: y.toFixed(1), stroke: 'rgba(127,127,127,.26)', strokeWidth: 1 })
        }),
        h('polygon', {
          points: dataPts.map((p) => p.map((v) => v.toFixed(1)).join(',')).join(' '),
          fill: 'rgba(65,118,230,.24)', stroke: '#4176e6', strokeWidth: 2,
        }),
        dataPts.map(([x, y], i) => h('circle', { key: `d-${i}`, cx: x.toFixed(1), cy: y.toFixed(1), r: 3.5, fill: '#4176e6' })),
        list.map((p, i) => {
          const [lx, ly] = pt(i, 1.25)
          const anchor = Math.abs(lx - cx) < 10 ? 'middle' : lx > cx ? 'start' : 'end'
          return h('text', { key: p.key, x: lx.toFixed(1), y: ly.toFixed(1), textAnchor: anchor, fill: 'currentColor', fontSize: 10.5, fontWeight: 600 }, `${p.name.slice(0, 6)} ${p.score}`)
        }),
      )
    }

    function ActivityDot() {
      const s = useHub()
      if (s.job?.status === 'running' || s.aiJob?.status === 'running' || s.simJob?.status === 'running') {
        return h('span', { className: 'gap-dot', title: 'GEO 检测或 AI 分析运行中' })
      }
      return null
    }

    function SidebarIcon({ size }) {
      return h('span', { className: 'gap-entry' }, h(RadarGlyph, { size: typeof size === 'number' ? size : 18 }), h(ActivityDot))
    }

    function TabTitle() {
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
        h('span', { className: 'gap-entry' }, h(RadarGlyph, { size: 14 }), h(ActivityDot)),
        LABEL)
    }

    function HeaderButton({ onOpen }) {
      return h(
        'button',
        {
          type: 'button',
          title: `${TITLE}：在右侧栏打开`,
          onClick: () => onOpen?.(),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 8px', height: 28,
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))', borderRadius: 8,
            background: 'transparent', color: 'inherit', fontSize: 12, cursor: 'pointer',
          },
        },
        h('span', { className: 'gap-entry' }, h(RadarGlyph, { size: 14 }), h(ActivityDot)),
        'GEO',
      )
    }

    /* ------------------------------------------------------------------ */
    /* Main Workbench                                                       */
    /* ------------------------------------------------------------------ */

    function GeoAuditWorkbench({ variant }) {
      const state = useHub({ view: true })
      const [urlInput, setUrlInput] = React.useState('')
      const [mode, setMode] = React.useState('full')
      const [autoAi, setAutoAi] = React.useState(true)
      const [tab, setTab] = React.useState('overview')
      const [notice, setNotice] = React.useState('')
      const [errMsg, setErrMsg] = React.useState('')
      const [focusNote, setFocusNote] = React.useState('')
      const [qaInput, setQaInput] = React.useState('')
      const [qaBusy, setQaBusy] = React.useState(false)
      const [copiedId, setCopiedId] = React.useState('')
      const [activeFixFile, setActiveFixFile] = React.useState('robots')
      const [compareUrls, setCompareUrls] = React.useState('')
      const [compareBusy, setCompareBusy] = React.useState(false)
      const [pageUrl, setPageUrl] = React.useState('')
      const [pageBusy, setPageBusy] = React.useState(false)
      const [pageResult, setPageResult] = React.useState(null)

      const audit = state.activeAudit
      const isRunning = state.job?.status === 'running'
      const isAiRunning = state.aiJob?.status === 'running' && state.aiJob?.auditId === audit?.id
      const isSimRunning = state.simJob?.status === 'running' && state.simJob?.auditId === audit?.id

      React.useEffect(() => {
        if (tab === 'fixpack' && audit?.id && state.fixPack?.auditId !== audit.id) {
          void hub.loadFixPack(audit.id)
        }
      }, [tab, audit?.id, state.fixPack?.auditId])

      const flashNotice = (msg) => {
        setNotice(msg)
        setTimeout(() => setNotice((prev) => (prev === msg ? '' : prev)), 3800)
      }

      const handleRun = async (e) => {
        e?.preventDefault?.()
        setErrMsg('')
        const target = urlInput.trim() || audit?.targetUrl || ''
        if (!target) {
          setErrMsg('请输入要检测的企业官网地址，例如 https://example.com/')
          return
        }
        try {
          await api('/run', { method: 'POST', body: { url: target, mode, autoAi, focusNote } })
          setTab('overview')
          void hub.refresh()
        } catch (err) {
          setErrMsg(err.message)
        }
      }

      const handleCancel = async () => {
        try { await api('/cancel', { method: 'POST' }); void hub.refresh() } catch (err) { setErrMsg(err.message) }
      }

      const handleModelChange = async (value) => {
        setErrMsg('')
        try {
          if (!value) {
            await api('/model', { method: 'POST', body: { provider: '', model: '' } })
            flashNotice('已切换为：跟随 DSH 当前默认对话模型')
          } else {
            const idx = value.indexOf('::')
            const provider = value.slice(0, idx)
            const model = value.slice(idx + 2)
            await api('/model', { method: 'POST', body: { provider, model } })
            flashNotice(`已绑定 DSH 模型：${provider} / ${model}`)
          }
          void hub.refresh()
        } catch (err) { setErrMsg(err.message) }
      }

      const handleAnalyze = async () => {
        if (!audit?.id) return
        setErrMsg('')
        try {
          await api(`/audits/${encodeURIComponent(audit.id)}/analyze`, { method: 'POST', body: { focusNote } })
          setTab('ai')
          void hub.refresh()
        } catch (err) { setErrMsg(err.message) }
      }

      const handleSimulate = async () => {
        if (!audit?.id) return
        setErrMsg('')
        try {
          await api(`/audits/${encodeURIComponent(audit.id)}/simulate`, { method: 'POST', body: {} })
          setTab('ai')
          void hub.refresh()
        } catch (err) { setErrMsg(err.message) }
      }

      const handleAsk = async (qOverride) => {
        const question = String(qOverride ?? qaInput).trim()
        if (!audit?.id || !question) return
        setErrMsg('')
        setQaBusy(true)
        try {
          await api(`/audits/${encodeURIComponent(audit.id)}/ask`, { method: 'POST', body: { question } })
          setQaInput('')
          await hub.loadAuditDetail(audit.id, true)
        } catch (err) { setErrMsg(err.message) } finally { setQaBusy(false) }
      }

      const handleExport = async (format) => {
        if (!audit?.id) return
        setErrMsg('')
        try {
          const res = await api(`/audits/${encodeURIComponent(audit.id)}/export`, { method: 'POST', body: { format } })
          flashNotice(`已导出：${res.files.map((f) => f.name).join('、')}`)
          void hub.refresh()
        } catch (err) { setErrMsg(err.message) }
      }

      const handleExportFixPack = async () => {
        if (!audit?.id) return
        setErrMsg('')
        try {
          const res = await api(`/audits/${encodeURIComponent(audit.id)}/fixpack/export`, { method: 'POST', body: {} })
          flashNotice(`已导出 5 份修复代码文件到：${res.dir}`)
        } catch (err) { setErrMsg(err.message) }
      }

      const handleCompare = async () => {
        const urls = compareUrls.split(/[\r\n,，]+/).map((s) => s.trim()).filter(Boolean)
        if (urls.length < 2) {
          setErrMsg('请在文本框每行输入 1 个网址（至少 2 个，最多 5 个）')
          return
        }
        setErrMsg('')
        setCompareBusy(true)
        try {
          const res = await api('/compare', { method: 'POST', body: { urls } })
          hub.set({ lastComparison: res.comparison })
          flashNotice(`已完成 ${urls.length} 个官网五维横向对比`)
          void hub.refresh()
        } catch (err) { setErrMsg(err.message) } finally { setCompareBusy(false) }
      }

      const handleSinglePage = async () => {
        if (!pageUrl.trim()) {
          setErrMsg('请输入要深度调试的具体页面 URL')
          return
        }
        setErrMsg('')
        setPageBusy(true)
        try {
          const res = await api('/page', { method: 'POST', body: { url: pageUrl.trim() } })
          setPageResult(res.page)
        } catch (err) { setErrMsg(err.message) } finally { setPageBusy(false) }
      }

      const handleCopy = (id, text) => {
        try {
          navigator.clipboard?.writeText(text)
          setCopiedId(id)
          setTimeout(() => setCopiedId(''), 1800)
        } catch { /* ignore */ }
      }

      const selectedModelVal = state.model?.override
        ? `${state.model.override.provider}::${state.model.override.model}`
        : ''
      const defaultLabel = state.model?.dshDefault
        ? `跟随 DSH 默认模型（${state.model.dshDefault.provider} / ${state.model.dshDefault.model}）`
        : '跟随 DSH 默认模型'

      const modelOptions = [h('option', { key: 'default', value: '' }, defaultLabel)]
      for (const p of state.catalog?.providers ?? []) {
        for (const m of p.models ?? []) {
          modelOptions.push(h('option', { key: `${p.id}::${m.id}`, value: `${p.id}::${m.id}` }, `${p.name} / ${m.name}`))
        }
      }

      const scoreCls = !audit
        ? ''
        : audit.grade === 'A'
          ? 'ok'
          : audit.grade === 'B'
            ? ''
            : audit.grade === 'C'
              ? 'warn'
              : 'err'
      const aiDisplayText = isAiRunning
        ? state.aiJob?.streamText || '正在调用 DSH 模型深度分析五维实测证据…'
        : audit?.aiAnalysis?.text || ''
      const simData = audit?.retrievalSim?.structured || null
      const fixFiles = state.fixPack?.files ?? []
      const currentFix = fixFiles.find((f) => f.id === activeFixFile) || fixFiles[0] || null

      return h(
        'div',
        { className: `gap-root ${variant === 'tab' ? 'is-tab' : ''}` },
        h(
          'div',
          { className: 'gap-wrap' },
          // Header + DSH 模型复用栏
          h(
            'div',
            { className: 'gap-head' },
            h(
              'div',
              null,
              h('h1', { className: 'gap-title' }, h(RadarGlyph, { size: 20 }), TITLE, h('span', { className: 'gap-ver' }, `v${state.version || '2.1.0'}`)),
              h('p', { className: 'gap-sub' }, 'Princeton GEO × RAG 切块 × E-E-A-T 图谱 × 六大 AI 平台 · 严格 A–F 熔断标尺 + 零漂移确定性引擎'),
            ),
            h(
              'div',
              { className: 'gap-model-bar' },
              h('label', { htmlFor: 'gap-model-sel' }, '驱动模型（DSH）'),
              h('select', { id: 'gap-model-sel', className: 'gap-select', value: selectedModelVal, onChange: (e) => handleModelChange(e.target.value) }, modelOptions),
              h('button', { type: 'button', className: 'gap-btn sm', onClick: () => hub.loadModels() }, '刷新'),
            ),
          ),

          // 检测表单
          h(
            'form',
            { className: 'gap-card', onSubmit: handleRun },
            h(
              'div',
              { className: 'gap-form-row' },
              h('input', {
                className: 'gap-input',
                type: 'text',
                placeholder: '输入企业官网地址，例如 https://example.com/',
                value: urlInput,
                onChange: (e) => setUrlInput(e.target.value),
                disabled: isRunning,
              }),
              h(
                'select',
                { className: 'gap-select', value: mode, onChange: (e) => setMode(e.target.value), disabled: isRunning },
                h('option', { value: 'full' }, '全量五维体检（扫全站 Sitemap）'),
                h('option', { value: 'quick' }, '快速体检（扫前 40 页）'),
              ),
              isRunning
                ? h('button', { type: 'button', className: 'gap-btn danger', onClick: handleCancel }, '取消检测')
                : h('button', { type: 'submit', className: 'gap-btn primary' }, '开始 GEO 检测'),
            ),
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, marginTop: 9, flexWrap: 'wrap' } },
              h('label', { className: 'gap-check-inline' }, h('input', { type: 'checkbox', checked: autoAi, onChange: (e) => setAutoAi(e.target.checked) }), '检测完成后自动调用 DSH 模型生成五维诊断报告'),
              h('span', { style: { fontSize: 12, color: 'var(--fg3)' } }, '对话快捷用法：/geo 网址 或直接让 AI 调用 6 个 geo_audit_* 工具'),
            ),
            isRunning
              ? h(
                  'div',
                  { style: { marginTop: 10 } },
                  h('div', { style: { fontSize: 12.5, color: 'var(--fg2)' } }, `${state.job.message}（${state.job.pct}%）`),
                  h('div', { className: 'gap-progress' }, h('i', { style: { width: `${Math.max(6, state.job.pct || 0)}%` } })),
                )
              : null,
          ),

          errMsg ? h('div', { className: 'gap-alert err' }, errMsg) : null,
          notice ? h('div', { className: 'gap-alert ok' }, notice) : null,
          state.job?.status === 'error' ? h('div', { className: 'gap-alert err' }, state.job.message) : null,

          // 6 页签导航
          h(
            'div',
            { className: 'gap-tabs', role: 'tablist' },
            h('button', { type: 'button', className: 'gap-tab', role: 'tab', 'aria-selected': tab === 'overview', onClick: () => setTab('overview') }, '五维总览'),
            h('button', { type: 'button', className: 'gap-tab', role: 'tab', 'aria-selected': tab === 'rag', onClick: () => setTab('rag') }, 'RAG / 可引用度 / 爬虫'),
            h('button', { type: 'button', className: 'gap-tab', role: 'tab', 'aria-selected': tab === 'ai', onClick: () => setTab('ai') }, isAiRunning || isSimRunning ? 'AI 诊断与召回模拟（运行中…）' : 'AI 诊断与召回模拟'),
            h('button', { type: 'button', className: 'gap-tab', role: 'tab', 'aria-selected': tab === 'fixpack', onClick: () => setTab('fixpack') }, '即用修复代码包'),
            h('button', { type: 'button', className: 'gap-tab', role: 'tab', 'aria-selected': tab === 'compare', onClick: () => setTab('compare') }, '竞品横评 & 单页调试'),
            h('button', { type: 'button', className: 'gap-tab', role: 'tab', 'aria-selected': tab === 'history', onClick: () => setTab('history') }, `历史与报告（${state.history.length}）`),
          ),

          !audit && !['compare', 'history'].includes(tab)
            ? h(
                'div',
                { className: 'gap-card', style: { textAlign: 'center', padding: '32px 18px', color: 'var(--fg2)' } },
                h('div', { style: { fontSize: 15, fontWeight: 600, color: 'var(--fg)', marginBottom: 6 } }, '输入任意企业官网，一键启动权威五维 GEO 体检'),
                h('div', null, '覆盖抓取接入、RAG 切块、Princeton 可引用度、E-E-A-T 图谱、六大 AI 平台适配度，并可一键生成修复代码包与模拟召回评测。'),
              )
            : null,

          // ================== TAB 1: 五维总览 ==================
          audit && tab === 'overview'
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'gap-card gap-hero' },
                  h(
                    'div',
                    null,
                    h('div', { style: { fontSize: 16, fontWeight: 700 } }, `${audit.domain} · ${audit.homepage?.title || audit.targetUrl}`),
                    h('div', { className: 'gap-sub' }, `检测地址：${audit.targetUrl} ｜ 服务器：${audit.server || '未知'} ｜ 耗时 ${(audit.durationMs / 1000).toFixed(1)}s`),
                    h(
                      'div',
                      { className: 'gap-pills' },
                      h('span', { className: 'gap-pill p0' }, `P0 致命 ${audit.summaryCounts.P0}`),
                      h('span', { className: 'gap-pill p1' }, `P1 重要 ${audit.summaryCounts.P1}`),
                      h('span', { className: 'gap-pill p2' }, `P2 优化 ${audit.summaryCounts.P2}`),
                      h('span', { className: 'gap-pill' }, `TTFB P50 ${audit.ttfb?.p50Ms ?? audit.ttfb?.avgMs ?? '-'}ms`),
                      audit.stability ? h('span', { className: `gap-pill ${audit.stability.confidence === 'high' ? 'pass' : 'warn'}` }, `稳定性 ${audit.stability.confidence === 'high' ? '高(零漂移)' : '中'}`) : null,
                      audit.sitemapScan ? h('span', { className: 'gap-pill' }, `预渲染 ${audit.sitemapScan.okCount}/${audit.sitemapScan.scannedCount}`) : null,
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' } },
                      h('button', { type: 'button', className: 'gap-btn primary sm', onClick: handleAnalyze, disabled: isAiRunning }, isAiRunning ? 'AI 诊断中…' : 'AI 深度诊断'),
                      h('button', { type: 'button', className: 'gap-btn sm', onClick: handleSimulate, disabled: isSimRunning }, isSimRunning ? '模拟召回中…' : 'AI 召回与幻觉模拟'),
                      h('button', { type: 'button', className: 'gap-btn sm', onClick: () => setTab('fixpack') }, '获取即用修复代码包'),
                      h('button', { type: 'button', className: 'gap-btn sm', onClick: () => handleExport('both') }, '导出 HTML + MD 报告'),
                    ),
                  ),
                  h(
                    'div',
                    { className: `gap-score-ring ${scoreCls}` },
                    h('div', { className: 'gap-score-num' }, audit.score),
                    h('div', { style: { fontSize: 12, color: 'var(--fg2)', marginTop: 4 } }, `严格评级 ${audit.grade} 级`),
                  ),
                ),

                // 严格评分拆解与红线熔断审计轨
                audit.scoreBreakdown
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 8 } }, '严格评分拆解与红线熔断明细（A 90+ · B 75+ · C 55+ · D 35+ · F <35）'),
                      h(
                        'div',
                        { className: 'gap-pills' },
                        h('span', { className: 'gap-pill' }, `五维基础加权：${audit.scoreBreakdown.baseWeighted}`),
                        h('span', { className: `gap-pill ${audit.scoreBreakdown.p0Penalty > 0 ? 'fail' : 'pass'}` }, `P0 扣分：-${audit.scoreBreakdown.p0Penalty}`),
                        h('span', { className: `gap-pill ${audit.scoreBreakdown.p1Penalty > 0 ? 'warn' : 'pass'}` }, `P1 扣分：-${audit.scoreBreakdown.p1Penalty}`),
                        h('span', { className: `gap-pill ${audit.scoreBreakdown.appliedCap !== null && audit.scoreBreakdown.appliedCap !== undefined ? 'fail' : 'pass'}` }, audit.scoreBreakdown.appliedCap !== null && audit.scoreBreakdown.appliedCap !== undefined ? `触发总分硬封顶：≤${audit.scoreBreakdown.appliedCap}` : '未触发总分封顶'),
                      ),
                      audit.scoreBreakdown.hardCaps?.length
                        ? h(
                            'div',
                            { className: 'gap-alert err', style: { marginTop: 8 } },
                            audit.scoreBreakdown.hardCaps.map((cap, idx) => h('div', { key: idx }, `• ${cap}`)),
                          )
                        : null,
                    )
                  : null,

                // 五大权威维度 + 雷达图
                audit.pillars?.length
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 10 } }, '五大权威 GEO 评测维度'),
                      h(
                        'div',
                        { className: 'gap-pillar-layout' },
                        h(PillarRadarChart, { pillars: audit.pillars }),
                        h(
                          'div',
                          null,
                          audit.pillars.map((p) =>
                            h(
                              'div',
                              { key: p.key, style: { marginBottom: 10 } },
                              h(
                                'div',
                                { style: { display: 'flex', justifyContent: 'space-between', fontSize: 12.5 } },
                                h('span', null, h('strong', null, p.name), h('span', { style: { color: 'var(--fg3)', marginLeft: 6 } }, `${p.weight}% · ${p.standard}`)),
                                h('strong', { style: { color: scoreColorOf(p.score) } }, `${p.score}/100`),
                              ),
                              h('div', { className: 'gap-bar' }, h('i', { style: { width: `${p.score}%`, background: scoreColorOf(p.score) } })),
                              h('div', { style: { fontSize: 11.5, color: 'var(--fg2)' } }, p.summary),
                            ),
                          ),
                        ),
                      ),
                    )
                  : null,

                // 六大 AI 平台适配矩阵
                audit.platformReadiness?.length
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 10 } }, '六大主流 AI 平台生态适配度'),
                      h(
                        'div',
                        { className: 'gap-grid-wide' },
                        audit.platformReadiness.map((pl) =>
                          h(
                            'div',
                            { key: pl.id, className: `gap-ck ${pl.level}` },
                            h(
                              'div',
                              { className: 'gap-ck-top' },
                              h('span', null, `${pl.name} `, h('span', { className: 'gap-pill' }, pl.group)),
                              h('strong', { style: { color: scoreColorOf(pl.score), fontSize: 16 } }, pl.score),
                            ),
                            h('div', { className: 'gap-bar' }, h('i', { style: { width: `${pl.score}%`, background: scoreColorOf(pl.score) } })),
                            h('div', { style: { fontSize: 12, marginTop: 5 } }, h('strong', null, '卡点：'), pl.blocker),
                            h('div', { className: 'gap-ck-desc', style: { marginTop: 3 } }, pl.tip),
                          ),
                        ),
                      ),
                    )
                  : null,

                // 八项快速自检
                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 10 } }, '八项 GEO 快速自检'),
                  h(
                    'div',
                    { className: 'gap-grid' },
                    (audit.checklist ?? []).map((c) =>
                      h(
                        'div',
                        { key: c.key, className: `gap-ck ${c.status}` },
                        h('div', { className: 'gap-ck-top' }, h('span', null, `#${c.no} ${c.name}`), h('span', { className: `gap-pill ${c.status}` }, c.status === 'pass' ? '通过' : c.status === 'warn' ? '预警' : '不通过')),
                        h('div', { className: 'gap-ck-desc' }, c.summary),
                      ),
                    ),
                  ),
                ),

                // P0/P1/P2 问题定位
                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 10 } }, `问题定位与整改建议（共 ${audit.findings.length} 项）`),
                  audit.findings.map((f) =>
                    h(
                      'div',
                      { key: f.id, className: `gap-finding ${f.severity.toLowerCase()}` },
                      h('div', { className: 'gap-finding-title' }, h('span', { className: `gap-pill ${f.severity.toLowerCase()}` }, f.severity), h('span', { style: { fontSize: 12, color: 'var(--fg2)', fontWeight: 500 } }, f.category), h('span', null, f.title)),
                      h('div', { style: { marginBottom: 4 } }, h('strong', null, '定位：'), f.detail),
                      h('div', null, h('strong', null, '建议：'), f.fix),
                      f.curlCmd
                        ? h(
                            'div',
                            { style: { marginTop: 6 } },
                            h('pre', { className: 'gap-pre' }, f.curlCmd),
                            h('button', { type: 'button', className: 'gap-btn sm', style: { marginTop: 5 }, onClick: () => handleCopy(f.id, f.curlCmd) }, copiedId === f.id ? '已复制命令' : '复制复现命令'),
                          )
                        : null,
                    ),
                  ),
                ),
              )
            : null,

          // ================== TAB 2: RAG / 可引用度 / 爬虫明细 ==================
          audit && tab === 'rag'
            ? h(
                React.Fragment,
                null,
                audit.citability
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 8 } }, `Princeton GEO 内容可引用度（综合 ${audit.citability.score}/100）`),
                      h(
                        'div',
                        { className: 'gap-grid' },
                        [
                          { k: '量化统计数据', s: audit.citability.subScores.statistics, d: `${audit.citability.metrics.statsPer1k} 条/千字（样本：${(audit.citability.samples.stats ?? []).slice(0, 4).join('、') || '无'}）` },
                          { k: '权威引用与引语', s: audit.citability.subScores.citations, d: `${audit.citability.metrics.citationsPer1k} 处/千字（引用 ${audit.citability.metrics.citationsCount} + 引语 ${audit.citability.metrics.quotesCount}）` },
                          { k: '结论前置与 FAQ', s: audit.citability.subScores.answerFirst, d: `直答页 ${audit.citability.metrics.answerFirstPages}/${audit.citability.analyzedPages} · FAQ 信号 ${audit.citability.metrics.faqSignalPages}/${audit.citability.analyzedPages}` },
                          { k: '内容时效性', s: audit.citability.subScores.freshness, d: `近两年更新页 ${audit.citability.metrics.freshPages}/${audit.citability.analyzedPages}（年份：${(audit.citability.samples.yearsFound ?? []).join('/') || '未检出'}）` },
                          { k: '反空洞吹嘘词', s: audit.citability.subScores.antiFluff, d: audit.citability.metrics.fluffCount ? `检出 ${audit.citability.metrics.fluffCount} 处：${(audit.citability.samples.fluffWords ?? []).join('、')}` : '未检出绝对化吹嘘词' },
                        ].map((m) =>
                          h(
                            'div',
                            { key: m.k, className: `gap-ck ${m.s >= 75 ? 'pass' : m.s >= 45 ? 'warn' : 'fail'}` },
                            h('div', { className: 'gap-ck-top' }, h('span', null, m.k), h('strong', { style: { color: scoreColorOf(m.s) } }, `${m.s}`)),
                            h('div', { className: 'gap-ck-desc' }, m.d),
                          ),
                        ),
                      ),
                    )
                  : null,

                audit.ragSummary?.sampleChunks?.length
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 6 } }, `AI 视角 RAG 语义切块预览（共 ${audit.ragSummary.totalChunks} 块，理想切块占比 ${Math.round(audit.ragSummary.idealRatio * 100)}%，平均 ${audit.ragSummary.avgChunkChars} 字）`),
                      h(
                        'div',
                        { className: 'gap-grid-wide' },
                        audit.ragSummary.sampleChunks.slice(0, 8).map((ch, idx) =>
                          h(
                            'div',
                            { key: idx, className: `gap-ck ${ch.quality === 'ideal' ? 'pass' : ch.quality === 'oversized' ? 'fail' : 'warn'}` },
                            h(
                              'div',
                              { className: 'gap-ck-top' },
                              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, ch.heading),
                              h('span', { className: `gap-pill ${ch.quality === 'ideal' ? 'pass' : ch.quality === 'oversized' ? 'fail' : 'warn'}` }, `${ch.charLen}字`),
                            ),
                            h('div', { className: 'gap-ck-desc' }, ch.preview),
                          ),
                        ),
                      ),
                    )
                  : null,

                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 8 } }, '11 大国内外搜索与 AI 爬虫实测矩阵'),
                  h(
                    'div',
                    { className: 'gap-table-wrap' },
                    h(
                      'table',
                      { className: 'gap-table' },
                      h('thead', null, h('tr', null, h('th', null, '爬虫'), h('th', null, '对应 AI 生态'), h('th', null, '端型'), h('th', null, '状态码'), h('th', null, 'TTFB'), h('th', null, '体积'), h('th', null, '结果'))),
                      h(
                        'tbody',
                        null,
                        (audit.crawlers ?? []).map((c) =>
                          h('tr', { key: c.id }, h('td', null, h('strong', null, c.name)), h('td', null, c.ecosystem), h('td', null, c.mobile ? '移动' : '桌面'), h('td', null, String(c.status ?? 'ERR')), h('td', null, `${c.ttfbMs}ms`), h('td', null, `${Number(c.sizeBytes).toLocaleString()}B`), h('td', null, h('span', { className: `gap-pill ${c.blocked ? 'fail' : 'pass'}` }, c.blocked ? (c.wafReasons?.join('/') || c.error || '拦截') : '放行'))),
                        ),
                      ),
                    ),
                  ),
                ),

                audit.mobileTrap?.testedCount > 0
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 6 } }, `移动端 UA（豆包 Bytespider）内页核验（被吞 ${audit.mobileTrap.swallowedPages.length}/${audit.mobileTrap.testedCount}）`),
                      h(
                        'div',
                        { className: 'gap-table-wrap' },
                        h(
                          'table',
                          { className: 'gap-table' },
                          h('thead', null, h('tr', null, h('th', null, '内页 URL'), h('th', null, 'PC 标题'), h('th', null, '移动(Bytespider) 标题'), h('th', null, '体积'), h('th', null, '判定'))),
                          h('tbody', null, audit.mobileTrap.checks.map((c) => h('tr', { key: c.url }, h('td', null, c.url), h('td', null, c.pcTitle || '-'), h('td', null, c.mobileTitle || '-'), h('td', null, `${c.mobileSize}B`), h('td', null, h('span', { className: `gap-pill ${c.swallowed ? 'fail' : 'pass'}` }, c.swallowed ? '退回首页' : '正常'))))),
                        ),
                      ),
                    )
                  : null,

                audit.sitemapScan
                  ? h(
                      'div',
                      { className: 'gap-card' },
                      h('div', { style: { fontWeight: 700, marginBottom: 6 } }, 'Sitemap 全量预渲染覆盖率'),
                      h('div', { className: 'gap-pills' }, h('span', { className: 'gap-pill' }, `总数：${audit.sitemapScan.totalInSitemap}`), h('span', { className: 'gap-pill pass' }, `独立预渲染：${audit.sitemapScan.okCount}`), h('span', { className: `gap-pill ${audit.sitemapScan.fallbackCount ? 'fail' : 'pass'}` }, `回退首页：${audit.sitemapScan.fallbackCount}`), h('span', { className: 'gap-pill' }, `含 <lastmod>：${audit.sitemap.lastmodCount}`)),
                      audit.sitemapScan.fallbackCount > 0
                        ? h('pre', { className: 'gap-pre', style: { marginTop: 8 } }, `回退分布：${Object.entries(audit.sitemapScan.fallbackGroups).map(([k, v]) => `${k}(${v}页)`).join(' ｜ ')}\n\n${audit.sitemapScan.fallbackUrls.slice(0, 15).join('\n')}`)
                        : null,
                    )
                  : null,
              )
            : null,

          // ================== TAB 3: AI 深度诊断 & 召回模拟 ==================
          audit && tab === 'ai'
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'gap-card' },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
                    h('div', { style: { fontWeight: 700 } }, '1. DSH 模型五维深度诊断与 3 周改造排期'),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 8 } },
                      isAiRunning
                        ? h('button', { type: 'button', className: 'gap-btn danger sm', onClick: handleCancel }, '停止')
                        : h('button', { type: 'button', className: 'gap-btn primary sm', onClick: handleAnalyze }, audit.aiAnalysis?.text ? '重新诊断' : '立即生成 AI 诊断'),
                      audit.aiAnalysis?.text
                        ? h('button', { type: 'button', className: 'gap-btn sm', onClick: () => handleCopy('ai-report', audit.aiAnalysis.text) }, copiedId === 'ai-report' ? '已复制' : '复制方案')
                        : null,
                    ),
                  ),
                  h('input', {
                    className: 'gap-input',
                    style: { width: '100%', marginBottom: 10 },
                    placeholder: '可选：补充关注重点（例如：重点提升豆包和DeepSeek引用率、给研发出最小成本改造排期）',
                    value: focusNote,
                    onChange: (e) => setFocusNote(e.target.value),
                    disabled: isAiRunning,
                  }),
                  state.aiJob?.status === 'error' && state.aiJob?.auditId === audit.id
                    ? h('div', { className: 'gap-alert err', style: { marginBottom: 8 } }, `AI 诊断失败：${state.aiJob.error}`)
                    : null,
                  aiDisplayText
                    ? h('div', { className: 'gap-ai-box' }, aiDisplayText)
                    : h('div', { style: { color: 'var(--fg2)', padding: '10px 0' } }, '点击「立即生成 AI 诊断」，直接复用 DSH 当前配置的模型输出五维诊断与分角色可执行方案。'),
                ),

                // AI 模拟 RAG 召回与幻觉风险评测
                h(
                  'div',
                  { className: 'gap-card' },
                  h(
                    'div',
                    { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
                    h('div', { style: { fontWeight: 700 } }, '2. AI 搜索引擎模拟 RAG 召回、幻觉风险与文案改写示范'),
                    h('button', { type: 'button', className: 'gap-btn primary sm', onClick: handleSimulate, disabled: isSimRunning }, isSimRunning ? '正在模拟 AI 召回评测…' : simData ? '重新模拟评测' : '启动 AI 召回模拟'),
                  ),
                  state.simJob?.status === 'error' && state.simJob?.auditId === audit.id
                    ? h('div', { className: 'gap-alert err', style: { marginBottom: 8 } }, `模拟失败：${state.simJob.error}`)
                    : null,
                  simData
                    ? h(
                        React.Fragment,
                        null,
                        h('div', { className: 'gap-alert ok', style: { marginBottom: 10 } }, `预估 AI 召回分：${simData.estimatedRecallScore ?? '-'}/100 ｜ ${simData.overallVerdict || ''}`),
                        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, '模拟高意图商业提问命中测试'),
                        (simData.simulatedQueries ?? []).map((q, i) =>
                          h(
                            'div',
                            { key: i, className: `gap-finding ${q.answerability === 'low' ? 'p0' : q.answerability === 'partial' ? 'p1' : 'p2'}` },
                            h('div', { className: 'gap-finding-title' }, h('span', { className: `gap-pill ${q.answerability}` }, q.answerability === 'high' ? '可直接回答' : q.answerability === 'partial' ? '部分可答' : '几乎无法回答'), h('span', { className: 'gap-pill' }, q.intent), h('span', null, q.query)),
                            q.matchedSnippet ? h('div', { style: { marginBottom: 4 } }, h('strong', null, '可引用原句：'), q.matchedSnippet) : null,
                            h('div', null, h('strong', null, '被跳过原因/盲区：'), q.gap),
                          ),
                        ),
                        simData.hallucinationRisks?.length
                          ? h(
                              'div',
                              { style: { marginTop: 10 } },
                              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, 'AI 幻觉与误读风险预警'),
                              simData.hallucinationRisks.map((r, i) =>
                                h('div', { key: i, className: 'gap-finding p1' }, h('div', { style: { fontWeight: 700, marginBottom: 4 } }, r.risk), h('div', null, h('strong', null, '源码诱因：'), r.cause), h('div', null, h('strong', null, '消除方法：'), r.mitigation)),
                              ),
                            )
                          : null,
                        simData.rewrites?.length
                          ? h(
                              'div',
                              { style: { marginTop: 10 } },
                              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, 'Princeton GEO 文案改写范例（Before → After）'),
                              simData.rewrites.map((rw, i) =>
                                h(
                                  'div',
                                  { key: i, className: 'gap-finding p2' },
                                  h('div', { style: { fontWeight: 700 } }, rw.section),
                                  h(
                                    'div',
                                    { className: 'gap-rewrite' },
                                    h('div', { className: 'gap-ck fail' }, h('div', { className: 'gap-ck-top' }, '改造前（低引用度）'), h('div', { className: 'gap-ck-desc' }, rw.before)),
                                    h('div', { className: 'gap-ck pass' }, h('div', { className: 'gap-ck-top' }, '改造后（高引用度示范）'), h('div', { className: 'gap-ck-desc' }, rw.after)),
                                  ),
                                  h('div', { style: { fontSize: 12, color: 'var(--fg2)', marginTop: 6 } }, `提权逻辑：${rw.whyBetter}`),
                                ),
                              ),
                            )
                          : null,
                      )
                    : h('div', { style: { color: 'var(--fg2)' } }, '将真实抓回的 RAG 切块喂给 DSH 模型，扮演豆包/DeepSeek/Perplexity 评测 5 条商业提问的命中率、幻觉陷阱与 Before→After 改写示范。'),
                ),

                // 多轮追问
                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 8 } }, '3. 基于本次五维体检证据继续追问 DSH 模型'),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 } },
                    ['起草一份发给客户老板的一页纸售前诊断话术', '针对豆包和腾讯元宝，给我制定官网+第三方信源联动方案', '结合本次实体数据矛盾，给出研发验收测试用例'].map((preset) =>
                      h('button', { key: preset, type: 'button', className: 'gap-btn sm', disabled: qaBusy, onClick: () => handleAsk(preset) }, preset),
                    ),
                  ),
                  (audit.qaHistory ?? []).map((item, i) =>
                    h('div', { key: i, className: `gap-qa-item ${item.role === 'user' ? 'user' : ''}` }, h('div', { style: { fontSize: 11.5, color: 'var(--fg2)', marginBottom: 4 } }, item.role === 'user' ? '我' : `DSH AI（${item.model || '当前模型'}）`), item.content),
                  ),
                  h(
                    'div',
                    { className: 'gap-form-row' },
                    h('input', {
                      className: 'gap-input',
                      placeholder: '输入追问内容…',
                      value: qaInput,
                      disabled: qaBusy,
                      onChange: (e) => setQaInput(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void handleAsk() } },
                    }),
                    h('button', { type: 'button', className: 'gap-btn primary', disabled: qaBusy || !qaInput.trim(), onClick: () => handleAsk() }, qaBusy ? '思考中…' : '发送追问'),
                  ),
                ),
              )
            : null,

          // ================== TAB 4: 即用修复代码包 ==================
          audit && tab === 'fixpack'
            ? h(
                'div',
                { className: 'gap-card' },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
                  h('div', null, h('div', { style: { fontWeight: 700 } }, `即插即用 GEO 修复代码包 · ${audit.domain}`), h('div', { className: 'gap-sub' }, '已根据本次实测问题自动定制，可直接复制或一键导出 5 份代码交付给前端/运维')),
                  h('button', { type: 'button', className: 'gap-btn primary sm', onClick: handleExportFixPack }, '一键导出全部 5 份代码文件'),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 } },
                  fixFiles.map((f) =>
                    h('button', { key: f.id, type: 'button', className: `gap-btn sm ${currentFix?.id === f.id ? 'primary' : ''}`, onClick: () => setActiveFixFile(f.id) }, f.filename),
                  ),
                ),
                currentFix
                  ? h(
                      'div',
                      null,
                      h(
                        'div',
                        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } },
                        h('span', { style: { fontWeight: 600 } }, currentFix.title),
                        h('button', { type: 'button', className: 'gap-btn sm', onClick: () => handleCopy(`fix-${currentFix.id}`, currentFix.content) }, copiedId === `fix-${currentFix.id}` ? '已复制代码' : '复制当前文件'),
                      ),
                      h('pre', { className: 'gap-pre' }, currentFix.content),
                    )
                  : h('div', { style: { color: 'var(--fg2)' } }, '正在加载修复代码包…'),
              )
            : null,

          // ================== TAB 5: 竞品横评 & 单页深挖 ==================
          tab === 'compare'
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 6 } }, '多站五维 GEO 竞品横向对比（支持 2–5 个官网）'),
                  h('textarea', {
                    className: 'gap-textarea',
                    rows: 3,
                    style: { width: '100%', marginBottom: 8 },
                    placeholder: '每行输入一个官网地址，例如：\nhttps://example.com/\nhttps://www.deepseek.com/\nhttps://cn.vuejs.org/',
                    value: compareUrls,
                    onChange: (e) => setCompareUrls(e.target.value),
                    disabled: compareBusy,
                  }),
                  h('button', { type: 'button', className: 'gap-btn primary sm', onClick: handleCompare, disabled: compareBusy }, compareBusy ? '正在并发实测对比…' : '一键横向对比'),
                  state.lastComparison?.rows?.length
                    ? h(
                        'div',
                        { className: 'gap-table-wrap', style: { marginTop: 12 } },
                        h(
                          'table',
                          { className: 'gap-table' },
                          h('thead', null, h('tr', null, h('th', null, '站点'), h('th', null, '总分'), h('th', null, 'TTFB'), h('th', null, '抓取接入'), h('th', null, 'RAG切块'), h('th', null, '可引用度'), h('th', null, 'E-E-A-T'), h('th', null, 'AI生态'), h('th', null, 'P0/P1'))),
                          h(
                            'tbody',
                            null,
                            state.lastComparison.rows.map((r, i) =>
                              r.ok
                                ? h(
                                    'tr',
                                    { key: r.id || i },
                                    h('td', null, h('strong', null, r.domain)),
                                    h('td', null, h('strong', { style: { color: scoreColorOf(r.score) } }, `${r.score} (${r.grade})`)),
                                    h('td', null, `${r.ttfbP50Ms ?? r.ttfbAvgMs ?? '-'}ms`),
                                    ...(r.pillars ?? []).map((p) => h('td', { key: p.key }, String(p.score))),
                                    h('td', null, `${r.summaryCounts?.P0 ?? 0} / ${r.summaryCounts?.P1 ?? 0}`),
                                  )
                                : h('tr', { key: i }, h('td', null, r.url), h('td', { colSpan: 8, style: { color: 'var(--err)' } }, r.error)),
                            ),
                          ),
                        ),
                      )
                    : null,
                ),

                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 6 } }, '单页 RAG & 移动/PC 源码调试器'),
                  h(
                    'div',
                    { className: 'gap-form-row' },
                    h('input', {
                      className: 'gap-input',
                      placeholder: '输入具体详情页或文章页 URL，例如 https://example.com/products/cloud-analytics/',
                      value: pageUrl,
                      onChange: (e) => setPageUrl(e.target.value),
                      disabled: pageBusy,
                    }),
                    h('button', { type: 'button', className: 'gap-btn primary sm', onClick: handleSinglePage, disabled: pageBusy }, pageBusy ? '抓取剖析中…' : '单页深挖'),
                  ),
                  pageResult
                    ? h(
                        'div',
                        { style: { marginTop: 12 } },
                        h(
                          'div',
                          { className: 'gap-pills' },
                          h('span', { className: 'gap-pill' }, `HTTP ${pageResult.status} · TTFB ${pageResult.ttfbMs}ms`),
                          h('span', { className: 'gap-pill' }, `PC 正文 ${pageResult.desktop.textStats.visibleTextChars} 字`),
                          h('span', { className: `gap-pill ${pageResult.mobileBytespider?.titleDiffFromDesktop ? 'fail' : 'pass'}` }, `豆包移动 UA：${pageResult.mobileBytespider?.titleDiffFromDesktop ? '标题与PC不一致(疑似回退)' : '一致'}`),
                          h('span', { className: 'gap-pill' }, `RAG 切块 ${pageResult.rag.totalChunks} 块（理想 ${Math.round(pageResult.rag.idealRatio * 100)}%）`),
                          h('span', { className: 'gap-pill' }, `可引用度 ${pageResult.citability.score}/100`),
                        ),
                        h('pre', { className: 'gap-pre', style: { marginTop: 8 } }, JSON.stringify({ title: pageResult.desktop.title, mobileTitle: pageResult.mobileBytespider?.title, semantic: pageResult.desktop.semanticCounts, h1s: pageResult.desktop.h1List, tables: pageResult.desktop.tableStats.table, schemas: pageResult.desktop.schemas.types, ragSamples: pageResult.rag.sampleChunks.slice(0, 5) }, null, 2)),
                      )
                    : null,
                ),
              )
            : null,

          // ================== TAB 6: 历史与报告 ==================
          tab === 'history'
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 8 } }, `历史检测记录（${state.history.length}）`),
                  state.history.length
                    ? state.history.map((item) =>
                        h(
                          'div',
                          {
                            key: item.id,
                            className: `gap-hist-row ${audit?.id === item.id ? 'active' : ''}`,
                            onClick: () => {
                              void hub.loadAuditDetail(item.id, true)
                              setTab('overview')
                            },
                          },
                          h('div', null, h('div', { style: { fontWeight: 600 } }, `${item.domain} — ${item.score}分 (${item.grade})`), h('div', { className: 'gap-sub' }, `${item.auditedAt} ｜ P0:${item.summaryCounts?.P0 ?? 0} P1:${item.summaryCounts?.P1 ?? 0} P2:${item.summaryCounts?.P2 ?? 0}${item.hasAiAnalysis ? ' ｜ 已生成 AI 诊断' : ''}`)),
                          h('button', { type: 'button', className: 'gap-btn danger sm', onClick: async (e) => { e.stopPropagation(); await api(`/audits/${encodeURIComponent(item.id)}`, { method: 'DELETE' }); void hub.refresh() } }, '删除'),
                        ),
                      )
                    : h('div', { style: { color: 'var(--fg2)' } }, '暂无历史记录。'),
                ),

                h(
                  'div',
                  { className: 'gap-card' },
                  h('div', { style: { fontWeight: 700, marginBottom: 8 } }, `已导出交付报告（${state.reports.length}）`),
                  state.reports.length
                    ? state.reports.map((f) =>
                        h(
                          'div',
                          { key: f.name, className: 'gap-hist-row', style: { cursor: 'default' } },
                          h('div', null, h('strong', null, f.name), h('span', { className: 'gap-sub', style: { marginLeft: 8 } }, `${Math.round(f.size / 1024)}KB`)),
                          h(
                            'div',
                            { style: { display: 'flex', gap: 6 } },
                            h('button', { type: 'button', className: 'gap-btn sm', onClick: () => api('/reports/open', { method: 'POST', body: { name: f.name, reveal: false } }) }, '打开'),
                            h('button', { type: 'button', className: 'gap-btn sm', onClick: () => api('/reports/open', { method: 'POST', body: { name: f.name, reveal: true } }) }, '所在文件夹'),
                          ),
                        ),
                      )
                    : h('div', { style: { color: 'var(--fg2)' } }, '还没有导出过报告。'),
                ),
              )
            : null,
        ),
      )
    }

    function MainPage() { return h(GeoAuditWorkbench, { variant: 'page' }) }
    function TabPanel() { return h(GeoAuditWorkbench, { variant: 'tab' }) }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight'],
      apply(ctx) {
        ctx.effect(() => {
          ensureStyles()
          return () => document.querySelector(`style[data-plugin-css="${PLUGIN_ID}"]`)?.remove()
        }, 'geo-audit-panel: styles')

        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, MainPage))
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 32, label: LABEL }, SidebarIcon),
        )

        ctx.effect(
          () =>
            ctx.sidebarRightTabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              priority: 'extension',
              title: () => LABEL,
              guide: [{ id: 'geo-audit', order: 32, title: () => TITLE, description: () => '权威五维 GEO 体检、模拟召回与修复代码包' }],
            }),
          'geo-audit-panel: tab type',
        )
        ctx.effect(() => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, TabPanel), 'geo-audit-panel: tab body')
        ctx.effect(() => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, TabTitle), 'geo-audit-panel: tab title')

        ctx.effect(
          () =>
            ctx.slots.register(
              {
                name: 'conversation.session.header.utilities',
                id: 'geo-audit-open',
                order: -5,
                inject: () => ({ onOpen: () => ctx.sidebarRight.openTab(TAB_KIND) }),
              },
              HeaderButton,
            ),
          'geo-audit-panel: header button',
        )
      },
    }
  },
})
