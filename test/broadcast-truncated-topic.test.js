import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CrawlRunner } from '../src/crawl/runner.js';
import { RunStore } from '../src/crawl/run-store.js';
import { MemoryKvStore } from '../src/storage/kv-store.js';
import { MemoryFileStore } from '../src/storage/file-store.js';
import { BundleReader } from '../src/bundle/bundle-reader.js';
import { buildRoutes } from '../src/crawl/routes.js';
import {
  extractTruncatedTopics,
  truncatedTopicBacklog,
  classifySnapshot,
  isBroadcastTaskAuthorized,
  snapshotQueueKey,
  DETAIL,
  COMMENTS,
} from '../src/crawl/broadcast-snapshots.js';
import { parse } from '../src/vendor/parser/parse.js';
import { project } from '../src/vendor/site-generator/projection.js';
import { buildPages } from '../src/vendor/site-generator/pages.js';
import { buildSearchIndex } from '../src/vendor/site-generator/search.js';
import { buildImageIndex, subdirFor, fileNameFor } from '../src/vendor/site-generator/image-index.js';

const AUTHOR_UID = '111';
const AUTHOR_SLUG = 'author_b';
const VIEWER_UID = '999';
const VIEWER_SLUG = 'viewer_a';
const LONG_TOPIC_ID = '7001';
const DIARY_TOPIC_ID = '5001';
const EMBED_IMG = 'https://img3.doubanio.com/view/group_topic/l/public/p700101.jpg';
// Minimal valid 1x1 JPEG bytes (SOI + APP0 + EOI, > 100 bytes padded) for classifyAsset
const FAKE_JPEG = (() => {
  const b = new Uint8Array(256);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xe0;
  b[254] = 0xff; b[255] = 0xd9;
  return b;
})();

const navFor = (uid, slug) => (
  `<li class="nav-user-account"><a href="https://www.douban.com/people/${slug}/">主页</a></li>`
  + `<script>var _GLOBAL_NAV={USER_ID:"${uid}"};</script>`
);
const anonNav = '<div class="nav-login"><a href="https://accounts.douban.com/passport/login">登录</a></div>';

function profileHtml({ viewerUid = AUTHOR_UID, viewerSlug = AUTHOR_SLUG, authorUid = AUTHOR_UID, authorSlug = AUTHOR_SLUG, anonymous = false } = {}) {
  const nav = anonymous ? anonNav : navFor(viewerUid, viewerSlug);
  return `${nav}<div id="db-usr-profile"><div class="pic"><a href="https://www.douban.com/people/${authorSlug}/"><img src="https://img9.doubanio.com/icon/up${authorUid}-1.jpg"></a></div><h1>示例作者</h1><a href="https://www.douban.com/people/${authorUid}/">主页</a></div>`;
}

function makeTruncatedTopicCard({
  uid = AUTHOR_UID,
  sid = '9001',
  topicId = LONG_TOPIC_ID,
  atypecn = '动态',
  title = '',
  excerpt = '截断后的长广播正文开头',
  replyCount = 0,
} = {}) {
  return `
<div class="new-status status-wrapper" data-uid="${uid}" data-sid="${sid}" data-aid="${topicId}" data-atype="topic" data-atypecn="${atypecn}" data-subtype="personal">
  <div class="status-item" data-uid="${uid}" data-sid="${sid}" data-aid="${topicId}" data-atype="topic" data-atypecn="${atypecn}" data-subtype="personal">
    <div class="mod">
      <div class="hd"><div class="text"><a href="https://www.douban.com/people/${uid}/?_dtcc=1" class="lnk-people">示例作者</a><span type="topic">说：</span></div></div>
      <div class="bd">
        <div class="content">
          <div class="title"><a href="https://www.douban.com/topic/${topicId}/?_spm_id=spm1&amp;_dtcc=1" }="">${title}</a></div>
          <blockquote><p style="white-space: pre-line;">${excerpt}...<a href="https://www.douban.com/topic/${topicId}/?_spm_id=spm1&amp;_dtcc=1">（全文）</a></p></blockquote>
        </div>
        <div class="actions">
          <span class="created_at" title="2026-10-15 00:40:57"><a href="https://www.douban.com/topic/${topicId}/?_spm_id=spm1&amp;_dtcc=1">10月15日</a></span>
          <a href="https://www.douban.com/topic/${topicId}/?_spm_id=spm1&amp;_dtcc=1" class="btn btn-action-reply new-reply " data-count="${replyCount}">回应</a>
        </div>
      </div>
    </div>
  </div>
</div>`;
}

