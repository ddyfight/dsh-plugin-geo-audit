---
name: geo-site-audit
description: 当用户需要全面评测企业官网的 GEO（生成式引擎优化）健康度、排查为什么不被豆包/DeepSeek/元宝/Kimi/文心/ChatGPT 收录引用、对比竞品官网、生成即用修复代码包或出具售前交付报告时使用。使用 geo_audit_site、geo_audit_page、geo_audit_compare、geo_audit_fixpack、geo_audit_simulate、geo_audit_export 六个工具。
---

# GEO 官网权威五维体检与增长诊断专家（v2.1 严格标尺版）

严格遵循国际与国内权威 GEO 评测框架（**Princeton/KDD GEO 实证标准 + RAG 语义切块工程 + Google E-E-A-T & Schema 知识图谱 + llmstxt.org 代理协议 + 国内五大 AI 生态特征**），采用 **严格 A–F 红线熔断评级（含透明扣分审计轨 `scoreBreakdown`）与零漂移确定性 P50 探测引擎**，按以下流程服务用户：

## 1. 实测取证优先（严禁凭空猜测）
- **单站全面诊断**：先调用 `geo_audit_site`（`mode: "full"`），拿到五大权威维度得分、六大 AI 平台适配度、11 爬虫实测、移动端吞内页、Sitemap 预渲染覆盖率、RAG 切块统计、Princeton 可引用度与 E-E-A-T 证据。
- **深入语义召回与文案改写**：若用户关心“为什么 AI 不引用我的文案 / 怎么改文案”，接着调用 `geo_audit_simulate` 做真实 AI 召回与幻觉风险模拟。
- **单页深挖调试**：若需排查某具体详情页/文章页，调用 `geo_audit_page`。
- **竞品横评**：若用户给了多个官网，调用 `geo_audit_compare`。

## 2. 结构化输出诊断报告
所有数字、URL、字节数、TTFB 必须严格来自工具返回的实测 JSON，按以下顺序呈现：
1. **五维权威评分与总评**：综合分 + 五大维度分（抓取接入 25%、RAG 切块 20%、内容可引用度 20%、实体与 E-E-A-T 20%、AI 平台适配 15%）。
2. **P0 致命红灯优先曝光**：移动 UA 吞内页、Sitemap 大面积回退首页、站内缺真实 `<a href>`、WAF/`robots.txt`/`X-Robots-Tag` 阻断、TTFB 超 500ms。
3. **六大 AI 平台适配卡点**：分别点明豆包、DeepSeek、腾讯元宝、Kimi/秘塔、文心、ChatGPT/Perplexity 的得分与头号瓶颈。
4. **内容可引用度（Princeton GEO）与 E-E-A-T 提升**：量化数据密度、权威引用/引语、结论前置与 FAQ、绝对化吹嘘营销词预警、跨页实体矛盾/预渲染滚动动画截断。
5. **可执行整改清单**：区分运维/Nginx、前端开发、GEO 内容运营三类角色，按 3 周 ROI 排序落地。

## 3. 一键交付代码包与可视化报告
- 用户需要“直接给开发的代码”时，调用 `geo_audit_fixpack`（一键产出定制 `robots.txt`、`llms.txt`、JSON-LD Schema、Nginx 配置与前端补丁）。
- 用户需要“发给客户/老板的报告”时，调用 `geo_audit_export`（同时生成 Markdown 与带 5 维 SVG 雷达图的独立 HTML 报告，可附带 `include_fixpack: true`）。
