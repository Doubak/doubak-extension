import {
  assertSnapshotScope, assertSnapshotRequest, isBroadcastTaskAuthorized,
  editableSnapshotDetail, snapshotRoute, snapshotQueueKey, dedupeSnapshotFrontier, DETAIL,
} from './broadcast-snapshots.js';
/**
 * 一次抓取的编排：开始、分批推进、收尾。
 *
 * 设计：DESIGN.md F-01e、F-10a~h
 *
 * ## 为什么要分批
 *
 * MV3 的 service worker 约 30 秒空闲就被杀，而一场抓取要跑几小时。所以循环
 * **不能一口气跑到底**——它必须能在任意一批之后干净地停下，并且停下的地方
 * 是可恢复的。
 *
 * 每批之后写一次 checkpoint。这样 worker 被杀最多丢掉「这一批里已经抓完但
 * 还没记进 checkpoint 的游标」——而那个损失是**幂等可修的**：捕获本身早就
 * 落盘了（写入器保证每页落盘），恢复时按 index 重建即可，最坏是重抓几页。
 *
 * 批的大小是个权衡：太大，被杀时白跑的多；太小，checkpoint 写得太频。
 *
 * ## 开工前必须先确认身份
 *
 * 不是形式主义：数字用户 ID 是档案的归属主键，而它**多数页面上取不到**，
 * 必须专门抓一次个人主页。顺带确认会话有效——未登录不仅看不到私密条目，
 * 请求频率上限也更低。
 */

import { BundleReader } from '../bundle/bundle-reader.js';
import { avatarQueueKey } from './avatar.js';
import { BundleWriter } from '../bundle/bundle-writer.js';
import { CrawlLoop, assetPriority } from './loop.js';
import { Frontier } from './frontier.js';
import { SessionGuard, SessionError, extractAccountHints, detectLoginState } from './session.js';
import { contextForResume } from './run-context.js';
import { normalizeTarget, inspectTarget, extractTargetAccount, assertTargetResponse } from './target-account.js';
import { Pacer } from './pacing.js';
import { desktopUserAgent } from './desktop-ua.js';
import { Transport } from './transport.js';
import { RequestGate } from './pacing.js';
import { buildRoutes } from './routes.js';
import { buildCheckpoint } from './run-store.js';
import { bundleDirName, newBundleId, parseCaptureId } from '../core/ids.js';
import { urlKey } from '../core/urlkey.js';
import { extensionVersion } from '../core/version.js';
import { CRASH_SENTINEL_REASON } from './resume-policy.js';
import { replayableCaptures } from './replay.js';
import { CRAWL_MODES } from './crawl-modes.js';

/** 一批抓多少条。见文件开头的权衡说明。 */
export const DEFAULT_BATCH_SIZE = 25;

/**
 * 「这一批什么都没干」。字段要齐：驱动层会把它们累加进本次唤醒的结果，
 * 少一个就是 `undefined + n` = NaN，而 NaN 一路飘到界面上是没人看得懂的。
 */
const NO_WORK = Object.freeze({
  captured: 0, failed: 0, stoppedBy: null,
  unresolvedFailures: 0, unresolvedOrderedFailures: 0, awaitingHuman: 0,
  done: true, truncated: false,
});

/**
 * 「这一份档案是在手机浏览器上抓的，UA 里的手机标记被去掉了」——写进 `manifest.notes`。
 *
 * ## 为什么必须写下来
 *
 * 规范给 `producer.user_agent` 写着「抓取时浏览器的真实 User-Agent，原样记录。
 * 生产者不得伪造 UA」。我们没有伪造（只删了一个词，得到的是同一个浏览器在平板上的
 * 真实形态，理由见 `desktop-ua.js`），但我们**确实没有原样发出去**，而
 * `producer.user_agent` 按规范只能放浏览器的真实 UA。两者的差额如果不落在纸面上，
 * 这份档案就在一个规范明文管着的地方少了一句话。
 *
 * `notes` 正是规范给这类东西留的地方（SPEC §6.4.1：重建规则「属于散文而非枚举」）。
 *
 * ## 判据是证据，不是意图
 *
 * 规则装在 service worker 那一侧，抓取跑在离屏文档里，这里问不到「装上了没有」。
 * 所以判据取**身份确认那一跳落在哪儿**：UA 认得出是手机、而探测最终没落到
 * `m.douban.com`，才说明改写真的生效了。凭「我们本来打算改」去写，写出来的可能是假的。
 *
 * @param {string | undefined} finalUrl  身份确认那次请求的最终 URL
 * @returns {string | undefined}
 */
