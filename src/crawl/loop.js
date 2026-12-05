import {
  snapshotRoute, snapshotTasks, snapshotQueueKey, snapshotGapKey, dedupeSnapshotGaps,
  resolvedSnapshotGap, classifySnapshot, assertSnapshotRequest, editableSnapshotDetail,
  isBroadcastTaskAuthorized, truncatedTopicTasks, COMMENTS, DETAIL,
} from './broadcast-snapshots.js';
/**
 * 抓取主循环：把前面各块接成一条能真正跑起来的链路。
 *
 *   frontier → transport → classifier → session → bundle writer → frontier
 *
 * ## 一次捕获的处理顺序，以及为什么是这个顺序
 *
 * 1. **取页**——失败按错误类型分流（可重试 / 不可重试）
 * 2. **判定**——判内容不判状态码
 * 3. **写档案**——**无论判定是什么都写**，包括封锁页与登录页
 * 4. **会话复核**——检测账号切换（分类器看不出这个）
 * 5. **推进 frontier**——按判定决定条目状态
 * 6. **抽取下一页**——仅在 ok 时
 *
 * 第 3 步排在第 5 步之前是刻意的：**封锁页与登录页必须进档案**。真实旧档案
 * 里有两个登录页被按数据文件名写进了磁盘、没有任何标记，下游只会看到「文件
 * 在，里面 0 条」。我们要的是反过来——存下来，并且如实标注它是什么。存了才
 * 能在不重新抓取的前提下重训分类器。
 *
 * ## 循环随时可能被打断
 *
 * service worker 被杀是常态。每处理完一条就落盘（写入器本身保证），所以从
 * 任何一点断掉都等价于一次可恢复的空操作。
 */

import {
  classifyResponse,
  classifyAsset,
  isSignedAssetUrl,
  RollingSize,
  profileForRoute,
  extractItemPairs,
  extractClaimedCount,
  extractSubjectLinks,
  extractCoverImage,
  extractStatusPhotos,
  extractEmbeddedImages,
  extractAlbumPhotos,
  extractGroupIcons,
  extractDetailLinks,
  extractPagination,
} from './classifier.js';
import { PRIORITY } from './routes.js';
import { extractProfile, avatarUrl } from '../vendor/parser/extract-profile.js';
import { inspectAvatar } from '../vendor/site-generator/avatar-image.js';
import { avatarQueueKey } from './avatar.js';
import { SessionError } from './session.js';
import { TransportError } from './errors.js';
import { PermissionError } from './permissions.js';
import { classifyWriteError } from '../storage/quota.js';
import { RouteState } from './route-state.js';
import { MAX_NETWORK_RETRIES } from './frontier.js';
import { urlKey } from '../core/urlkey.js';
import { nowRfc3339, parseDoubanTimestamp } from '../core/time.js';

/**
 * 两次重试之间等多久。**固定值，不指数增长。**
 *
 * 指数退避是给「对方在限流我」准备的，而这条路上永远不会出现限流：风控是一个
 * **成功的 HTTP 响应**，由分类器判成 `blocked` / `challenge` 然后转
 * `awaiting_human`，压根不走重试。走到这里的只有「请求没能完成」——连接失败、
 * DNS、超时。那类故障的持续时间与我们试了几次无关，所以每次等一样久就够了，
 * 而且能算得清：一个条目最坏耗时是
 *
 *     (1 + MAX_NETWORK_RETRIES) × 30 秒超时 + MAX_NETWORK_RETRIES × 10 秒 ≈ 6.5 分钟
 *
 * 10 秒也是**给对方的喘息**：网络抖动、CDN 某个分片抽风，往往几秒就过去了，
 * 而原来两次重试之间只隔一个正常的 1 秒节拍，等于三次都撞在同一个坏窗口里。
 *
 * 这段等待走 `_sleep`（可注入），并且**切成小段、每段之间看一眼有没有被叫停**
 * ——否则用户按下「暂停」之后最多要等满 10 秒才见效，而按暂停往往正是因为他
 * 看到了不对的东西。
 */
export const RETRY_BACKOFF_MS = 10_000;

/**
 * 连续多少次网络层错误就判定「网络没了」。
 *
 * ## 这个数不能随手取
 *
 * 它**必须大于单个条目的重试预算**（`1 + MAX_NETWORK_RETRIES` = 11）。否则一个
 * 坏 URL 自己就能把整场抓取判成「网络断了」——那是把「这一页有问题」误读成
 * 「全世界都没了」，而两者的处置完全相反。
 *
 * 取两个条目的预算（22）：这是「不止一个 URL 出问题」所需的最小值。
 *
 * ## 重试预算调到 10 之后，这个数的代价变了，如实写在这里
 *
 * 网络真断了的时候，每一次尝试是 30 秒超时 + 10 秒退避，22 次就是 **约 15 分钟**
 * 才判定「网络没了」。原来（预算 2、无退避）是 6 次 × 30 秒 ≈ 3 分钟。
 *
 * 这个变长是**推导出来的，不是选出来的**：只要「一个坏 URL 不许把全场判成断网」
 * 这条还成立，阈值就必须跟着重试预算走。把它单独调小会让下界失效——那才是真的
 * 错误（把一页的问题说成全世界的问题），而多等十几分钟只是慢。
 *
 * 期间并不是没有动静：每一次重试都发 `retry` 事件，界面上看得见，锁那边也据此
 * 认定持有者还活着（见 driver.js 的 `provesLiveness`）。真正要防的是**一声不吭**
 * 地卡住，那是另一个 bug，已经修在 `errors.js` 的 `readBody` 里。
 */
export const MAX_CONSECUTIVE_NETWORK_ERRORS = (1 + MAX_NETWORK_RETRIES) * 2;

/**
 * @typedef {object} LoopDeps
 * @property {import('./frontier.js').Frontier} frontier
 * @property {import('./transport.js').Transport} transport
 * @property {import('../bundle/bundle-writer.js').BundleWriter} writer
 * @property {import('./session.js').SessionGuard} session
 * @property {import('./pacing.js').Pacer} pacer
 * @property {Map<string, object>} routes  routeKey → RouteDef
 * @property {(evt: object) => void} [onEvent]  进度/日志回调
 */

/**
 * @typedef {object} LoopResult
 * @property {number} captured
 * @property {number} failed
 * @property {string | null} stoppedBy  停机原因；null 表示队列跑空
 */

/**
 * 带时效签名参数（sa_cv/sa_ct）的媒体资产需要紧随来源页面抓取，避免在队列中排队过久过期；
 * 优先级取 `PRIORITY.LONGFORM - 1`（19），严格低于广播时间线（10），确保不抢占广播优先原则。
 *
 * @param {number} routePriority
 * @param {string} url
 */
export function assetPriority(routePriority, url) {
  return isSignedAssetUrl(url)
    ? Math.min(routePriority, PRIORITY.LONGFORM - 1)
    : routePriority;
}

export class CrawlLoop {
  /**
   * @param {LoopDeps & {floors?: Map<string, string | null>}} deps
   *   `floors`：每条路线上次的水位线，作为本次的下界。没有就是首次全量。
   */
  constructor({
    frontier, transport, writer, session, pacer, routes, onEvent, floors,
    bypassGates = false, priorCounts = null, savedStates = null, floorSources = null,
    knownLongformUrlKeys = null, sleep, retryBackoffMs = RETRY_BACKOFF_MS,
  }) {
    this._frontier = frontier;
    this._transport = transport;
    this._writer = writer;
    this._session = session;
    this._pacer = pacer;
    this._routes = routes;
    this._emit = onEvent ?? (() => {});
    this._sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this._retryBackoffMs = retryBackoffMs;
    /** 已知正式长文（note.item 等）的规范化 URL 集合，避免把正式日记重复排入 broadcast.item。 */
    this._knownNoteUrls = new Set(knownLongformUrlKeys ?? []);

    /**
     * 连续多少次网络层错误。用来判定「网络没了」——见 `_handleTransportError`。
     * 抓成功一条就清零。
     */
    this._consecutiveNetworkErrors = 0;

    /** @type {Map<string, RollingSize>} 每条路线的体积基线 */
    this._sizes = new Map();
    /** @type {Map<string, RouteState>} 每条路线的水位线与连续性 */
    this._states = new Map();
    /** @type {Map<string, string>} routeKey → 最后一次 capture_id，用于 parent 链 */
    this._lastCapture = new Map();
    this._floors = floors ?? new Map();
    /**
     * 每条路线的下界取自哪一份档案（规范 §5.5.1）。
     * @type {Map<string, string>}
     */
    this._floorSources = floorSources ?? new Map();
    /**
     * 恢复之前这份档案里已经抓了多少条。
     *
     * RouteState 活在内存里，而 service worker 随时被杀——一场几小时的抓取会跨越
     * 很多次死亡。不接上的话，界面上的「已抓」在每次恢复之后归零，实际显示的是
     * 「上次恢复以来抓了多少」，而用户看到的是「一共抓了多少」。
     *
     * 数字来自 `index.ndjson`，那是唯一权威的一份（写在档案里、每页落盘）。
     *
     * @type {Record<string, number>}
     */
    this._priorCounts = priorCounts ?? {};
    /**
     * checkpoint 里存下来的各路线状态。
     *
     * 不接回来的话，恢复之后每条路线都是崭新的——没有水位线、没有缺口、没走完，
     * 于是收尾时 `flushRouteEvidence()` 会把它们**全部**记成「aborted」。
     * 真实档案里 21 条路线全是这样，而它一次都没被打断过。
     *
     * @type {Record<string, object>}
     */
    this._savedStates = savedStates ?? {};

    // **马上把这些路线的状态建出来。**
    //
    // `stateFor()` 是懒的：一条路线要等到处理完一页才会出现在进度表里。恢复之后
    // 那意味着**整张表先空掉**，等抓到东西才一行行长回来——而恢复在崩溃路径上很
    // 频繁。用户看到的是「进度没了」。
    //
    // 有历史计数就说明这条线之前抓过，那它本来就该在表上。
    for (const routeKey of Object.keys(this._priorCounts)) this.stateFor(routeKey);
    for (const routeKey of Object.keys(this._savedStates)) this.stateFor(routeKey);

    // **门控也要重开。**
    //
    // `Frontier._openGates` 是每次新建都空的一个 Set，而门控**只在抓取过程中**
    // 被打开（前置路线跑完那一刻）。恢复之后没人重开它，于是所有 `gatedBy` 还在的
    // 条目一律取不出来——`hasReady()` 报 false，上层判定「跑完了」，然后**收尾并写
    // 下 `status: complete`**。
    //
    // 真实日志：
    //   04:55:08 capture interest.item …          ← 正在抓作品详情页
    //   04:55:06 paused
    //   （重新加载扩展，内存清零）
    //   05:01:03 resumed
    //   05:01:03 finished                          ← 几千个详情页就这么没了
    //
    // 不另存一份「哪些门开着」，而是**从恢复出来的路线状态重新推导**：门开不开的
    // 判据本来就是「前置路线 canAdvance」，而那个状态现在跟着 checkpoint 走了。
    // 多存一份就多一处会与真相分叉的地方。
    for (const routeKey of this._states.keys()) this._maybeOpenGate(routeKey);
    /**
     * 跳过抓取顺序的门控。**只给调试用**。
     *
     * 门控的意义是「不能拿最不可替代的东西去换最可替代的东西」——广播可静默删除，
     * 作品详情页随时能重抓。小范围试跑要验的恰恰是作品详情页那条路线，不该先花几小时
     * 把广播抓完，所以给一个显式的后门；而界面上必须说清它绕过了什么。
     */
    this._bypassGates = bypassGates;
  }