function makeTopicDetailHtml({
  topicId = LONG_TOPIC_ID,
  authorUid = AUTHOR_UID,
  viewerUid = AUTHOR_UID,
  viewerSlug = AUTHOR_SLUG,
  title = '',
  richHtml = `<p data-align="left">完整第一段正文。</p>
    <div class="image-container image-float-center"><div class="image-wrapper"><img src="${EMBED_IMG}" width="500"></div><div class="image-caption">长广播附图</div></div>
    <p data-align="left">第二段包含<a href="https://www.douban.com/link2/?url=https%3A%2F%2Fexample.org%2Ffull&amp;link2key=k1">参考资料</a>与独家关键词。</p>`,
  multilineAuthor = true,
} = {}) {
  const authorObj = { id: authorUid, uid: AUTHOR_SLUG, name: '示例作者', intro: '带 {花括号} 简介', is_friend: true };
  const authorJson = multilineAuthor
    ? JSON.stringify(authorObj, null, 2).split('\n').map((l, i) => (i === 0 ? l : `        ${l}`)).join('\n')
    : JSON.stringify(authorObj);
  return `
<html><head><link rel="canonical" href="https://www.douban.com/topic/${topicId}/"></head><body>
${navFor(viewerUid, viewerSlug)}
<div id="content"><div class="article">
  <h1 class="topic-title">${title}</h1>
  <div class="personal-topic" id="topic-content">
    <div class="article-main">
      <div class="article-meta">
        <a href="https://www.douban.com/people/${AUTHOR_SLUG}/" class="author-name">示例作者</a> 说：
        <div class="topic-meta"><span class="create-time">2026-10-15 00:40:57</span><span class="ip-location">上海</span></div>
      </div>
      <div class="topic-content">
        <div class="rich-content topic-richtext">
          ${richHtml}
        </div>
      </div>
    </div>
  </div>
  <div id="comments" class="comment-list"></div>
  <script type="text/javascript">
    var FRODO_API_PREFIX = "https://m.douban.com/rexxar";
    var _COMMENTS_CONFIG = {
      'service': 'group',
      'app': 'group',
      'useCustomApi': true,
      'customApi': {
        'comments': FRODO_API_PREFIX + '/api/v2/group/topic/:topic_id/comments',
      },
      'start': 0,
      'count': 20,
      'user': { "id": "${viewerUid}", "uid": "${viewerSlug}" },
      'author': ${authorJson},
      'target': {
        'id': '${topicId}',
        'title': ${JSON.stringify(title)},
        'is_enable_reply_comment': JSON.parse(true),
      },
      'needEscape': true
    }
  </script>
</div></div></body></html>`;
}

function makeNoteListHtml({ viewerUid = AUTHOR_UID, viewerSlug = AUTHOR_SLUG, topicIds = [DIARY_TOPIC_ID] } = {}) {
  const items = topicIds.map((id) => (
    `<div class="note-item"><h3 class="note-title"><a title="正式日记" href="https://www.douban.com/topic/${id}/">正式日记</a></h3><span class="note-date">2026-10-14 12:00:00</span></div>`
  )).join('');
  return `${navFor(viewerUid, viewerSlug)}<div id="content"><h1>示例作者的日记</h1><div class="note-list">${items}</div></div>`;
}

