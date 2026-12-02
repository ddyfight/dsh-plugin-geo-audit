<p align="center">
  <img src="icon.svg" width="84" height="84" alt="GEO Site Auditor logo" />
</p>

<h1 align="center">GEO Site Auditor (dsh-plugin-geo-audit)</h1>

<p align="center">
  <strong>Evidence-Based 5-Pillar GEO Audits & AI Diagnosis for DeepSeek Harness</strong>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | English
</p>

<p align="center">
  <a href="https://github.com/ddyfight/dsh-plugin-geo-audit/releases"><img src="https://img.shields.io/github/v/release/ddyfight/dsh-plugin-geo-audit?color=2563eb" alt="GitHub release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-16a34a" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-0ea5e9" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-4176e6" alt="DeepSeek Harness Plugin" />
</p>

---

## Overview

**`dsh-plugin-geo-audit`** is a zero-dependency native plugin for **DeepSeek Harness (DSH)** that audits how well any website can be crawled, chunked, verified, and cited by modern AI search engines — covering **Doubao (Bytespider), DeepSeek Search, Tencent Yuanbao, Kimi/Metaso, Baidu Wenxin, ChatGPT Search (OAI-SearchBot), and Perplexity**.

It combines **Princeton/KDD 2024 GEO research signals**, **RAG semantic chunking simulation**, **Google E-E-A-T & JSON-LD `@id` entity graph analysis**, **`llmstxt.org` compliance validation**, and **11 real-world search/AI crawler probes** — while natively reusing your existing DeepSeek Harness LLM configuration with **zero extra API keys**.

Enter a URL to collect technical evidence across five pillars. By default, the workbench then uses your DSH model to explain the findings, prioritize fixes, and suggest concrete changes. **AI diagnosis is part of the default workflow, with no separate API key required.**

### Key Features