  /**
   * 取（或建）一条路线的推进状态。
   *
   * 这是完整性证据的攒集处——豆瓣的计数不可信，连续性证明是唯一的判据。
   *
   * @param {string} routeKey
   */
  stateFor(routeKey) {
    if (!this._states.has(routeKey)) {
      const route = this._routes.get(routeKey) ?? {};
      const opts = {
        routeKey,
        intent: route.intent ?? routeKey,
        enumeration: route.enumeration ?? 'bounded',
        floorTime: this._floors.get(routeKey) ?? null,
        floorFromBundleId: this._floorSources.get(routeKey) ?? null,
        priorCount: this._priorCounts[routeKey] ?? 0,
      };
      const saved = this._savedStates[routeKey];
      const state = saved ? RouteState.restore(opts, saved) : new RouteState(opts);
      if (snapshotRoute(routeKey)) state.gaps = dedupeSnapshotGaps(state.gaps);
      this._states.set(routeKey, state);
    }
    return this._states.get(routeKey);
  }

  /**
   * 一条路线到达终点时放开受它门控的条目。
   *
   * 条件是 `canAdvance`（连续、无缺口、有水位线）——也就是「这条线以上全都抓到了」
   * 真的成立。半途而废不算跑完，那时候放开门控等于把顺序保证白扔了。
   *
   * @param {string} routeKey
   */
  _maybeOpenGate(routeKey) {
    if (this._frontier.isGateOpen(routeKey)) return;
    const state = this._states.get(routeKey);
    if (!state?.canAdvance) return;
    // 这条路线上还有待抓的条目就不算跑完
    if (this._frontier.snapshot().some((it) => it.routeKey === routeKey && it.state === 'pending')) return;

    this._frontier.openGate(routeKey);
    this._emit({ type: 'gate_opened', routeKey });
  }

  /** 所有路线的推进状态，供收尾时写进 manifest。 */
  get routeStates() {
    return this._states;
  }

  /**
   * 收尾：把每条路线的连续性证明与覆盖率观测写进 manifest。
   *
   * **必须调用**——不调用的话产出的 bundle 里 coverage 与 crawl_state 都是空的，
   * 也就是没有任何完整性证据，下次也无从增量。
   *
   * @param {string} [completedAt]
   */
  flushRouteEvidence(completedAt = nowRfc3339()) {
    for (const state of this._states.values()) {
      this._settleUnfinished(state);
      this._noteMissingWatermark(state);
      this._writer.addCoverage(state.toCoverage());
      this._writer.addCrawlState(state.toCrawlState(this._writer.bundleId, completedAt));
    }
  }

  /**
   * 收尾时给还没有结论的路线定性。
   *
   * ## 不分页的路线：队列空了就是走完了
   *
   * 它没有「下一页」，也就永远等不到停滞检测或到达下界——而那是分页路线仅有的两个
   * 完成信号。原来一律记成「有 1 处缺口，原因：aborted」，真实档案里 6 条这样的
   * 路线（个人主页 + 5 个分类入口）全是如此，而它们其实**一次就抓全了**。
   *
   * ## 分页的路线：队列空了反而可疑
   *
   * 它本该靠停滞检测收尾。队列悄悄空掉说明「下一页」没入成队——最常见的原因是算出
   * 来的页码早就抓过、被去重挡掉了。那时候记一个**说得出原因**的缺口，而不是笼统的
   * 「aborted」：后者看起来像被风控打断，会把排查引向完全错误的方向。
   *
   * @param {import('./route-state.js').RouteState} state
   */
  /**
   * 收尾时看一眼：有没有哪条线**跑完了却没有水位线**。
   *
   * 那不是缺口（没有东西缺失），而是**能力上的退化**：`advanced` 永远是 false，
   * 这条线下次还是全量。界面上完全看不出来——连续性那一列照样是「✔ 已验证」。
   *
   * 只对**本该有时间**的路线报（判定描述里有 `timeAnchor` 的）。作品详情页、
   * 个人主页压根没有时间概念，那是设计如此，不是坏了。
   *
   * @param {import('./route-state.js').RouteState} state
   */
  _noteMissingWatermark(state) {
    const profile = profileForRoute(state.routeKey);
    if (!profile?.timeAnchor) return; // 本来就没有时间概念
    if (state.highWater) return;
    if (state.stall.uniqueCount === 0) return; // 一条都没抓到，那是另一回事

    this._emit({
      type: 'no_watermark',
      routeKey: state.routeKey,
      count: state.stall.uniqueCount,
      message: `这条线抓到了 ${state.stall.uniqueCount} 条，但一个时间都没解析出来——`
        + '于是水位线为空，下次抓取仍然只能全量重走。多半是豆瓣改了列表页上日期的写法。',
    });
  }

  _settleUnfinished(state) {
    if (state.contiguous || state._finished || state._stopped) return;

    const route = this._routes.get(state.routeKey) ?? {};
    const outstanding = this._frontier.hasOutstanding(state.routeKey);

    if (!route.pagination && !outstanding) {
      // 不分页 + 没有剩活 + 没有缺口 = 真的抓全了。
      //
      // 单页路线在抓完那一页时就已经标过了（见 `_fetchOne`）；这里兜住的是
      // **派生集合**（作品详情页）——它要等队列真的空了才算走完。
      if (state.gaps.length === 0) state.markFinished();
      return;
    }

    if (route.pagination && !outstanding) {
      // 一页都没读成过 ≠ 翻页走岔了。
      //
      // 前者是「这条线的第一页就不是 ok」——最常见的原因是这个分类这位用户压根没
      // 用过、或者豆瓣把它下线了。把它说成「下一页没能入队、大概是被去重挡掉了」
      // 是**编造一个错误的原因**，而这一行正是给人排查用的。
      if (state.stall.pagesObserved === 0) {
        state.markStopped('route_unavailable');
        state.gaps[state.gaps.length - 1].detail =
          '这条线一页都没读成过——第一页就不是正常内容。'
          + '可能是这个分类你没有用过、豆瓣把它下线了，或者那一页被拦了。'
          + '档案里存着那一页的原样，可以打开看看到底是什么。';
        return;
      }
      state.markStopped('next_page_not_queued');
      state.gaps[state.gaps.length - 1].detail =
        '这条线的队列空了，但从没到达停滞终止或下界——说明「下一页」没能入队，'
        + '最常见的原因是算出来的页码早就抓过、被去重挡掉了。'
        + '这不是被风控打断，是抓取自己走岔了。';
      return;
    }

    // 还有没做完的活，那就是真的被打断了
    state.markStopped('aborted');
  }

  /** @param {string} routeKey */
  _sizeFor(routeKey) {
    if (!this._sizes.has(routeKey)) this._sizes.set(routeKey, new RollingSize());
    return this._sizes.get(routeKey);
  }

