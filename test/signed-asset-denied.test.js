import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAsset,
  extractEmbeddedImages,
  isSignedAssetUrl,
} from '../src/crawl/classifier.js';
import { assetPriority } from '../src/crawl/loop.js';
import { formatEntry } from '../src/crawl/event-log.js';
import { PRIORITY } from '../src/crawl/routes.js';
import { CrawlRunner } from '../src/crawl/runner.js';
import { RunStore } from '../src/crawl/run-store.js';
import { MemoryKvStore } from '../src/storage/kv-store.js';
import { MemoryFileStore } from '../src/storage/file-store.js';
import { BundleReader } from '../src/bundle/bundle-reader.js';
import { indexFilename } from '../src/core/ids.js';
import { TEST_PRODUCER_VERSION } from './helpers/producer.js';
import { parse } from '../src/vendor/parser/parse.js';
import { buildImageIndex } from '../src/vendor/site-generator/image-index.js';
import { DETAIL } from '../src/crawl/broadcast-snapshots.js';

// 2026-12-06 实测过期 nenya3 签名链接返回的真实 238 字节 Tengine 403 响应体
// （附带响应头 server: Tengine，x-tengine-error: denied by req auth: expired timestamp）
const TENGINE_403_LIVE_238B = [
  '<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">',
  '<html>',
  '<head><title>403 Forbidden</title></head>',
  '<body>',
  '<h1>403 Forbidden</h1>',
  "<p>You don't have permission to access the URL on this server.<hr/>Powered by Tengine</body>",
  '</html>',
  '',
].join('\r\n');

const TENGINE_403_HTML = `<!DOCTYPE HTML PUBLIC "-//IETF//DTD HTML 2.0//EN">
<html>
<head><title>403 Forbidden</title></head>
<body>
<center><h1>403 Forbidden</h1></center>
 You don't have permission to access the URL on this server.<hr/>Powered by Tengine<hr><center>tengine</center>
</body>
</html>`;

const TENGINE_403_MINIMAL = `<html><head><title>403 Forbidden</title></head><body>
<h1>403 Forbidden</h1>
You don't have permission to access the URL on this server.
<hr/>Powered by Tengine
</body></html>`;

const SIGNED_NENYA3 = 'https://nenya3.doubanio.com/view/group_topic/l/public/p756143164.jpg?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0';
const SIGNED_NENYA = 'https://nenya.doubanio.com/view/group_topic/xl/public/p379527796.jpg?sa_cv=679d042cba43762ace1972bd300b003b&sa_ct=6acb8e8d';
const SIGNED_FUTURE_CDN = 'https://media-edge-2.future-cdn.example/view/group_topic/l/public/p756143164.jpg?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0';
const UNSIGNED_IMG9 = 'https://img9.doubanio.com/view/group_topic/l/public/p756143164.jpg';
const UNSIGNED_IMG3 = 'https://img3.doubanio.com/view/group_topic/l/public/p756143174.jpg';

const FAKE_JPEG = (() => {
  const b = new Uint8Array(64);
  b[0] = 0xff; b[1] = 0xd8; b[2] = 0xff; b[3] = 0xe0;
  b[62] = 0xff; b[63] = 0xd9;
  return b;
})();

