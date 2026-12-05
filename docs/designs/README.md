# 设计文档目录

这里存放跨模块／跨仓库的功能设计、实现核对与专题审计。按**当前 main 的实现状态**归档，
不以 issue 是否关闭、版本是否发布或所有浏览器人工测试是否完成作为唯一判据。
本次逐项核对：2026-12-05；只有本仓库存在 `docs/designs/`，相关规范与下游实现仍分别维护在兄弟仓库。

## 每个目录存放什么

| 位置 | 内容与维护规则 |
| --- | --- |
| 本目录 `./` | 尚未实现或只完成部分范围的设计，以及仍用于跟踪缺口的实现核对。保留原方案，不因某个子功能完成就整份归档。 |
| [`done/`](done/) | 已实现的限定范围设计、对应验收记录，以及已完成修复的专题审计。保留原日期、决策与验证限制，后续修正可以继续补记。**已实现不等于已发布，也不等于所有人工测试均完成。** |
| [`fixtures/`](fixtures/) | 设计调查用的样本和来源证据，不是运行时数据，也不自动等同于已落地的测试夹具。 |
| [`fixtures/subject-series/`](fixtures/subject-series/) | 同系列作品的公开目录配置片段、来源与摘要；第一版已实现且 parser 有测试副本，设计取证样本保留原位置。 |

## 留在本目录的设计与缺口

| 文档 | 当前状态与保留原因 |
| --- | --- |
| [公开与第三方账号归档](public-and-third-party-account-archive.md) | **部分实现**（含 [§9 实现覆盖核对与验收记录](public-and-third-party-account-archive.md#9-实现覆盖核对与验收记录)）。目标／操作者隔离、多账号选择、昵称、头像及 CLI 账号分流已落地（见[全流程核对 §7](done/full-flow-and-multi-account-audit-2026-10-17.md#7-改造落地与真实数据验证结果2026-10-17-实施完成)）；软封禁二级探测与抢救流程、推荐小组新路线、完整转播关系、简介／地点／加入日期和第三方转换器新 scope/fidelity 契约仍有缺口。不能因主要抓取功能可用就把整份设计标为完成。 |
| [定期备份提醒与多本人账号到期巡检](backup-reminder.md) | **待实现**（关联 [#7](https://github.com/Doubak/doubak-extension/issues/7)）。确立纯本地离线到期巡检方案（仅限 `visibility === 'self'` 本人账号、单号独立 Toggler 默认开启、每天最多提醒一次且未处理次日再提醒、跨本人账号登录态防呆提示及 16 项边界情况处置）。 |

## 已实现并移入 done 的文档

| 文档 | 归档依据与范围 |
| --- | --- |
| [截断长广播全文抓取与归档](done/truncated-broadcast-full-text.md) | **v1.7.2** 已交付 [#37](https://github.com/Doubak/doubak-extension/issues/37) 完整修复：已登录视角（本人与公开登录，独立于 `broadcastReplySnapshot`）自动抓回截断 personal topic `/topic/<id>/` 全文与正文内嵌图，解析器 0.19.0 时序重放防乒乓合入，站点生成器核验长文存在性并保留富文本列表；已完成真实长广播与 40 份全量档案端到端验收。 |
| [同系列作品与站内导航](done/subject-series-and-site-navigation.md) | 第一版嵌入配置提取、canonical/1.4 时序重放、站点与扩展 Markdown 导航、兼容测试及 sample 站点重新生成已完成（2026-11-13）；尚无真实静态栏目模板，§8.2 完整入口捕获和 Enricher 衔接保留为后续工作（见正文 §12）。 |
| [账号头像与站点图标](done/account-avatar-and-site-branding.md) | profile 规范、目标头像捕获、解析修订与离线站点图标已实现；完整个人资料属于上面的公开账号设计待办。 |
| [头像实现核对](done/account-avatar-implementation-review.md) | 已完成身份、字节来源、图片处理和旧输入兼容核对，含重载后本人／第三方真实采样。 |
| [广播详情与回复首屏](done/broadcast-details-and-replies.md) | v1.7.0 已实现最终约定的本人可选首屏原始快照，含 Chrome／Firefox 导出证据。完整讨论分页和 Canonical 正文增强不属于最终交付范围；剩余人工操作矩阵仍如实保留。 |
| [导出空间不足与 ZIP 清理](done/export-storage-pressure.md) | #35 的 ZIP 失败停止、abort、清理入口、配额提示与失效目录句柄修复纳入 **v1.7.1**，实际磁盘不足环境复测仍待进行。 |
| [Firefox 多账号、导入导出](done/firefox-multi-account-audit-2026-10-18.md) | 打包依赖、账号绑定、ZIP 互斥及结果提示已修复，含实际 Firefox 导入／下载验证。旧中转清理行为的后续修正见 #35 记录。 |
| [全流程与多账号核对](done/full-flow-and-multi-account-audit-2026-10-17.md) | §7 已落实前文提出的混合账号阻断、三端 `--account`／`--all-accounts`、递归目录读取；舞台剧封面修复亦已落地。前文保留调查时的状态。 |
| [权限拒绝回归](done/permission-denied-regression-review.md) | v1.7.0 已交付 denied 分类、缺口处理、显式重试与崩溃恢复修复，保留原始错误响应与旧档案兼容。 |
| [PoW 与目录隔离](done/pow-challenge-and-catalog-isolation-audit-2026-10-18.md) | 求解／通行、凭据隔离、会话守卫、日志并发及 CDN 节奏实现与测试均已落地，保留当时实测语境。 |
| [公开页面访问者隔离](done/public-viewer-context-audit.md) | 作品详情只取目录信息、目标与访问者隔离、消息握手及列表分类修正已完成，并有真实 bundle 补验；不声称公开账号总设计全部完成。 |
| [文档状态核对](done/documentation-status-audit-2026-10-16.md) | 已完成的一次文档审计，保留日期范围；当时尚未实现的头像现已有独立实现与验收记录。 |

## 后续如何归档

先核对当前代码、测试和验收记录，再移动已实现的设计与相关文档；部分实现的总设计继续留在本目录。
移动时修正相对链接、各仓库 README 和网站指向 main 的链接。固定到历史 commit 或 release tag
的链接保留原路径，因为那些版本中的文件没有移动。不要把历史测试数量或“当时未发布”的记录改写成当前状态。