  /**
   * 跑到队列空、被打断、或达到 maxItems。
   *
   * @param {object} [opts]
   * @param {number} [opts.maxItems]  便于测试与分批
   * @returns {Promise<LoopResult>}
   */
  async run({ maxItems = Infinity } = {}) {
    let captured = 0;
    let failed = 0;

    while (captured + failed < maxItems) {
      const item = this._frontier.next();
      if (!item) break;

      const outcome = await this._fetchOne(item);
      if (outcome === 'retry') continue;
      if (outcome === 'stop') break;
      if (outcome === 'failed') failed += 1;
      else captured += 1;
    }

    return {
      captured,
      failed,
      stoppedBy: this._frontier.stopped ? this._frontier.stopReason : null,
      // 未解决的失败。上层靠它决定这次抓取**不能**标成 complete——失败不调用
      // `stop()`，所以 `stoppedBy` 是 null，而「没有可跑的了」曾被当成干净跑完。
      //
      // 分开数是因为两者的处置权不同：有序路线上的失败会破坏水位线赖以成立的前提，
      // 只能重试；叶子失败可以由用户决定「就这样收尾」。
      unresolvedFailures: this._frontier.failedItems().length,
      unresolvedOrderedFailures: this._frontier.failedItems({ orderedOnly: true }).length,
      // 软封锁挡住的条目同样**不能当成跑完了**。只数失败的话，一整条路线全被
      // 挡住时队列取不出东西，上层会把它读成「干净跑完」然后收尾成 complete。
      awaitingHuman: this._frontier.awaitingHumanItems().length,
    };
  }

  /**
   * 处理单个条目。
   *
   * @param {object} item
   * @returns {Promise<'ok' | 'failed' | 'retry' | 'stop'>}
   */
  enqueueBroadcastSnapshots({ items = [], known = [], unresolved = [] } = {}) {
    if (!this._routes.has(COMMENTS) || this._session.visibility === 'public') return;
    this._frontier.markCaptured(known);
    for (const gap of dedupeSnapshotGaps(unresolved)) {
      let added = false;
      for (const key of [DETAIL, COMMENTS]) if (this._routes.has(key)) {
        const state = this.stateFor(key);
        const identity = snapshotGapKey(gap);
        if (identity !== null && state.gaps.some(existing => snapshotGapKey(existing) === identity)) continue;
        state.recordGap(gap.reason, gap.url, gap.url);
        added = true;
      }
      if (added) this._emit({ type: 'broadcast_snapshot_unresolved', ...gap });
    }
    for (const it of items) {
      const target = this._routes.get(it.routeKey);
      if (!target || !snapshotRoute(it.routeKey)) continue;
      this._frontier.enqueue({ url: it.url, urlKey: snapshotQueueKey(it.routeKey, it.url, this._session.account), routeKey: it.routeKey,
        intent: target.intent, enqueuedBy: it.parentCaptureId ?? null, referer: it.referer,
        priority: target.priority, ordered: false, gatedBy: null });
    }
  }

  enqueueTruncatedTopics({ items = [], known = [] } = {}) {
    if (!this._routes.has(DETAIL) || this._session.operatorMode === 'anonymous') return;
    const target = this._routes.get(DETAIL);
    this._frontier.markCaptured(known);
    for (const it of items) {
      if (it.routeKey !== DETAIL) continue;
      if (!editableSnapshotDetail(it.url)) continue;
      if (this._knownNoteUrls.has(urlKey(it.url))) continue;
      this._frontier.enqueue({
        url: it.url,
        urlKey: snapshotQueueKey(DETAIL, it.url, this._session.account),
        routeKey: DETAIL,
        intent: target.intent,
        enqueuedBy: it.parentCaptureId ?? null,
        referer: it.referer,
        priority: target.priority,
        ordered: false,
        gatedBy: null,
      });
    }
  }

  resolveBroadcastSnapshotGaps(routeKey, capturedUrl) {
    if (!snapshotRoute(routeKey) || !this._routes.has(routeKey)) return 0;
    const state = this.stateFor(routeKey);
    const before = state.gaps.length;
    state.gaps = state.gaps.filter(gap => !resolvedSnapshotGap(gap, routeKey, capturedUrl, this._session.account));
    return before - state.gaps.length;
  }