describe('签名 CDN 资产识别：不绑定特定图片域名，但严格排除豆瓣主站与风控域', () => {
  test('支持当前及未来可能更换的任意非主站 CDN 域名', () => {
    for (const url of [
      SIGNED_NENYA3,
      SIGNED_NENYA,
      SIGNED_FUTURE_CDN,
      'https://img9.doubanio.com/view/photo/l/public/p1.jpg?sa_cv=AbCdEf0123456789_-&sa_ct=1796435168',
    ]) {
      assert.equal(isSignedAssetUrl(url), true, url);
    }
  });

  test('主站、风控域、登录域与无签名/畸形 URL 一律不识别为签名 CDN 资产', () => {
    for (const url of [
      UNSIGNED_IMG9,
      'https://sec.douban.com/c?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0',
      'https://sec.douban.com./c?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0',
      'https://accounts.douban.com/passport/login?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0',
      'https://www.douban.com/topic/1/?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0',
      'https://douban.com/x.jpg?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0',
      'http://nenya3.doubanio.com/a.jpg?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0',
      'https://nenya3.doubanio.com/a.jpg?sa_cv=09f2436a78660c10f07eac257007b244',
      'https://nenya3.doubanio.com/a.jpg?sa_ct=6b136ce0',
      'https://nenya3.doubanio.com/a.jpg?sa_cv=short&sa_ct=6b136ce0',
      'https://nenya3.doubanio.com/a.jpg?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=nothex!!',
      'not-a-url',
    ]) {
      assert.equal(isSignedAssetUrl(url), false, url);
    }
  });
});

describe('classifyAsset：签名 CDN Tengine 403 → denied，风控与未知 403 仍停机', () => {
  test('实测 238 字节真实 nenya3 Tengine 403 响应体 → verdict: denied', () => {
    assert.equal(Buffer.byteLength(TENGINE_403_LIVE_238B, 'utf8'), 238);
    const cls = classifyAsset({
      finalUrl: SIGNED_NENYA3,
      status: 403,
      contentType: 'text/html',
      byteLength: Buffer.byteLength(TENGINE_403_LIVE_238B, 'utf8'),
      bodyText: TENGINE_403_LIVE_238B,
    });
    assert.equal(cls.verdict, 'denied');
    assert.match(cls.reasons.join(' '), /403|签名/);
  });

  for (const [label, finalUrl, bodyText] of [
    ['nenya3 标准 Tengine 403', SIGNED_NENYA3, TENGINE_403_HTML],
    ['nenya 精简 Tengine 403', SIGNED_NENYA, TENGINE_403_MINIMAL],
    ['未来更换 CDN 域名仍适用', SIGNED_FUTURE_CDN, TENGINE_403_HTML],
  ]) {
    test(`${label} → verdict: denied`, () => {
      const cls = classifyAsset({
        finalUrl,
        status: 403,
        contentType: 'text/html; charset=utf-8',
        byteLength: bodyText.length,
        bodyText,
      });
      assert.equal(cls.verdict, 'denied');
      assert.match(cls.reasons.join(' '), /403|签名/);
    });
  }

  test('无签名普通图床 403、418、429、风控跳转、登录/验证码页与伪造模板绝不判为 denied', () => {
    const cases = [
      ['无签名 img9 返回相同 Tengine 403', { finalUrl: UNSIGNED_IMG9, status: 403, contentType: 'text/html', bodyText: TENGINE_403_HTML }, 'blocked'],
      ['签名链接返回 HTTP 418', { finalUrl: SIGNED_NENYA3, status: 418, contentType: 'text/html', bodyText: TENGINE_403_HTML }, 'blocked'],
      ['签名链接返回 HTTP 429', { finalUrl: SIGNED_NENYA3, status: 429, contentType: 'text/html', bodyText: TENGINE_403_HTML }, 'blocked'],
      ['跳转至 sec.douban.com', { finalUrl: 'https://sec.douban.com/c?sa_cv=09f2436a78660c10f07eac257007b244&sa_ct=6b136ce0', status: 403, contentType: 'text/html', bodyText: TENGINE_403_HTML }, 'blocked'],
      ['含登录标题', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'text/html', bodyText: `${TENGINE_403_HTML}<title>登录豆瓣</title>` }, 'login'],
      ['含风控文案', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'text/html', bodyText: `${TENGINE_403_HTML}<p>访问过于频繁</p>` }, 'blocked'],
      ['含验证码文案', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'text/html', bodyText: `${TENGINE_403_HTML}<p>请输入验证码</p>` }, 'blocked'],
      ['含请登录提示', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'text/html', bodyText: `${TENGINE_403_HTML}<p>请登录后重试</p>` }, 'blocked'],
      ['非 Tengine 普通 403 HTML', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'text/html', bodyText: '<html><title>403 Forbidden</title><body>Forbidden</body></html>' }, 'blocked'],
      ['脚本或注释内包含 Tengine 403', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'text/html', bodyText: `<html><script>${TENGINE_403_HTML}</script><!--${TENGINE_403_HTML}--></html>` }, 'blocked'],
      ['非 HTML 403', { finalUrl: SIGNED_NENYA3, status: 403, contentType: 'image/jpeg', bodyText: TENGINE_403_HTML }, 'blocked'],
      ['HTTP 200 返回 Tengine 403 HTML', { finalUrl: SIGNED_NENYA3, status: 200, contentType: 'text/html', bodyText: TENGINE_403_HTML }, 'login'],
    ];
    for (const [name, input, expected] of cases) {
      const cls = classifyAsset({ byteLength: input.bodyText.length, ...input });
      assert.notEqual(cls.verdict, 'denied', `${name} 不得判为 denied`);
      assert.equal(cls.verdict, expected, name);
    }
  });
});

