/**
 * 历史审计记录、导出报告与模型偏好的原子持久化存储。
 * 默认落盘在 `~/.dsh/geo-audit-panel/`。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MAX_HISTORY = 30

export function createStore(customDir) {
  const rootDir = customDir
    ? String(customDir).replace(/^~(?=$|[\\/])/, os.homedir())
    : path.join(os.homedir(), '.dsh', 'geo-audit-panel')
  const historyDir = path.join(rootDir, 'audits')
  const reportsDir = path.join(rootDir, 'reports')
  const settingsFile = path.join(rootDir, 'settings.json')

  function ensureDirs() {
    fs.mkdirSync(historyDir, { recursive: true })
    fs.mkdirSync(reportsDir, { recursive: true })
  }

  function writeAtomic(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, content, 'utf8')
    fs.renameSync(tmp, file)
  }

  function readSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
      return {
        modelOverride: parsed?.modelOverride?.provider && parsed?.modelOverride?.model
          ? { provider: String(parsed.modelOverride.provider), model: String(parsed.modelOverride.model) }
          : null,
        maxSitemapUrls: Number(parsed?.maxSitemapUrls) || 300,
      }
    } catch {
      return { modelOverride: null, maxSitemapUrls: 300 }
    }
  }

  function saveSettings(patch) {
    const next = { ...readSettings(), ...patch }
    writeAtomic(settingsFile, JSON.stringify(next, null, 2))
    return next
  }

  function auditFile(id) {
    const clean = String(id ?? '').replace(/[^a-zA-Z0-9_-]/g, '')
    if (!clean) throw new Error('无效的审计记录 ID')
    return path.join(historyDir, `${clean}.json`)
  }

  function saveAudit(audit) {
    ensureDirs()
    const file = auditFile(audit.id)
    writeAtomic(file, JSON.stringify(audit, null, 2))
    pruneHistory()
    return audit
  }

  function loadAudit(id) {
    try {
      return JSON.parse(fs.readFileSync(auditFile(id), 'utf8'))
    } catch {
      return null
    }
  }

  function deleteAudit(id) {
    try {
      fs.unlinkSync(auditFile(id))
      return true
    } catch {
      return false
    }
  }

  function listAudits() {
    ensureDirs()
    let files = []
    try {
      files = fs.readdirSync(historyDir).filter((f) => f.endsWith('.json'))
    } catch {
      return []
    }
    const items = []
    for (const f of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(historyDir, f), 'utf8'))
        items.push({
          id: data.id,
          domain: data.domain,
          targetUrl: data.targetUrl,
          mode: data.mode,
          score: data.score,
          grade: data.grade,
          auditedAt: data.auditedAt,
          durationMs: data.durationMs,
          summaryCounts: data.summaryCounts,
          hasAiAnalysis: Boolean(data.aiAnalysis?.text),
        })
      } catch { /* ignore broken file */ }
    }
    return items.sort((a, b) => Date.parse(b.auditedAt || 0) - Date.parse(a.auditedAt || 0))
  }

  function pruneHistory() {
    const all = listAudits()
    for (const old of all.slice(MAX_HISTORY)) {
      deleteAudit(old.id)
    }
  }

  function listReports() {
    ensureDirs()
    try {
      return fs
        .readdirSync(reportsDir)
        .filter((name) => /\.(md|html)$/i.test(name))
        .map((name) => {
          const st = fs.statSync(path.join(reportsDir, name))
          return { name, ext: path.extname(name).toLowerCase(), size: st.size, mtime: st.mtimeMs }
        })
        .sort((a, b) => b.mtime - a.mtime)
    } catch {
      return []
    }
  }

  function resolveReportPath(fileName) {
    const clean = String(fileName ?? '')
    if (!clean || clean !== path.basename(clean) || /[\\/]/.test(clean) || !/\.(md|html)$/i.test(clean)) {
      throw new Error('报告文件名无效')
    }
    const full = path.join(reportsDir, clean)
    if (!fs.existsSync(full)) throw new Error('报告文件不存在')
    return full
  }

  return {
    rootDir,
    historyDir,
    reportsDir,
    readSettings,
    saveSettings,
    saveAudit,
    loadAudit,
    deleteAudit,
    listAudits,
    listReports,
    resolveReportPath,
  }
}