  async _fetchOne(item) {
    const route = this._routes.get(item.routeKey) ?? {};
    const profile = profileForRoute(item.routeKey);
    if (snapshotRoute(item.routeKey)) {
      if (!this._routes.has(item.routeKey) || !isBroadcastTaskAuthorized(item.routeKey, item.url, {
        visibility: this._session.visibility ?? 'self',
        operatorMode: this._session.operatorMode ?? 'authenticated',
        broadcastReplySnapshot: this._routes.has(COMMENTS),
      })) {
        throw new Error('广播回复快照不在本次已确认范围内');
      }
      assertSnapshotRequest(item.routeKey, item.url, this._session.account);
    }
    // 每次取页重新按运行范围判断，旧 checkpoint 排队的作品页也不能继承 Cookie。
    const accountAvatar = item.routeKey === 'asset.account_avatar';
    const anonymousCatalog = this._session.visibility === 'public' && route.kind === 'catalog';

    // **只要为这条路线发过一次请求，它就必须出现在完整性证据里。**
    //
    // `stateFor()` 是懒的，而建状态的那几处（观测一页、记缺口、标停止）**都要求
    // 判定是 ok 或失败**。于是一条「唯一那页判成 gone/soft404」的路线走的是
    // `state = 'done'` 那条路，一个状态都没建——收尾时它从 coverage 与 crawl_state
    // 里**整条消失**，档案里看不出我们试过它。
    //
    // 那比写错原因更糟：错的原因至少还能被质疑，消失的路线没人会想起来去问。
    this.stateFor(item.routeKey);

    // ── 1. 取页
    let res;
    try {
      res = await this._transport.fetch(item.url, {
        // 条目自带的优先：派生出来的条目（封面图）各有各的来源页。
        referer: item.referer ?? route.referer,
        withCk: route.withCk ?? (route.surface === 'api'),
        credentials: anonymousCatalog || accountAvatar ? 'omit' : 'include',
        rejectRedirects: accountAvatar,
        // 静态资源（封面、头像、附图等）承载于 doubanio CDN，不适用于豆瓣主站动态目录详情页的 5 秒防刷限制
        minimumIntervalMs: anonymousCatalog && route.surface !== 'asset' ? 5000 : 0,
      });
    } catch (err) {
      return await this._handleTransportError(item, err);
    }

    // ── 2. 判定
    const sizes = this._sizeFor(item.routeKey);
    const contentType = res.headers.find(([k]) => k.toLowerCase() === 'content-type')?.[1];

    let cls;
    if (route.surface === 'asset') {
      // 图片没有结构锚点，判定只能看 Content-Type 与字节数（规范 §6.6.1）。
      cls = classifyAsset({
        finalUrl: res.finalUrl,
        status: res.status,
        contentType,
        byteLength: res.body.length,
        body: res.body,
        bodyText: res.bodyText,
      });
      if (accountAvatar && ['ok', 'gone', 'soft404'].includes(cls.verdict)) {
        try {
          if (cls.verdict !== 'ok' || !avatarUrl(res.finalUrl)) throw new Error('头像响应或地址无效');
          inspectAvatar(res.body, contentType);
        } catch (err) {
          cls = { verdict: null, reasons: [String(err.message)], itemCount: null };
        }
      }
    } else if (snapshotRoute(item.routeKey)) {
      cls = classifySnapshot(res, { routeKey: item.routeKey, requestUrl: item.url, ownerUserId: this._session.account.userId });
    } else if (profile) {
      cls = classifyResponse({
        finalUrl: res.finalUrl,
        status: res.status,
        bodyText: res.bodyText,
        route: profile,
        sizeStats: sizes.stats(),
        visibility: this._session.visibility ?? 'self',
      });
    } else {
      // 没有判定描述的路线（比如作品详情页）只做最基本的判断
      cls = { verdict: res.status === 200 ? 'ok' : null, reasons: ['该路线没有判定描述'], itemCount: null };
    }

    let sessionError = null;
    let jsonResponse = false;
    if (item.routeKey === COMMENTS) { try { JSON.parse(res.bodyText); jsonResponse = true; } catch { /* HTML error page */ } }
    if (route.surface !== 'asset' && !jsonResponse) {
      try {
        this._session.verify(res.bodyText, res.finalUrl, {
          anonymousCatalog,
          powSolved: Boolean(res.powSolved),
        });
      }
      catch (err) {
        if (!(err instanceof SessionError)) throw err;
        // 专用账号异常页固定显示登录入口，不能凭这个错误页推断操作者已退出。
        // 保留 blocked 才能进入等待人工的队列；目标或操作者 UID 冲突仍优先停机。
        const errorPageNav = cls.verdict === 'blocked' && cls.reason === 'account_abnormal'
          && ['session_expired', 'operator_session_lost'].includes(err.reason);
        if (!errorPageNav) {
          sessionError = err;
          // 留存原始响应，但不能把串号页面标成 ok 让解析器摄取。
          cls = { ...cls, verdict: 'unknown', reason: null, reasons: [...cls.reasons, err.message] };
        }
      }
    }
    // 图片的体积分布与页面完全不是一回事，混进同一个滚动统计会把两边都毁掉。
    // 而图片本来也用不上这条判据（`classifyAsset` 不看 sizeStats）。
    if (cls.verdict === 'ok' && route.surface !== 'asset') sizes.add(res.bodyText.length);

    // ── 3. 写档案（无论判定是什么）
    //
    // 封锁页与登录页必须进档案：存下来才能在不重新抓取的前提下重训分类器，
    // 而真实旧档案里恰恰是「存了但没标注」造成了静默的数据损坏。
    // ── 2b. 条目与时间：抽一次，两处用
    //
    // 翻页逻辑本来就要它们。顺手记进 index 是因为**算完扔掉就补不回来了**：
    // 事后想知道「第 7 页是哪段时间」，得把记录取出来解压再跑一遍选择器——而豆瓣
    // 改版之后那些选择器可能已经对不上了（这次就撞过一回）。
    //
    // 抽一次而不是抽两次：这是对一份 100 KB 的 HTML 跑正则。
    // **成对抽，不是分别抽两遍再按下标凑。** 两个独立的整页扫描没有任何机制保证
    // 等长，而 `observePage` 是按下标配对的——真实档案里两个方向都发生过：
    // 短评里贴的电影链接让 book.wish 多出一个 id；作品被删的孤儿游戏抽不到 id。
    // 见 classifier 的 `extractItemPairs`。
    const pairs = profile
      ? extractItemPairs(res.bodyText, profile)
      : { ids: [], times: [], containers: 0, idless: 0 };
    const items = { ids: pairs.ids, times: pairs.times };

    // **抽得到条目、却一条时间都抽不到 —— 这是「抽取器坏了」的第二种样子。**
    //
    // 第一种（一个 ID 都抽不到）已经有自检了。这一种更隐蔽：翻页照常、连续性照常
    // ✔ 已验证、界面上什么都不异常——只有「已回溯到」是空的。而后果是
    // `high_water_time` 永远 null、`advanced` 永远 false，**这条线永远不能增量**。
    //
    // 书就是这么坏了很久的：列表页的日期后面跟着「读过」两个字，而模式要求日期
    // 紧接着 `<`，于是三条书的路线一条时间都抽不到。没有任何地方报过。
    // `times` 现在与 `ids` 等长、允许有 null，所以判据是「**一个非空的都没有**」，
    // 不是「数组为空」。少数条目没有日期是正常的（实测 2098 个电影标记里有 8 个）。
    if (profile?.timeAnchor && items.ids.length > 0 && items.times.every((t) => !t)) {
      this.stateFor(item.routeKey).noteTimeExtractionFailed(item.url);
    }

    // ── **容器在、却什么都抽不出来 —— 报出来**
    //
    // 上面两条自检都要求「先抽到点东西」：一种要 ids 非空，另一种由 markFinished
    // 兜底。中间漏着最值钱的那个信号——**条目容器明明匹配上了，抽取器却空手而归**。
    //
    // 这是豆瓣改版的第一个征兆，而它现在是**安静的**：ids 抽不到 → 停滞检测判定
    // 「没进展」→ 第 3 页就停 → 因为没有缺口，`contiguous` 还报 true。实测过一次真实
    // 的舞台剧抓取：3 条全抓到了，coverage 却写着「声称 3 / 抓到 0 / 连续性 ✔ 已验证」。
    //
    // 判据是**两个独立信号对不上**：`itemAnchor`（容器 class）说这页有 N 条，
    // `idAnchor`（URL 形状）说一条都没有。拿真实档案量过，这两者在正常页面上从不
    // 分家；而它们坏掉的方式不同——class 是表现层，改版说改就改，URL 形状是豆瓣
    // 十五年不敢动的东西。所以「class 命中、URL 没命中」几乎只有一个解释：**改版了**。
    //
    // 只报不拦：这一页已经如实存进档案，改好抽取器重跑就是了（这正是把捕获与解释
    // 分开的意义）。拦下来反而会把一次可恢复的偏差变成一次抓取失败。
    // `idless` = 这一片有时间、却抽不到 id。它比「整页一个 id 都没有」更早报警：
    // 只要有**一条**条目的 id 形状变了就会响，不必等到整页都认不出来。
    if (pairs.idless > 0) {
      this._emit({
        type: 'extractor_stale',
        routeKey: item.routeKey,
        url: item.url,
        containerCount: pairs.containers,
        missing: 'ids',
        detail: `${pairs.idless} 个条目有时间却抽不到 id`,
      });
    }

    const containerSaw = cls.itemCount ?? 0;
    if (profile?.idAnchor && containerSaw > 0 && items.ids.length === 0) {
      this._emit({
        type: 'extractor_stale',
        routeKey: item.routeKey,
        url: item.url,
        containerCount: containerSaw,
        missing: 'ids',
      });
    } else if (profile?.timeAnchor && containerSaw > 0
               && items.ids.length > 0 && items.times.every((t) => !t)) {
      // 时间抽不到不会截断抓取，但会让这条线**永远不能增量**（水位线恒为 null）。
      // 书那三条路线就这么坏了很久，没有任何地方报过。
      this._emit({
        type: 'extractor_stale',
        routeKey: item.routeKey,
        url: item.url,
        containerCount: containerSaw,
        missing: 'times',
      });
    }

    // 写失败必须让**整场**抓取停下，不是只标这条路线失败然后继续。
    //
    // 写入器的契约是「每页都落盘」，这条契约一破，索引里的偏移量、连续性
    // 证明、captured 计数全都建立在假前提上。而后续的写大概率同样失败，每
    // 一次都可能在段尾留下撕裂的半条记录——停下来只需一次崩溃恢复就能修好，
    // 接着写下去是一路撕裂到用户放弃。
    let written;
    try {
      written = await this._writer.writeCapture({
        url: res.requestedUrl,
        finalUrl: res.finalUrl !== res.requestedUrl ? res.finalUrl : undefined,
        intent: route.intent ?? item.intent,
        routeKey: item.routeKey,
        surface: route.surface ?? 'html',
        // **判不出来就写 unknown，不再退成 blocked。**
        //
        // 1.2 之前词表里没有这个取值，只能退而写 blocked——于是「豆瓣拒绝了」与
        // 「页面拿到了但我们不认识」被合并，而两者的处置正好相反：前者该等一等，
        // 后者重抓一百次也一样，该做的是改抽取器。实测代价：用户照界面上的
        // 「被限制」去重试，白费。
        verdict: cls.verdict ?? 'unknown',
        // 光有 unknown 只是把问题换了个说法。原因才决定该怎么办（规范 §6.3.1）。
        verdictReason: cls.verdict === null ? (cls.reason ?? 'unexpected_status') : undefined,
        captureFidelity: this._transport.fidelity,
        httpStatus: res.status,
        headers: res.headers,
        contentType,
        body: res.body,
        kind: route.kind ?? 'data',
        // **`enqueuedBy` 为 null 与「没传」是两件事。**
        //
        // 没传（undefined）→ 用同路线上一次捕获兜底，那对翻页是对的：第 2 页确实是
        // 第 1 页派生出来的。
        // 显式传 null → 这条 URL 不是从任何一次捕获里派生的（比如「重抓作品详情页」
        // 直接从旧索引排进来的那些），此时兜底会**伪造**一条边。
        //
        // 实测：一份档案里 2925 条作品详情页有 2921 条的 parent 指向另一条作品详情页，
        // 串成一条毫无意义的链。而 parent 的用途是让抓取图可以离线重建并被第三方验证
        // （规范 §6.2）——伪造的边比没有边更糟。
        parentCaptureId: item.enqueuedBy === null
          ? null
          : (item.enqueuedBy ?? this._lastCapture.get(item.routeKey) ?? null),
        cursor: item.cursor ?? null,
        // null 与 0 是两件事：null 是「这条路线没有条目概念」（个人主页），
        // 0 是「数过了，是空的」——而空页正是翻页终点的正常形态。
        itemCount: profile || snapshotRoute(item.routeKey) ? cls.itemCount : null,
        itemTimeRange: itemTimeRange(items.times),
        note: [res.powSolved ? '通过客户端算力证明（PoW）获取。' : (anonymousCatalog ? '公开目录请求：不携带登录凭据，不复用浏览器缓存。' : null),
          cls.verdict === null ? `判不出来：${cls.reasons.join('；')}` : null,
          cls.verdict === 'denied' ? cls.reasons.join('；') : null,
          sessionError?.message].filter(Boolean).join('；') || undefined,
      });
    } catch (err) {
      const se = classifyWriteError(err);
      this.stateFor(item.routeKey).markStopped(se.reason);
      this._frontier.stop(se.reason);
      this._emit({ type: 'stopped', reason: se.reason, message: se.message, url: item.url });
      return 'stop';
    }
    // 连上了，计数清零。判据是「**连续**几次」——偶尔一次超时是正常的，
    // 网络断了才会一次接一次。
    this._consecutiveNetworkErrors = 0;

    this._lastCapture.set(item.routeKey, written.captureId);
    // 界面在两批之间没有 in_flight 条目可看，那时候要有个「刚抓完 X」顶上——
    // 否则那一行会时有时无地闪。
    this.lastUrl = res.finalUrl ?? res.requestedUrl;

    this._emit({
      type: 'capture',
      captureId: written.captureId,
      routeKey: item.routeKey,
      // **URL 要带上。** 界面上原来只显示「档案 xxx · 间隔 1 秒」，几小时里几乎一动不动，
      // 看不出它在动还是卡住了；日志里也只有 routeKey，事后没法回答「到底停在哪一页」。
      // 跟着重定向走完之后的那个才是真正抓到的东西。
      url: res.finalUrl ?? res.requestedUrl,
      verdict: cls.verdict,
      httpStatus: res.status,
      itemCount: cls.itemCount,
      reasons: cls.reasons,
    });

    // ── 4. 会话复核（分类器看不出账号切换）
    //
    // **图片跳过这一步。** 复核的做法是在响应里找导航栏上的登录状态与用户 ID，
    // 而图片没有导航栏——把一份 JPEG 的字节按 UTF-8 解出来去跑那几条正则，最好的
    // 情况是白跑（判成 `unknown` 直接返回），最坏的情况是**图片自己的字节里恰好
    // 出现了那几个模式**（EXIF、内嵌缩略图、任意元数据都可能带文本），于是一张
    // 图片把整场抓取判成账号被换掉然后停机。
    //
    // 一般化地说：**档案的内容不该被当成会话状态来读。** 页面是我们请求的东西，
    // 二进制载荷是别人给的字节。
    //
    // 真正的防线在别处：图片是从**刚刚复核过**的那张详情页上抽出来的，中间隔不了
    // 几秒；而图片响应本身若变成了 HTML 登录页，`classifyAsset` 已经判掉了。
    try {
      if (sessionError) throw sessionError;
    } catch (err) {
      if (err instanceof SessionError) {
        // 被打断的路线不许推进水位线：已抓到的数据留在 WARC 里，但下次仍从
        // 旧下界重走。重复是免费的，空洞是永久且不可检测的。
        this.stateFor(item.routeKey).markStopped(err.reason);
        this._frontier.stop(err.reason);
        this._emit({ type: 'stopped', reason: err.reason, message: err.message, url: item.url });
        return 'stop';
      }
      throw err;
    }

    // ── 5. 推进 frontier
    const t = this._frontier.settle(item, cls.verdict, cls.reasons);

    if (t.state === 'awaiting_human') {
      // 软封锁/人机验证：降速，停机等人处理，且**不自动重试**。
      // 在软封锁或人机验证出现时绝不能继续请求其他路线，否则会导致限流升级甚至封号。
      this.stateFor(item.routeKey).recordGap(t.reason ?? 'blocked', item.url, item.url);
      this._frontier.stop(t.reason ?? 'blocked');
      const slowed = this._pacer.slowDown();
      this._emit({
        type: 'awaiting_human',
        reason: t.reason,
        intervalMs: slowed.intervalMs,
        cooldownMs: slowed.cooldownMs,
      });
      this._emit({ type: 'stopped', reason: t.reason ?? 'blocked', url: item.url });
      return 'stop';
    }
    if (t.stopRun) {
      this.stateFor(item.routeKey).markStopped(t.reason ?? 'terminal');
      this._emit({ type: 'stopped', reason: t.reason, url: item.url });
      return 'stop';
    }
    if (t.state === 'failed') {
      // 失败页阻塞该路线，且构成一处缺口——有缺口就不许推进水位线。
      this.stateFor(item.routeKey).recordGap(t.reason ?? 'failed', item.url, item.url);
      return 'failed';
    }

    // ── 6. 只有 ok 才继续翻页 / 派生新条目
    if (cls.verdict === 'ok') {
      // **这一页先前记下的缺口，被这次捕获本身推翻了。**
      //
      // 「重试 3 次仍失败」是一句关于这个 URL 的断言，而现在同一个 URL 就在档案里。
      // 不抹掉的话，用户点「重试」、重试**成功了**，manifest 里那处缺口照样留着，
      // 这条路线的 `contiguous` 于是永久为 false——档案是全的，声明是错的，而且
      // 档案一旦封好就再也改不了。实测撞到过（2026-09-03，一张广播配图）。
      //
      // 只认完全相同的 URL：抹掉缺口是在**放宽**完整性声明，判据必须严。
      const healed = this.stateFor(item.routeKey).resolveGap(item.url)
        + this.resolveBroadcastSnapshotGaps(item.routeKey, item.url);
      if (healed) {
        this._emit({ type: 'gap_resolved', url: item.url, routeKey: item.routeKey, count: healed });
      }

      // 叶子路线（没有分页的，比如作品详情页）不走 `observePage`，得在这里记一笔，
      // 否则它抓了几千页仍然显示「已抓 0」——而且只在出错时才出现在进度表上。
      if (!route.pagination) this.stateFor(item.routeKey).recordLeafCapture();
      if (cls.privacyTruncated) {
        const state = this.stateFor(item.routeKey);
        state.markStopped('user_privacy_settings');
        this._emit({ type: 'privacy_truncated', routeKey: item.routeKey, url: item.url });
      } else this._enqueueNextPage(item, route, profile, res, written.captureId, items);
      this._enqueueSubjects(item, res, written.captureId);
      this._enqueueLongformItems(item, res, written.captureId);
      this._enqueueEmbeddedImages(item, res, written.captureId);
      this._enqueueCover(item, res, written.captureId);
      this._enqueueStatusPhotos(item, res, written.captureId);
      if (item.routeKey === 'broadcast.timeline' && this._routes.has(COMMENTS)) {
        this.enqueueBroadcastSnapshots(snapshotTasks(res.bodyText, this._session.account, written.captureId, item.url));
      }
      if (item.routeKey === 'broadcast.timeline' && this._routes.has(DETAIL) && this._session.operatorMode !== 'anonymous') {
        this.enqueueTruncatedTopics(truncatedTopicTasks(res.bodyText, this._session.account, written.captureId, item.url));
      }
      this._enqueueAlbumPhotos(item, res, written.captureId);
      this._enqueueGroupIcons(item, res, written.captureId);
      this.enqueueAccountAvatar(item, res, written.captureId);

      // **单页路线抓到那一页就是走完了，当场标掉。**
      //
      // 判据是「有 entryUrl 且没有 pagination」：
      //
      // | 路线 | entryUrl | pagination | 是什么 |
      // |---|---|---|---|
      // | 个人主页 / 5 个分类入口 | 有 | 无 | **单页**——一页就是全部 |
      // | 广播 / 15 条标记列表 | 有 | 有 | 翻页，靠停滞检测或到达下界收尾 |
      // | 作品详情页 | 无 | 无 | **派生集合**——条目由列表页陆续入队 |
      //
      // 作品详情页必须排除：它的队列会**中途空掉**（列表页还没抓完，暂时没有新条目
      // 派生出来），那时标成走完了就是假的。
      //
      // 早先只在收尾时（`_settleUnfinished`）补这一刀，于是整场抓取期间那 6 条
      // 一直显示「进行中」——而它们在第一秒就抓完了。用户看到的是 6 行永远不动的
      // 「进行中」，合理地以为它们卡住了。
      if (route.entryUrl && !route.pagination) {
        const st = this.stateFor(item.routeKey);
        if (st.gaps.length === 0) st.markFinished();
      }
    }

    // ── 7. 这条路线跑到终点了？放开受它门控的条目。
    this._maybeOpenGate(item.routeKey);

    return 'ok';
  }