function desktopUaNote(finalUrl) {
  const real = globalThis.navigator?.userAgent;
  const desktop = desktopUserAgent(real ?? '');
  if (!desktop) return undefined;
  if (!finalUrl || /^https?:\/\/m\.douban\.com\//.test(finalUrl)) return undefined;
  return (
    '这份档案是在移动版浏览器上抓的。豆瓣会按 User-Agent 里的手机标记发 m.douban.com，'
    + '而手机版页面上没有这套抓取器需要的结构，所以扩展把发给豆瓣的 User-Agent 改成了 '
    + `${JSON.stringify(desktop.userAgent)}——即去掉手机标记后的同一个 UA（${desktop.note}），`
    + '与同一浏览器在平板上发出的那一个相同。未做任何其他改写；'
    + `producer.user_agent 里记的是浏览器真实的那一个。`
  );
}

export class CrawlRunner {
  /**
   * @param {object} opts
   * @param {import('./run-store.js').RunStore} opts.runStore
   * @param {(dir: string) => Promise<import('../storage/file-store.js').FileStore>} opts.openBundle
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {() => Promise<string | null>} [opts.getCk]
   * @param {(evt: object) => void} [opts.onEvent]
   * @param {() => Date} [opts.now]
   * @param {number} [opts.batchSize]
   * @param {object} [opts.pacerOptions] 覆盖节奏参数。**仅用于测试**——
   *   真实抓取必须用默认值，那是按前代战绩定下来的（见 pacing.js）。
   * @param {string} [opts.producerVersion] 写进档案的 `producer.version`。
   *   **真实抓取不要传**——不传就从 manifest.json 读（见 core/version.js）。
   *   只有测试需要传：node:test 里 `fetch('/manifest.json')` 无从谈起。
   */
  constructor({
    runStore, openBundle, fetchImpl, getCk, onEvent, now,
    batchSize = DEFAULT_BATCH_SIZE, pacerOptions, producerVersion,
  }) {
    this._runStore = runStore;
    this._openBundle = openBundle;
    this._fetchImpl = fetchImpl;
    this._getCk = getCk;
    this._emit = onEvent ?? (() => {});
    this._now = now ?? (() => new Date());
    this._batchSize = batchSize;
    this._pacerOptions = pacerOptions;
    this._producerVersion = producerVersion;

    /** @type {object | null} 当前这次抓取的全部部件 */
    this._run = null;

    /**
     * 正在跑的那一批，以及「已经在收尾了」。**这两个字段是一道闸门**，见 `finish()`。
     *
     * 收尾会 `writer.finalize()`：封段、算摘要、写 manifest。而这一段时间里如果还有
     * 一批在跑，它抓到的页面会**接在已经封好的段后面**——manifest 里那份 sha256
     * 与字节数从此对不上文件，而 index 也多出几行没人认领的记录。实测：manifest
     * 写 902 字节 / 1 条，文件里躺着 4181 字节 / 5 条。档案通不过自己的校验，
     * 而多出来的那 4 条对任何遵循规范的读取方都不存在。
     */
    this._batch = null;
    this._finishing = false;

    // **整个 runner 共用一个闸门。**
    //
    // 间隔是「我们和豆瓣之间这条连接」的属性，不是某一次活动的属性。一次抓取由
    // 好几段活动组成——先确认身份，再开工；崩溃之后又是一次恢复——每段各建一个
    // 闸门的话，每段的第一个请求都不等待（`_lastFinishedAt` 是 null），于是身份
    // 确认那一发和开工探测那一发会**贴在一起**发出去。豆瓣看到的只有请求，它不
    // 关心我们内部把它们算作几段活动。
    //
    // Pacer 每段仍然可以换（它带着退避层级，要跟 checkpoint 走），换的时候计时
    // 与排队状态留在闸门里——见 `RequestGate.setPacer`。
    this._gate = new RequestGate({ pacer: new Pacer(this._pacerOptions) });
  }

  /**
   * 自动发现当前登录账号的用户名。
   *
   * 用户不该被要求手输用户名——他已经登录了，浏览器里就有答案。
   * `https://www.douban.com/mine/` 会跳转到 `/people/<username>/`。
   *
   * ## 先看页面内容，再看最终 URL
   *
   * 顺序是刻意的。最终 URL 靠的是跳转被正确跟随，而那件事**曾经悄悄失效过**：
   * `redirect: 'manual'` 在浏览器里返回 opaqueredirect（读不到 Location），
   * 于是最终 URL 停在跳转前的 `/mine/`，解析不出用户名，报出来的却是
   * 「请先登录豆瓣」——把人指向完全错误的方向。
   *
   * 页面**内容**里的个人主页链接不依赖任何跳转语义，是更硬的证据。所以以它
   * 为主，URL 只作补充。
   *
   * 还有一层好处：内容解析能顺带区分「跳转没成」与「真的没登录」，而这两件事
   * 的下一步动作完全不同。
   *
   * @returns {Promise<{username: string, finalUrl: string}>}
   */
  async discoverUsername() {
    // 走共享闸门：身份确认与随后的开工探测之间也要隔够间隔。
    const transport = new Transport({ gate: this._gate, fetchImpl: this._fetchImpl });

    const res = await transport.fetch('https://www.douban.com/mine/');

    // ① 页面内容里的 /people/<name>/ 链接。不依赖跳转语义。
    const hints = extractAccountHints(res.bodyText);
    if (hints.username) return { username: hints.username, finalUrl: res.finalUrl };

    // ② 退回到最终 URL。
    const m = /\/people\/([A-Za-z0-9_-]+)\/?/.exec(res.finalUrl);
    if (m && m[1] !== 'mine') return { username: m[1], finalUrl: res.finalUrl };

    // 两条都没成。三种情况的下一步动作完全不同，必须分开说——混成一句话会让
    // 用户去做没用的事（比如对着一个改版问题反复重新登录）。
    const state = detectLoginState(res.bodyText);
    if (state === 'logged_out') {
      throw new Error(
        '当前未登录豆瓣。请先在浏览器里登录再开始——未登录不仅看不到私密条目，' +
          '请求频率上限也更低。',
      );
    }
    if (state !== 'logged_in') {
      throw new Error(
        `无法确定登录状态：${res.finalUrl} 返回的页面认不出来（HTTP ${res.status}，` +
          `${res.bodyText.length} 字节）。可能是登录页或风控页。` +
          '请先在浏览器里打开豆瓣确认能正常访问。',
      );
    }
    throw new Error(
      `已登录，但没能从 ${res.finalUrl} 认出用户名（HTTP ${res.status}，` +
        `${res.bodyText.length} 字节）。豆瓣可能改版了——` +
        '可以打开调试页跑一次演练，确认其余环节是否正常。',
    );
  }

  /** UI 探测只是预告；start/resume 仍会重新请求并核对数字 UID。 */
  async probeTarget(input, expected = {}) {
    if (this._run || await this._runStore.getCurrentRun()) throw new Error('抓取进行中，不能探测另一个目标');
    const slug = normalizeTarget(input);
    if (!slug) throw new Error('请先输入目标账号');
    this._gate.setPacer(new Pacer({ intervalMs: 3000, ...this._pacerOptions }));
    const transport = new Transport({ gate: this._gate, fetchImpl: this._fetchImpl });
    const probe = await transport.fetch(`https://www.douban.com/people/${encodeURIComponent(slug)}/`);
    return inspectTarget(probe, slug, expected);
  }

  async detectSession() {
    const context = this._run?.runContext ?? (await this._runStore.getCurrentRun())?.runContext;
    if (context) return { state: context.operatorMode === 'anonymous' ? 'logged_out' : 'logged_in',
      account: context.operatorUserId ? { userId: context.operatorUserId,
        displayName: context.operatorName ?? (context.visibility === 'self' ? context.account.displayName : null) } : null };
    const transport = new Transport({ gate: this._gate, fetchImpl: this._fetchImpl });
    const probe = await transport.fetch('https://www.douban.com/mine/');
    const state = detectLoginState(probe.bodyText);
    const account = state === 'logged_in' ? extractAccountHints(probe.bodyText) : null;
    return { state, account: account?.userId ? account : null };
  }

  async _verifyRun(transport, context) {
    const probe = await transport.fetch(`https://www.douban.com/people/${encodeURIComponent(context.account.username)}/`);
    assertTargetResponse(probe);
    if (context.visibility === 'public' || /\/icon\/up?[1-9]\d*[-.]|\/feed\/people\/[1-9]\d*\//.test(probe.bodyText)) {
      const live = extractTargetAccount(probe.bodyText, probe.finalUrl, context.account.username);
      if (live.userId !== context.account.userId) throw new SessionError('target_changed', '目标 UID 已改变，拒绝继续原档案。');
      // 升级前以数字地址建立的断点继续使用原地址；UID 已核对，不能因现在能
      // 读出头像链接的域名就拒绝恢复。真正的自定义域名变化仍拒绝。
      if (live.username !== context.account.username && context.account.username !== context.account.userId) throw new SessionError('target_changed', '目标域名已改变，请中止后以数字 UID 开始新的全量基准。');
    }
    const guard = new SessionGuard({ targetAccount: context.account, ...context });
    guard.preflight(probe.bodyText, { probe });
    return { guard, probe };
  }

  get active() {
    return this._run !== null;
  }

  /**
   * 开一次新抓取。
   *
   * @param {object} opts
   * @param {string} opts.username
   * @param {string[]} [opts.mediums]
   * @param {boolean} [opts.includeCatalog]
   * @param {Map<string, string | null>} [opts.floors]  上次的水位线
   * @param {import('./backlog.js').BacklogItem[]} [opts.backlogAssets]  从**旧档案里
   *   已经存下来的页面**上补算出来的资源（规范 §6.2.1）。广播附图这条路线是从广播页
   *   派生的，而增量只取回水位线以上的页面——在这条路线存在之前发布的广播，其附图
   *   就此成为死角（实测 121 张）。那些页面的字节还在档案里，所以补的办法是重算，
   *   不是重抓。计算在 offscreen（要读 OPFS），这里只负责排队。
   * @param {string[]} [opts.refreshSubjectUrls]  要重抓的作品详情页 URL。
   *   **不能只靠「不跳过已有的」**：作品详情页由列表页派生，而增量模式下列表页
   *   只抓到下界为止，能派生出来的只有最新那几页上的作品。
   * @param {string[]} [opts.knownSubjectUrlKeys]  链上已经抓过的作品详情页。传了就
   *   不再抓一遍——那条路线占档案九成体积，而「增量」对它不成立（没有时间序）。
   *   **只能传作品详情页的 key**：列表页的 URL 每次都一样，喂进去会让这次一页都抓不成。
   * @param {string[]} [opts.knownLongformUrlKeys]  已经抓过的长文正文（日记/影评/发起的讨论）。与上一项
   *   同理，区别只在于它默认**是**跳过的：长文可编辑，所以重抓有意义，但那是用户
   *   明选「重抓可变内容」时才做的事，不是每趟都做。
   * @param {Array<{url: string, routeKey: string}>} [opts.refreshLongform]  要重抓的长文
   *   正文。带着 `routeKey` 一起传，**不在这里按 URL 形状猜**：日记的网址有
   *   `/note/` 与 `/topic/` 两种形状，猜错会把它排进影评或小组话题路线。
   * @param {string[]} [opts.knownAssetUrlKeys]  已经抓到的图（用户上传的、封面）。
   *   **这一项与「重抓」那个选项无关，两种增量下都该传。** 图片地址是内容地址：
   *   同一个地址下的字节不会变，改了图会得到一个新地址。所以重抓一张已有的图
   *   拿回来的必然是同一批字节，它不是一个选择，是纯粹的浪费。
   *
   *   实测这个坑的样子：`asset.status_photo` 从广播页派生，而增量必须重读最新那
   *   几页广播（不然发现不了新条目），于是那几页上的图每趟都被重新派生一遍——
   *   一次增量重抓 11 张已有的图，其中 3 张已经抓过三遍。派生出来的东西从来没有
   *   经过「我是不是已经有了」这道判断。
   * @param {(account: object) => Promise<object>} [opts.resolveFloors]  **在身份确认之后**
   *   挑下界。顺序是必须的：判据是数字用户 ID，而它只有 preflight 之后才知道。
   *   读档案不是 runner 的事，所以动作由调用方注入，这里只定顺序。
   *   显式传了 `floors`（小范围试跑）时不会调用它。
   * @param {Map<string, string>} [opts.floorSources]  每条路线的下界取自哪一份档案。
   *   与 `floors` 分开传是因为它们回答不同的问题：前者是「抓到哪儿为止」，后者是
   *   「这个下界凭什么」——后者要写进 manifest，好让「基准不在了」可检测（规范 §5.5）。
   * @param {string | null} [opts.previousBundleId]
   * @param {string[]} [opts.onlyRoutes]  只抓这几条路线。用于小范围试跑——
   *   挑一条**天然很小**的路线（比如舞台剧只有一两条），就能完整走完整个
   *   生命周期，包括干净终止与水位线推进。
   * @param {number} [opts.maxCaptures]  硬上限。这是**安全阀不是终止条件**：
   *   被它截断的抓取不算干净完成，水位线不会推进，产出的是不完整的档案。
   */
  async start({
    username, mediums, includeCatalog, floors, floorSources, previousBundleId = null,
    onlyRoutes = null, maxCaptures = null, bypassGates = false, resolveFloors = null,
    knownSubjectUrlKeys = null, refreshSubjectUrls = null, backlogAssets = null,
    knownLongformUrlKeys = null, refreshLongform = null, knownAssetUrlKeys = null,
    mode = null, broadcastReplySnapshot = false, resolveSnapshots = null,
    resolveTruncatedTopics = null, targetInput = null, targetUserId = null, includeCovers,
  }) {
    if (this._run || await this._runStore.getCurrentRun()) throw new Error('已有抓取在进行中，请先继续或中止原任务');

    let pacer = this._gate.setPacer(new Pacer(this._pacerOptions)).pacer;
    const gate = this._gate;
    const transport = new Transport({ gate, fetchImpl: this._fetchImpl, getCk: this._getCk });

    // ── 开工前的身份确认。取不到数字 ID 就不能开始。
    //
    // `start` 开的是一条全新的生命周期，只认目标账号（`targetUserId`，防止输错或
    // 目标被抢注），操作者是谁完全以这一刻探测到的现场状态为准——不接受调用方
    // 传入历史操作者。界面上缓存的那份「探测快照」可能是终止旧任务之前留下的，
    // 拿它来跟现在比较只会把「旧任务的操作者」当成「新任务的前提」，而新任务
    // 根本没有前提。严格的操作者绑定是 `resume`（断点恢复）的事，见 `_verifyRun`
    // 与 `SessionGuard`：那里延续的是已经写进档案的归属，必须原样核对。
    let session = new SessionGuard();
    let runContext;
    let probe;
    if (targetInput) {
      const slug = normalizeTarget(targetInput);
      this._gate.setPacer(new Pacer({ intervalMs: 3000, ...this._pacerOptions }));
      probe = await transport.fetch(`https://www.douban.com/people/${encodeURIComponent(slug)}/`);
      runContext = inspectTarget(probe, slug, { targetUserId });
      username = runContext.account.username;
      session = new SessionGuard({ targetAccount: runContext.account, ...runContext });
      if (runContext.visibility === 'public') {
        pacer = new Pacer({ intervalMs: runContext.operatorMode === 'anonymous' ? 5000 : 3000, ...this._pacerOptions });
        includeCatalog ??= false;
        includeCovers ??= true;
      }
      this._gate.setPacer(pacer);
    } else {
      probe = await transport.fetch(`https://www.douban.com/people/${encodeURIComponent(username)}/`);
      if (/\/icon\/up?[1-9]\d*[-.]|\/feed\/people\/[1-9]\d*\//.test(probe.bodyText)) {
        runContext = inspectTarget(probe, username, { targetUserId });
        if (runContext.visibility !== 'self') throw new SessionError('account_switched', '目标不是当前登录账号，请重新查看账号。');
        username = runContext.account.username;
      }
    }
    const profileUrl = `https://www.douban.com/people/${encodeURIComponent(username)}/`;

    // 不需要退路。数字 uid 取自**全局导航**（`_GLOBAL_NAV.USER_ID` 等），而全局
    // 导航是每张登录后页面都有的共享组件——包括作品详情页。
    //
    // 曾经想过「主页取不到就去广播页补一次」。不需要了，而且那条退路本身有个更深
    // 的问题：它默认「广播条目上的 data-uid 就是本人」，而在作品详情页上那是
    // **评论者**的 ID。见 session.js 里 UID_PATTERNS 的说明。
    const account = session.preflight(probe.bodyText, { probe });
    account.username = username;
    runContext ??= {
      account: { ...account, username },
      visibility: 'self', operatorMode: 'authenticated', operatorUserId: account.userId,
    };
    account.visibility = runContext.visibility;
    account.operatorMode = runContext.operatorMode;
    account.operatorUserId = runContext.operatorUserId;
    assertSnapshotScope(broadcastReplySnapshot, runContext);
    includeCatalog ??= true;
    includeCovers ??= includeCatalog;
    session.bindTarget(runContext.account);
    this._uaNote = desktopUaNote(probe.finalUrl);
    this._emit({ type: 'preflight', account });

    // ── 增量的下界，**在身份确认之后**才挑。
    //
    // 顺序是必须的：判据是数字用户 ID（档案的归属主键），而它只有 preflight 之后
    // 才知道。用用户名代替不行——用户名会改，而且「别人的档案不能当我的基准」这条
    // 判错的方向是**漏抓**，漏掉的东西事后无从发现。
    //
    // 挑的动作由调用方注入（它要读 OPFS，那不是 runner 的事），这里只定顺序。
    if (resolveFloors && !floors) {
      try {
        const inc = (await resolveFloors(account)) ?? {};
        floors = inc.floors;
        floorSources = inc.floorSources;
        previousBundleId = inc.previousBundleId ?? previousBundleId;
        knownSubjectUrlKeys = knownSubjectUrlKeys ?? inc.knownSubjectUrlKeys;
        refreshSubjectUrls = refreshSubjectUrls ?? inc.refreshSubjectUrls;
        knownLongformUrlKeys = knownLongformUrlKeys ?? inc.knownLongformUrlKeys;
        refreshLongform = refreshLongform ?? inc.refreshLongform;
        knownAssetUrlKeys = knownAssetUrlKeys ?? inc.knownAssetUrlKeys;
        backlogAssets = backlogAssets ?? inc.backlogAssets;
      } catch (err) {
        // 挑不出来就全量。**少抓不可接受，多抓只是慢。**
        this._emit({ type: 'incremental_failed', message: String(err?.message ?? err) });
      }
    }
    if (floors?.size) {
      this._emit({
        type: 'incremental',
        routes: [...floors.keys()],
        floors: Object.fromEntries(floors),
      });
    }

    const bundleId = newBundleId(this._now());
    const dir = bundleDirName(bundleId);
    const store = await this._openBundle(dir);
    const producerVersion = this._producerVersion ?? await extensionVersion();

    const writer = new BundleWriter({
      store,
      bundleId,
      previousBundleId,
      account: {
        user_id: account.userId,
        username: account.username ?? username,
        nickname: account.displayName ?? null,
        profile_url: profileUrl,
      },
      crawlScope: runContext.visibility === 'public' ? {
        visibility: 'public', operator_mode: runContext.operatorMode, operator_user_id: runContext.operatorUserId, skip_catalog: !includeCatalog,
      } : { visibility: 'self', operator_mode: 'authenticated', skip_catalog: !includeCatalog, broadcast_reply_snapshot: broadcastReplySnapshot },
      producer: {
        name: 'doubak-extension',
        version: producerVersion,
        user_agent: globalThis.navigator?.userAgent,
      },
      now: this._now,
    });

    let routeDefs = buildRoutes({
      username, mediums, includeCatalog, includeCovers,
      visibility: runContext.visibility, operatorMode: runContext.operatorMode, broadcastReplySnapshot,
    });
    if (onlyRoutes?.length) {
      const want = new Set(onlyRoutes);
      routeDefs = routeDefs.filter((r) => want.has(r.key));
      if (routeDefs.length === 0) throw new Error(`onlyRoutes 里没有一条已知路线：${onlyRoutes}`);
    }
    const routes = new Map(routeDefs.map((r) => [r.key, r]));

    const frontier = new Frontier();
    // **链上已经抓过的作品详情页不再抓一遍。**
    //
    // 那条路线占真实档案九成体积，而它的内容不像列表那样有时间序——「增量」这个
    // 概念对它不成立（规范 §5.5.5）。所以增量的做法是：**只抓这次列表里新出现的
    // 作品**，已经有的跳过。
    //
    // 只喂作品详情页的 url_key，**不能把列表页也喂进来**：列表页的 URL 每次都一样
    // （`collect?start=0`），喂进去会让这次一页都抓不成。
    //
    // 要重新抓一遍（比如想看评分变化）是**用户的决定**：界面上有单独的选项，
    // 那时不传这个集合。与 `acceptLeafGaps` 是同一个模式。
    if (knownSubjectUrlKeys?.length) {
      frontier.markCaptured(knownSubjectUrlKeys);
      this._emit({ type: 'subjects_skipped', count: knownSubjectUrlKeys.length });
    }

    // **长文正文同理，但理由不同。** 作品详情页是「增量对它不成立」，日记、影评与发起的讨论正文是
    // 「它可编辑，所以重抓有意义——但那是用户明选的事，不是每趟都做」。
    // 默认跳过是这次改的：原来每趟都重抓，4 篇时无所谓，200 篇就是每趟 200 个请求。
    if (knownLongformUrlKeys?.length) {
      frontier.markCaptured(knownLongformUrlKeys);
      this._emit({ type: 'longform_skipped', count: knownLongformUrlKeys.length });
    }

    // **图这一档不跟着任何选项走。**
    //
    // 前两档是「要不要花时间去看有没有变」，这一档不是：图片地址是内容地址，
    // 同一个地址下的字节不会变。重抓拿回来的必然是同一批字节。
    //
    // 放在 `seedFrontier` 之前，与另外两档一样——种子里没有图（图全是派生出来的），
    // 但顺序放对了，将来有人加一条以图为种子的路线时它仍然成立。
    if (knownAssetUrlKeys?.length) {
      frontier.markCaptured(knownAssetUrlKeys);
      this._emit({ type: 'assets_skipped', count: knownAssetUrlKeys.length });
    }

    seedFrontier(frontier, routeDefs);

    // 「重抓作品详情页」：**必须把已知的那些直接排进队**，不能指望从列表页派生。
    //
    // 作品详情页是由列表页上的链接派生出来的，而增量模式下列表页只抓到下界为止
    // ——于是能派生出来的只有最新那几页上的作品。如果只是「不跳过已有的」，这个
    // 选项实际只会重抓十几个，而它承诺的是全部。那种**说到做不到**比没有这个
    // 选项更糟。
    //
    // 门控照旧：作品详情页仍然要等广播抓完（不能拿最不可替代的换最可替代的）。
    if (refreshSubjectUrls?.length) {
      const target = routes.get('interest.item');
      let queued = 0;
      for (const url of refreshSubjectUrls) {
        const ok = frontier.enqueue({
          url,
          urlKey: urlKey(url),
          routeKey: 'interest.item',
          intent: target?.intent ?? 'interest.item',
          // **必须显式写 null。** 不传的话 loop 的兜底是
          // `item.enqueuedBy ?? this._lastCapture.get(routeKey) ?? null`——于是
          // parent 会落到**同路线上刚抓完的那一条**，也就是另一个作品详情页。
          //
          // 实测后果：一份真实档案里 2925 条作品详情页，其中 2921 条的 parent 指向
          // 另一条作品详情页，串成一条毫无意义的链。而 parent 存在的理由是「整张抓取
          // 图可以离线重建、连续性证明因而可被第三方独立验证」（规范 §6.2）——一条
          // 伪造的边比没有边更糟：没有边只是缺信息，伪造的边会让重建出来的图是错的。
          //
          // 这些 URL 本来就不是从任何一次捕获里派生出来的（它们来自旧档案的索引），
          // 所以 null 才是事实。
          enqueuedBy: null,
          ordered: false,
          priority: target?.priority ?? 90,
          gatedBy: bypassGates ? null : (target?.requires?.[0] ?? null),
        });
        if (ok) queued += 1;
      }
      this._emit({ type: 'subjects_refresh', count: queued });
    }

    // 「重抓长文正文」：与作品详情页同一个理由，**必须直接排队**。
    //
    // 日记正文由 `note.list` 派生，小组话题正文由 `group.publish` 派生，
    // 而增量模式下列表只抓到下界为止——能派生出来的只有最新写的几篇。
    // 只做「不跳过已有的」，这个选项就只重抓了最近写的几篇，
    // 而它承诺的是全部。**说到做不到比没有这个选项更糟。**
    //
    // `routeKey` 是**跟着 URL 一起传进来的**（取自旧档案的索引行），不在这里按
    // URL 形状猜：日记的网址有 `/note/` 和 `/topic/` 两种形状，猜错会把一篇日记
    // 排进影评或小组话题路线——判定描述、优先级、门控全不一样，而且不会报错。
    if (refreshLongform?.length) {
      let queued = 0;
      for (const { url, routeKey } of refreshLongform) {
        const target = routes.get(routeKey);
        // 路线在这次抓取里被裁掉了（onlyRoutes），或者是这个版本已经不认识的旧
        // route_key——排了也没有判定描述，那比不排更糟。
        if (!target) continue;
        const ok = frontier.enqueue({
          url,
          urlKey: urlKey(url),
          routeKey,
          intent: target.intent,
          // 与作品详情页同理：这些 URL 来自旧档案的索引，不是从这次任何一次捕获里
          // 派生出来的，所以 null 才是事实。不传的话兜底会伪造一条同路线的边。
          enqueuedBy: null,
          ordered: false,
          priority: target.priority,
          gatedBy: bypassGates ? null : (target.requires?.[0] ?? null),
        });
        if (ok) queued += 1;
      }
      this._emit({ type: 'longform_refresh', count: queued });
    }

    // **补抓：从旧档案里已经存下来的页面上算出来的资源**（规范 §6.2.1）。
    //
    // 广播附图是从广播页派生的，而增量只取回水位线以上的页面——在这条路线存在
    // 之前发布的广播，其附图永远等不到派生的机会。那些页面的字节还在档案里，
    // 所以补的办法是**重算**，不是重抓：实测 121 张图只需要 121 个图片请求，
    // 零个页面请求。
    //
    // 算在 offscreen（要读 OPFS），这里只负责排队。
    if (backlogAssets?.length) {
      let queued = 0;
      for (const it of backlogAssets) {
        const target = routes.get(it.routeKey);
        // 路线被裁掉了（onlyRoutes / 只抓部分分类）就不排——排了也没有判定描述。
        if (!target) continue;
        const ok = frontier.enqueue({
          url: it.url,
          urlKey: urlKey(it.url),
          routeKey: it.routeKey,
          intent: target.intent,
          // **必须显式传。** loop 里的兜底是
          // `item.enqueuedBy ?? this._lastCapture.get(routeKey) ?? null`——
          // 不传的话 parent 会落到同路线上随便一次捕获，比 null 还糟：那是伪造的
          // 来源，而且会污染离线重建出来的抓取图。
          enqueuedBy: it.parentCaptureId,
          referer: it.referer,
          // 叶子：一张图取不到不连累其余的。
          ordered: false,
          priority: assetPriority(target.priority, it.url),
          // **不设 gatedBy。** 它的门是它的来源，而来源已经在档案里了——
          // 再挂一道门只会让它永远等一个跟它无关的闸。
          gatedBy: null,
        });
        if (ok) queued += 1;
      }
      this._emit({ type: 'backlog_queued', count: queued, found: backlogAssets.length });
    }

    const loop = new CrawlLoop({
      frontier, transport, writer, session, pacer, routes,
      floors: floors ?? new Map(),
      floorSources: floorSources ?? new Map(),
      knownLongformUrlKeys,
      onEvent: this._emit,
      bypassGates,
    });

    if (broadcastReplySnapshot && resolveSnapshots && mode !== CRAWL_MODES.FULL) {
      try { loop.enqueueBroadcastSnapshots(await resolveSnapshots(account)); }
      catch (err) { this._emit({ type: 'incremental_degraded', part: 'broadcast_snapshots', message: String(err.message) }); }
    }
    if (runContext.operatorMode === 'authenticated' && resolveTruncatedTopics && mode !== CRAWL_MODES.FULL) {
      try { loop.enqueueTruncatedTopics(await resolveTruncatedTopics(account)); }
      catch (err) { this._emit({ type: 'incremental_degraded', part: 'broadcast_truncated_topics', message: String(err.message) }); }
    }

    this._run = {
      bundleId, dir, store, writer, frontier, loop, pacer, routes, session,
      maxCaptures, capturedSoFar: 0, previousBundleId, runContext,
    };
    runContext.options = {
      mediums: mediums ?? null, includeCatalog, includeCovers, onlyRoutes, maxCaptures, bypassGates, broadcastReplySnapshot,
      mode: mode ?? (floors?.size || previousBundleId ? CRAWL_MODES.INCREMENTAL : CRAWL_MODES.FULL),
      floors: floors ? [...floors] : null, floorSources: floorSources ? [...floorSources] : null, previousBundleId,
    };

    // 指针先落盘，再写崩溃哨兵——顺序反了的话，哨兵会无处可写。
    //
    // 指针里带上 username：恢复时要靠它重建路线表，而 checkpoint 里没有
    // 这个信息（那里只放推导不出来的抓取状态）。少了它，崩溃之后就恢复不了。
    //
    // **这两步失败必须把 `_run` 退回去。** 否则 `active` 一直是 true，此后每次
    // 「开始抓取」都被自己挡掉，报的是「已有抓取在进行中」——而真实原因是上一次
    // 根本没开成。用户面对的是一个既没在抓、又开不了新的死局，除了重装扩展没有
    // 出路。（这个坑真的踩过。）
    try {
      await this._runStore.setCurrentRun({
        bundleId, dir, username, mediums, includeCatalog, includeCovers, bypassGates, onlyRoutes, runContext,
        // 小范围试跑的上限也要跟着走。少了它，一次「最多抓 10 条」的调试跑在
        // 心跳恢复之后会变成一场全量抓取——而用户点的是「试一下」。
        maxCaptures,
        // 抓取模式：恢复抓取时据此决定是否恢复已知条目跳过名单
        mode: mode ?? (floors?.size || previousBundleId ? CRAWL_MODES.INCREMENTAL : CRAWL_MODES.FULL),
        // **下界也要跟着走，而且必须存在这里。**
        //
        // 它此前只活在 `RouteState` 里，跟着 checkpoint 走（见 route-state.js
        // 的 `serialize`）。那对**已经开跑过**的路线是够的，对还没开跑的不够：
        // `stateFor()` 是懒的，一条路线要处理完一页才会有状态，而没有状态就没有
        // 东西可存——恢复时它是崭新的，下界是 null。
        //
        // 实测（用户报的）：开抓 12 秒后重载扩展，那时只有 6 张分类入口抓完，
        // 广播一页都还没抓。恢复之后广播从头重走，180 页一路回到 2026-01-01——
        // 一次本该几分钟的增量变成几小时的全量。**而且它不出声**：日志里只有
        // 一行行正常的 capture。
        //
        // 更糟的是标记列表那几条：它们的 `enumeration` 写死 `'full'`，只有下界
        // 在时才降成 `bounded`。下界丢了 = manifest 里写着「完整枚举了这份列表」
        // 而实际只读了一页——按 INGESTION.md §3，那给了下游断定条目被删的资格。
        // 假的完整性声明是这份规范里最不能出的错。
        //
        // 存成数组：这个指针要过 IndexedDB，也要给 service worker 读，而
        // `Map` 过 JSON 会静默变成 `{}`（offscreen 那条边界上同一个坑）。
        floors: floors ? [...floors] : null,
        floorSources: floorSources ? [...floorSources] : null,
        // **上游也必须存在这里，理由和下界一模一样。**
        //
        // 它此前只活在 `ManifestBuilder` 里，也就是只活在**这一次**的 BundleWriter
        // 里。而 `resume()` 会重造一个 BundleWriter——恢复之后那次抓取就不知道自己
        // 接在谁后面了，收尾时写下 `previous_bundle_id: null`。
        //
        // 后果不是显示问题：那份档案从此**是一条链的起点**。它明明只抓了上次之后
        // 新增的那部分，却声称自己是一次全量——下游按 `previous_bundle_id` 分链
        // （chain.js），于是这一份与它真正的上游被拆成两条链，而「从今天往回一直到
        // X 有没有断」这个问题从此答不对。档案是冻结的，写错了就永远错。
        //
        // 触发条件正是这套架构的常态之一：offscreen 被回收，或者用户重载了扩展。
        // 抓取途中重载正是开发期最常做的事，所以这条路径远不是边角情形。
        previousBundleId,
      });
      await this._saveCheckpoint(CRASH_SENTINEL_REASON);
    } catch (err) {
      this._run = null;
      throw err;
    }

    this._emit({ type: 'started', bundleId, routes: routeDefs.length });
    return { bundleId, dir, account };
  }

  /**
   * 从 checkpoint 恢复一次未完成的抓取。
   *
   * @param {object} cp  checkpoint 内容
   * @param {object} [opts]
   * @param {string} [opts.username] 不给则用指针里记下的
   * @param {(account: object) => Promise<{knownSubjectUrlKeys?: string[], knownLongformUrlKeys?: string[], knownAssetUrlKeys?: string[]}>} [opts.resolveKnown]
   * @param {(account: object) => Promise<any>} [opts.resolveFloors]
   * @param {string[]} [opts.knownSubjectUrlKeys]
   * @param {string[]} [opts.knownLongformUrlKeys]
   * @param {string[]} [opts.knownAssetUrlKeys]
   */
  async resume(cp, {
    username: overrideUser,
    resolveKnown = null,
    resolveFloors = null,
    knownSubjectUrlKeys = null,
    knownLongformUrlKeys = null,
    knownAssetUrlKeys = null,
    loadOnly = false,
  } = {}) {
    // **已经在内存里、只是停着** —— 这是「用户点了暂停又点继续」的情形。
    //
    // 早先这里直接抛（或被调用方以 `if (active) return` 跳过），于是「继续」什么也
    // 没做：frontier 还停着，下一批立刻返回 `stoppedBy: 'user_paused'`，上层看到停机
    // 原因又弹一次「需要你处理」。用户点继续，得到的是同一条通知。
    //
    // `active` 是「这次抓取还在内存里」，不是「正在发请求」——同一个混淆在界面上也
    // 咬过一次（docs/ui.md §4.4）。
    if (this._run) {
      if (loadOnly) return { bundleId: this._run.bundleId };
      if (cp && cp.bundle_id !== this._run.bundleId) throw new SessionError('resume_identity_mismatch', '断点不属于当前内存中的档案。');
      if (overrideUser && overrideUser !== this._run.runContext.account.username) {
        throw new SessionError('resume_identity_mismatch', '继续必须使用原目标账号，不能改为另一个账号。');
      }
      if (!this._run.frontier.stopped && this._run.frontier.awaitingHumanItems().length === 0) {
        return { bundleId: this._run.bundleId, alreadyRunning: true };
      }
      const { runContext } = this._run;
      const transport = new Transport({ gate: this._gate, fetchImpl: this._fetchImpl, getCk: this._getCk });
      const profileUrl = `https://www.douban.com/people/${encodeURIComponent(runContext.account.username)}/`;
      try {
        await this._verifyRun(transport, runContext);
      } catch (err) {
        this._run.frontier.stop(err.reason ?? 'network_down');
        await this._saveCheckpoint(err.reason ?? 'network_down');
        throw err;
      }
      const { wasStopped, resumed } = this._run.frontier.clearStop({ resumeHuman: true });
      if (!wasStopped && resumed === 0) return { bundleId: this._run.bundleId, alreadyRunning: true };
      await this._saveCheckpoint(CRASH_SENTINEL_REASON);
      this._emit({ type: 'resumed', bundleId: this._run.bundleId, requeued: resumed });
      return { bundleId: this._run.bundleId, requeued: resumed };
    }

    let pointer = await this._runStore.getCurrentRun();
    if (!pointer?.dir) throw new Error('没有可恢复的抓取');
    if (!loadOnly && (cp?.pause_reason === 'checkpoint_unreadable'
      || !Array.isArray(cp?.routes) || !Array.isArray(cp?.frontier)
      || (cp.last_capture_id && !cp.last_capture_id.startsWith(`${pointer.bundleId}#`)))) {
      throw new SessionError('resume_checkpoint_invalid', '断点中的进度损坏或捕获编号不属于原档案，拒绝恢复。可中止并保留已有捕获。');
    }
    if (loadOnly) cp = { ...cp, routes: Array.isArray(cp.routes) ? cp.routes : [], frontier: Array.isArray(cp.frontier) ? cp.frontier : [] };

    if (overrideUser && overrideUser !== pointer.username) {
      throw new SessionError('resume_identity_mismatch', '继续必须使用原目标账号，不能改为另一个账号。');
    }
    const store = await this._openBundle(pointer.dir);
    const runContext = await contextForResume(pointer, cp, store);
    const username = runContext.account.username;
    if (runContext.options) pointer = { ...pointer, ...runContext.options,
      mediums: runContext.options.mediums ?? undefined, username: runContext.account.username };
    const broadcastReplySnapshot = runContext.options?.broadcastReplySnapshot ?? false;
    assertSnapshotScope(broadcastReplySnapshot, runContext);
    for (const it of cp.frontier ?? []) if (snapshotRoute(it.route_key)) {
      if (!isBroadcastTaskAuthorized(it.route_key, it.url, {
        visibility: runContext.visibility,
        operatorMode: runContext.operatorMode,
        broadcastReplySnapshot,
      })) {
        throw new Error('断点包含未授权的广播回复快照任务');
      }
      assertSnapshotRequest(it.route_key, it.url, runContext.account);
    }
    let restoredSnapshots = null;
    let restoredTruncatedTopics = null;
    const { recoverBundle } = await import('../bundle/recovery.js');

    // 先把磁盘修回自洽：崩溃可能留下撕裂的段尾或半行 index。
    // 降速必须跟着恢复——不能因为崩了一次就回到原速。
    const pacer = this._gate.setPacer(Pacer.restore(cp.rate_state, this._pacerOptions)).pacer;
    const gate = this._gate;
    const transport = new Transport({ gate, fetchImpl: this._fetchImpl, getCk: this._getCk });

    let session = new SessionGuard({ targetAccount: runContext.account, ...runContext });
    const profileUrl = `https://www.douban.com/people/${encodeURIComponent(username)}/`;
    if (!loadOnly) {
      const verified = await this._verifyRun(transport, runContext);
      session = verified.guard;
      const probe = verified.probe;
      this._uaNote = desktopUaNote(probe.finalUrl);
    } else session.bindTarget(runContext.account);
    // 身份核验失败不改写段文件、索引或断点。
    const repair = await recoverBundle({ store, bundleId: pointer.bundleId });
    if (repair.repairs.length) this._emit({ type: 'repaired', repairs: repair.repairs });

    // ── 恢复增量跳过名单（作品详情、长文正文、图片）
    //
    // checkpoint 只存未完成条目，已抓取名单此前只在 start() 里标记进 frontier 的去重集合。
    // 进程一旦重启或扩展重载，内存中的去重集合便丢失；若不重新把历史捕获名单注入
    // frontier，后续处理列表页时所有历史条目都会被当作「新条目」重新入队并全量抓取。
    const resolver = loadOnly ? null : resolveKnown ?? resolveFloors;
    if (resolver && (!knownSubjectUrlKeys || !knownLongformUrlKeys || !knownAssetUrlKeys)) {
      try {
        const inc = (await resolver({ ...runContext.account, visibility: runContext.visibility, operatorMode: runContext.operatorMode, operatorUserId: runContext.operatorUserId, broadcastReplySnapshot })) ?? {};
        knownSubjectUrlKeys = knownSubjectUrlKeys ?? inc.knownSubjectUrlKeys;
        knownLongformUrlKeys = knownLongformUrlKeys ?? inc.knownLongformUrlKeys;
        knownAssetUrlKeys = knownAssetUrlKeys ?? inc.knownAssetUrlKeys;
        restoredSnapshots = inc.broadcastSnapshots ?? null;
        restoredTruncatedTopics = inc.truncatedTopics ?? null;
      } catch (err) {
        this._emit({ type: 'incremental_degraded', part: 'known_captures', message: String(err?.message ?? err) });
      }
    }

    const producerVersion = this._producerVersion ?? await extensionVersion();

    const writer = new BundleWriter({
      store,
      bundleId: pointer.bundleId,
      account: {
        user_id: runContext.account.userId,
        username,
        nickname: runContext.account.displayName ?? null,
        profile_url: profileUrl,
      },
      crawlScope: {
        visibility: runContext.visibility, operator_mode: runContext.operatorMode,
        ...(runContext.visibility === 'public' ? { operator_user_id: runContext.operatorUserId } : {}),
        skip_catalog: !(pointer.includeCatalog ?? true),
        ...(runContext.visibility === 'self' ? { broadcast_reply_snapshot: broadcastReplySnapshot } : {}),
      },
      // 恢复路径以前一个字都没传 producer，全靠 BundleWriter 的默认值——也就是说
      // **崩溃恢复之后写下的每个段，`software:` 头都来自那个写死的 '0.0.1'**。
      // 一场几小时的抓取必然跨越多次 worker 死亡，所以这条路径才是常态，不是例外。
      producer: {
        name: 'doubak-extension',
        version: producerVersion,
        user_agent: globalThis.navigator?.userAgent,
      },
      startSeq: repair.lastSeq,
      resume: repair.resume,
      // 见 `setCurrentRun` 里那段：不传的话，被恢复过的增量会把自己写成一条新链的起点。
      previousBundleId: pointer.previousBundleId ?? null,
      // **不传这个，被恢复过的抓取就永远收不了尾**：段的 record_count 从磁盘恢复了，
      // 而 index 的计数器从零开始，`finalize()` 的交叉核对必然失败。而一场几小时的
      // 抓取必然跨越很多次 worker 死亡，也就是说正常的完整抓取一次都收不了尾。
      indexStats: repair.indexStats,
      now: this._now,
    });

    // 路线表必须按**原来那次**的范围重建，否则恢复后会多抓或少抓路线。
    let routeDefs = buildRoutes({
      username,
      mediums: pointer.mediums,
      includeCatalog: pointer.includeCatalog ?? true,
      includeCovers: pointer.includeCovers ?? true,
      visibility: runContext.visibility,
      operatorMode: runContext.operatorMode,
      broadcastReplySnapshot,
    });
    if (pointer.onlyRoutes?.length) routeDefs = routeDefs.filter((r) => pointer.onlyRoutes.includes(r.key));
    const routes = new Map(routeDefs.map((r) => [r.key, r]));

    // 队列从 checkpoint 里的未完成条目重建；已完成的不在里面——那是 index
    // 的职责，重复记录会带来两个可能不一致的真相来源。
    const frontier = new Frontier();
    const restoredReader = new BundleReader({ store, bundleId: pointer.bundleId });
    const restoredRows = await restoredReader.index();
    // 捕获已提交、checkpoint 尚未写入时崩溃：不能把已知权限失败恢复成 pending。
    // 仅恢复 checkpoint 之后的新事实；显式重试已经保存为 pending 的条目仍可重试。
    const checkpointSeq = cp.last_capture_id ? parseCaptureId(cp.last_capture_id).seq : 0;
    const afterCheckpoint = new Map();
    for (const row of restoredRows) {
      if (parseCaptureId(row.capture_id).seq > checkpointSeq) afterCheckpoint.set(`${row.route_key}:${row.url_key}`, row);
    }
    const deniedAfterCheckpoint = [...afterCheckpoint.values()].filter(row => row.verdict === 'denied' && routes.has(row.route_key));
    const deniedKeys = new Set(deniedAfterCheckpoint.map(row => `${row.route_key}:${row.url_key}`));
    frontier.markCaptured(restoredRows.filter(r => r.route_key === 'asset.account_avatar' && r.verdict === 'ok')
      .map(r => avatarQueueKey(r.url, r.parent_capture_id)));

    // ── 补回「checkpoint 还没见过的那几条捕获」派生出来的活
    //
    // 捕获每页落盘、checkpoint 每批才落，中间那个窗口里页面已经进了 index，而它
    // 派生的下一页 / 作品链接 / 封面图只活在内存队列里，跟着 worker 一起没了。
    // 而 index 会把这张页面标成「抓过了」，于是它不会被重取，派生也就永远不会
    // 再发生——静默、永久。详见 replay.js。
    const replay = replayableCaptures({
      captures: repair.captures ?? [],
      sinceSeq: cp.last_capture_id ? parseCaptureId(cp.last_capture_id).seq : 0,
      routeOf: (k) => routes.get(k),
    });
    const replayKeys = new Set(replay.items.map((c) => c.urlKey));

    // **先给去重集合打底，再放条目回去。** 顺序要紧：打底用的是 index 里已经抓成功
    // 的 url_key，而 checkpoint 里的条目是**没抓成**的，两者不该互相覆盖。
    //
    // 要重抓的那几条**不能**进去重集合——进去了它们就再也入不了队，这个修法整个
    // 失效（而且失效得悄无声息，因为 `enqueue` 返回 false 没人看）。
    frontier.markCaptured((repair.capturedUrlKeys ?? []).filter((k) => !replayKeys.has(k)));
    // Old indices use URL keys, while the snapshot queue now uses owner + SID.
    // Recover successes before restoring unfinished aliases (including full mode).
    frontier.markCaptured((repair.captures ?? []).filter(c => snapshotRoute(c.routeKey))
      .map(c => snapshotQueueKey(c.routeKey, c.url, runContext.account)));
    frontier.markCaptured(restoredSnapshots?.known ?? []);
    frontier.markCaptured(restoredTruncatedTopics?.known ?? []);
    if (knownSubjectUrlKeys?.length) {
      frontier.markCaptured(knownSubjectUrlKeys);
      this._emit({ type: 'subjects_skipped', count: knownSubjectUrlKeys.length });
    }
    if (knownLongformUrlKeys?.length) {
      frontier.markCaptured(knownLongformUrlKeys);
      this._emit({ type: 'longform_skipped', count: knownLongformUrlKeys.length });
    }
    if (knownAssetUrlKeys?.length) {
      frontier.markCaptured(knownAssetUrlKeys);
      this._emit({ type: 'assets_skipped', count: knownAssetUrlKeys.length });
    }
    for (const it of dedupeSnapshotFrontier(cp.frontier ?? [], runContext.account)) {
      const def = routes.get(it.route_key);
      frontier.enqueue({
        url: it.url,
        // **要归一化。** 抓取循环入队时用的是 `urlKey(url)`，而 index 里存的也是
        // 归一化后的 `url_key`——恢复时直接拿原始 URL 当键，去重就跨不过这条边界。
        urlKey: snapshotRoute(it.route_key) ? snapshotQueueKey(it.route_key, it.url, runContext.account)
          : it.route_key === 'asset.account_avatar' ? avatarQueueKey(it.url, it.enqueued_by) : urlKey(it.url),
        routeKey: it.route_key,
        intent: it.intent,
        enqueuedBy: it.enqueued_by ?? null,
        ordered: def ? (def.ordered ?? Boolean(def.pagination)) : true,
        priority: def?.surface === 'asset'
          ? assetPriority(def.priority ?? 50, it.url)
          : (def?.priority ?? 50),
        gatedBy: it.gated_by ?? null,
        // **原样还原状态与已用次数。**
        //
        // 早先这里一律按「新条目」重建（pending、attempts 归零），于是 checkpoint 里
        // 写下的 `failed` 被静默丢弃——持久化了却不读，等于每次恢复都偷偷给一次新的
        // 重试预算。而恢复在崩溃路径上每 30 秒就可能发生一次：一个反复失败的页面会被
        // 无限地撞下去，如果那面墙是风控，代价是账号。
        //
        // 现在失败就是失败，重试**只能由人触发**（面板上的按钮 → `retryFailed()`）。
        // 那也让失败真的能被看见，而不是在下一次恢复里被抹掉。
        state: deniedKeys.has(`${it.route_key}:${urlKey(it.url)}`) ? 'failed'
          : it.state === 'in_flight' ? 'pending' : (it.state ?? 'pending'),
        attempts: deniedKeys.has(`${it.route_key}:${urlKey(it.url)}`)
          ? Math.max(1, it.attempts ?? 0) : it.attempts ?? 0,
        // 游标：少了它，下一页会从第 1 页重新算（见 buildCheckpoint 里的说明）。
        // 旧 checkpoint 没记这个字段，所以要能从 URL 反推——不然一份升级前写下的
        // 半成品档案一恢复就从头重抓。
        cursor: it.cursor ?? cursorFromUrl(it.url, def),
        // 派生条目自带的 Referer（封面图指向它所在的作品页）。恢复时算不出来——
        // 那个作品页是谁，只有入队的那一刻知道。见 buildCheckpoint 里的说明。
        referer: it.referer ?? null,
        // 失败原因同理：失败条目会一直躺在队列里等人处理，而人来看的时候往往
        // 已经隔了一次重启。丢了它，界面上那一列整列变成「—」。
        lastError: deniedKeys.has(`${it.route_key}:${urlKey(it.url)}`)
          ? 'access_denied：已保存的响应明确拒绝访问；权限未改变时重试无效。' : it.last_error ?? undefined,
      });
    }
    for (const row of deniedAfterCheckpoint) {
      const def = routes.get(row.route_key);
      frontier.enqueue({ url: row.url, urlKey: row.url_key, routeKey: row.route_key, intent: row.intent,
        ordered: def.ordered ?? Boolean(def.pagination), state: 'failed', attempts: 1,
        lastError: 'access_denied：已保存的响应明确拒绝访问；权限未改变时重试无效。' });
    }
    // 重抓那几条，好让它们的派生重来一遍。
    //
    // **放在 checkpoint 条目之后。** 顺序要紧：checkpoint 里那份带着状态与已用
    // 重试次数，是权威的；先塞一份崭新的 pending 进去，会把一个 `failed` 的条目
    // 洗成新的，等于每次恢复都偷偷给一次新的重试预算——那正是上面刚防住的事。
    //
    // 于是这一轮里很多会返回 false（重复），那是对的：它们已经由 checkpoint 带
    // 回来了，本来就没丢。真正靠这一轮救回来的，是那些在 checkpoint 里连影子都
    // 没有的——抓完就 settle 掉、下一批还没开始就崩了的那些。
    //
    // 门控照旧过一遍：这些页面当初能抓到说明门当时开着，但恢复之后门的状态是
    // 重建的。
    for (const c of replay.items) {
      const def = routes.get(c.routeKey);
      frontier.enqueue({
        url: c.url,
        urlKey: urlKey(c.url),
        routeKey: c.routeKey,
        intent: c.intent,
        ordered: def ? (def.ordered ?? Boolean(def.pagination)) : true,
        priority: def?.priority ?? 50,
        gatedBy: pointer.bypassGates ? null : (def?.requires?.[0] ?? null),
        cursor: cursorFromUrl(c.url, def),
      });
    }

    // 报出去的是**真的会被重取的条数**，不是「我入队成功了几条」。
    //
    // 两者能差很远：一条已经由 checkpoint 带回来的条目，这里入队会返回 false，
    // 但它照样要被重取。按入队返回值计数会报出 0，而实际上重取了一批——一个
    // 说着「什么都没发生」却在发请求的日志，比不打日志更坏。
    const pendingNow = new Set(
      frontier.snapshot().filter((it) => it.state === 'pending').map((it) => it.urlKey),
    );
    const replayed = [...replayKeys].filter((k) => pendingNow.has(k)).length;
    if (replayed > 0 || replay.truncated > 0) {
      // 说出来。被截掉的那部分派生是真丢了，用户有权知道，而不是让它变成
      // 覆盖率上一个说不清来历的小数字。
      this._emit({ type: 'replayed_derivations', count: replayed, truncated: replay.truncated });
    }

    // 每条路线按 checkpoint 里的游标续上
    for (const r of cp.routes ?? []) {
      const def = routes.get(r.route_key);
      if (!def?.entryUrl || !r.cursor) continue;
      const url = def.entryUrl({ offset: r.cursor.value });
      frontier.enqueue({
        url, urlKey: urlKey(url), routeKey: r.route_key, intent: def.intent, cursor: r.cursor,
        ordered: def.ordered ?? Boolean(def.pagination),
        priority: def.priority ?? 50,
      });
    }

    const loop = new CrawlLoop({
      frontier, transport, writer, session, pacer, routes,
      onEvent: this._emit,
      bypassGates: Boolean(pointer.bypassGates),
      // **下界要接回来。**
      //
      // 已经开跑过的路线从 `savedStates` 里拿（`RouteState.restore` 明确让存档点
      // 优先于这里），**还没开跑的只能靠这个**——它们在 checkpoint 里连一行都没有。
      // 不接的话它们全部退回全量：实测重载一次扩展，广播从头重走 180 页。
      floors: new Map(pointer.floors ?? []),
      floorSources: new Map(pointer.floorSources ?? []),
      // 界面上的「已抓」要接着数，不能每次恢复都归零。数字来自 index——
      // 内存里的计数随 service worker 一起清零，index 不会。
      priorCounts: repair.capturedByRoute,
      // **连续性证明要接回来。** 不接的话，收尾时每条路线都会被记成「aborted」——
      // 而它可能一次都没被打断过。规范 §7.1。
      savedStates: Object.fromEntries((cp.routes ?? []).map((r) => [r.route_key, r])),
      knownLongformUrlKeys,
    });
    for (const row of deniedAfterCheckpoint) {
      const state = loop.stateFor(row.route_key);
      if (!state.gaps.some(gap => gap.url === row.url)) state.recordGap('access_denied', row.url, row.url);
    }
    // 显式重试已成功但尚未更新 checkpoint：原始失败捕获保留，当前缺口应被成功事实消除。
    // 只处理同路线同 URL 的最新响应，不能拿较早的成功掩盖后来的权限拒绝。
    for (const row of afterCheckpoint.values()) {
      if (row.verdict !== 'ok' || !routes.has(row.route_key)) continue;
      const state = loop.stateFor(row.route_key);
      if (state.gaps.some(gap => gap.url === row.url && gap.reason === 'access_denied')) state.resolveGap(row.url);
    }

    // A crash after writing the profile but before enqueue/checkpoint must not lose
    // its avatar. Re-derive from stored bytes, preserving the original parent ID.
    const profileRow = restoredRows.filter(r => r.route_key === 'profile.overview'
      && r.surface === 'html' && r.verdict === 'ok').at(-1);
    if (profileRow && routes.has('asset.account_avatar')) {
      const saved = await restoredReader.readEntry(profileRow);
      loop.enqueueAccountAvatar({ routeKey: 'profile.overview', url: profileRow.url },
        { bodyText: saved.bodyText, finalUrl: profileRow.final_url ?? profileRow.url }, profileRow.capture_id);
    }

    // Re-derive embedded images offline for personal-topic broadcast.item captures
    // committed after the last checkpoint so crashes never drop detail images.
    if (routes.has('asset.longform_embed')) {
      for (const row of restoredRows) {
        if (row.route_key !== DETAIL || row.surface !== 'html' || row.verdict !== 'ok') continue;
        if (parseCaptureId(row.capture_id).seq <= checkpointSeq) continue;
        try { if (!editableSnapshotDetail(row.url)) continue; } catch { continue; }
        const saved = await restoredReader.readEntry(row);
        loop._enqueueEmbeddedImages({ routeKey: DETAIL, url: row.url }, { bodyText: saved.bodyText }, row.capture_id);
      }
    }

    loop.enqueueBroadcastSnapshots(restoredSnapshots ?? {});
    loop.enqueueTruncatedTopics(restoredTruncatedTopics ?? {});
    for (const c of repair.captures ?? []) if (snapshotRoute(c.routeKey)) {
      loop.resolveBroadcastSnapshotGaps(c.routeKey, c.url);
    }

    this._run = {
      bundleId: pointer.bundleId, dir: pointer.dir, store, writer, frontier, loop, pacer, routes, session, runContext,
      // **这两个字段少了会让抓取全速空转。**
      //
      // 少写 `maxCaptures` 的话它是 `undefined`，而下面那句判的是 `=== null`：
      // `Math.max(0, undefined - undefined)` → NaN → `maxItems` NaN →
      // `while (0 < NaN)` 直接为假 → 一个请求都不发；而 `hitCap` 也是假
      // （`NaN >= undefined`），于是 `done` 为假，驱动循环以每秒几十次的速度
      // 空转下去。日志里的样子：几百条 `batch`，一条 `capture` 都没有。
      //
      // 安全阀是**按会话**算的：`capturedSoFar` 没有持久化，所以恢复之后重新计数。
      // 对一个「调试用的兜底上限」来说这是可以接受的，但不能不写——见上。
      maxCaptures: pointer.maxCaptures ?? null,
      capturedSoFar: 0,
      previousBundleId: pointer.previousBundleId ?? null,
    };
    let resumed = 0;
    if (loadOnly) {
      frontier.stop(cp.pause_reason ?? 'user_paused');
    } else {
      const clearRes = frontier.clearStop({ resumeHuman: true });
      resumed = clearRes.resumed;
    }
    await this._runStore.setCurrentRun({ ...pointer, runContext });
    this._emit({ type: 'resumed', bundleId: pointer.bundleId, lastSeq: repair.lastSeq, requeued: resumed });
    return { bundleId: pointer.bundleId, requeued: resumed };
  }

  /**
   * 推进一批。
   *
   * @returns {Promise<{done: boolean, captured: number, failed: number, stoppedBy: string | null}>}
   */
  async runBatch() {
    if (!this._run) throw new Error('没有进行中的抓取');
    // 收尾已经开始了：**这一批根本不能开工**。等它跑完再说没有用——收尾正在封段，
    // 而这一批抓到的东西会落在封条外面。报 `done` 让驱动层干净地让出去，别报错：
    // 「另一头正在收尾」是 MV3 下的常态（心跳与界面各叫一次 drive），不是故障。
    if (this._finishing) return { ...NO_WORK, finishing: true };

    // **同一时刻只许有一批。**
    //
    // 到这里为止，「不会有两批并行」全靠上面那把锁——而锁恰恰是刚出过问题的地方
    // （#3：被抢占的那一段并不会自己消失）。驱动层现在会让被顶掉的那一圈在批次
    // 边界退出，但那是**协作式**的：它得先跑回边界。真在这中间又有人叫一次
    // `runBatch`，两批就会消费同一个 frontier、写同一个写入器。
    //
    // 与其指望上游守规矩，不如在这儿让它不可能发生。等它，然后如实说这一段什么
    // 都没干——和上面收尾那条同一个形状，调用方已经会处理。
    if (this._batch) {
      await this._batch.catch(() => {});
      return { ...NO_WORK, done: false };
    }

    const p = this._runOneBatch();
    this._batch = p;
    try {
      return await p;
    } finally {
      // 只清自己那一份：晚一步醒来的旧批次不该抹掉别人的记号。
      if (this._batch === p) this._batch = null;
    }
  }

  /** @returns {Promise<any>} */
  async _runOneBatch() {
    // **把这一次抓取抓在手里，不要跨 await 再去读 `this._run`。**
    // 那正是原来的写法，而 `finish()` 会把它置空——于是这一批回来时炸在
    // 「Cannot read properties of null (reading 'capturedSoFar')」。上面那道闸门
    // 已经不让这件事发生了，但读局部变量本身就没有这个形状，闸门万一被绕过也不会
    // 变成一句看不懂的 TypeError。
    const run = this._run;
    const { loop, frontier } = run;

    // 安全阀：剩余额度小于一批时，只跑剩下那么多。
    //
    // `Number.isFinite` 而不是 `=== null`：**一个 undefined 就能让整场抓取空转**。
    // `Math.max(0, undefined - undefined)` 是 NaN，`while (0 < NaN)` 直接为假，
    // 于是一批里一个请求都不发；而 NaN 又通不过 `hitCap` 的比较，`done` 保持为假，
    // 驱动循环便以每秒几十次的速度空转。这条在 `resume()` 漏写字段时真的发生过。
    const cap = run.maxCaptures;
    const remaining = Number.isFinite(cap)
      ? Math.max(0, cap - (run.capturedSoFar ?? 0))
      : Infinity;
    const r = await loop.run({ maxItems: Math.min(this._batchSize, remaining) });
    run.capturedSoFar += r.captured + r.failed;

    // 每批之后落一次 checkpoint。worker 被杀最多丢掉这一批的游标，而捕获
    // 本身早就落盘了，恢复时按 index 重建即可。
    let stopped = frontier.stopped;
    if (!stopped && !frontier.hasReady() && frontier.awaitingHumanItems().length > 0) {
      const waiting = frontier.awaitingHumanItems();
      const firstReason = waiting[0]?.lastError?.split('：')?.[0] || 'blocked';
      frontier.stop(firstReason);
      stopped = true;
    }
    await this._saveCheckpoint(stopped ? frontier.stopReason : CRASH_SENTINEL_REASON);

    const hitCap = Number.isFinite(cap) && run.capturedSoFar >= cap;
    // 用 hasReady() 而不是 next()：后者会把条目标成 in_flight，拿它当判断用
    // 会白白消耗一个条目并让它永远卡住，进而堵死整条路线。
    const done = stopped || hitCap || !frontier.hasReady();

    const stoppedBy = stopped ? frontier.stopReason : (r.stoppedBy ?? null);
    // 被安全阀截断 ≠ 干净完成。如实说出来，否则用户会以为「跑完了」。
    this._emit({ type: 'batch', ...r, done, stoppedBy, truncated: hitCap });
    return { ...r, done, stoppedBy, truncated: hitCap };
  }

  /**
   * 收尾：写完整性证据与 manifest，清掉 checkpoint。
   *
   * @param {'complete' | 'aborted'} [status]
   */
  /**
   * 收尾。
   *
   * @param {'complete' | 'aborted'} [status]
   * @param {object} [opts]
   * @param {boolean} [opts.acceptLeafGaps]  用户看过之后决定「叶子条目就这样，收尾」。
   *   **只放开叶子失败**——有序路线上的失败会破坏「这条线以上全部已抓」这个前提，
   *   而水位线正建立在那上面，不是用户点一下就能免掉的。
   */
  async finish(status = 'complete', { acceptLeafGaps = false } = {}) {
    if (!this._run) {
      // **「已经收完尾了」不是收尾失败。** service worker 那边会有两股力量各叫一次
      // 推进（心跳、界面），两股都可能看到「跑完了」并跟着叫一次收尾。带上错误码，
      // 让上层能把它与真正的收尾失败分开——后者要停下整场抓取并弹通知，而这个
      // 什么都不用做。
      const e = new Error('没有进行中的抓取');
      /** @type {any} */ (e).reason = 'no_run';
      throw e;
    }
    this._finishing = true;
    try {
      return await this._finish(status, acceptLeafGaps);
    } finally {
      // **失败也要开闸。** 收尾会因为「还有抓不下来的条目」而拒绝，而那之后用户
      // 正是要去重试那些条目——闸门关着的话，此后每一批都直接报 done，
      // 这次抓取再也推不动，而界面上看不出任何原因。
      this._finishing = false;
    }
  }

  /**
   * @param {'complete' | 'aborted'} status
   * @param {boolean} acceptLeafGaps
   */
  async _finish(status, acceptLeafGaps) {
    // **等在跑的那一批落地。** 封段与写记录不能同时发生：finalize 之后再落下来的
    // 捕获会接在封条外面，manifest 的 sha256 与字节数从此对不上文件。
    // 等多久是有界的：闸门已经关上，不会再有新的一批；而 `abort()` 在这之前就
    // `stop()` 过 frontier，重试要先过 `frontier.next()`，停了就取不出东西。
    // 于是最坏情况是一个正在飞的请求超时（30 秒），常态是一两秒。
    // 「中止慢了一下」换的是「manifest 与文件对得上」，这笔账没有第二种算法。
    await this._batch?.catch(() => {});
    const { loop, writer, frontier } = this._run;

    // **有未解决的失败就不许标 complete。**
    //
    // 失败不调用 `frontier.stop()`，所以 `stoppedBy` 是 null，于是「没有可跑的了」
    // 曾被上层当成干净跑完——档案被静默标成 complete，而 manifest 里一点痕迹都没有。
    // 那是这个项目最不能出的错：假的完整性声明。
    //
    // 规范允许「带着缺口 complete」（bundle/v1 §5.0），但那是**用户的决定**，不是
    // 代码的默认。所以要一个显式的 acceptLeafGaps。
    if (status === 'complete') {
      const ordered = frontier.failedItems({ orderedOnly: true });
      if (ordered.length > 0) {
        throw new Error(
          `有 ${ordered.length} 个分页条目抓不下来，不能标成「已完成」——跳过它们就` +
            '再也不能声称「这条线以上全都抓到了」，而水位线正建立在那句话上。' +
            `请先重试（第一个：${ordered[0].url}），或者把这次抓取标成中止。`,
        );
      }
      // **软封锁挡住的也不算跑完。**
      //
      // 它们不在 `failedItems()` 里（状态是 awaiting_human，不是 failed），于是
      // 一整条路线全被挡住时，队列取不出东西 →「没有可跑的了」→ 收尾成 complete。
      // 实测差点撞上：豆瓣对图片请求回 418，2900 张封面会全部进 awaiting_human。
      //
      // 与失败不同的是**该做什么**：失败可以「就这样收尾」，而软封锁意味着豆瓣
      // 正在拒绝我们——那时候该等、该降速，不该把它记成一个既成事实。所以这里
      // 不给 acceptLeafGaps 开口子。
      const waiting = frontier.awaitingHumanItems();
      if (waiting.length > 0) {
        throw new Error(
          `有 ${waiting.length} 个条目被豆瓣挡住了（软封锁），现在不能标成「已完成」。` +
            '这不是抓不下来，是豆瓣正在拒绝——等一段时间再继续通常就好了' +
            `（第一个：${waiting[0].url}）。`,
        );
      }

      // **队列里还有待抓取的条目时，绝不允许标成 complete（即使 acceptLeafGaps=true）。**
      // 真实事故：用户在 P25（豆列）阶段看到 1 个叶子失败便点了「就这样收尾」，
      // 当时 P40 全部书影音标记路线仍在 pending 队列中，档案却被强行标成 complete
      // 且清空了断点——导致导出的 NeoDB 包只有日记/豆列而 0 条书影音标记。
      const counts = frontier.counts();
      const unfinished = counts.pending + counts.in_flight + counts.terminal_stop;
      if (unfinished > 0) {
        throw new Error(
          `还有 ${unfinished} 个待抓取条目尚未处理，不能标成「已完成」——` +
            '请先继续完成剩余路线；如确定不再继续，请选择「中止这次抓取」。',
        );
      }

      const leaves = frontier.failedItems();
      if (leaves.length > 0 && !acceptLeafGaps) {
        throw new Error(
          `有 ${leaves.length} 个条目抓不下来。可以重试，也可以确认「就这样收尾」——` +
            '后者会把每一处缺口如实写进 manifest（第一个：' +
            `${leaves[0].url}）。`,
        );
      }
    }

    // 必须先攒证据再 finalize——否则 manifest 里 coverage 与 crawl_state 都是空的，
    // 等于没有任何完整性依据。
    loop.flushRouteEvidence();
    const manifest = await writer.finalize({ status, notes: this._uaNote });

    if (status === 'complete') await this._runStore.clearCheckpoint();
    const bundleId = this._run.bundleId;
    this._run = null;

    this._emit({ type: 'finished', bundleId, status });
    return manifest;
  }

  /**
   * 中止这次抓取：收尾成 `aborted`，并放开它。
   *
   * ## 与暂停的区别
   *
   * 暂停是「等会儿接着抓」——档案还在写，指针还指着它，所以**删不掉**。而界面上
   * 那句「这份正在抓，先暂停或等它结束」其实是句错话：暂停之后它依旧删不掉。
   *
   * 中止是「这次到此为止」：写出 manifest（`status: aborted`，如实带上缺口），
   * 放开指针。之后这份档案就是一份**普通的、已收尾的档案**——可以看、可以导出、
   * 可以删。
   *
   * ## 不可逆
   *
   * 中止之后这次抓取**不能再继续**（指针没了，心跳也不会来）。已经抓到的都留在
   * 档案里，但要接着抓只能重新开一次。界面上必须把这句话说清楚。
   *
   * `checkpoint.json` **留在档案里**：规范 §3.1 要求 `aborted` 的 bundle 必须带
   * checkpoint——那样一份半成品搬到另一台机器上还能接着抓。清掉的只是我们自己的
   * 「当前这次抓取」指针。
   */
  async abort() {
    if (!this._run) throw new Error('没有进行中的抓取');
    // 先停住：中止的过程中不该再发请求。
    this._run.frontier.stop('user_aborted');
    const manifest = await this.finish('aborted');
    await this._runStore.releaseCurrentRun();
    this._emit({ type: 'aborted', bundleId: manifest.bundle_id });
    return manifest;
  }

  /**
   * 把失败条目放回队列。**只能由人触发。**
   *
   * 自动重试一个反复失败的页面，在最坏情况下是每次心跳都去撞同一面墙——而如果那面墙
   * 是风控，代价是账号。所以这里没有任何自动调用者。
   *
   * @param {object} [opts]
   * @param {string} [opts.routeKey]
   * @returns {Promise<number>} 放回了几条
   */
  async retryFailed({ routeKey } = {}) {
    if (!this._run) throw new Error('没有进行中的抓取');
    if (this._run.frontier.stopped) await this.resume(null);
    const n = this._run.frontier.retryFailed({ routeKey });
    if (n > 0) await this._saveCheckpoint(CRASH_SENTINEL_REASON);
    this._emit({ type: 'retry_requested', count: n, routeKey: routeKey ?? null });
    return n;
  }

  /** 用户主动暂停。 */
  /**
   * 停下来，并把**真实原因**写进档案。
   *
   * 原因必须传进来而不是一律写 `user_paused`：权限被撤、账号被换也走这条路，
   * 而恢复策略对它们的处理完全不同（`user_paused` 等用户点继续，
   * `host_permission_lost` 要用户先去改设置）。写错原因等于把恢复决策带偏。
   *
   * @param {string} [reason]
   */
  async pause(reason = 'user_paused') {
    if (!this._run) return;

    // **先停 frontier，再落盘。** 顺序是刻意的：停 frontier 是纯内存操作，一定
    // 成功；落盘可能失败（配额、句柄冲突）。反过来的话，一次写失败会让「暂停」
    // 整个失败——而用户按暂停往往正是因为出了问题，此时最不该做的就是拒绝停下。
    this._run.frontier.stop(reason);

    try {
      await this._saveCheckpoint(reason);
    } catch (err) {
      // 落盘失败要说出来，但**不改变「已经停下了」这个事实**。下次唤醒会退回到
      // 崩溃哨兵那条路，那是保守且安全的。
      this._emit({
        type: 'paused',
        reason,
        checkpointSaved: false,
        message: `已停下，但 checkpoint 没写成：${err?.message ?? err}`,
      });
      return;
    }

    this._emit({ type: 'paused', reason, checkpointSaved: true });
  }

  /**
   * 重置当前运行的退避限速等级（由用户显式触发恢复原速）。
   *
   * @param {number} [level=0]
   * @returns {Promise<{level: number, intervalMs: number}>}
   */
  async resetPacerLevel(level = 0) {
    if (!this._run) throw new Error('没有进行中的抓取');
    const result = this._run.pacer.resetLevel(level);
    const stopped = this._run.frontier.stopped;
    await this._saveCheckpoint(stopped ? this._run.frontier.stopReason : CRASH_SENTINEL_REASON);
    this._emit({ type: 'pacer_reset', level: result.level, intervalMs: result.intervalMs });
    return result;
  }

  /** 当前进度快照，供界面读取。 */
  status() {
    if (!this._run) return { active: false };
    const { bundleId, frontier, pacer, loop } = this._run;
    return {
      // `active` 意思是「这次抓取还在内存里，可以继续」——**不是**「正在发请求」。
      // 两者混为一谈的后果是：暂停之后界面依旧显示「正在抓取」，用户以为暂停按钮
      // 没生效，然后反复去点。所以另外报 `stopped` 与 `stoppedBy`。
      active: true,
      stopped: frontier.stopped,
      stoppedBy: frontier.stopped ? frontier.stopReason : null,
      // **正在抓哪一页。** 只显示「档案 xxx · 间隔 1 秒」的话，界面在几小时里几乎
      // 一动不动——看不出它到底在动还是卡住了。
      //
      // 两批之间没有 in_flight 条目，那时候退回「刚抓完的那一页」。少了这个退路，
      // 这一行会时有时无地闪——而「进度区每几秒闪一下」正是被报过来的老问题。
      // `currentActive` 让界面说对话：「正在抓」和「刚抓完」不是一回事。
      current: frontier.snapshot().find((it) => it.state === 'in_flight')?.url ?? loop.lastUrl ?? null,
      currentActive: frontier.snapshot().some((it) => it.state === 'in_flight'),
      // 抓不下来的条目。界面要能列出来，并区分「只能重试」与「可以就这样收尾」。
      failures: frontier.failedItems().map((it) => ({
        url: it.url,
        routeKey: it.routeKey,
        attempts: it.attempts,
        ordered: it.ordered,
        lastError: it.lastError ?? null,
      })),
      bundleId,
      targetAccount: { ...this._run.runContext.account },
      broadcastReplySnapshot: this._run.runContext.options?.broadcastReplySnapshot ?? false,
      crawlScope: this._run.runContext.visibility,
      operatorMode: this._run.runContext.operatorMode,
      operatorUserId: this._run.runContext.operatorUserId,
      // **manifest 要到收尾才写**，所以抓取途中界面无从知道这一次是不是增量。
      // 不报的话，档案页只能按「没有 previous_bundle_id」渲染成「全量」——
      // 那不是缺一个值，那是一句错话。
      previousBundleId: this._run.previousBundleId ?? null,
      counts: frontier.counts(),
      intervalMs: pacer.intervalMs,
      backoffLevel: pacer.level,
      routes: [...loop.routeStates.values()].map((s) => ({
        routeKey: s.routeKey,
        captured: s.capturedCount,
        // 界面上显示「已回溯到 X」而不是百分比——豆瓣的计数不可信，拿它当分母
        // 会给出一个看起来很可信的假数字。
        //
        // **进度是 `lowWater`（本次最旧的一条），不是 `highWater`。** 列表是
        // 新→旧，`highWater` 在第一页就定住了，拿它当进度会一动不动——看起来
        // 像卡住了。两个都报出去，名字直说各自是什么。
        oldestSeen: s.lowWater?.iso ?? null,
        newestSeen: s.highWater?.iso ?? null,
        // **界面上的「已回溯到」用这个，不用 `oldestSeen`。**
        //
        // 后者是全局最小值，一条离群的旧条目就能把它永久钉死——真实数据里第 10 页
        // 混着一条 2018 年的广播，从那一页起「已回溯到」再也不动，而抓取还有一大半
        // 没跑完。`progressTime` 取每页的中位数再累计取最小，离群值动不了它。
        // 见 `RouteState._advanceProgress()`。
        progressTime: s.progressTime?.iso ?? null,
        contiguous: s.contiguous,
      })),
    };
  }

  /** @param {string} reason */
  async _saveCheckpoint(reason) {
    const { bundleId, frontier, pacer, loop, writer } = this._run;
    // **整个 RouteState 传下去，不要在这里挑字段。**
    //
    // 原来这里挑成 `{cursor, stall}`——够续上翻页，不够重建连续性证明。于是恢复
    // 之后每条路线都是崭新的：没有水位线、没走完、没被打断，收尾时被**全部**记成
    // 「aborted」。真实档案里 21 条路线全是这样，而它一次都没被打断过。
    // 顺带 `advanced` 永远是 false，增量抓取永远不可能。规范 §7.1。
    const routes = new Map(loop.routeStates);
    await this._runStore.saveCheckpoint(
      { ...buildCheckpoint({
        bundleId, frontier, pacer, routes, pauseReason: reason,
        // **必须记。** 这个字段在 checkpoint 的形状里一直都有，但从来没人往里填，
        // 于是真实档案里它恒为 null。恢复时要靠它算出「index 里有哪些是 checkpoint
        // 还没见过的」——不填就等于「全都没见过」，一恢复会把能派生的页面统统重抓
        // 一遍。见 replay.js。
        lastCaptureId: writer?.lastCaptureId ?? null,
      }), run_context: this._run.runContext },
    );
  }
}

/**
 * 从 URL 反推游标。
 *
 * 恢复时的兜底：checkpoint 里没记 `cursor` 的条目（升级前写下的那些）如果就这样
 * 放回队列，`_enqueueNextPage` 会按 `route.pagination.first` 从第一页重新数——
 * 于是抓完 `p=20` 之后去抓 `p=2`。真实日志里就是这样，而且后果比「多抓几页」严重：
 * 重抓的那些页全是重复条目，**停滞检测会把它当成「这条线走完了」**，于是广播只抓到
 * 第 20 页就被标成完成，然后去抓标记列表了。那是一次假的完整性声明。
 *
 * 反推是可靠的：URL 就是 `entryUrl({offset})` 生成的，参数名固定。
 *
 * @param {string} url
 * @param {object} [def]  路线定义
 * @returns {{kind: string, value: number} | null}
 */
export function cursorFromUrl(url, def) {
  const pg = def?.pagination;
  if (!pg) return null;
  let raw = null;
  try {
    const u = new URL(url);
    const param = pg.param ?? (pg.kind === 'page' ? 'p' : 'start');
    raw = u.searchParams.get(param);
  } catch {
    return null;
  }
  if (raw === null) {
    // 入口页可能压根不带参数（第一页）。那就是起点。
    return { kind: pg.kind, value: pg.first };
  }
  const value = Number(raw);
  return Number.isFinite(value) ? { kind: pg.kind, value } : null;
}

/**
 * 按优先级把各路线的入口页放进队列。
 *
 * 前置依赖未满足的路线**不入队**——比如作品详情页要等广播抓完。不能拿最不可
 * 替代的东西去换最可替代的。
 *
 * @param {Frontier} frontier
 * @param {Array<object>} routeDefs
 */
export function seedFrontier(frontier, routeDefs) {
  let seeded = 0;
  for (const def of routeDefs) {
    if (def.requires?.length) continue; // 有前置依赖的等它满足了再说
    if (!def.entryUrl) continue;
    const url = def.entryUrl({ offset: def.pagination?.first ?? 0 });
    if (
      frontier.enqueue({
        url,
        // 与抓取循环、与 index 里的 `url_key` 用同一套归一化——三处必须一致，
        // 否则去重跨不过「种子 / 翻页 / 恢复」这三条边界。
        urlKey: urlKey(url),
        routeKey: def.key,
        intent: def.intent,
        cursor: def.pagination ? { kind: def.pagination.kind, value: def.pagination.first } : null,
        // 有分页就是有序：跳过抓不下来的第 7 页去抓第 8 页，就再也不能声称
        // 「第 7 页以上全都抓到了」，而水位线正建立在那句话上。
        // 没有分页的（作品详情页）是一个集合，条目之间互不相干。
        //
        // 路线可以显式覆盖——`interest.item` 就必须（它曾经带着一个错误的 pagination）。
        ordered: def.ordered ?? Boolean(def.pagination),
        priority: def.priority ?? 50,
      })
    ) {
      seeded += 1;
    }
  }
  return seeded;
}