describe('extractEmbeddedImages：解码 &amp; 实体并支持连字符子域', () => {
  test('解码 HTML 转义的 &amp; 查询参数并保持图注映射与严格域名校验', () => {
    const encoded = 'https://nenya-3.doubanio.com/view/group_topic/l/public/p756143164.jpg?sa_cv=09f2436a78660c10f07eac257007b244&amp;sa_ct=6b136ce0';
    const expected = encoded.replace('&amp;', '&');
    const html = `<div class="rich-content">
      <div class="image-container"><div class="image-wrapper"><img src="${encoded}" width="500"/></div>
        <div class="image-caption">带签名内嵌图</div></div>
      <div class="image-wrapper"><img src="https://notdoubanio.com/view/group_topic/l/public/p999.jpg"/></div>
    </div>`;
    const res = extractEmbeddedImages(html);
    assert.deepEqual(res.urls, [expected]);
    assert.equal(res.captions[expected], '带签名内嵌图');
    assert.equal(isSignedAssetUrl(res.urls[0]), true);
  });
});

const AUTHOR_UID = '111';
const AUTHOR_SLUG = 'target_author';
const VIEWER_UID = '222';
const VIEWER_SLUG = 'viewer_user';
const NAV = `<li class="nav-user-account"><a href="https://www.douban.com/people/${VIEWER_SLUG}/">主页</a></li><script>window._GLOBAL_NAV={USER_ID:"${VIEWER_UID}"};</script>`;
const PROFILE = `<html><title>目标</title>${NAV}<div id="db-usr-profile"><div class="pic"><a href="https://www.douban.com/people/${AUTHOR_SLUG}/"><img src="https://img9.doubanio.com/icon/up${AUTHOR_UID}-1.jpg"></a></div><h1>目标</h1><a href="https://www.douban.com/people/${AUTHOR_UID}/">主页</a></div></html>`;

function makeTopicHtml(topicId, imgUrls) {
  const imgs = imgUrls.map((u) => `<div class="image-container"><div class="image-wrapper"><img src="${u}" width="500"/></div></div>`).join('');
  return `<html><head><link rel="canonical" href="https://www.douban.com/topic/${topicId}/"></head><body>${NAV}
    <div id="content"><div class="article"><h1 class="topic-title"></h1>
    <div class="personal-topic" id="topic-content"><div class="article-main">
      <div class="topic-meta"><span class="create-time">2026-12-05 10:00:00</span></div>
      <div class="topic-content"><div class="rich-content topic-richtext"><p>正文</p>${imgs}</div></div>
    </div></div>
    <div id="comments" class="comment-list"></div>
    <script>
      var FRODO_API_PREFIX = "https://m.douban.com/rexxar";
      var _COMMENTS_CONFIG = {
        'service': 'group',
        'customApi': {
          'comments': FRODO_API_PREFIX + '/api/v2/group/topic/:topic_id/comments',
        },
        'user': {"id":"${VIEWER_UID}","uid":"${VIEWER_SLUG}"},
        'author': {"id":"${AUTHOR_UID}","uid":"${AUTHOR_SLUG}"},
        'target': { 'id': '${topicId}', }
      };
    </script></div></div></body></html>`;
}

