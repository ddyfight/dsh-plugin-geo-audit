<p align="center">
  <img src="icon.svg" width="84" height="84" alt="GEO Site Auditor logo" />
</p>

<h1 align="center">GEO 官网体检专家 (dsh-plugin-geo-audit)</h1>

<p align="center">
  <strong>用实测证据做五维 GEO 体检与 AI 诊断 · DeepSeek Harness 原生插件</strong>
</p>

<p align="center">
  简体中文 | <a href="README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/ddyfight/dsh-plugin-geo-audit/releases"><img src="https://img.shields.io/github/v/release/ddyfight/dsh-plugin-geo-audit?color=2563eb" alt="GitHub release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-16a34a" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20.0.0-339933" alt="Node.js >= 20" />
  <img src="https://img.shields.io/badge/dependencies-0-0ea5e9" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/DeepSeek%20Harness-Plugin-4176e6" alt="DeepSeek Harness Plugin" />
</p>

---

## 为什么需要这款插件？

当用户向 **豆包、DeepSeek 联网搜索、腾讯元宝、Kimi/秘塔、文心、ChatGPT Search、Perplexity** 提问时，企业官网能否被 AI **抓得到、切得准、敢引用、不产生幻觉**，直接决定了品牌在生成式搜索时代的曝光与获客转化。

传统的 SEO 工具只看传统搜索指标，很难发现 AI 爬虫时代最致命的隐形暗雷。**`dsh-plugin-geo-audit`** 融合 **Princeton/KDD 2024 GEO 实证标准 × RAG 语义切块工程 × Google E-E-A-T 与 Schema 实体图谱 × `llmstxt.org` 协议 × 国内外六大 AI 生态召回特征**，只需输入网址，即可完成从 **底层抓包定位 → 严格五维打分 → AI 模拟召回 → 即插即用修复代码交付** 的全闭环。

输入网址后，工作台先抓取页面并完成五维规则体检，再由 DSH 模型结合实测证据解释问题、排定整改优先级，并给出可执行的修改示例。**AI 诊断是默认工作流，不需要另配 API Key。**

### 核心亮点

