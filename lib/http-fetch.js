/**
 * 零依赖 HTTP/HTTPS 抓取模块（v2.1 确定性与高稳定版）
 * - 支持指数退避重试（应对源站/Nginx 瞬时限流或断连，杜绝偶发漏检）
 * - 支持冷连接预热与 P50 中位数 TTFB 测量，消除单包网络抖动导致的评分漂移
 * - mapPool 严格保持输入顺序返回，杜绝异步完成先后导致的统计结果变化
 */
import http from 'node:http'
import https from 'node:https'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'

export const DEFAULT_DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export const DEFAULT_MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

export const CRAWLER_MATRIX = [
  {
    id: 'baiduspider-pc',
    name: '百度爬虫 (PC)',
    ecosystem: '文心 / 百度 AI 搜索',
    mobile: false,
    ua: 'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
  },
  {
    id: 'baiduspider-mobile',
    name: '百度爬虫 (移动)',
    ecosystem: '百度移动优先 / 文心',
    mobile: true,
    ua: 'Mozilla/5.0 (Linux;u;Android 4.2.2;zh-cn;) AppleWebKit/534.46 (KHTML,like Gecko) Version/5.1 Mobile Safari/10600.6.3 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
  },
  {
    id: 'bytespider-mobile',
    name: 'Bytespider (默认移动)',
    ecosystem: '豆包 / 今日头条',
    mobile: true,
    ua: 'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
  },
  {
    id: 'bytespider-pc',
    name: 'Bytespider (桌面)',
    ecosystem: '字节系桌面抓取',
    mobile: false,
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 (compatible; Bytespider)',
  },
  {
    id: 'sogou',
    name: '搜狗爬虫',
    ecosystem: '腾讯元宝 / 搜狗搜索',
    mobile: false,
    ua: 'Sogou web spider/4.0(+http://www.sogou.com/docs/help/webmasters.htm#07)',
  },
  {
    id: 'yisouspider',
    name: '神马/夸克爬虫',
    ecosystem: '通义 / 夸克 AI',
    mobile: false,
    ua: 'Mozilla/5.0 (Windows NT 6.1; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/69.0.3497.81 YisouSpider/5.0 Safari/537.36',
  },
  {
    id: 'bingbot',
    name: 'Bingbot',
    ecosystem: 'ChatGPT / Copilot / DeepSeek 聚合',
    mobile: false,
    ua: 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  },
  {
    id: 'oai-searchbot',
    name: 'OAI-SearchBot',
    ecosystem: 'ChatGPT 联网搜索',
    mobile: false,
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot',
  },
  {
    id: 'gptbot',
    name: 'GPTBot',
    ecosystem: 'OpenAI 模型训练',
    mobile: false,
    ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot',
  },
  {
    id: 'perplexitybot',
    name: 'PerplexityBot',
    ecosystem: 'Perplexity AI 搜索',
    mobile: false,
    ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
  },
  {
    id: 'claudebot',
    name: 'ClaudeBot',
    ecosystem: 'Anthropic Claude',
    mobile: false,
    ua: 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
  },
]

export function normalizeUrl(raw) {
  const input = String(raw ?? '').trim()
  if (!input) throw new Error('请输入要检测的网址')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`
  let parsed
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error(`网址格式无效：${input}`)
  }
  if (!/^https?:$/.test(parsed.protocol) || !parsed.hostname) {
    throw new Error(`仅支持 http:// 或 https:// 网址：${input}`)
  }
  return parsed.href
}

/** 计算数组的中位数（P50），抗单包网络毛刺 */
export function median(values) {
  const nums = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (!nums.length) return 0
  const mid = Math.floor(nums.length / 2)
  const val = nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2
  return Number(val.toFixed(1))
}

function decodeBody(buf, encoding) {
  const enc = String(encoding ?? '').toLowerCase().trim()
  try {
    if (enc === 'gzip') return zlib.gunzipSync(buf)
    if (enc === 'br') return zlib.brotliDecompressSync(buf)
    if (enc === 'deflate') return zlib.inflateSync(buf)
  } catch { /* fallback to raw buffer */ }
  return buf
}

function parseContentLength(headers, fallbackLen) {
  const cr = headers['content-range']
  if (typeof cr === 'string') {
    const m = /\/(\d+)\s*$/.exec(cr)
    if (m) return Number(m[1])
  }
  const cl = headers['content-length']
  if (cl !== undefined && /^\d+$/.test(String(cl).trim())) {
    return Number(String(cl).trim())
  }
  return fallbackLen
}

function isRetryableResponse(res) {
  return res.status === null || res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const t = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
  })
}