function makeHarness({
  viewerUid = AUTHOR_UID,
  viewerSlug = AUTHOR_SLUG,
  anonymous = false,
  timelineHtml,
  noteListHtml = null,
  topicPages = {},
  commentsJson = JSON.stringify({ start: 0, count: 20, total: 1, comments: [{ id: '1', text: '第三方回复' }] }),
} = {}) {
  const dirs = new Map();
  const openBundle = async (dir) => {
    if (!dirs.has(dir)) dirs.set(dir, new MemoryFileStore());
    return dirs.get(dir);
  };
  const runStore = new RunStore({ kv: new MemoryKvStore(), openBundle });
  const calls = [];
  const events = [];
  let ckReads = 0;

  const prof = profileHtml({ viewerUid, viewerSlug, anonymous });
  const emptyStatuses = `${prof}<div class="stream-items"></div>`;
  const emptyNotes = `${anonymous ? anonNav : navFor(viewerUid, viewerSlug)}<div id="content"><h1>示例作者的日记</h1><div class="note-list"></div></div>`;

  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('doubanio.com/')) {
      return {
        url,
        status: 200,
        headers: new Headers({ 'content-type': 'image/jpeg' }),
        arrayBuffer: async () => FAKE_JPEG.buffer.slice(0),
      };
    }
    if (url.includes('/rexxar/')) {
      const bytes = new TextEncoder().encode(commentsJson);
      return { url, status: 200, headers: new Headers({ 'content-type': 'application/json' }), arrayBuffer: async () => bytes.buffer };
    }
    const topicMatch = /\/topic\/(\d+)\//.exec(url);
    if (topicMatch) {
      if (anonymous) {
        const bytes = new TextEncoder().encode('<title>请登录后重试</title>');
        return { url, status: 403, headers: new Headers({ 'content-type': 'text/html' }), arrayBuffer: async () => bytes.buffer };
      }
      const html = topicPages[topicMatch[1]];
      if (!html) return { url, status: 404, headers: new Headers({ 'content-type': 'text/html' }), arrayBuffer: async () => new ArrayBuffer(0) };
      const bytes = new TextEncoder().encode(html);
      return { url, status: 200, headers: new Headers({ 'content-type': 'text/html' }), arrayBuffer: async () => bytes.buffer };
    }
    let body = prof;
    if (/\/statuses\?p=1$/.test(url)) body = `${prof}<div class="stream-items">${timelineHtml}</div>`;
    else if (url.includes('/statuses?')) body = emptyStatuses;
    else if (/\/notes(?:\?start=0)?$/.test(url)) body = noteListHtml ?? emptyNotes;
    else if (url.includes('/notes?')) body = emptyNotes;
    const bytes = new TextEncoder().encode(body);
    return { url, status: 200, headers: new Headers({ 'content-type': 'text/html' }), arrayBuffer: async () => bytes.buffer };
  };

  const make = () => new CrawlRunner({
    producerVersion: 'test',
    runStore,
    openBundle,
    fetchImpl,
    getCk: async () => { ckReads += 1; return 'NEVER'; },
    batchSize: 1,
    onEvent: (e) => events.push(e),
    pacerOptions: { intervalMs: 1, jitterRatio: 0 },
  });

  return { runner: make(), make, runStore, openBundle, calls, events, ckReads: () => ckReads };
}

async function drain(runner, limit = 30) {
  for (let i = 0; i < limit; i += 1) {
    const r = await runner.runBatch();
    if (r.done) return r;
  }
  throw new Error('unbounded requests');
}