function makeTimelineHtml(topicIds) {
  const cards = topicIds.map((topicId, idx) => `
    <div class="new-status status-wrapper" data-uid="${AUTHOR_UID}" data-sid="900${idx + 1}" data-aid="${topicId}" data-atype="topic" data-atypecn="动态" data-subtype="personal">
      <div class="status-item" data-uid="${AUTHOR_UID}" data-sid="900${idx + 1}" data-aid="${topicId}" data-atype="topic" data-atypecn="动态" data-subtype="personal">
        <div class="bd"><div class="content">
          <div class="title"><a href="https://www.douban.com/topic/${topicId}/"></a></div>
          <blockquote><p>长广播 ${idx + 1}...<a href="https://www.douban.com/topic/${topicId}/">（全文）</a></p></blockquote>
          ${idx === 0 ? `<div class="pics-wrapper"><script>var photos = [{"image":{"large":{"url":"${UNSIGNED_IMG9}"}}}];</script></div>` : ''}
        </div>
        <div class="actions"><span class="created_at" title="2026-12-05 10:0${idx}:00"><a href="https://www.douban.com/topic/${topicId}/">今天</a></span></div>
        </div>
      </div>
    </div>`).join('');
  return `${PROFILE}<div class="stream-items">${cards}</div>`;
}

function makeHarness({ signedBehavior = 'tengine_403', topicIds = ['7001', '7002'] } = {}) {
  const dirs = new Map();
  const calls = [];
  const events = [];
  let signedMode = signedBehavior;
  const openBundle = async (dir) => {
    if (!dirs.has(dir)) dirs.set(dir, new MemoryFileStore());
    return dirs.get(dir);
  };
  const runStore = new RunStore({ kv: new MemoryKvStore(), openBundle });
  const topicBodies = {
    '7001': makeTopicHtml('7001', [SIGNED_NENYA3, UNSIGNED_IMG3]),
    '7002': makeTopicHtml('7002', []),
  };
  const makeRunner = () => new CrawlRunner({
    runStore,
    openBundle,
    producerVersion: TEST_PRODUCER_VERSION,
    pacerOptions: { intervalMs: 1, jitterRatio: 0 },
    batchSize: 1,
    onEvent: (e) => events.push(e),
    fetchImpl: async (url) => {
      calls.push(url);
      if (url === SIGNED_NENYA3) {
        if (signedMode === 'ok') {
          return {
            status: 200, url, headers: new Headers({ 'content-type': 'image/jpeg' }),
            arrayBuffer: async () => FAKE_JPEG.buffer.slice(0),
          };
        }
        const body = TENGINE_403_LIVE_238B;
        return {
          status: 403,
          url,
          headers: new Headers({
            'content-type': 'text/html',
            server: 'Tengine',
            'x-tengine-error': 'denied by req auth: expired timestamp',
          }),
          arrayBuffer: async () => new TextEncoder().encode(body).buffer,
        };
      }
      if (url === UNSIGNED_IMG9 || url === UNSIGNED_IMG3) {
        return {
          status: 200, url, headers: new Headers({ 'content-type': 'image/jpeg' }),
          arrayBuffer: async () => FAKE_JPEG.buffer.slice(0),
        };
      }
      const topicMatch = /\/topic\/(\d+)\//.exec(url);
      if (topicMatch && topicBodies[topicMatch[1]]) {
        const body = topicBodies[topicMatch[1]];
        return {
          status: 200, url, headers: new Headers({ 'content-type': 'text/html' }),
          arrayBuffer: async () => new TextEncoder().encode(body).buffer,
        };
      }
      let body = PROFILE;
      if (/\/statuses\?p=1$/.test(url)) body = makeTimelineHtml(topicIds);
      else if (url.includes('/statuses?')) body = `${PROFILE}<div class="stream-items"></div>`;
      return {
        status: 200, url, headers: new Headers({ 'content-type': 'text/html' }),
        arrayBuffer: async () => new TextEncoder().encode(body).buffer,
      };
    },
  });
  return { runStore, dirs, calls, events, makeRunner, setSignedMode: (m) => { signedMode = m; } };
}