function requestOnce(urlStr, options = {}) {
  const {
    method = 'GET',
    ua = DEFAULT_DESKTOP_UA,
    timeoutMs = 13000,
    rangeBytes = null,
    maxBytes = 2 * 1024 * 1024,
    acceptEncoding = true,
    signal = null,
  } = options

  return new Promise((resolve) => {
    let parsed
    try {
      parsed = new URL(urlStr)
    } catch (err) {
      resolve({ ok: false, status: null, url: urlStr, ttfbMs: 0, totalMs: 0, error: err.message })
      return
    }
    const client = parsed.protocol === 'https:' ? https : http
    const headers = {
      'User-Agent': ua,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Connection: 'close',
    }
    if (rangeBytes) {
      headers.Range = `bytes=0-${rangeBytes - 1}`
      headers['Accept-Encoding'] = 'identity'
    } else if (acceptEncoding) {
      headers['Accept-Encoding'] = 'gzip, deflate, br'
    } else {
      headers['Accept-Encoding'] = 'identity'
    }

    const t0 = performance.now()
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      resolve(value)
    }

    const req = client.request(
      parsed,
      { method, headers, timeout: timeoutMs, rejectUnauthorized: true },
      (res) => {
        const ttfbMs = Number((performance.now() - t0).toFixed(1))
        const status = res.statusCode ?? 0
        const resHeaders = res.headers ?? {}

        if (method === 'HEAD') {
          res.resume()
          finish({
            ok: status >= 200 && status < 400,
            status,
            url: urlStr,
            ttfbMs,
            totalMs: Number((performance.now() - t0).toFixed(1)),
            headers: resHeaders,
            rawSize: parseContentLength(resHeaders, 0),
            text: '',
          })
          return
        }

        const chunks = []
        let received = 0
        let truncated = false
        const byteCap = rangeBytes ? Math.max(rangeBytes * 2, 8192) : maxBytes

        res.on('data', (chunk) => {
          if (received < byteCap) {
            const slice = received + chunk.length > byteCap ? chunk.subarray(0, byteCap - received) : chunk
            chunks.push(slice)
            received += slice.length
            if (received >= byteCap) {
              truncated = true
              res.destroy()
            }
          }
        })

        const finalizeBody = () => {
          const rawBuf = Buffer.concat(chunks)
          const decoded = truncated && resHeaders['content-encoding'] ? rawBuf : decodeBody(rawBuf, resHeaders['content-encoding'])
          const totalMs = Number((performance.now() - t0).toFixed(1))
          const reportedSize = parseContentLength(resHeaders, decoded.length)
          finish({
            ok: status >= 200 && status < 300,
            status,
            url: urlStr,
            ttfbMs,
            totalMs,
            headers: resHeaders,
            rawSize: reportedSize,
            decodedSize: decoded.length,
            truncated,
            text: decoded.toString('utf8'),
          })
        }

        res.on('end', finalizeBody)
        res.on('close', finalizeBody)
        res.on('error', (err) => {
          if (truncated) finalizeBody()
          else {
            finish({
              ok: false,
              status,
              url: urlStr,
              ttfbMs,
              totalMs: Number((performance.now() - t0).toFixed(1)),
              headers: resHeaders,
              rawSize: 0,
              text: '',
              error: err.message,
            })
          }
        })
      },
    )

    const onAbort = () => req.destroy(new Error('请求已取消'))
    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    req.on('timeout', () => req.destroy(new Error(`请求超时（>${timeoutMs}ms）`)))
    req.on('error', (err) => {
      finish({
        ok: false,
        status: null,
        url: urlStr,
        ttfbMs: Number((performance.now() - t0).toFixed(1)),
        totalMs: Number((performance.now() - t0).toFixed(1)),
        headers: {},
        rawSize: 0,
        text: '',
        error: err.message,
      })
    })

    req.end()
  })
}

/**
 * 发起 HTTP 请求（内置指数退避重试 + 重定向链记录）
 */
export async function fetchHttp(urlStr, options = {}) {
  const { followRedirects = true, maxRedirects = 6, retries = 2, ...rest } = options
  let current = urlStr
  const redirects = []
  let firstTtfbMs = null
  let totalRetriesUsed = 0
  const startAll = performance.now()

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let res = await requestOnce(current, rest)
    for (let attempt = 0; attempt < retries && isRetryableResponse(res) && !rest.signal?.aborted; attempt += 1) {
      totalRetriesUsed += 1
      await sleep(300 * (attempt + 1), rest.signal)
      res = await requestOnce(current, rest)
    }
    if (firstTtfbMs === null) firstTtfbMs = res.ttfbMs

    const location = res.headers?.location
    if (followRedirects && location && [301, 302, 303, 307, 308].includes(res.status)) {
      let nextUrl
      try {
        nextUrl = new URL(location, current).href
      } catch {
        return { ...res, finalUrl: current, redirects, firstTtfbMs, retriesUsed: totalRetriesUsed }
      }
      redirects.push({ from: current, to: nextUrl, status: res.status, ttfbMs: res.ttfbMs })
      current = nextUrl
      continue
    }

    return {
      ...res,
      requestedUrl: urlStr,
      finalUrl: current,
      redirects,
      firstTtfbMs,
      retriesUsed: totalRetriesUsed,
      chainTotalMs: Number((performance.now() - startAll).toFixed(1)),
    }
  }

  return {
    ok: false,
    status: null,
    requestedUrl: urlStr,
    finalUrl: current,
    redirects,
    ttfbMs: firstTtfbMs ?? 0,
    totalMs: Number((performance.now() - startAll).toFixed(1)),
    retriesUsed: totalRetriesUsed,
    headers: {},
    rawSize: 0,
    text: '',
    error: `重定向次数超过上限（${maxRedirects}）`,
  }
}

