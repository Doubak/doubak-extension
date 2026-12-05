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

## 4. 待完成的实测验收项

- [ ] 作者在真实豆瓣账号发布一条触发「（全文）」截断的个人长广播（可附带多段文字、行内链接与正文插图，且不发表为正式日记）。
- [ ] 使用扩展默认设置（`broadcastReplySnapshot = false`）在 **本人视角** 与 **公开登录视角** 分别执行抓取 / 增量补抓，确认 `broadcast.item` 与 `asset.longform_embed` 均以 `verdict: ok` 入档。
- [ ] 在扩展面板导出 Canonical 与 Markdown 静态站点，核对长广播完整渲染、内嵌图离线可显示、站内搜索命中后半段正文、无 `../note/<id>.md` 死链。
- [ ] 再跑一次增量抓取，验证不会产生 `text_truncated: true/false` 乒乓修订；对长广播做一次编辑后运行「重抓可变内容」，验证新增一条真实修订。
