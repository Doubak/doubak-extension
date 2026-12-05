# 截断长广播（Personal Topic `/topic/<id>/`）全文抓取与归档设计

- 关联 Issue：[Doubak/doubak-extension#37](https://github.com/Doubak/doubak-extension/issues/37)
- 状态：代码、跨仓规范与自动化测试已落地于各仓库 `main`；待作者发布真实长广播完成在线端到端实测验收后再移入 `done/`。

---

## 1. 问题与实测证据

豆瓣将较长的广播（含无标题长广播）存储为个人动态（`personal topic`，URL 为 `https://www.douban.com/topic/<TOPIC_ID>/`）。与正式日记不同，这类长广播**不会**出现在 `/people/<user>/notes` 日记列表中，因此 `note.list` → `note.item` 永远不会抓取它。

在 #37 中，报告人（`levee1`）提供了公开登录视角下同一条无标题长广播的脱敏列表卡片与详情页 HTML 样本，证实了三项关键事实：

1. **列表页卡片（`broadcast.timeline`）**：
   - 外层与内层容器为 `data-uid="<AUTHOR_UID>" data-sid="<STATUS_ID>" data-aid="<TOPIC_ID>" data-atype="topic" data-atypecn="动态" data-subtype="personal"`（正式日记卡片为 `data-atypecn="日记"`）。
   - `<div class="title"><a href="https://www.douban.com/topic/<TOPIC_ID>/?_spm_id=...&amp;_dtcc=1"></a></div>` 为空。
   - `<blockquote><p>…<a href="https://www.douban.com/topic/<TOPIC_ID>/?_spm_id=...&amp;_dtcc=1">（全文）</a></p></blockquote>` 含结构性「（全文）」链接；此前解析器 `fullTextUrl()` 未解码 HTML 实体，导致 `&amp;_dtcc=1` 字面残留在 `full_text_url` 中。
   - 0 回复的长广播其回应按钮为 `data-count="0"`，即使开启旧的 `broadcastReplySnapshot` 也不会被抓取。
2. **详情页（`https://www.douban.com/topic/<TOPIC_ID>/`）**：
   - 匿名访客 GET 会返回 HTTP 403（「请登录后重试」）；但**已登录视角（本人或公开登录）**均返回 HTTP 200。
   - 页面采用与有标题个人动态及 `/topic/` 日记相同的模板：`<h1 class="topic-title">`（无标题时为空）、`<div class="personal-topic" id="topic-content">`、`.topic-meta`、`<div class="rich-content topic-richtext">`，以及 `<div id="comments" class="comment-list"></div>`。
   - `_COMMENTS_CONFIG` 携带 `'service': 'group'`、`'target': { 'id': '<TOPIC_ID>' }`、当前查看者 `'user'` 以及原作者 `'author'`（在真实页面中可为**多行缩进 JSON**，且公开登录视角下 `user.id !== author.id`）。
3. **下游死链**：
   - 站点生成器此前仅按 `full_text_url` URL 形状（`/topic/<id>/`）推断 `../note/<id>.md` 链接，未核对 `longform.ndjson` 中是否存在对应 `note:<id>` 记录，导致指向不存在的 Markdown 文件。

---

## 2. 边界与设计决策

### 2.1 视角与开关矩阵

| 视角 / 开关 | `broadcast.item`（`/topic/<id>/` 截断长广播） | `broadcast.item`（`/people/<uid>/status/<sid>/`） | `broadcast.comments_snapshot`（回复首屏 API） |
|---|---|---|---|
| `self` + `authenticated` + `broadcastReplySnapshot=false`（默认） | **允许**（独立于回复首屏开关） | 禁止 | 禁止 |
| `self` + `authenticated` + `broadcastReplySnapshot=true` | **允许**（与回复快照同键去重，只抓 1 次） | 允许 | 允许 |
| `public` + `authenticated` + `broadcastReplySnapshot=false` | **允许**（凭登录态抓 200，仍严格核验 `_COMMENTS_CONFIG.author.id === 目标 UID`） | 禁止 | 禁止 |
| `public` + `anonymous` | **禁止**（匿名访问豆瓣返回 403，不注册路线、不入队、断点恢复拒绝） | 禁止 | 禁止 |

### 2.2 正式日记 vs 纯长广播

- **抓取侧**：`extractTruncatedTopics` 跳过 `data-atypecn="日记"` 的卡片；`truncatedTopicBacklog` 与 `CrawlLoop` 跳过已归档或已排入 `note.item` 的 `/topic/<id>/`。`broadcast.item` 的调度键为 `broadcast.item:<uid>:topic:<id>`，优先级 `PRIORITY.LONGFORM + 5`（25，排在 `note.list` 20 与 `note.item` 21 之后），不会与 `note.item` 的 `urlKey` 互相拦截。
- **解析侧**：全集 `longform.ndjson` 构建完毕后再决定是否合入 `broadcast.item`——若 `longform` 已包含 `note:<topicId>`，广播保持列表截断摘要 + `text_truncated: true` + `full_text_url`（由站点生成有效 `../note/<id>.md` 链接），绝不将数千字日记灌进广播月归档页。
- **站点侧**：`projectBroadcast()` 仅在 `have.longform.has(`${kind}:${id}`)` 成立时才输出 `fullText` 本地长文链接；否则无死链，已由 `broadcast.item` 补全的长广播（`text_truncated: false`）直接呈现完整多段正文、行内链接与本地图片，并纳入全文搜索索引。

### 2.3 正文内嵌图与修订防乒乓

- **内嵌图**：抓取端在 `_enqueueEmbeddedImages()` 中对 `broadcast.item` 的 personal topic（不含 `/status/`）派生 `asset.longform_embed`；崩溃窗口由 `runner.js` 在冷恢复时直接从已落盘 WARC 离线重派生，不重复发请求。解析端将 `.rich-content` 中的 doubanio `<img>` 合并进 `broadcast.images`（与列表附图去重保序），**不**以 Markdown `![](url)` 写入 `broadcast.text`（因为站点广播正文统一经 `plainText()` 转义，附图统一从 `broadcast.images` 渲染并由 `image-index.js` 映射至 `uploads/`）。
- **防修订乒乓（Canonical 1.4，Parser 0.19.0）**：
  - 所有 `broadcast.timeline` 与经核验的 `broadcast.item` 补丁按 `(observed_at, bundle_id, capture_id, kind)` 时间重放；不凭空由 `broadcast.item` 新建无 `data-sid` 的孤儿广播，也不信任缺少 `manifest.account.user_id` 的认领档案。
  - `broadcast.item` 补全正文后记 `text_truncated: false` 并保留 `full_text_url` 作溯源，观测记录将列表专有字段记入 `omitted_fields`。
  - 后续再次捕获列表页截断卡片时，若最新修订已为 `text_truncated: false`，则将 `['text', 'text_parts', 'text_truncated']`（以及详情补充了额外图片时的 `'images'`）记入 `omitted_fields` 并继承已有全文与图片并集，追加到当前修订的 `observations` 而不制造乒乓修订。
  - 若用户在 `refresh-editable` 模式下编辑了该个人动态，新版 `broadcast.item` 仍会产生真实的修订记录。
  - 未命中截断广播、未通过作者核验、普通 `/status/` 详情与全部 `broadcast.comments_snapshot` 仍留在 `stats.rawOnlyCaptures`，绝不把第三方回复混入 Canonical、站点或导出。

---

## 3. 跨仓库变更与自动化验证

| 仓库 | 关键变更 | 自动化测试 |
|---|---|---|
| `doubak-data-specs` | 更新 `bundle/v1/SPEC.md` §5.1.3、`intent.json`、`canonical/INGESTION.md` §2.1.1、`broadcast.schema.json`（显式补充 `text_parts` 与补全语义） | `canonical/tests/test_broadcast_detail.py` + `validate.py --tests`（CI 绿） |
| `doubak-data-parser` | `PARSER_VERSION` 0.19.0；`fullTextUrl` 实体解码；纯数据多行 `personalTopicIdentity` 与 `extractBroadcastTopicDetail`；`parse.js` 时序重放与防乒乓 | `test/broadcast-topic-detail.test.js` + 全量回归 |
| `doubak-site-generator` | `projection.js` 核验 `have.longform` 避免死链（阶段一）；验证补全长广播多段正文、链接、搜索与 `asset.longform_embed` 本地化 | `test/pages.test.js`、`test/broadcast-topic-fulltext.test.js`（CI 绿） |
| `doubak-extension` | 同步 parser 0.19.0；解耦 `broadcast.item` 与 `broadcastReplySnapshot`；支持多行 `_COMMENTS_CONFIG.author`、截断 topic 派生、内嵌图派生与离线崩溃重派生、`truncatedTopicBacklog` 存量补抓 | `test/broadcast-truncated-topic.test.js` + 全量 2,247+ 用例 |

---

## 4. 实测验收记录（2026-12-05）

使用本人真实豆瓣账号发布了一条触发列表页「（全文）」截断的无标题长广播（`sid: 10180407593`、`topic: 507753791`，含 4 段正文、1 个 `link2` 站外链接、4 项无序列表、2 张配图，且 `data-count="0"`、不入「我的日记」），执行真实增量抓取产出 `20261205T014451Z-673825` 并连同全部 40 份历史档案（857 MB、31,330 条捕获）完成整套离线链路核对：

- [x] **抓取与规范校验**：`broadcast.timeline`（`#000007`）自动派生 `broadcast.item`（`#000026`，`verdict: ok`，`contiguous: true`，零回复不触发 `broadcast.comments_snapshot`）；2 张配图经 `asset.status_photo`（`#000031`/`#000032`）入档；`bundle/v1/validate.py` 通过。实测确认纯横排配图长广播的图片挂在 `window._CONFIG.topic.photos`（带签名过期参数），而列表页 `pics-wrapper` 保留无签名持久 `doubanio` URL，现有策略避免重复抓取与签名漂移。
- [x] **解析与修订防乒乓**：`doubak-data-parser` 0.19.0 完整解析 40 份档案（3,491 条广播、6 篇长文），9/9 个 NDJSON 文件全部通过 `canonical/v1/validate.py`（0 不合规）。`10180407593` 最新修订 `text_truncated: false`，`link2` 解包、`&amp;` 解码、`text_parts` 逐字拼接不变量全部成立；模拟追加二次增量列表捕获后仍保持 2 条修订（无乒乓）且与输入顺序无关；历史 2 条正式日记广播保持 `text_truncated: true` + 有效本地日记链接。
- [x] **站点渲染、搜索与导出**：`doubak-site-generator` 生成全部 3,231 页（3,146 张本地图片、5,318 条搜索索引），全站 3,230 份 `.md` 文件 **0 处相对 `.md` 死链**、**0 处残留远程 `doubanio` 图片 URL**；站内搜索精准命中后半段正文暗号；`doubak-export-adapters`（NeoDB / Letterboxd / Goodreads）全量通过。
- [x] **实测发现并顺手修复的渲染细节**：实测页面含 `<ul><li>` 列表，站点生成器原先对广播正文一律关闭 `preserveListMarkers`，导致长广播中的无序列表被转义为 `\- ` 并在 CommonMark 中压成一段。已为经详情页补全的富文本长广播（`!text_truncated && Boolean(full_text_url)`）启用 `preserveListMarkers`（同时支持跨 `text_parts` 的 `- [链接](...)`），普通纯文本广播保持原样转义，回归测试与全站重新生成均已验证。
- [ ] （可选）公开登录 / 匿名视角浏览器在线复测及编辑后「刷新可变内容」实测（自动化测试已覆盖）。