  /**
   * 重试之前的固定退避。
   *
   * ## 为什么要切成小段
   *
   * 「暂停」是纯内存操作（`frontier.stop()`），它不会打断一个正在跑的 `await`。
   * 一口气睡满 10 秒的话，用户按下暂停之后最坏要等 10 秒才见效——而按暂停往往
   * 正是因为他看到了不对的东西。切成小段、每段之间看一眼是否已被叫停，把这个
   * 延迟压到一段之内。
   *
   * 被叫停就**直接返回**，不补足剩下的时间：那笔等待是欠豆瓣的，而我们已经不打算
   * 再发请求了。
   */
  async _backoff() {
    const total = this._retryBackoffMs;
    if (!(total > 0)) return;
    const step = 500;
    for (let waited = 0; waited < total; waited += step) {
      if (this._frontier.stopped) return;
      await this._sleep(Math.min(step, total - waited));
    }
  }

  /**
   * 取页失败的分流。
   *
   * 网络错误与超时可以重试；用户中止、以及**分不清的错误**一律不重试——
   * 把风控当网络错误去重试，代价是账号。
   */
  async _handleTransportError(item, err) {
    const te = err instanceof TransportError ? err : null;

    // **连着几次都是网络层错误 = 网络没了，别再一条条熬超时。**
    //
    // 没有网络时每个请求都要熬满 30 秒才算失败，一批 25 条就是十几分钟；而预算
    // （22 秒）只在批与批之间检查，拦不住进行中的那一批。实测撞到过：电脑闲置、
    // 网络断开，一段推进跑了 **780 秒**（≈ 25 × 31 秒），期间心跳每 30 秒来一次、
    // 每次都只能说「上一段还在跑」。用户看到二十来行「未恢复」，像是彻底卡死。
    //
    // 网络断了是**全局状况**，不是这一条 URL 的问题——第 3 条还是同样的错，
    // 就没有任何理由再试第 4 条。停下来，记一个明确的原因，剩下的十几分钟省掉。
    // `network_down` 会自动恢复且不弹通知：用户什么都不用做，等着就好。
    if (te?.retryable) {
      this._consecutiveNetworkErrors += 1;
      if (this._consecutiveNetworkErrors >= MAX_CONSECUTIVE_NETWORK_ERRORS) {
        this.stateFor(item.routeKey).markStopped('network_down');
        this._frontier.stop('network_down');
        this._emit({
          type: 'stopped',
          reason: 'network_down',
          url: item.url,
          message:
            `连续 ${this._consecutiveNetworkErrors} 次请求都没能连上豆瓣，判定为网络中断。` +
            '已停下——不这么做的话，剩下的条目会一条条熬满超时加退避，白耗几个小时。',
        });
        return 'stop';
      }
    }

    if (te?.retryable) {
      const { willRetry } = this._frontier.settleNetworkError(item, te.message);
      this._emit({
        type: 'retry',
        url: item.url,
        kind: te.kind,
        willRetry,
        // **次数和等待要说出来。** 重试预算从 3 次涨到 11 次之后，一个坏 URL 能占住
        // 六分多钟；不报这两个数的话，界面上就是同一行 URL 反复出现，看不出是
        // 「在退避等待」还是「卡住了」——而那两件事的处置完全相反。
        attempt: item.attempts,
        maxAttempts: 1 + MAX_NETWORK_RETRIES,
        ...(willRetry ? { waitMs: this._retryBackoffMs } : {}),
      });
      if (!willRetry) {
        // **重试用尽也要留下痕迹。** 早先这条分支只是返回 'failed' 就完了：不记缺口，
        // 而叶子路线又从没走过 observePage，于是 `crawl_state` 与 `coverage` 双双为空
        // ——那一页的缺失在 manifest 里**完全不可检测**。
        //
        // 而 gaps 在规范里本来就是「必须显式记录，不得静默」。
        this.stateFor(item.routeKey).recordGap(
          'fetch_failed',
          `${item.url}：重试 ${item.attempts} 次仍失败（${te.message}）`,
          item.url,
        );
        return 'failed';
      }
      await this._backoff();
      return 'retry';
    }

    if (te?.kind === 'aborted') {
      this._frontier.stop('user_paused');
      this._emit({ type: 'stopped', reason: 'user_paused', url: item.url });
      return 'stop';
    }

    // 站点权限被撤：**停止条件**，不是可重试错误。和会话失效同一档——
    // 重试一个永远不会自己好的问题，只会把几小时耗成一个查不出原因的失败。
    if (err instanceof PermissionError) {
      this.stateFor(item.routeKey).markStopped(err.reason);
      this._frontier.stop(err.reason);
      this._emit({ type: 'stopped', reason: err.reason, message: err.message, url: item.url });
      return 'stop';
    }

    // 分不清的错误：判失败并阻塞该路线，等人来看。
    // 异常本身的话要带上——否则失败列表里只剩一个 `unclassified`。
    this._frontier.settle(item, null, [String(err?.message ?? err)]);
    this.stateFor(item.routeKey).recordGap(
      'fetch_failed',
      `${item.url}：${String(err?.message ?? err)}`,
      item.url,
    );
    this._emit({ type: 'error', url: item.url, message: String(err?.message ?? err) });
    return 'failed';
  }