- **零额外 API Key，原生复用 DSH 模型**：通过 DeepSeek Harness 官方 `ctx.get('llm')` 与 `agentDefaultModel` 服务自动导入你已配置的全部模型，零重复配置。
- **零第三方运行时依赖**：纯 Node.js 原生 ESM。抓取与规则分析在运行 DSH 的机器上执行；AI 诊断走 DSH 已配置的模型，详见[隐私与安全说明](#隐私与安全说明)。
- **严苛 A–F 熔断评分体系**：拒绝“人人 80 分”的虚高打分，内置维度硬封顶、P0/P1 叠加扣分与总分红线熔断，并透明展示 `scoreBreakdown` 扣分审计轨。
- **稳定采样与可复核评分（v2.1）**：保序并发、稳定排序、Keep-Alive 预热后多次采样取 P50 TTFB，以及指数退避重试。相同输入按同一规则评分；页面响应或网络表现变化时，复测结果也可能变化。
- **专抓四大隐形 GEO 暗雷**：
  1. **移动端 UA 吞内页**：实测 `Bytespider`（豆包默认移动爬虫）与百度移动爬虫抓取内页是否被 Nginx/H5 分流规则静默退回首页。
  2. **Sitemap 预渲染覆盖率全量轻扫**：Range 切片并发巡检全站 Sitemap，精准揪出未预渲染回退首页的假 200 页面与脏 URL。
  3. **站内 `@click` 假内链 & Soft-404**：识别 Vue/React 缺少真实 `<a href>` 的孤岛页面以及死链返回 200 的 Soft-404 陷阱。
  4. **跨页实体数据自相矛盾 / 预渲染冻住滚动动画**：自动对比首页与关于页的核心企业数字，精准识别同比例缩水（预渲染截断数字递增动画）导致的 AI 实体幻觉风险。

---

## 权威五维评测模型与严格定级标尺

| 评测维度 | 权重 | 权威标准依据 | 核心检测指标 |
| :--- | :-: | :--- | :--- |
| **1. 抓取与代理接入** | **25%** | 爬虫协议 / SSR / `llmstxt.org` | 11 大国内外搜索与 AI 爬虫矩阵、移动端吞内页、Sitemap 预渲染覆盖率、Keep-Alive P50 TTFB、Soft-404、真实 `<a href>` 内链、`robots.txt`（区分检索 vs 训练爬虫）、`X-Robots-Tag`/`noai`、`/llms.txt` 规范校验 |
| **2. RAG 可切块与提取度** | **20%** | RAG 切块工程 / HTML5 语义树 | `<main>` 正文占比、H1–H6 目录大纲、**真实 RAG 语义切块模拟**（150–500 字理想块占比 / 超长文本墙预警）、HTML `<table>` 与列表、图片 `alt`、页面信噪比 |
| **3. 内容可引用度 (GEO)** | **20%** | Princeton / KDD 2024 GEO | 量化统计数据密度（≥12 条/千字满分，0 数据硬封顶 ≤32）、权威出处引用与专家引语、首段结论前置（Answer-First）与 FAQ、内容时效性年份、绝对化吹嘘营销词严扣 |
| **4. 实体图谱与 E-E-A-T** | **20%** | Google E-E-A-T / Schema.org | JSON-LD `@id` 实体图谱深度与覆盖率（0 Schema 硬封顶 ≤25）、ICP/联系方式/地址/资质/作者背书、权威外链、跨页实体矛盾与动画截断检测（命中封顶 ≤42） |
| **5. 多 AI 平台生态适配** | **15%** | 国内 5 大 AI + 海外 AI 搜索 | 针对 **豆包、DeepSeek 联网、腾讯元宝、Kimi/秘塔、文心、ChatGPT/Perplexity** 独立建模输出适配分与头号卡点 |

### 严格五级定级与红线熔断规则

- **五级定级**：`A (90–100 标杆，需 0 P0 且全维 ≥75)` · `B (75–89 良好，需 0 P0 且全维 ≥55)` · `C (55–74 勉强)` · `D (35–54 受阻)` · `F (0–34 高危)`
- **叠加扣分**：在严格五维加权分基础上，P0 致命项每项叠扣 `-3`（上限 `-12`），P1 重要项每项叠扣 `-1`（上限 `-6`）。
- **总分硬封顶**：
  - 命中 `≥3` 项 P0 → 总分强制封顶 **`≤34`（F 级）**
  - 命中 `2` 项 P0 → 总分强制封顶 **`≤46`（最高 D 级）**
  - 命中 `1` 项 P0 → 总分强制封顶 **`≤62`（最高 C 级）**
  - 任意维度得分 `<40` → 总分强制封顶 **`≤72`（最高 C 级）**

---

## 快速安装

### 方式一：在 DeepSeek Harness 客户端 / 插件市场一键安装（推荐）

1. 打开 DeepSeek Harness 桌面版或 `dsh web`；
2. 进入 **插件市场（`dshmarket` 或「插件 → 发现」）** 搜索 **`dsh-plugin-geo-audit`** 或 **GEO 体检**，点击 **安装并启用**；
3. 或在 **插件 → 添加插件** 中直接输入包名 **`dsh-plugin-geo-audit`** 点击安装，重启 DSH 即可生效。

### 方式二：通过 `dsh` 命令行安装

```bash
# 从 GitHub Release 预构建包安装（推荐，免构建）
dsh plugin --profile web add "https://github.com/ddyfight/dsh-plugin-geo-audit/releases/download/v2.1.0/dsh-plugin-geo-audit-2.1.0.tgz"

# 或直接从 GitHub 仓库源码安装
dsh plugin --profile web add "github:ddyfight/dsh-plugin-geo-audit#main"
```

安装完成后重启 DeepSeek Harness，即可在 **左侧边栏「GEO 体检」**、**对话窗口右上角「GEO」快捷按钮** 以及 **对话框工具/斜杠命令** 中使用。

---

## 三种使用方式

### 1. 六页签可视化工作台
- **五维总览**：实时 SVG 五维雷达图 + 严格评分熔断审计轨 + 六大 AI 平台适配卡 + 八项快速自检 + P0/P1/P2 问题定位与 `curl` 一键复现命令。
- **RAG / 可引用度 / 爬虫**：Princeton GEO 5 项子指标、AI 视角 RAG 切块预览、11 大国内外爬虫实测矩阵、移动 UA 内页对比与 Sitemap 预渲染明细。
- **AI 诊断与召回模拟**：复用 DSH 当前模型流式生成分角色 3 周改造排期；模拟 5 条真实商业提问的 RAG 命中率、AI 幻觉陷阱与 **Before → After 改写示范**；支持基于实测证据多轮追问。
- **即用修复代码包（Fix-Pack）**：根据目标站实测缺陷自动定制 **5 份即用文件**（`robots.txt`、`llms.txt`、`schema-jsonld.html`、`nginx-geo-fix.conf`、`frontend-geo-patches.html`），一键复制或落盘交付开发。
- **竞品横评 & 单页调试**：一次输入 2–5 个官网输出五维横向对比表；输入任意详情页 URL 深度剖析 PC vs 豆包移动 UA 源码与 RAG 切块。
- **历史与报告**：本地历史审计切换，一键导出并打开 **带 SVG 五维雷达图的独立单文件 HTML 交付报告** 与 Markdown 报告。

### 2. 对话框斜杠命令
```text
/geo https://example.com
/geo https://example.com quick
```

### 3. 对话 Agent 自动调用 6 大内置工具（含内置 Skill `geo-site-audit`）

你可以直接在 DeepSeek Harness 聊天框用自然语言驱动，例如：
- *「全面体检一下 `https://example.com/` 的 GEO 情况，做一次 AI 召回模拟并导出可发给客户的 HTML 报告」*
- *「对比一下 `https://site-a.com` 和 `https://site-b.com` 在豆包、DeepSeek 和 RAG 切块上的差距」*
- *「基于刚才的检测结果，导出即插即用的修复代码包」*

| AI 工具名 | 核心能力 |
| :--- | :--- |
| `geo_audit_site` | 全站五维权威 GEO 体检（支持 `full` 全量与 `quick` 快速模式） |
| `geo_audit_page` | 单页深度 RAG 切块、Princeton 可引用度与 PC/移动 UA 对照调试 |
| `geo_audit_compare` | 2–5 个官网五维 + 六大 AI 平台横向竞品对比 |
| `geo_audit_simulate` | 复用 DSH 模型，根据实测页面样本模拟 RAG 召回与误读风险；不代表目标引擎的真实排名或引用结果 |
| `geo_audit_fixpack` | 自动生成并导出 5 份定制化即用修复代码包 |
| `geo_audit_export` | 导出 Markdown + 带 SVG 五维雷达图的独立可视化 HTML 交付报告 |

---

## 隐私与安全说明

- **抓取与规则分析在 DSH 主机执行**：插件向目标网站发起 HTTP 请求，在运行 DSH 的机器上解析页面、计算规则评分，并把插件的检测历史和导出报告写入 `~/.dsh/geo-audit-panel/`。该路径位于 DSH 主机，不一定是打开工作台的设备。
- **默认自动做 AI 诊断**：工作台默认勾选「检测完成后自动调用 DSH 模型生成五维诊断报告」。诊断会通过 DSH 把目标 URL、审计发现和证据（含部分页面文本或 RAG 样本），以及你填写的关注重点（如有）发给模型。使用召回模拟或多轮追问时，相应模型请求也可能包含页面样本、问题与追问历史。
- **模型接收方由 DSH 配置决定**：优先使用工作台选定的模型，必要时可能回退到 DSH 当前默认模型。若配置的是远程模型，请在提交内部页面或敏感内容前确认相关提供方的数据处理条款。只做规则体检时，可在工作台取消上述复选框，不再点手动诊断、召回模拟或追问；`/geo` 命令仍会尝试自动诊断。
- **零凭据读取**：严格通过 DeepSeek Harness 官方 `ctx.get('llm')` 服务接口调用已配置的模型，绝不直接读取本地 `.credentials.yaml` 或任何密钥文件。
- **宿主鉴权复用**：全部 `/geo-audit/*` API 路由均接入 DSH `connection.requestRejection` 鉴权守卫。

---

## 本地开发与测试

```bash
git clone https://github.com/ddyfight/dsh-plugin-geo-audit.git
cd dsh-plugin-geo-audit

# 语法检查
npm run check

# 运行完整单元测试与 DSH Host 集成测试
npm test

# 预览 npm 发包白名单内容
npm run pack:check
```

如需提交到 DeepSeek Harness 插件市场，请参考 [PUBLISHING.md](PUBLISHING.md)。

---

## License

[MIT](LICENSE)