- **Native DSH LLM Reuse (Zero Extra Keys)**: Integrates directly with DSH's `ctx.get('llm')` and `agentDefaultModel` services to power AI diagnosis, simulated RAG retrieval tests, and multi-turn follow-up Q&A.
- **Zero Runtime Dependencies**: Pure Node.js ESM (`>=20.0.0`). Crawling and rule-based analysis run on the DSH host; AI diagnosis uses your configured DSH model. See [Privacy & Security](#privacy--security).
- **Strict A–F Grading & Hard-Gate Caps**: Consulting-grade strict rubric (`A 90–100`, `B 75–89`, `C 55–74`, `D 35–54`, `F 0–34`) with pillar caps, stacked P0/P1 deductions, total hard caps, and a transparent `scoreBreakdown` audit trail.
- **Stable Sampling & Reproducible Scoring (v2.1)**: Order-preserving concurrency, stable sorting, Keep-Alive warm-up and repeated P50 TTFB sampling, and exponential-backoff retries. The same inputs are scored by the same rules; changes in page responses or network conditions can change the results.
- **Detects 4 Hidden AI-Search Blockers**:
  1. **Mobile UA Inner-Page Fallback Trap**: Detects when mobile AI crawlers (such as `Bytespider` or mobile `Baiduspider`) request inner pages and silently receive the homepage HTML instead.
  2. **Full Sitemap Prerender Coverage Scan**: Uses lightweight HTTP Range probes to identify un-prerendered SPA URLs falling back to homepage HTML and dirty URLs.
  3. **Missing `<a href>` Internal Links & Soft-404**: Catches JS `@click` navigation islands and non-existent routes returning `200 OK`.
  4. **Cross-Page Entity Contradictions & Prerender Animation Freeze**: Compares key company metrics across homepage and inner pages to flag static prerender snapshots that froze count-up animations mid-way.
- **Plug-and-Play 5-File Fix-Pack**: Auto-generates customized `robots.txt`, `llms.txt`, JSON-LD `@graph` Schema, Nginx routing/true-404 rules, and HTML5/prerender frontend patches.
- **6-Tab DSH Workbench + Standalone SVG Radar HTML Reports**: Includes multi-site competitor comparison (2–5 sites), single-page RAG debugger, and offline-ready HTML/Markdown deliverables.

---

## 5-Pillar Scoring Model

| Pillar | Weight | Benchmark Standard | Key Signals |
| :--- | :-: | :--- | :--- |
| **1. Crawl & Agent Access** | **25%** | Crawler Protocols / SSR / `llmstxt.org` | 11 AI & search crawlers, mobile fallback trap, Sitemap prerender scan, Keep-Alive P50 TTFB, Soft-404, `<a href>` link graph, `robots.txt` (search vs training bots), `X-Robots-Tag`/`noai`, `/llms.txt` spec |
| **2. RAG Chunkability** | **20%** | RAG Chunking / HTML5 Semantics | `<main>` coverage, H1–H6 outline tree, **RAG chunk simulator** (ideal 150–500 char chunk ratio & oversized wall warnings), HTML `<table>`/lists, image `alt`, text-to-HTML SNR |
| **3. GEO Citability** | **20%** | Princeton / KDD 2024 GEO | Quantitative stat density (`>=12/1k` full score; `0` capped `<=32`), authoritative citations & quotes, Answer-First intros & FAQ coverage, content freshness years, anti-fluff deductions |
| **4. Entity Graph & E-E-A-T** | **20%** | Google E-E-A-T / Schema.org | JSON-LD `@id` graph depth & coverage (`0` Schema capped `<=25`), trust/contact/ICP/author signals, authoritative outlinks, cross-page entity conflicts & animation-freeze detection (capped `<=42`) |
| **5. Multi-AI Ecosystem Readiness** | **15%** | 6 Major AI Search Engines | Individual readiness scores & primary blockers for **Doubao, DeepSeek Search, Tencent Yuanbao, Kimi/Metaso, Baidu Wenxin, and ChatGPT/Perplexity** |

---

## Installation

### Option 1: DeepSeek Harness Plugin Market (Recommended)

Open DeepSeek Harness → **Plugins / Plugin Market (`dshmarket`)** → search for **`dsh-plugin-geo-audit`** → click **Install & Enable**, then restart DSH.

### Option 2: DSH CLI

```bash
# Install from prebuilt GitHub Release tarball (recommended)
dsh plugin --profile web add "https://github.com/ddyfight/dsh-plugin-geo-audit/releases/download/v2.1.0/dsh-plugin-geo-audit-2.1.0.tgz"

# Or install directly from GitHub source
dsh plugin --profile web add "github:ddyfight/dsh-plugin-geo-audit#main"
```

---

## Usage

- **Workbench UI**: Open **GEO Audit** from the left sidebar or click **GEO** in the conversation header to dock it in the right pane.
- **Slash Command**: `/geo https://example.com [quick|full]`
- **6 Built-in Agent Tools** (with bundled skill `geo-site-audit`):
  - `geo_audit_site` — Full or quick 5-pillar site audit
  - `geo_audit_page` — Single-page RAG chunking, citability & PC vs Mobile UA inspector
  - `geo_audit_compare` — Side-by-side 5-pillar benchmark for 2–5 websites
  - `geo_audit_simulate` — LLM-driven retrieval and misinterpretation simulation with before/after rewrites; not a measurement of live search rankings or citations
  - `geo_audit_fixpack` — Generate & export 5 tailored remediation code files
  - `geo_audit_export` — Export Markdown + standalone SVG radar HTML report

---

## Privacy & Security

- **Crawling and rule-based analysis run on the DSH host**: The plugin makes HTTP requests to the target site, then parses and scores the responses on the machine running DSH. The plugin saves audit history and exported reports to `~/.dsh/geo-audit-panel/` on that host, which may differ from the device opening the workbench.
- **AI diagnosis runs automatically by default**: When the workbench's automatic diagnosis checkbox is on, DSH sends the target URL, audit findings and evidence (including selected page text or RAG excerpts), and any focus note to the model. Retrieval simulation and follow-up requests may also include page samples, your question, and prior turns.
- **The recipient depends on your DSH model configuration**: The workbench tries the selected model first and may fall back to the current DSH default. For remote models, review the relevant providers' data-handling policies before submitting internal pages or sensitive content. To run only the rule-based audit in the workbench, uncheck automatic diagnosis and skip manual diagnosis, retrieval simulation, and follow-up Q&A. The `/geo` command still attempts automatic diagnosis.
- **No Credential File Access**: Calls models exclusively via DSH's official `ctx.get('llm')` host service; never reads `.credentials.yaml`.
- **Host Auth Integration**: All `/geo-audit/*` HTTP routes enforce DSH `connection.requestRejection`.

---

## Development & Testing

```bash
npm run check
npm test
npm run pack:check
```

See [PUBLISHING.md](PUBLISHING.md) for GitHub, npm, and DeepSeek Harness Plugin Market (`awesome-dsh-plugin`) submission instructions.

## License

[MIT](LICENSE)