test('extractTruncatedTopics recognizes levee1-shaped untitled personal-topic card and rejects diaries, non-truncated, and foreign cards', () => {
  const valid = makeTruncatedTopicCard();
  const diary = makeTruncatedTopicCard({ sid: '9002', topicId: DIARY_TOPIC_ID, atypecn: '日记', title: '正式日记' });
  const foreign = makeTruncatedTopicCard({ uid: '222', sid: '9003', topicId: '7003' });
  const plainTextTrap = valid.replace(/<a [^>]*>（全文）<\/a>/, '（全文）');
  const mismatchedAid = valid.replace(`href="https://www.douban.com/topic/${LONG_TOPIC_ID}/`, 'href="https://www.douban.com/topic/9999/');
  const withCk = valid.replace('_dtcc=1', 'ck=secret');
  const html = `${valid}${diary}${foreign}${plainTextTrap}${mismatchedAid}${withCk}<script>${valid}</script><!--${valid}-->`;

  const found = extractTruncatedTopics(html, { ownerUserId: AUTHOR_UID });
  assert.equal(found.candidates.length, 1);
  assert.equal(found.candidates[0].topicId, LONG_TOPIC_ID);
  assert.equal(found.candidates[0].sid, '9001');
  assert.equal(found.candidates[0].detailUrl, `https://www.douban.com/topic/${LONG_TOPIC_ID}/?_spm_id=spm1&_dtcc=1`);
});

test('classifySnapshot accepts multiline _COMMENTS_CONFIG.author under public+authenticated and rejects spoofed author even if viewer matches', () => {
  const url = `https://www.douban.com/topic/${LONG_TOPIC_ID}/?_spm_id=spm1&_dtcc=1`;
  const okHtml = makeTopicDetailHtml({ viewerUid: VIEWER_UID, viewerSlug: VIEWER_SLUG, authorUid: AUTHOR_UID, multilineAuthor: true });
  const ok = classifySnapshot({ status: 200, finalUrl: url, bodyText: okHtml }, { routeKey: DETAIL, requestUrl: url, ownerUserId: AUTHOR_UID });
  assert.equal(ok.verdict, 'ok');
  assert.equal(ok.itemCount, 1);

  // Viewer is 111, but author is 222 — must NEVER trust viewer user.id!
  const spoofedHtml = makeTopicDetailHtml({ viewerUid: AUTHOR_UID, viewerSlug: AUTHOR_SLUG, authorUid: '222', multilineAuthor: true });
  const spoofed = classifySnapshot({ status: 200, finalUrl: url, bodyText: spoofedHtml }, { routeKey: DETAIL, requestUrl: url, ownerUserId: AUTHOR_UID });
  assert.equal(spoofed.verdict, null);
  assert.equal(spoofed.reason, 'detail_identity_mismatch');
});

test('route registration and task authorization across all 4 view × toggle combinations', () => {
  const topicUrl = `https://www.douban.com/topic/${LONG_TOPIC_ID}/`;
  const statusUrl = `https://www.douban.com/people/${AUTHOR_UID}/status/123/`;
  const apiUrl = 'https://m.douban.com/rexxar/api/v2/status/123/comments?start=0&count=20';

  const matrix = [
    { visibility: 'self', operatorMode: 'authenticated', snap: false, hasDetail: true, hasComments: false, allowTopic: true, allowStatus: false, allowApi: false },
    { visibility: 'self', operatorMode: 'authenticated', snap: true, hasDetail: true, hasComments: true, allowTopic: true, allowStatus: true, allowApi: true },
    { visibility: 'public', operatorMode: 'authenticated', snap: false, hasDetail: true, hasComments: false, allowTopic: true, allowStatus: false, allowApi: false },
    { visibility: 'public', operatorMode: 'anonymous', snap: false, hasDetail: false, hasComments: false, allowTopic: false, allowStatus: false, allowApi: false },
  ];
  for (const row of matrix) {
    const routes = buildRoutes({
      username: AUTHOR_SLUG,
      visibility: row.visibility,
      operatorMode: row.operatorMode,
      broadcastReplySnapshot: row.snap,
    });
    assert.equal(routes.some((r) => r.key === DETAIL), row.hasDetail);
    assert.equal(routes.some((r) => r.key === COMMENTS), row.hasComments);

    const ctx = { visibility: row.visibility, operatorMode: row.operatorMode, broadcastReplySnapshot: row.snap };
    assert.equal(isBroadcastTaskAuthorized(DETAIL, topicUrl, ctx), row.allowTopic);
    assert.equal(isBroadcastTaskAuthorized(DETAIL, statusUrl, ctx), row.allowStatus);
    assert.equal(isBroadcastTaskAuthorized(COMMENTS, apiUrl, ctx), row.allowApi);
  }
});