/**
 * 基于 Keep-Alive 复用连接的真实 HTTP TTFB 采样（符合 W3C 规范，剥离冷 TLS 握手噪音）：
 * 1. 先发送 1 次预热请求建连（顺带记录冷建连耗时 coldMs）；
 * 2. 在同一条长连接上连续发送 N 次轻量探测，取 P50 中位数作为稳定 TTFB，彻底消除单包抖动。
 */
export async function measureStableTtfb(urlStr, options = {}) {
  const { samples = 5, ua = DEFAULT_DESKTOP_UA, timeoutMs = 10000, signal = null } = options
  const parsed = new URL(urlStr)
  const isHttps = parsed.protocol === 'https:'
  const client = isHttps ? https : http
  const agent = isHttps
    ? new https.Agent({ keepAlive: true, maxSockets: 2 })
    : new http.Agent({ keepAlive: true, maxSockets: 2 })

  const probeOnce = () =>
    new Promise((resolve) => {
      const t0 = performance.now()
      let settled = false
      const done = (val) => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        resolve(val)
      }
      const req = client.request(
        parsed,
        {
          method: 'GET',
          agent,
          timeout: timeoutMs,
          headers: {
            'User-Agent': ua,
            Accept: 'text/html,*/*;q=0.8',
            'Accept-Encoding': 'identity',
            Range: 'bytes=0-2047',
            Connection: 'keep-alive',
          },
        },
        (res) => {
          const ttfbMs = Number((performance.now() - t0).toFixed(1))
          const status = res.statusCode ?? 0
          // 正常排空响应体（<4MB）以真正复用 Keep-Alive 长连接，避免 res.destroy() 破坏连接池导致重新 TLS 握手
          let bytes = 0
          res.on('data', (chunk) => {
            bytes += chunk.length
            if (bytes > 4 * 1024 * 1024) res.destroy()
          })
          res.on('end', () => done({ status, ttfbMs }))
          res.on('close', () => done({ status, ttfbMs }))
          res.on('error', () => done({ status, ttfbMs }))
        },
      )
      const onAbort = () => req.destroy(new Error('请求已取消'))
      if (signal) {
        if (signal.aborted) { onAbort(); return }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      req.on('timeout', () => req.destroy(new Error('TTFB 探测超时')))
      req.on('error', () => done({ status: null, ttfbMs: 0 }))
      req.end()
    })

  try {
    const warm = await probeOnce()
    const list = []
    for (let i = 0; i < samples; i += 1) {
      if (signal?.aborted) throw new Error('检测已取消')
      const r = await probeOnce()
      if (r.status !== null && r.ttfbMs > 0) list.push(r.ttfbMs)
    }
    if (!list.length && warm.ttfbMs > 0) list.push(warm.ttfbMs)
    const sorted = [...list].sort((a, b) => a - b)
    return {
      samples: list,
      p50Ms: median(list),
      minMs: sorted[0] ?? 0,
      maxMs: sorted[sorted.length - 1] ?? 0,
      avgMs: list.length ? Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(1)) : 0,
      jitterMs: sorted.length ? Number((sorted[sorted.length - 1] - sorted[0]).toFixed(1)) : 0,
      coldMs: warm.ttfbMs || 0,
    }
  } finally {
    agent.destroy()
  }
}

/** 严格保序并发池（可选轻微节流避免打触发目标站限流） */
export async function mapPool(items, concurrency, worker, signal = null, delayMs = 0) {
  const limit = Math.max(1, Math.min(concurrency || 4, items.length || 1))
  const results = new Array(items.length)
  let cursor = 0
  async function runner() {
    while (cursor < items.length) {
      if (signal?.aborted) break
      const index = cursor++
      results[index] = await worker(items[index], index)
      if (delayMs > 0 && cursor < items.length) await sleep(delayMs, signal)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runner()))
  return results
}