const startPublicRun = (runner) => runner.start({
  targetInput: AUTHOR_SLUG,
  targetUserId: AUTHOR_UID,
  onlyRoutes: ['broadcast.timeline', DETAIL, 'asset.status_photo', 'asset.longform_embed'],
  includeCatalog: false,
  includeCovers: false,
});

async function drain(runner, limit = 30) {
  for (let i = 0; i < limit; i += 1) {
    const batch = await runner.runBatch();
    if (batch.done) return batch;
    assert.equal(batch.stoppedBy, null, `不应因单张签名图片被拒而停机：${batch.stoppedBy}`);
  }
  assert.fail('未在有限批次内完成');
}

describe('端到端抓取与恢复：签名图片即时抓取 + 403 降级为叶子缺口', () => {
  test('签名图片紧随来源详情页抓取（P19），绝不抢占广播时间线，且先于后续详情页与广播附图', async () => {
    assert.equal(assetPriority(PRIORITY.IMAGES, SIGNED_NENYA3), PRIORITY.LONGFORM - 1);
    assert.equal(assetPriority(PRIORITY.IMAGES, UNSIGNED_IMG3), PRIORITY.IMAGES);

    const h = makeHarness({ signedBehavior: 'ok' });
    const runner = h.makeRunner();
    await startPublicRun(runner);
    const done = await drain(runner);
    assert.equal(done.stoppedBy, null);
    assert.equal(done.unresolvedFailures, 0);

    const lastTimelineIdx = h.calls.findLastIndex((u) => u.includes('/statuses?'));
    const topic1Idx = h.calls.indexOf('https://www.douban.com/topic/7001/');
    const signedIdx = h.calls.indexOf(SIGNED_NENYA3);
    const topic2Idx = h.calls.indexOf('https://www.douban.com/topic/7002/');
    const statusPhotoIdx = h.calls.indexOf(UNSIGNED_IMG9);
    const unsignedEmbedIdx = h.calls.indexOf(UNSIGNED_IMG3);

    assert.ok(lastTimelineIdx < topic1Idx, '广播时间线须先于详情页完成');
    assert.equal(signedIdx, topic1Idx + 1, '带签名内嵌图应在来源详情页后立刻抓取');
    assert.ok(signedIdx < topic2Idx, '带签名内嵌图应排在下一篇详情页之前');
    assert.ok(signedIdx < statusPhotoIdx, '带签名内嵌图应排在大量广播附图之前，避免等待过期');
    assert.ok(topic2Idx < unsignedEmbedIdx, '普通无签名内嵌图保持原有优先级（排在详情页之后）');

    await runner.finish('complete');
  });

  test('签名 asset.longform_embed 返回 Tengine 403：不降速、不阻塞其余抓取、可带缺口收尾且不污染图片索引', async () => {
    const h = makeHarness({ signedBehavior: 'tengine_403' });
    let runner = h.makeRunner();
    await startPublicRun(runner);
    const done = await drain(runner);

    assert.equal(done.stoppedBy, null);
    assert.equal(done.awaitingHuman, 0);
    assert.equal(done.unresolvedFailures, 1);
    assert.equal(done.unresolvedOrderedFailures, 0);
    assert.equal(runner.status().backoffLevel, 0, '单张签名图片 403 不得触发退避降速');

    // 冷恢复后不自动重试该 denied 媒体条目
    const cp = await h.runStore.loadCheckpoint();
    assert.equal(cp.frontier.find((it) => it.url === SIGNED_NENYA3).state, 'failed');
    runner = h.makeRunner();
    await runner.resume(cp);
    await drain(runner);
    assert.equal(h.calls.filter((u) => u === SIGNED_NENYA3).length, 1, '冷恢复不得自动重试 denied 图片');
    assert.equal(h.calls.filter((u) => u === UNSIGNED_IMG3).length, 1, '同路线其余内嵌图已正常完成');
    assert.equal(h.calls.filter((u) => u === UNSIGNED_IMG9).length, 1, '广播附图已正常完成');

    await assert.rejects(runner.finish('complete'), /收尾/);
    const manifest = await runner.finish('complete', { acceptLeafGaps: true });
    assert.equal(manifest.counts.by_verdict.denied, 1);
    const embedState = manifest.crawl_state.find((s) => s.route_key === 'asset.longform_embed');
    assert.equal(embedState.contiguous, false);
    assert.ok(embedState.gaps.some((g) => g.url === SIGNED_NENYA3 && g.reason === 'access_denied'));

    const store = [...h.dirs.values()][0];
    const reader = new BundleReader({ store, bundleId: manifest.bundle_id });
    const rows = await reader.index();
    const deniedRow = rows.find((r) => r.url === SIGNED_NENYA3);
    assert.equal(deniedRow.verdict, 'denied');
    assert.equal(deniedRow.http_status, 403);
    const deniedRec = await reader.readEntry(deniedRow);
    assert.match(deniedRec.bodyText, /Powered by Tengine/);
    assert.ok(
      deniedRec.headers.some(([k, v]) => k.toLowerCase() === 'x-tengine-error' && /expired timestamp/i.test(v)),
      'WARC 响应头应保留 Tengine 错误诊断头',
    );
    const deniedEvt = h.events.find((e) => e.type === 'capture' && e.url === SIGNED_NENYA3);
    assert.ok(deniedEvt, '应发出 capture 诊断事件');
    assert.equal(deniedEvt.httpStatus, 403);
    const logged = formatEntry(deniedEvt, '2026-12-06T00:00:00Z');
    assert.equal(logged.httpStatus, 403);
    assert.match(logged.message, /403|签名/);

    const imgIndex = buildImageIndex([{ host: 'test', rows }]);
    assert.equal(imgIndex.byUrl.has(SIGNED_NENYA3), false, 'denied 图片不得进入本地图片索引');
    assert.equal(imgIndex.byUrl.has(UNSIGNED_IMG3), true);
    assert.equal(imgIndex.byUrl.has(UNSIGNED_IMG9), true);

    const parsed = await parse([{
      manifest,
      bundleId: manifest.bundle_id,
      status: manifest.status,
      crawlState: new Map(manifest.crawl_state.map((r) => [r.route_key, r])),
      coverage: new Map(),
      index: rows,
      close() {},
      payload: async (row) => {
        assert.notEqual(row.verdict, 'denied', 'denied 响应不得被解析器读取');
        return (await reader.readEntry(row)).bodyText;
      },
    }]);
    assert.equal(parsed.warnings.length, 0, 'denied 媒体记录不应产生未知判定告警');
    assert.equal(parsed.broadcasts.length, 2, '两条长广播均应正常解析');
  });

  test('denied 已写入 index 但 checkpoint 未更新时崩溃：恢复保留失败与缺口且不重抓', async () => {
    const h = makeHarness({ signedBehavior: 'tengine_403', topicIds: ['7001'] });
    let runner = h.makeRunner();
    await startPublicRun(runner);
    let before;
    for (let i = 0; i < 20 && !h.calls.includes(SIGNED_NENYA3); i += 1) {
      before = await h.runStore.loadCheckpoint();
      await runner.runBatch();
    }
    assert.ok(h.calls.includes(SIGNED_NENYA3));
    runner = h.makeRunner();
    await runner.resume(before);
    const failed = runner.status().failures.find((f) => f.url === SIGNED_NENYA3);
    assert.ok(failed && failed.attempts >= 1, '已提交 denied 响应恢复后须记为失败且尝试次数 >= 1');
    await drain(runner);
    assert.equal(h.calls.filter((u) => u === SIGNED_NENYA3).length, 1);
    const manifest = await runner.finish('complete', { acceptLeafGaps: true });
    assert.ok(manifest.crawl_state.find((s) => s.route_key === 'asset.longform_embed').gaps.some((g) => g.url === SIGNED_NENYA3));
  });

  test('升级兼容：旧版 v1.7.2 卡在 blocked（awaiting_human）的断点继续一次即转为 denied 并解卡跑完', async () => {
    const h = makeHarness({ signedBehavior: 'tengine_403', topicIds: ['7001'] });
    let runner = h.makeRunner();
    await startPublicRun(runner);
    for (let i = 0; i < 30 && !h.calls.includes(SIGNED_NENYA3); i += 1) {
      const b = await runner.runBatch();
      if (b.done) break;
    }
    assert.ok(h.calls.includes(SIGNED_NENYA3), `未触发签名图片请求：${JSON.stringify(h.calls)}`);

    // 模拟 v1.7.2 现场：该条目被误标 blocked / awaiting_human，退避升至 3 级，且其余条目未跑完
    const cp = await h.runStore.loadCheckpoint();
    cp.pause_reason = 'blocked';
    cp.rate_state.backoff_level = 3;
    const stuck = cp.frontier.find((it) => it.url === SIGNED_NENYA3);
    stuck.state = 'awaiting_human';
    stuck.last_error = 'blocked：HTTP 403；请求图片却收到 text/html';
    const store = [...h.dirs.values()][0];
    const idxFile = indexFilename(cp.bundle_id);
    const rows = new TextDecoder().decode(await store.read(idxFile)).trim().split('\n').map(JSON.parse);
    for (const row of rows) if (row.url === SIGNED_NENYA3) row.verdict = 'blocked';
    await store.replace(idxFile, new TextEncoder().encode(`${rows.map(JSON.stringify).join('\n')}\n`));

    runner = h.makeRunner();
    await runner.resume(cp);
    const done = await drain(runner);
    assert.equal(done.stoppedBy, null, '升级后继续应解卡而不是再次触发 blocked 停机');
    assert.equal(done.awaitingHuman, 0);
    assert.equal(done.unresolvedFailures, 1);
    assert.equal(runner.status().backoffLevel, 3, '不得再追加新的降速层级');
    assert.equal(h.calls.filter((u) => u === SIGNED_NENYA3).length, 2, '只探测一次即转为 failed，不再反复死循环');
    assert.equal(h.calls.filter((u) => u === UNSIGNED_IMG3).length, 1, '其余内嵌图顺利完成');

    const manifest = await runner.finish('complete', { acceptLeafGaps: true });
    assert.equal(manifest.counts.by_verdict.blocked, 1, '旧版历史 blocked 捕获原样保留');
    assert.equal(manifest.counts.by_verdict.denied, 1, '本次识别为 denied');
  });

  test('冷恢复时未抓取的签名媒体条目仍保持即时优先级（P19）', async () => {
    const h = makeHarness({ signedBehavior: 'ok' });
    let runner = h.makeRunner();
    await startPublicRun(runner);
    for (let i = 0; i < 30 && !h.calls.includes('https://www.douban.com/topic/7001/'); i += 1) {
      const b = await runner.runBatch();
      if (b.done) break;
    }
    assert.ok(h.calls.includes('https://www.douban.com/topic/7001/'), `未触发详情页请求：${JSON.stringify(h.calls)}`);
    const cp = await h.runStore.loadCheckpoint();
    assert.ok(cp.frontier.some((it) => it.url === SIGNED_NENYA3 && it.state === 'pending'));

    runner = h.makeRunner();
    await runner.resume(cp);
    const beforeNext = h.calls.length;
    await runner.runBatch();
    assert.equal(h.calls[beforeNext], SIGNED_NENYA3, '冷恢复后第一条仍优先抓取签名图片');
    await drain(runner);
    await runner.finish('complete');
  });
});