test('truncatedTopicBacklog respects incremental, refresh-editable, full, anonymous, and note.item ownership', async () => {
  const account = { userId: AUTHOR_UID, username: AUTHOR_SLUG };
  const tlRow = { route_key: 'broadcast.timeline', verdict: 'ok', capture_id: 'old#000001', url: `https://www.douban.com/people/${AUTHOR_SLUG}/statuses?p=1` };
  const card7001 = makeTruncatedTopicCard({ sid: '9001', topicId: '7001' });
  const card7002 = makeTruncatedTopicCard({ sid: '9002', topicId: '7002' });
  const card5001NoLabel = makeTruncatedTopicCard({ sid: '9003', topicId: DIARY_TOPIC_ID, atypecn: '动态' });
  const html = `${card7001}${card7002}${card5001NoLabel}`;

  const sources = [{
    rows: [
      tlRow,
      { route_key: DETAIL, verdict: 'ok', url: 'https://www.douban.com/topic/7001/' },
      { route_key: 'note.item', verdict: 'ok', url: `https://www.douban.com/topic/${DIARY_TOPIC_ID}/` },
    ],
    readPayload: async () => html,
  }];

  const inc = await truncatedTopicBacklog({ sources, account, mode: 'incremental', operatorMode: 'authenticated' });
  assert.deepEqual(inc.items.map((i) => i.url), ['https://www.douban.com/topic/7002/?_spm_id=spm1&_dtcc=1']);
  assert.deepEqual(inc.known, [snapshotQueueKey(DETAIL, 'https://www.douban.com/topic/7001/', account)]);

  const refresh = await truncatedTopicBacklog({ sources, account, mode: 'refresh-editable', operatorMode: 'authenticated' });
  assert.equal(refresh.items.length, 2, 'refresh-editable re-queues already-captured topic 7001 and missing 7002, still skips note.item 5001');
  assert.deepEqual(refresh.known, []);

  const full = await truncatedTopicBacklog({ sources, account, mode: 'full', operatorMode: 'authenticated' });
  assert.deepEqual(full, { items: [], known: [] });

  const anon = await truncatedTopicBacklog({ sources, account, mode: 'incremental', operatorMode: 'anonymous' });
  assert.deepEqual(anon, { items: [], known: [] });
});

