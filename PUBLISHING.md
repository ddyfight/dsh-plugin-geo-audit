# 发布与上架 DeepSeek Harness 插件市场记录

本仓库已按 `awesome-dsh-plugin` 与 `dshmarket` 规范完成结构、零运行时依赖、脱敏、图标（`assets/icon-180.png`）与 GitHub Release 预构建 `.tgz` 准备。

## 1. 已具备的安装方式

- **GitHub Release 预构建包（免构建，推荐）**：
  ```bash
  dsh plugin --profile web add "https://github.com/ddyfight/dsh-plugin-geo-audit/releases/download/v2.1.0/dsh-plugin-geo-audit-2.1.0.tgz"
  ```
- **GitHub 源码直装**：
  ```bash
  dsh plugin --profile web add "github:ddyfight/dsh-plugin-geo-audit#main"
  ```
- **（可选）发包到 npm 后可按包名直装**：
  ```bash
  npm login
  npm publish --access public
  ```

## 2. 上架到 DeepSeek Harness 插件市场（`awesome-dsh-plugin` / `dshmarket`）

DSH 生态中的 **`dshmarket`**、**`awesome-dsh-plugin.com`**、**`dshmarket.com`** 与 DSH 0.2.1+ 内置「发现」页均由 [`awesome-dsh-plugin/awesome-dsh-plugin`](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 统一驱动：

1. Fork `awesome-dsh-plugin/awesome-dsh-plugin`（注意：CI 校验要求公开仓库创建满 **24 小时**，满 1 天后自动放行或直接提 PR 等待 gate 自动刷新）。
2. 将本项目已备好的无注释 YAML 文件 [`marketplace/awesome-dsh-plugin-entry.yml`](marketplace/awesome-dsh-plugin-entry.yml) 复制到 Fork 的：
   ```text
   data/plugins/ddyfight__dsh-plugin-geo-audit.yml
   ```
3. 提交 Pull Request 到 `awesome-dsh-plugin/awesome-dsh-plugin`（请勿手工编辑 `README.md` / `README.zh.md`，合并时自动生成）。
4. 审核合并后约 24 小时内自动上架全部 DSH 插件市场。
