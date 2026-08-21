# 变更日志

## [1.0.0] - 2026-08-21

### 新增
- 将 Follow Builders Skill 纳入团队技能仓库。
- 增加 Harvey、Legora、Thomson Reuters CoCounsel、LexisNexis、vLex Vincent、Spellbook、LegalOn 和 Luminance 八个法律科技官方来源。
- 增加本地法律科技博客抓取程序，并与原有中央 Feed 去重合并。

### 技术优化
- 单个本地来源失败时记录非致命错误，不阻断其他来源和每日摘要。
- 排除运行状态、生成的 Feed 文件、缓存及 `node_modules`，避免把本地运行数据提交到仓库。