test('public+authenticated end-to-end: captures truncated long broadcast + embedded image + formal diary, parses, projects, and renders with zero dead links', async () => {
  const longCard = makeTruncatedTopicCard({ sid: '9001', topicId: LONG_TOPIC_ID, atypecn: '动态', replyCount: 0 });
  const diaryCard = makeTruncatedTopicCard({ sid: '9002', topicId: DIARY_TOPIC_ID, atypecn: '日记', title: '正式日记', excerpt: '正式日记摘要', replyCount: 0 });
  const h = makeHarness({
    viewerUid: VIEWER_UID,
    viewerSlug: VIEWER_SLUG,
    timelineHtml: `${longCard}${diaryCard}`,
    noteListHtml: makeNoteListHtml({ viewerUid: VIEWER_UID, viewerSlug: VIEWER_SLUG, topicIds: [DIARY_TOPIC_ID] }),
    topicPages: {
      [LONG_TOPIC_ID]: makeTopicDetailHtml({ topicId: LONG_TOPIC_ID, authorUid: AUTHOR_UID, viewerUid: VIEWER_UID, viewerSlug: VIEWER_SLUG }),
      [DIARY_TOPIC_ID]: makeTopicDetailHtml({ topicId: DIARY_TOPIC_ID, authorUid: AUTHOR_UID, viewerUid: VIEWER_UID, viewerSlug: VIEWER_SLUG, title: '正式日记', richHtml: '<p>正式日记完整正文。</p>' }),
    },
  });

  const started = await h.runner.start({
    targetInput: AUTHOR_SLUG,
    mediums: [],
    includeCatalog: false,
    onlyRoutes: ['broadcast.timeline', DETAIL, 'note.list', 'note.item', 'asset.longform_embed'],
    broadcastReplySnapshot: false,
  });
  const res = await drain(h.runner);
  assert.equal(res.stoppedBy, null);
  await h.runner.finish();

  assert.equal(h.ckReads(), 0);
  assert.equal(h.calls.filter((c) => c.url.includes('/rexxar/')).length, 0);
  assert.equal(h.calls.filter((c) => c.url.includes(`/topic/${LONG_TOPIC_ID}/`)).length, 1);
  assert.equal(h.calls.filter((c) => c.url.includes(`/topic/${DIARY_TOPIC_ID}/`)).length, 1);
  assert.equal(h.calls.filter((c) => c.url === EMBED_IMG).length, 1);

  const store = await h.openBundle(started.dir);
  const reader = new BundleReader({ store, bundleId: started.bundleId });
  const rows = await reader.index();
  const manifest = await reader.manifest();
  assert.equal(manifest.crawl_scope.visibility, 'public');
  assert.equal(manifest.crawl_scope.operator_mode, 'authenticated');
  assert.equal(rows.filter((r) => r.route_key === DETAIL && r.verdict === 'ok').length, 1);
  assert.equal(rows.filter((r) => r.route_key === 'note.item' && r.verdict === 'ok').length, 1);
  assert.equal(rows.filter((r) => r.route_key === 'asset.longform_embed' && r.verdict === 'ok').length, 1);

  // Full offline parse -> project -> site pages + search
  const source1 = {
    bundleId: started.bundleId,
    status: 'complete',
    manifest,
    index: rows,
    crawlState: new Map(manifest.crawl_state.map((r) => [r.route_key, r])),
    coverage: new Map(),
    close() {},
    payload: async (row) => (await reader.readEntry(row)).bodyText,
  };
  const parsed = await parse([source1]);
  assert.equal(parsed.broadcasts.length, 2);
  assert.equal(parsed.longform.length, 1);

  const longBc = parsed.broadcasts.find((b) => b.upstream_id === '9001');
  const diaryBc = parsed.broadcasts.find((b) => b.upstream_id === '9002');
  assert.equal(longBc.revisions.at(-1).fields.text_truncated, false);
  assert.match(longBc.revisions.at(-1).fields.text, /完整第一段正文。[\s\S]*第二段包含参考资料与独家关键词。/);
  assert.deepEqual(longBc.revisions.at(-1).fields.images, [EMBED_IMG]);
  assert.equal(diaryBc.revisions.at(-1).fields.text_truncated, true);

  const imgIdx = buildImageIndex([{ host: 'b1', rows }]);
  const imgRow = imgIdx.byUrl.get(EMBED_IMG).row;
  const images = { [EMBED_IMG]: `/${subdirFor(imgRow)}/${fileNameFor(EMBED_IMG, imgRow.content_type)}` };

  const projected = project(parsed);
  const built = buildPages(projected, { images });
  assert.deepEqual(built.remote, []);
  const files = new Map(built.files);
  const monthMd = files.get('content/broadcast/2026-10.md');
  assert.match(monthMd, /完整第一段正文。/);
  assert.match(monthMd, /第二段包含\[参考资料\]\(https:\/\/example\.org\/full\)与独家关键词。/);
  assert.match(monthMd, /\/uploads\/p700101\.jpg/);
  assert.doesNotMatch(monthMd, new RegExp(`\\.\\./note/${LONG_TOPIC_ID}\\.md`));
  assert.match(monthMd, new RegExp(`\\.\\./note/${DIARY_TOPIC_ID}\\.md`), 'formal diary keeps working local note link');
  assert.ok(files.has(`content/note/${DIARY_TOPIC_ID}.md`));

  const { rows: searchRows } = buildSearchIndex(projected);
  assert.ok(searchRows.some((r) => r.t === 'b' && r.c.includes('独家关键词')));

  // Simulate a later incremental timeline-only capture: zero ping-pong revisions!
  const laterBundleId = '20261205T020000Z-bbbbbb';
  const tlRow = rows.find((r) => r.route_key === 'broadcast.timeline' && r.url.includes('p=1'));
  const laterSource = {
    ...source1,
    bundleId: laterBundleId,
    manifest: { ...manifest, bundle_id: laterBundleId },
    index: [{ ...tlRow, capture_id: `${laterBundleId}#000001`, observed_at: '2026-12-06T00:00:00+08:00' }],
    payload: async () => (await reader.readEntry(tlRow)).bodyText,
  };
  const parsed2 = await parse([source1, laterSource]);
  const longBc2 = parsed2.broadcasts.find((b) => b.upstream_id === '9001');
  assert.equal(longBc2.revisions.length, longBc.revisions.length, 'later truncated timeline observation must not cause revision ping-pong');
  assert.equal(longBc2.revisions.at(-1).fields.text_truncated, false);
});