  /**
   * 从标记列表页派生作品详情页。
   *
   * ## 这条路线原本压根跑不起来
   *
   * `interest.item` 没有 `entryUrl`（所以永不入种子），也没有任何代码把作品 URL 放进
   * 队列——它有定义、有判定描述、有门控，但**从来没跑过一次**。这个函数是缺的那一环。
   *
   * ## 门控：等广播跑完
   *
   * 作品详情页占档案九成体积，但它是**最可替代的**——随时能重抓。而广播是可静默删除、
   * 删了就再也拿不回来的。所以不能拿最不可替代的东西去换最可替代的东西
   * （DESIGN F-03d/F-03k）。
   *
   * 实现上不是「门没开就丢掉」，而是**照样入队、由 frontier 挡住**。丢掉的话，一旦
   * 列表页在广播之前抓完（优先级排序保证了不会，但不该依赖那个），这些 URL 就再也不会
   * 被发现了。
   *
   * @param {object} item      刚抓完的那个列表页条目
   * @param {object} res
   * @param {string} captureId
   */
  _enqueueSubjects(item, res, captureId) {
    const def = this._routes.get(item.routeKey);
    // 只从标记列表页派生。作品详情页自己不派生（它没有列表），个人主页也不派生。
    if (!def || !item.routeKey.startsWith('interest.') || item.routeKey === 'interest.item') return;

    const target = this._routes.get('interest.item');
    if (!target) return; // includeCatalog:false

    let enqueued = 0;
    for (const url of extractSubjectLinks(res.bodyText)) {
      const ok = this._frontier.enqueue({
        url,
        urlKey: urlKey(url),
        routeKey: 'interest.item',
        intent: target.intent,
        enqueuedBy: captureId,
        // 叶子：条目之间没有先后关系，一个失败不该连带其余的。
        ordered: false,
        priority: target.priority,
        // 门控由 frontier 执行；`bypassGates` 是调试用的显式后门（见 CrawlLoop 构造）。
        gatedBy: this._bypassGates ? null : (target.requires?.[0] ?? null),
      });
      if (ok) enqueued += 1;
    }

    if (enqueued > 0) {
      this._emit({
        type: 'subjects_enqueued',
        routeKey: item.routeKey,
        count: enqueued,
        gated: !this._bypassGates && Boolean(target.requires?.length),
      });
    }
  }

  /**
   * 从作品详情页派生封面图。
   *
   * ## 为什么图片必须进档案
   *
   * 不抓的话，档案里每一页的封面都是一个指向 `doubanio.com` 的 URL——**这份备份要
   * 联网才能看**，而且是要豆瓣还在才能看。那正是这个项目存在的理由所要否定的东西
   * （DESIGN F-04e）。
   *
   * ## 只从作品详情页派生，不从列表页
   *
   * 列表页上的缩略图指向的是同一批作品，走详情页这一条路就够了；两边都抓等于把
   * 同一张封面存两个尺寸。**而广播页上那些 `view/status/small` 也是作品缩略图**，
   * 同理不在这里处理。
   *
   * 用户**自己上传**的图是另一回事：不可替代，该进 `assets-*`。现状：
   *
   * | 来源 | 状态 |
   * |---|---|
   * | 广播附图 | 已抓 —— `_enqueueStatusPhotos`，实测三种形态 |
   * | 相册 | 不需要 —— 实测个人主页写着「创建0」，这个账号没有相册 |
   * | **日记/评论正文内嵌** | **未支持**，见 routes.js 的 `UNRESOLVED_ROUTES` |
   *
   * 最后那条缺的是样本：手上两份真实正文页正文里一个 `<img>` 都没有，内嵌图的结构
   * 完全未知。而广播附图实测有三种形态同时存在——没有样本一种都猜不到。
   *
   * @param {object} item      刚抓完的那个条目
   * @param {object} res
   * @param {string} captureId
   */
  /**
   * 从日记 / 评论列表页派生正文页。
   *
   * 与 `_enqueueSubjects` 同构，两点不同：
   *
   * - **URL 取页面上的 href，不拿 id 拼**（见 `extractDetailLinks` 的说明）。
   * - **不设 `gatedBy`**：它的门就是它的来源——正文页只可能从一张已经抓到的列表页上
   *   抽出来。作品详情页需要门是因为它要等广播先跑完（拿不可替代的换可替代的），
   *   而长文本身就在广播那一档，没有什么可让的。
   *
   * @param {object} item      刚抓完的那张列表页
   * @param {object} res
   * @param {string} captureId
   */
  _enqueueLongformItems(item, res, captureId) {
    // 豆列、相册与小组话题走同一条路：索引/列表页 → 详情/正文页，URL 从页面上原样取。
    const targetKey = {
      'note.list': 'note.item',
      'review.list': 'review.item',
      'doulist.list': 'doulist.item',
      'photo.album_list': 'photo.album',
      'group.publish': 'group.item',
    }[item.routeKey];
    if (!targetKey) return;
    const target = this._routes.get(targetKey);
    if (!target) return;

    let enqueued = 0;
    for (const url of extractDetailLinks(res.bodyText, profileForRoute(item.routeKey))) {
      const key = urlKey(url);
      if (targetKey === 'note.item') this._knownNoteUrls.add(key);
      const ok = this._frontier.enqueue({
        url,
        urlKey: key,
        routeKey: targetKey,
        intent: target.intent,
        enqueuedBy: captureId,
        ordered: false,
        priority: target.priority,
        gatedBy: null,
      });
      if (ok) enqueued += 1;
    }
    if (enqueued > 0) {
      // 事件类型跟着目标走：把豆列/相册/小组话题报成 `longform_enqueued`，日志里那句人话就会说错
      // 是什么东西——而日志是用户回答「它到底在抓什么」的唯一地方。
      const type = targetKey === 'doulist.item'
        ? 'doulist_enqueued'
        : targetKey === 'photo.album'
        ? 'album_enqueued'
        : targetKey === 'group.item'
        ? 'topic_enqueued'
        : 'longform_enqueued';
      this._emit({ type, routeKey: targetKey, count: enqueued, from: item.url });
    }
  }