test('public+anonymous makes zero /topic/ requests and rejects injected broadcast.item checkpoints', async () => {
  const h = makeHarness({
    anonymous: true,
    timelineHtml: makeTruncatedTopicCard(),
  });
  await h.runner.start({
    targetInput: AUTHOR_SLUG,
    mediums: [],
    includeCatalog: false,
    onlyRoutes: ['broadcast.timeline'],
    broadcastReplySnapshot: false,
  });
  await drain(h.runner);
  assert.equal(h.calls.filter((c) => c.url.includes('/topic/')).length, 0);

  const cp = await h.runStore.loadCheckpoint();
  cp.frontier.push({ route_key: DETAIL, intent: DETAIL, url: `https://www.douban.com/topic/${LONG_TOPIC_ID}/`, state: 'pending' });
  const resumed = h.make();
  await assert.rejects(resumed.resume(cp), /未授权/);
});

test('self+authenticated with broadcastReplySnapshot=false allows resuming truncated topic checkpoint but rejects status detail', async () => {
  const h = makeHarness({
    viewerUid: AUTHOR_UID,
    viewerSlug: AUTHOR_SLUG,
    timelineHtml: makeTruncatedTopicCard(),
    topicPages: { [LONG_TOPIC_ID]: makeTopicDetailHtml() },
  });
  await h.runner.start({
    username: AUTHOR_SLUG,
    mediums: [],
    includeCatalog: false,
    onlyRoutes: ['broadcast.timeline', DETAIL, 'asset.longform_embed'],
    broadcastReplySnapshot: false,
  });
  // Run until broadcast.timeline p=1 enqueues broadcast.item into checkpoint
  for (let i = 0; i < 6; i += 1) {
    await h.runner.runBatch();
    const cp = await h.runStore.loadCheckpoint();
    if (cp.frontier.some((it) => it.route_key === DETAIL)) break;
  }
  const cp = await h.runStore.loadCheckpoint();
  assert.ok(cp.frontier.some((it) => it.route_key === DETAIL));

  // Injecting a /status/ detail when broadcastReplySnapshot=false must still be rejected
  const badCp = structuredClone(cp);
  badCp.frontier.push({ route_key: DETAIL, intent: DETAIL, url: `https://www.douban.com/people/${AUTHOR_UID}/status/123/`, state: 'pending' });
  await assert.rejects(h.make().resume(badCp), /未授权/);

  // Resuming the legitimate personal-topic checkpoint succeeds and captures detail + embedded image
  const resumed = h.make();
  await resumed.resume(cp);
  await drain(resumed);
  assert.equal(h.calls.filter((c) => c.url.includes(`/topic/${LONG_TOPIC_ID}/`)).length, 1);
  assert.equal(h.calls.filter((c) => c.url === EMBED_IMG).length, 1);
});