  /**
   * 从长文正文页派生内嵌的图片。
   *
   * 与广播附图同一档：用户自己上传的，删了就没有第二份。区别是**不需要按 uid 过滤**
   * ——正文页整页都是作者本人的内容，没有转发进来的东西（那一点是量过的：日记与评论
   * 正文页上唯一的 `people/` 链接就是作者，`#comments` 是空的）。
   *
   * @param {object} item @param {object} res @param {string} captureId
   */
  _enqueueEmbeddedImages(item, res, captureId) {
    const isPersonalTopicDetail = item.routeKey === DETAIL && editableSnapshotDetail(item.url);
    if (item.routeKey !== 'note.item' && item.routeKey !== 'review.item'
      && item.routeKey !== 'group.item' && !isPersonalTopicDetail) return;
    const target = this._routes.get('asset.longform_embed');
    if (!target) return;

    const { urls, captions } = extractEmbeddedImages(res.bodyText);
    let enqueued = 0;
    for (const url of urls) {
      const ok = this._frontier.enqueue({
        url,
        urlKey: urlKey(url),
        routeKey: 'asset.longform_embed',
        intent: target.intent,
        enqueuedBy: captureId,
        ordered: false,
        priority: assetPriority(target.priority, url),
        gatedBy: null,
        referer: item.url,
        // 图注是用户写的字，跟着图一起记进 index——它在别处没有第二份。
        ...(captions[url] ? { note: `图注：${captions[url]}` } : {}),
      });
      if (ok) enqueued += 1;
    }
    if (enqueued > 0) this._emit({ type: 'embed_enqueued', count: enqueued, from: item.url });
  }