test('self+authenticated with broadcastReplySnapshot=true deduplicates a replied+truncated personal topic to a single detail fetch', async () => {
  const h = makeHarness({
    viewerUid: AUTHOR_UID,
    viewerSlug: AUTHOR_SLUG,
    timelineHtml: makeTruncatedTopicCard({ replyCount: 2 }),
    topicPages: { [LONG_TOPIC_ID]: makeTopicDetailHtml() },
  });
  await h.runner.start({
    username: AUTHOR_SLUG,
    mediums: [],
    includeCatalog: false,
    onlyRoutes: ['broadcast.timeline', DETAIL, COMMENTS, 'asset.longform_embed'],
    broadcastReplySnapshot: true,
  });
  await drain(h.runner);
  assert.equal(h.calls.filter((c) => c.url.startsWith(`https://www.douban.com/topic/${LONG_TOPIC_ID}/`)).length, 1);
  assert.equal(h.calls.filter((c) => c.url.includes(`/group/topic/${LONG_TOPIC_ID}/comments`)).length, 1);
  assert.equal(h.calls.filter((c) => c.url === EMBED_IMG).length, 1);
});

test('crash window after broadcast.item WARC commit re-derives embedded image offline without re-fetching topic HTML', async () => {
  const h = makeHarness({
    viewerUid: AUTHOR_UID,
    viewerSlug: AUTHOR_SLUG,
    timelineHtml: makeTruncatedTopicCard(),
    topicPages: { [LONG_TOPIC_ID]: makeTopicDetailHtml() },
  });
  const started = await h.runner.start({
    username: AUTHOR_SLUG,
    mediums: [],
    includeCatalog: false,
    onlyRoutes: ['broadcast.timeline', DETAIL, 'asset.longform_embed'],
    broadcastReplySnapshot: false,
  });

  // Step until the batch that actually fetches broadcast.item, capturing the checkpoint immediately before it
  let staleCp = null;
  for (let i = 0; i < 15; i += 1) {
    const beforeCp = structuredClone(await h.runStore.loadCheckpoint());
    const beforeCount = h.calls.filter((c) => c.url.startsWith(`https://www.douban.com/topic/${LONG_TOPIC_ID}/`)).length;
    await h.runner.runBatch();
    const afterCount = h.calls.filter((c) => c.url.startsWith(`https://www.douban.com/topic/${LONG_TOPIC_ID}/`)).length;
    if (afterCount > beforeCount) {
      staleCp = beforeCp;
      break;
    }
  }
  assert.ok(staleCp, 'expected checkpoint right before broadcast.item batch');
  assert.equal(h.calls.filter((c) => c.url.startsWith(`https://www.douban.com/topic/${LONG_TOPIC_ID}/`)).length, 1);
  assert.equal(h.calls.filter((c) => c.url === EMBED_IMG).length, 0);

  // Simulate crash before post-DETAIL checkpoint write
  await h.runStore.saveCheckpoint(staleCp);
  const resumed = h.make();
  await resumed.resume(staleCp);
  await drain(resumed);
  await resumed.finish();

  assert.equal(h.calls.filter((c) => c.url.includes(`/topic/${LONG_TOPIC_ID}/`)).length, 1, 'must NOT re-request topic HTML');
  assert.equal(h.calls.filter((c) => c.url === EMBED_IMG).length, 1, 'must recover embedded image from committed WARC bytes');
  const reader = new BundleReader({ store: await h.openBundle(started.dir), bundleId: started.bundleId });
  const rows = await reader.index();
  const detailRow = rows.find((r) => r.route_key === DETAIL && r.verdict === 'ok');
  const embedRow = rows.find((r) => r.route_key === 'asset.longform_embed' && r.verdict === 'ok');
  assert.equal(embedRow.parent_capture_id, detailRow.capture_id);
});