  _enqueueCover(item, res, captureId) {
    const target = this._routes.get('asset.subject_cover');
    if (!target) return;
    if (!this._routes.has('interest.item') && item.routeKey.startsWith('interest.')) {
      // 轻量化模式沿用列表中实际出现的缩略图 URL，不猜测大图地址。
      const urls = new Set([...res.bodyText.matchAll(/<img\b[^>]*\ssrc=(["'])(https:\/\/[^"']+)\1/gi)]
        .map((m) => m[2]).filter((url) => /^https:\/\/[^/]+\.doubanio\.com\/(?:p?view\/(?:subject|photo|drama_subject_poster)|[blsp]pic)\//.test(url)));
      for (const url of urls) this._frontier.enqueue({ url, urlKey: urlKey(url), routeKey: target.key,
        intent: target.intent, enqueuedBy: captureId, ordered: false, priority: assetPriority(target.priority, url), referer: item.url });
      return;
    }
    if (item.routeKey !== 'interest.item') return;

    const { url, reason } = extractCoverImage(res.bodyText);
    if (!url) {
      // **抽不到要留痕**，但要分清是哪一种抽不到：`placeholder` 是这个作品本来就
      // 没有海报（豆瓣显示占位图，实测 2916 个里有 7 个），什么都没坏；`not_found`
      // 是连容器都没有，多半意味着豆瓣改版了。
      //
      // 混成一句话的话，那几条正常情况会变成天天出现的噪音，而真正的改版信号会淹
      // 死在里面——几年后打开档案发现一片灰框时才知道。
      if (reason === 'not_found') {
        this._emit({ type: 'cover_not_found', routeKey: item.routeKey, url: item.url });
      }
      return;
    }

    const ok = this._frontier.enqueue({
      url,
      urlKey: urlKey(url),
      routeKey: 'asset.subject_cover',
      intent: target.intent,
      enqueuedBy: captureId,
      // 叶子：一张图取不到不该连累其他图。
      ordered: false,
      priority: assetPriority(target.priority, url),
      // **不设 gatedBy。** 它的门是它的来源：封面只可能从一张已经抓到的详情页上
      // 抽出来，而详情页自己是被门控的。再挂一道门只会让它永远等一个已经开了的闸。
      gatedBy: null,
      // Referer 要设成作品页——豆瓣的图片服务对着空 Referer 有时会给别的东西，
      // 而一个真实浏览器本来就会发这个头（见 transport.js）。
      referer: item.url,
    });
    if (ok) this._emit({ type: 'cover_enqueued', url, from: item.url });
  }

  /**
   * 从广播页派生**本人上传的**附图。
   *
   * ## 为什么这条比封面重要得多
   *
   * 封面是目录数据，豆瓣还在就能重抓。这些是本人拍的、传的，而广播「发布后不可
   * 编辑、可静默删除」——图跟着广播一起没，且删除不留痕迹。所以它归 `assets-*`，
   * 和 `catalog-*` 那种「可以整批 rm」的东西分开放（规范 §6.6.2：判据是谁上传的）。
   *
   * ## 主人是谁必须来自 session，不能来自路线配置
   *
   * 转发别人的广播，会把对方的附图一并渲染在自己的时间线上（实测 175 张广播页上
   * 149 个附图条目，**30 个属于别人**）。把它们存进 `assets-*` 会让「这一层里都是
   * 本人不可替代的东西」这条判断失效，也违背项目对第三方内容的立场。
   *
   * 判据取自 `session.account.userId`——preflight 已经确认过它是谁，且
   * `missing_user_id` 会让整场抓取停下。拿不到就**一张都不抽**：宁可这一轮没有图，
   * 也不能在不知道主人是谁的情况下往那一层里写东西。
   *
   * @param {object} item      刚抓完的那张广播页
   * @param {object} res
   * @param {string} captureId
   */
  _enqueueStatusPhotos(item, res, captureId) {
    if (item.routeKey !== 'broadcast.timeline') return;
    const target = this._routes.get('asset.status_photo');
    if (!target) return;

    const ownerUserId = this._session?.account?.userId;
    if (!ownerUserId) {
      this._emit({ type: 'photos_skipped_no_owner', routeKey: item.routeKey, url: item.url });
      return;
    }

    const { urls, unresolved } = extractStatusPhotos(res.bodyText, { ownerUserId });

    // 认出了附图条目却取不到原件 URL——这只可能是豆瓣改了结构。静默跳过等于宣布
    // 「这一页没有图」，而那是不可检测的丢失：几年后打开档案才发现少了。
    if (unresolved > 0) {
      this._emit({
        type: 'photos_unresolved',
        routeKey: item.routeKey,
        url: item.url,
        count: unresolved,
      });
    }

    let enqueued = 0;
    for (const url of urls) {
      const ok = this._frontier.enqueue({
        url,
        urlKey: urlKey(url),
        routeKey: 'asset.status_photo',
        intent: target.intent,
        enqueuedBy: captureId,
        ordered: false,
        priority: assetPriority(target.priority, url),
        // 与封面同理：它的门就是它的来源——这张图只可能从一页已经抓到的广播里抽出来。
        gatedBy: null,
        referer: item.url,
      });
      if (ok) enqueued += 1;
    }
    if (enqueued > 0) {
      this._emit({ type: 'photos_enqueued', count: enqueued, from: item.url });
    }
  }

  /**
   * 从相册详情页（photo.album）派生用户上传的照片大图。
   *
   * @param {object} item
   * @param {object} res
   * @param {string} captureId
   */
  _enqueueAlbumPhotos(item, res, captureId) {
    if (item.routeKey !== 'photo.album') return;
    const target = this._routes.get('asset.photo_image');
    if (!target) return;

    const { urls } = extractAlbumPhotos(res.bodyText);
    let enqueued = 0;
    for (const url of urls) {
      const ok = this._frontier.enqueue({
        url,
        urlKey: urlKey(url),
        routeKey: 'asset.photo_image',
        intent: target.intent,
        enqueuedBy: captureId,
        ordered: false,
        priority: assetPriority(target.priority, url),
        gatedBy: null,
        referer: item.url,
      });
      if (ok) enqueued += 1;
    }
    if (enqueued > 0) {
      this._emit({ type: 'photos_enqueued', count: enqueued, from: item.url });
    }
  }

  /** Also called on cold resume using the archived profile, without refetching it. */
  enqueueAccountAvatar(item, res, captureId) {
    const target = this._routes.get('asset.account_avatar');
    if (item.routeKey !== 'profile.overview' || !target) return;
    const profile = extractProfile(res.bodyText, res.finalUrl ?? item.url, this._session.account.userId);
    const url = profile?.fields.avatar_url;
    if (!url) return;
    this._frontier.enqueue({
      url, urlKey: avatarQueueKey(url, captureId), routeKey: target.key, intent: target.intent,
      enqueuedBy: captureId, ordered: false, priority: target.priority, gatedBy: null, referer: item.url,
    });
  }

  /**
   * 从小组加入列表页（group.joins）派生小组图标。
   *
   * @param {object} item
   * @param {object} res
   * @param {string} captureId
   */
  _enqueueGroupIcons(item, res, captureId) {
    if (item.routeKey !== 'group.joins') return;
    const target = this._routes.get('asset.group_icon');
    if (!target) return;

    const { urls } = extractGroupIcons(res.bodyText);
    let enqueued = 0;
    for (const url of urls) {
      const ok = this._frontier.enqueue({
        url,
        urlKey: urlKey(url),
        routeKey: 'asset.group_icon',
        intent: target.intent,
        enqueuedBy: captureId,
        ordered: false,
        priority: assetPriority(target.priority, url),
        gatedBy: null,
        referer: item.url,
      });
      if (ok) enqueued += 1;
    }
    if (enqueued > 0) {
      this._emit({ type: 'group_icons_enqueued', count: enqueued, from: item.url });
    }
  }

  /**
   * 抽取并入队下一页。
   *
   * 终止靠**停滞检测**——不是「本页没有新条目」，更不是「本页条目数少于
   * 槽位」。实测中列表中段会出现被审查抑制的空洞（第 7、14、17 页只渲染
   * 14、14、13 条，槽位 15），把短页当末页会把列表拦腰截断。
   */
  _enqueueNextPage(item, route, profile, res, captureId, items) {
    // `nextPageUrl` 是给**派生出来又自己分页**的路线用的（豆列详情页：URL 来自索引
    // 页，而每一份豆列自己还有 25 条一页的翻页）。它不能用 `entryUrl`——有 `entryUrl`
    // 就会被当成种子路线，而它没有路线级的入口地址。
    if (!(route.entryUrl || route.nextPageUrl) || !route.pagination) return;

    const state = this.stateFor(item.routeKey);
    const claimed = profile ? extractClaimedCount(res.bodyText, profile) : null;

    const { ids, times } = items;
    const progress = state.observePage({
      ids,
      times,
      claimed,
      captureId,
      observedAt: nowRfc3339(),
    });

    this._emit({
      type: 'page',
      routeKey: item.routeKey,
      newIds: progress.newIds,
      duplicates: progress.duplicates,
      total: state.stall.uniqueCount,
      highWater: state.highWater?.iso ?? null,
    });

    // 到达下界：增量抓取的正常终点。这是「干净走完」的一种，可以推进水位线。
    if (progress.reachedFloor) {
      state.markFinished();
      this._emit({
        type: 'route_finished',
        routeKey: item.routeKey,
        reason: 'reached_floor',
        highWater: state.highWater?.iso ?? null,
      });
      return;
    }

    // 停滞：另一种干净的终点。终止靠它，不靠「本页没有新条目」，更不靠
    // 「本页条目数少于槽位」——实测列表中段会有被审查抑制的空洞。
    //
    // **但这个计数器是按「路线」数的，而有的路线一条底下装着好几串互不相干的分页。**
    //
    // 豆列详情页就是：一条 `doulist.item` 路线底下有 6 份豆列，每份自己从 start=0
    // 翻到头。而 frontier 是**广度优先**的——实测这一趟的抓取顺序是六份豆列的第 1 页、
    // 再六份的第 2 页……于是「连续两页全空」会跨着不同的豆列凑齐：
    //
    //     162349128 空 · 54002196 24条 · 45473911 20条
    //     42193343 空 · 3913537 空 ← 连续第 2 个空页，判停滞
    //
    // 后果是 **3913537 因为「别的豆列翻到头了」而被停在第 2 页**，不再入队第 3 页。
    // 这一趟侥幸没丢东西（那几份本来就完了），但换成一份第 3 页还有内容的豆列，就是
    // 静默截断——而这条路线连声称数都没有，漏了没有任何信号。
    //
    // 所以：**有 `nextPageUrl` 的路线（每个条目自带一串分页）不看这个路线级计数器。**
    // 它们靠 `last_page`（页面自己说）与下面那条「本页一条都没有」收尾，判的都是
    // **这一串**的终点，不受别的串影响。
    if (progress.stalled && !route.nextPageUrl) {
      state.markFinished();
      this._emit({
        type: 'route_finished',
        routeKey: item.routeKey,
        reason: 'stalled',
        highWater: state.highWater?.iso ?? null,
      });
      return;
    }

    // ── 这一页自己说它是最后一页了吗
    //
    // 豆列详情页带着 `<span class="thispage" data-total-page="N">K</span>`。K 到了 N
    // 就没有下一页——**这是豆瓣自己的声明，不是我们从条目数推出来的**，所以不碰
    // 「不满一页就是末页」那条已经被证伪的判据（游戏列表实测中段就有空洞）。
    //
    // 实测这一趟：6 份豆列 18 次请求，其中 **9 次拿回来是空页**。翻页器能省掉的正是
    // 那些注定落空的请求，而这个项目对每一个发出去的请求都算账。
    //
    // **判据用当前这一页的数字，不用第一页的。** 一份豆列在抓取期间可以变长变短，
    // 每一页都带着它当时的总数；拿第一页的结论去判第五页，是拿过期的假设当事实。
    //
    // 只在**有**翻页器时才据此收尾。没有翻页器不等于「只有一页」——那是从 6 份豆列
    // 推出来的，样本太小；没有就退回原来的走法（走到空页为止），行为与从前一致。
    const pg = extractPagination(res.bodyText, profile);
    if (pg && pg.page >= pg.totalPages) {
      state.markFinished();
      this._emit({
        type: 'route_finished',
        routeKey: item.routeKey,
        reason: 'last_page',
        page: pg.page,
        totalPages: pg.totalPages,
        highWater: state.highWater?.iso ?? null,
      });
      return;
    }

    const cur = item.cursor?.value ?? route.pagination.first;

    // `step: 'items'` —— 步长取**本页实际有多少条**，而不是写死一个数。
    //
    // 写死是要先知道每页装几条。标记列表知道（实测 15 槽），日记与评论**不知道**：
    // 手上那份真实页面只有 2 条，一页就装下了，翻页器根本没出现。
    //
    // 猜一个数的失败方向是最坏的那种：猜大了，`start` 会跨过中间的条目——**静默漏抓**，
    // 而日记列表连声明数量都没有（`<h1>我的日记</h1>`，没有 `(N)`），漏了没有任何
    // 信号能发现。猜小了则每页重叠，只是浪费。
    //
    // 用本页条数就没有猜的余地：下一页的起点正好是「已经读过的条数」，与每页装几条
    // 无关，也不受豆瓣改页长影响。
    const step = route.pagination.step === 'items' ? items.ids.length : route.pagination.step;

    // **每个条目自带一串分页的路线：本页一条都没有 = 这一串到头了。**
    //
    // 判的是「这一串」，不是整条路线——与上面那段说的是同一件事。放在这里而不是靠
    // 路线级的空页计数器，正是为了不让别的豆列的空页影响这一份。
    //
    // 用「本页一条都没有」而不是「不满一页」：后者已经被实测证伪（游戏列表第 7、14、
    // 17 页只渲染 14/14/13 条）。多页豆列另有 `last_page` 兜着，走到这一步的基本都是
    // 单页豆列的第 2 页。
    if (route.nextPageUrl && items.ids.length === 0) {
      state.markFinished();
      this._emit({ type: 'route_finished', routeKey: item.routeKey, reason: 'empty_page' });
      return;
    }

    // 步长为 0 会让下一页的 URL 和这一页一模一样。urlKey 去重会拦住它，但那是靠副作用
    // 兜底；这里直接停——本页一条都没有，本来就是终点。
    if (!(step > 0)) {
      state.markFinished();
      this._emit({ type: 'route_finished', routeKey: item.routeKey, reason: 'empty_page' });
      return;
    }

    const nextValue = Number(cur) + step;
    const nextUrl = route.nextPageUrl
      ? route.nextPageUrl(item, nextValue)
      : route.entryUrl({ offset: nextValue });
    // 派生路线算不出下一页就停在这儿——硬拼一个地址等于凭空发一个注定 404 的请求。
    if (!nextUrl) {
      state.markFinished();
      this._emit({ type: 'route_finished', routeKey: item.routeKey, reason: 'no_next_page' });
      return;
    }

    this._frontier.enqueue({
      url: nextUrl,
      urlKey: urlKey(nextUrl),
      routeKey: item.routeKey,
      intent: route.intent ?? item.intent,
      enqueuedBy: captureId,
      cursor: { kind: route.pagination.kind, value: nextValue },
      // 沿用路线定义的 ordered 设置（如 photo.album 为 false，单个相册失败不阻断其他相册）。
      ordered: route.ordered !== false,
      // **优先级必须继承。**
      //
      // `Frontier.enqueue` 的默认值是 50，而广播是 10、标记列表是 40。种子是
      // 带着优先级入队的，翻页原先没带——于是广播第 2 页（50）输给了每一条
      // 标记列表的种子（40）。
      //
      // 后果不是「顺序稍微乱一点」，而是**整个优先级设计在第一页之后就失效了**：
      // 所有路线一律并列在 50，按入队顺序轮转，十几条线一起慢慢爬。而排序的
      // 全部意义在于「中途被打断时，先跑完的一定是最难补的」——广播是唯一
      // 可静默删除、删了就再也拿不回来的东西，它却成了最先被挤开的那条。
      //
      // 用 `item.priority` 兜底：恢复出来的条目也带着优先级，比再查一次路线表稳。
      priority: route.priority ?? item.priority,
    });
  }
}

/**
 * 这一页覆盖的时间区间。
 *
 * **原样保留**豆瓣给出的字符串，不解析成 ISO、不归一化时区——列表页不带时区，
 * 归一化就等于替它假定一个，而假定错了不可恢复（时区假定统一记在 manifest 里）。
 *
 * 但**排序**必须按解析后的毫秒，不能按字符串比大小：同一份列表里格式是混着来的
 * （「今天上午」与「2026-07-26 12:34:00」都出现过），字典序会给出错误的顺序。
 *
 * @param {string[]} times
 * @returns {{oldest: string | null, newest: string | null} | null}
 */
function itemTimeRange(times) {
  if (!times || times.length === 0) return null;

  /** @type {{ms: number, raw: string} | null} */
  let oldest = null;
  /** @type {{ms: number, raw: string} | null} */
  let newest = null;

  for (const raw of times) {
    let ms;
    try {
      ms = parseDoubanTimestamp(raw).epochMs;
    } catch {
      // 解析不了就不参与算区间。**这件事不会被静默丢掉**——同一页的时间解析失败
      // 由 RouteState 记成一处缺口（那才是它该管的地方），而有缺口就不许推进水位线。
      continue;
    }
    if (oldest === null || ms < oldest.ms) oldest = { ms, raw };
    if (newest === null || ms > newest.ms) newest = { ms, raw };
  }

  return oldest ? { oldest: oldest.raw, newest: newest.raw } : null;
}

