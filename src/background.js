import { pauseSnapshotOnSessionChange } from './crawl/snapshot-session-change.js';
/**
 * MV3 service worker 入口 —— **只做调度，不碰数据**。
 *
 * 设计：DESIGN.md F-10a~h
 *
 * ## 它为什么只剩调度
 *
 * 抓取本体（fetch、判定、WARC 组装、落盘）搬进了 offscreen document。原因见
 * `src/offscreen/offscreen.js` 开头，简版：OPFS 的原地写入只能在**专用
 * Worker** 里做，而 service worker 不是专用 Worker；把字节转发过去也不行，
 * `chrome.runtime.sendMessage` 只认 JSON。
 *
 * | | service worker | offscreen document |
 * |---|---|---|
 * | 闹钟心跳、跨浏览器重启存活 | ✓ | ✗ |
 * | 决定该不该恢复 | ✓ | |
 * | fetch、判定、写档案 | ✗ | ✓ |
 *
 * 两边都不完整：service worker 拿不到长命上下文，offscreen 拿不到跨重启的
 * 唤醒。合起来才够。
 *
 * ## 为什么是这几个事件
 *
 * service worker 约 30 秒空闲就被杀，一场几小时的抓取会被杀几十上百次。它自己
 * 没办法「保持运行」，只能靠**别人来叫醒**：
 *
 * | 事件 | 什么时候来 |
 * |---|---|
 * | `alarms.onAlarm` | 心跳。**跨 worker 生命周期与浏览器重启存活**，系统休眠期间挂起、醒来补发 |
 * | `runtime.onStartup` | 浏览器启动 |
 * | `runtime.onInstalled` | 安装或更新 |
 * | `runtime.onMessage` | 界面点了按钮 |
 * | `permissions.onRemoved` | 用户收回了站点访问权限 |
 *
 * 闹钟是其中唯一一个「我们死了它还在」的东西——这正是自恢复而不是手动重触发
 * 的关键。
 *
 * ## 醒来不等于接着抓
 *
 * `Supervisor.tick()` 会先问恢复策略：只有**意外中断**才自动继续；风控、
 * 验证码、会话失效、权限被撤、配额、用户暂停一律等人。醒来就重试一个软封锁，
 * 正是把限流升级成封号的路径。
 */

import { Supervisor, ALARM_NAME } from './crawl/supervisor.js';
import { ScheduleStore } from './crawl/run-store.js';
import { IdbKvStore } from './storage/idb-kv-store.js';
import { makeDebugLog, loadDebugFlag } from './core/debug-log.js';
import { checkHostAccess, HOST_PERMISSION_LOST } from './crawl/permissions.js';
import { FAILURES_PENDING, FINALIZE_FAILED, policyFor } from './crawl/resume-policy.js';
import { SessionDetector } from './crawl/session-detector.js';
import { createRetryCommand } from './crawl/retry-command.js';
import { readLog, clearLog } from './crawl/event-log.js';
import { installRefererRule } from './crawl/referer-rule.js';
import { installDesktopUaRule } from './crawl/desktop-ua.js';
import { preflightStorage } from './storage/quota.js';
import { exportedKey } from './storage/storage-usage.js';
import { ensureHost, withHost, serializeScope } from './runtime/host.js';
import { OFFSCREEN_TARGET } from './offscreen/protocol.js';
import {
  notifyNeedsAction, notifyDone, clearAttention, wireNotificationClicks, openPanel,
} from './ui/notify.js';

// 详细日志。**默认关**，用户在面板上打开——见 core/debug-log.js 里为什么不是
// 「发布前删掉」：这批日志是唯一的远程诊断通道，本会话里几乎每个 bug 都是靠它定位的。
const debugLog = makeDebugLog('[doubak]');

/** @type {Supervisor | null} */
let supervisor = null;
/** @type {ScheduleStore | null} */
let runStore = null;
const SESSION_CACHE_KEY = 'doubak.sessionHints';
let lastSessionStop = null;
const sessionDetector = new SessionDetector({
  probe: async () => (await withHost({ op: 'detectSession' })).session,
  read: async () => globalThis.chrome?.storage?.session ? (await chrome.storage.session.get(SESSION_CACHE_KEY))[SESSION_CACHE_KEY] ?? null : null,
  write: async (value) => { if (globalThis.chrome?.storage?.session) await chrome.storage.session.set({ [SESSION_CACHE_KEY]: value }); },
});
globalThis.chrome?.cookies?.onChanged?.addListener(({ cookie }) => {
  if (cookie?.name === 'dbcl2' && /(?:^|\.)douban\.com$/.test(cookie.domain.replace(/^\./, ''))) {
    sessionDetector.invalidate();
    void pauseSnapshotOnSessionChange({
      loadCheckpoint: () => getRunStore().loadCheckpoint(),
      pause: () => withHost({ op: 'pause', reason: 'session_changed' }),
    }).catch(err => debugLog('暂停回复快照失败', err));
    void chrome.runtime.sendMessage({ type: 'sessionHintsInvalidated' }).catch(() => {});
  }
});
/** @type {IdbKvStore | null} */
let kv = null;

/**
 * 抓取状态存 IndexedDB，**不是** `chrome.storage.local`。
 *
 * 原因是一个架构性的死结：offscreen document 拿不到 `chrome.storage`，而让它借道
 * 这里会形成请求/响应环——service worker 正 await offscreen 的「开始抓取」响应，
 * offscreen 又 await service worker 帮它写 checkpoint。详见
 * `src/storage/idb-kv-store.js` 开头。
 *
 * IndexedDB 是普通 DOM/Worker API，两个上下文都能直接用、看到同一份数据。这也
 * 正是设计里写的（DESIGN.md F-10b）。
 */
function getKv() {
  if (!kv) {
    kv = new IdbKvStore();
    // 开关要在第一条日志之前读到。service worker 约 30 秒重启一次，所以每次
    // 重启都会重读——用户在面板上打开之后，最多等一轮心跳就生效。
    void loadDebugFlag(kv);
  }
  return kv;
}

/**
 * 调度状态。**只读写 IDB 指针，不碰档案。**
 *
 * service worker 读不了 OPFS（`createSyncAccessHandle` 只在专用 Worker 里可用），
 * 而完整的 checkpoint 是 bundle 目录里的一个文件。所以这里用 `ScheduleStore`，
 * 它只看 `RunStore` 镜像进指针的那三个调度字段（停机原因、时间、退避层级）。
 *
 * 第一版给 SW 一个完整的 `RunStore` 加一个会抛的 `openBundle`。那只是把「静默
 * 不可用」变成「响亮不可用」——「开始抓取」照样直接失败，因为 `loadCheckpoint()`
 * 本来就要开档案。分工必须按**需要的数据量**来分，而不是靠一句报错提醒自己。
 */
function getRunStore() {
  if (!runStore) runStore = new ScheduleStore({ kv: getKv() });
  return runStore;
}

/**
 * 惰性构造监管器。
 *
 * worker 每次被拉起来都是全新的：模块顶层的变量没了，内存里什么都不剩。所以
 * 不能在顶层「初始化一次」，而要每次用的时候确保它在——**内存里不留唯一副本**，
 * 状态全在存储里。
 */
function getSupervisor() {
  if (supervisor) return supervisor;

  supervisor = new Supervisor({
    store: getRunStore(),
    alarms: globalThis.chrome?.alarms,
    hooks: {
      onResume: async () => {
        const cp = await getRunStore().loadCheckpoint();
        if (!cp) return;
        // **不把 checkpoint 传过去。** 这里拿到的只是调度摘要（三个字段），
        // 而 `runner.resume()` 要的是全本（游标、frontier、退避）。全本在档案里，
        // 而只有 offscreen 读得了档案——让它自己去读。
        //
        // 每次都先确保 offscreen 在：「我上次建过了」这个念头在 service worker
        // 里本身就不可靠，它的内存随时清零。
        try {
          await withHost({ op: 'resume' });
        } catch (err) {
          if (policyFor(err?.reason)?.autoResume === false) {
            await getSupervisor().pauseRun(err.reason);
            await notifyNeedsAction(err.reason, { kv: getKv() });
          }
          throw err;
        }
        await drive();
      },
      onBlocked: async (decision) => {
        debugLog('不自动恢复：', decision.reason);
        // 传 kv 才会去重。心跳每 30 秒来一次，不去重的话同一件事会每半分钟弹一遍，
        // 而它还带 requireInteraction 不会自己消失——用户会去关掉通知权限，
        // 然后连真正要紧的那条也收不到。
        if (decision.userVisible) await notifyNeedsAction(decision.pauseReason ?? decision.reason, { kv: getKv() });
      },
    },
  });
  return supervisor;
}

/**
 * 确保 offscreen 里有一次「在内存里的抓取」可以操作。
 *
 * ## 为什么需要
 *
 * `retryFailed` 与 `finishWithGaps` 都要动 frontier，而 frontier 活在内存里。
 * offscreen 被回收（或扩展重载）之后它就没了，只剩磁盘上的 checkpoint——于是
 * 这两个操作会抛「没有进行中的抓取」。
 *
 * 而这两个操作恰恰是 `failures_pending` 状态下**仅有的出路**。加上那个状态
 * 刻意不给「继续」按钮，结果就是界面上只剩一个「中止这次抓取」：用户唯一能做的
 * 事，是把一次跑了几小时、只差几个页面的抓取扔掉。
 *
 * 所以先把它从 checkpoint 装回内存。**不驱动**——用户要的是处理失败，不是接着抓。
 */
async function ensureRunLoaded() {
  const st = await withHost({ op: 'status' }).catch(() => null);
  if (st?.status?.active) return true;
  const cp = await getRunStore().loadCheckpoint();
  if (!cp) return false;

  // 装回内存要先确认账号（一次真实请求）。它可能报出**与本次操作无关**的问题
  // ——最常见的是会话过期。那时候必须把整场抓取的状态改成 `session_expired`，
  // 而不是把它当成「这次操作失败了」：
  //
  //   - 界面里本来就有一块专门处理它的（「我登录好了，继续」）
  //   - 心跳的判据也是 pause_reason，不改的话它会一直按老原因决策
  //
  // 用户看到的原本是「重试失败：当前未登录豆瓣」——像是重试功能坏了。
  try {
    await withHost({ op: 'resume' });
  } catch (err) {
    const reason = /** @type {any} */ (err)?.reason;
    if (reason) {
      await getSupervisor().pauseRun(reason, { last_error: String(err?.message ?? err) });
      await notifyNeedsAction(reason, { kv: getKv() });
    }
    throw err;
  }
  return true;
}

/** 推进一段有界的抓取，跑完就收尾。 */
async function drive() {
  const r = await withHost({ op: 'drive' });
  debugLog('推进结果', JSON.stringify(r.result));

  // 软封锁挡住的条目**不能**当成跑完了。它们不在 unresolvedFailures 里（状态是
  // awaiting_human 而不是 failed），而一整条路线全被挡住时队列就取不出东西——
  // 于是「没有可跑的了」会被读成干净跑完。实测差点撞上：豆瓣对图片请求回 418，
  // 2900 张封面会全部进 awaiting_human。
  const awaitingHuman = r.result.awaitingHuman ?? 0;

  // **另一头正在收尾：这一头什么都不该做。**
  //
  // 叫推进的有两股力量（心跳、界面上的按钮），而「推进」与「收尾」是两条消息，
  // 中间有缝：第一股看到跑完了、发出收尾，第二股恰好在这时又叫了一次推进。
  // 不认这个状态的话，第二股会跟着判「跑完了」并再收尾一次，而那时档案已经封好，
  // 于是弹出一句「收尾失败」——一次成功的抓取，最后一屏是红的。
  if (r.result.finishing) return r.result;

  if (r.result.done && !r.result.stoppedBy && !r.result.unresolvedFailures && !awaitingHuman) {
    // **收尾失败不能变成无限重试。**
    //
    // 报上来过一次：`IndexWriter` 没有恢复路径，于是收尾时段与索引对不上并抛错。
    // 那个异常从这里一路冒到 `onResume`，没有人接——心跳每 30 秒来一次，每次都
    // 走到同一处抛同一个错，控制台里刷「心跳出错」，而界面上**什么都不显示**：
    // 用户看到的是一个既不继续也不结束、也不说为什么的抓取。
    //
    // 抓到的数据本身没事（都落盘了），坏的只是收尾这一步。所以：停下来、
    // 写进调度镜像（心跳据此不再自动重试）、并且把话说给用户听。
    /** @type {any} */
    let fin;
    try {
      fin = await withHost({ op: 'finish', status: 'complete' });
    } catch (err) {
      // **「已经没有进行中的抓取了」不是收尾失败。** 上面那道判断挡的是「收尾正在
      // 进行」，这里挡的是「收尾已经做完了」——同一条缝的两侧，两边都得认。
      // 判据是错误码而不是那句话：文案随时会改，而改了之后失效的东西是看不见的。
      if (/** @type {any} */ (err)?.reason === 'no_run') {
        debugLog('收尾', '另一头已经收完了，这一次什么都不做');
        return r.result;
      }
      debugLog('收尾失败', err);
      await getSupervisor().pauseRun(FINALIZE_FAILED, { last_error: String(err?.message ?? err) });
      await notifyNeedsAction(FINALIZE_FAILED, { kv: getKv() });
      return { ...r.result, stoppedBy: FINALIZE_FAILED, finalizeError: String(err?.message ?? err) };
    }
    await getSupervisor().finishRun();
    // **把刚写好的 manifest 一起给通知。** `r.result` 里的计数只属于这一次唤醒
    // （预算 22 秒），而通知说的是整场抓取——见 notify.js 里那段。
    await notifyDone({ ...r.result, manifest: fin?.manifest }, { kv: getKv() });
  } else if (r.result.done && awaitingHuman) {
    // 豆瓣在要求验证或限制访问，而不是我们抓不下来。该做的是等人处理/降速，
    // 按实际停止原因区分 challenge 与 blocked。
    const reason = (r.result.stoppedBy && r.result.stoppedBy !== 'user_paused')
      ? r.result.stoppedBy
      : 'blocked';
    await withHost({ op: 'pause', reason }).catch(() => {});
    await getSupervisor().pauseRun(reason);
    await notifyNeedsAction(reason, { kv: getKv() });
  } else if (r.result.done && r.result.unresolvedFailures) {
    // 跑不动了，但**不是**干净跑完：有抓不下来的条目。
    //
    // 绝不自动标 complete——那是假的完整性声明，而这个项目最不能出的就是这个错。
    // 也不自动重试：反复撞同一面墙，如果那面墙是风控，代价是账号。
    // 交给用户：面板上会列出这些条目，可以重试，也可以确认「就这样收尾」。
    await withHost({ op: 'pause', reason: FAILURES_PENDING }).catch(() => {});
    await getSupervisor().pauseRun(FAILURES_PENDING);
    await notifyNeedsAction(FAILURES_PENDING, { kv: getKv() });
  } else if (r.result.stoppedBy) {
    // 把真实原因记进调度镜像，否则心跳会一直把它当崩溃哨兵去自动恢复——
    // 而「醒来就重试一个软封锁」正是把限流升级成封号的路径。
    await getSupervisor().pauseRun(r.result.stoppedBy);
    await notifyNeedsAction(r.result.stoppedBy, { kv: getKv() });
  }
  return r.result;
}

/**
 * 把推进甩出去，**并且接住它**。
 *
 * 这三处（开始、继续、重试）都不能等 `drive()`——它要跑二十几秒，而界面等的是
 * 「我知道了」。但 `void drive()` 是没人接的：一旦它 reject，浏览器只能把它记成
 *
 *     Uncaught (in promise) Error: …
 *
 * 显示在扩展详情页的错误列表里，指着 `drive()` 的最后一行——那行什么错都没有，
 * 它只是这个 async 函数的栈帧。用户看到的是「扩展报错了」，而没有任何线索。
 *
 * 会 reject 的是真实存在的情形：offscreen 在消息还没答复时被拆掉（重载扩展、
 * 浏览器回收），`sendMessage` 就报「通道关了」。那不是要用户处理的事——心跳会
 * 把它接上——但它必须留下痕迹，而不是变成一条没人认领的红字。
 */
function driveDetached() {
  return drive().catch((err) => debugLog('推进失败（甩出去的那一次）', err));
}

const retryCommand = createRetryCommand({
  load: ensureRunLoaded,
  retry: async routeKey => (await withHost({ op: 'retryFailed', routeKey })).count,
  resumeSchedule: () => getSupervisor().resumeRun(),
  clearAttention: () => clearAttention({ kv: getKv() }),
  drive: driveDetached,
});

wireNotificationClicks();

/**
 * 点工具栏图标 → 开面板。
 *
 * 这里原来挂的是一个 popup：状态、开始/暂停，外加一个「完整面板」按钮。它是个多余的
 * 中间层——**真正要看的东西一个都放不下**（日志、覆盖率、档案预览、失败页面），
 * 而且 popup 一失焦就关，长任务根本没法在里面盯。实际用法一直是「点图标、再点一下
 * 进面板」，那就直接去面板。
 *
 * 注意：只有在 manifest 里**没有** `default_popup` 时 `onClicked` 才会触发。
 */
globalThis.chrome?.action?.onClicked?.addListener(async () => {
  try {
    await openPanel();
  } catch (e) {
    debugLog('打开面板失败', e);
  }
});

/**
 * 给图片与广播回复首屏请求补上 Referer 的规则。
 *
 * **每次 worker 醒来都装一遍。** 它是会话规则（活不过浏览器重启），而 service
 * worker 本来就会被反复叫醒；装规则是幂等的（先删后加），所以宁可多装。
 *
 * 装不上不抛：后果是封面图全部返回 418（豆瓣图片域有防盗链），抓取会把它判成
 * blocked 然后停下来等人——响亮地失败，而不是整个扩展起不来。
 */
async function ensureRefererRule() {
  await installRefererRule({
    onError: (msg, err) => debugLog('Referer 规则', msg, err ?? ''),
  });
}
void ensureRefererRule();

/**
 * 手机浏览器上，把发给豆瓣的 UA 里那个手机标记去掉，否则一页都抓不成。
 *
 * **桌面浏览器上这一步什么都不做**，连规则都不装——见 `desktop-ua.js`。
 * 与 Referer 规则同理，每次 service worker 启动都要调（会话规则活不过浏览器重启）。
 */
async function ensureDesktopUaRule() {
  const r = await installDesktopUaRule({
    onError: (msg, err) => debugLog('桌面版规则', msg, err ?? ''),
  });
  debugLog('桌面版规则', r.installed ? `已装上：${r.sentUserAgent}` : `未装：${r.reason}`);
  desktopUaState = r;
}
/** 最近一次安装结果，调试页要读它。 */
let desktopUaState = { installed: false, sentUserAgent: null, reason: '还没检查。' };
void ensureDesktopUaRule();

/** 心跳。这是自恢复的主路径。 */
globalThis.chrome?.alarms?.onAlarm?.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  try {
    const r = await getSupervisor().tick();
    debugLog('心跳', r.acted ? '→ 已恢复' : `→ 未恢复：${r.decision.reason}`);
  } catch (e) {
    // **「上一段还在跑」不是错误。**
    //
    // service worker 约 30 秒就被杀一次，而 offscreen 活得久得多。新起的 worker
    // 内存全空、以为没人在跑，于是来叫一次恢复——而 offscreen 里那一段推进还好好
    // 地跑着，互斥锁把它挡了回来。**那正是并发保护该有的样子。**
    //
    // 原来一律记成「心跳出错」，于是控制台里每半分钟出现一次
    //
    //     心跳出错 Error: 已经有「抓取」在进行中（6 秒前开始）
    //
    // 看起来像同时跑了好几个实例——而事实恰恰相反。
    if (/** @type {any} */ (e)?.reason === 'busy') {
      debugLog('心跳 → 上一段还在跑，跳过');
    } else {
      // 真的出错了：记下来，等下一次闹钟再试——闹钟是周期性的，一次失败不是终局。
      debugLog('心跳出错', e);
    }
  }
});

/** 浏览器启动：上次可能是关机中断的。 */
globalThis.chrome?.runtime?.onStartup?.addListener(async () => {
  debugLog('浏览器启动');
  try {
    await ensureRefererRule();
    await getSupervisor().tick();
  } catch (e) {
    debugLog('启动检查出错', e);
  }
});

/** 安装或更新：同样要检查有没有没抓完的。 */
globalThis.chrome?.runtime?.onInstalled?.addListener(async (details) => {
  debugLog('onInstalled', details?.reason);
  try {
    await ensureRefererRule();
    await getSupervisor().tick();
  } catch (e) {
    debugLog('安装后检查出错', e);
  }
});

/**
 * 用户收回了站点访问权限。
 *
 * Chrome 允许在任何时刻把站点访问改成「点击时」，不需要重装、也不会先问我们。
 * 一场几小时的抓取跨过这种改动完全现实。
 *
 * 必须在这里**主动停下**，而不是等下一次 fetch 失败：那一次失败抛的是
 * `TypeError`，和网络故障长得一模一样。传输层里有兜底判断（见
 * `crawl/permissions.js`），但兜底意味着已经白发了一次请求、白等了一轮重试。
 */
globalThis.chrome?.permissions?.onRemoved?.addListener(async (removed) => {
  debugLog('权限被收回', JSON.stringify(removed));
  try {
    const r = await checkHostAccess();
    if (!r || r.granted) return;
    await withHost({ op: 'pause', reason: HOST_PERMISSION_LOST }).catch(() => {}); // 它可能已经关了
    await getSupervisor().pauseRun(HOST_PERMISSION_LOST);
    await notifyNeedsAction(HOST_PERMISSION_LOST, { kv: getKv() });
  } catch (e) {
    debugLog('处理权限收回时出错', e);
  }
});

/**
 * 界面发来的命令。
 *
 * 界面**只读状态、只发命令**，不直接改抓取状态（docs/ui.md §8）。
 */
globalThis.chrome?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
  // 发给 offscreen 的消息不归我管。`sendMessage` 是广播式的，不加这个判别，
  // 我会抢在 offscreen 之前用「未知命令」把它答掉。
  // start.target 是账号选择对象，不是消息目的地；只忽略明确发给离屏宿主的消息。
  if (msg?.target === OFFSCREEN_TARGET) return;
  // offscreen 转发给界面的抓取事件也不是命令。
  if (msg?.type === 'crawl_event') return;

  (async () => {
    try {
      switch (msg?.type) {
        case 'status': {
          const cp = await getRunStore().loadCheckpoint();
          // offscreen 不在就**不去建**——只是看一眼状态，没必要为此把它拉起来。
          const st = await withHost({ op: 'status' }).catch(() => null);
          if (['session_expired', 'account_switched', 'operator_session_lost', 'operator_switched'].includes(cp?.pause_reason)
            && cp.pause_reason !== lastSessionStop) sessionDetector.invalidate();
          lastSessionStop = cp?.pause_reason ?? null;
          sendResponse({
            ok: true,
            // 「现在在不在跑」只有 offscreen 答得出（`busyWith` / `runner`）。这里
            // 原来还报一个 service worker 自己的 `running` 布尔量，那是它猜的——
            // 它每 30 秒就被杀一次，而推进在另一个上下文里。已随那个标志一起删掉。
            checkpoint: cp ? {
              ...cp,
              failures: st?.checkpointBundleId === cp.bundle_id ? st.checkpointFailures : null,
              counts: st?.checkpointBundleId === cp.bundle_id ? st.checkpointCounts : null,
            } : null,
            runner: st?.status ?? { active: false },
            // **正在做什么**（全局互斥锁的持有者）。
            //
            // 开工要先确认账号，那是两次真实请求、要过节奏闸门，可能好几秒。这段
            // 时间里既没有 runner 也没有 checkpoint——界面照着状态渲染的话只能说
            // 「没有进行中的抓取」，而用户刚点了开始。
            //
            // 让它从**做事的那一端**报出来，而不是让界面自己记一个乐观状态：
            // 后者会被两秒一次的轮询覆盖掉（那正是报上来的现象），也活不过面板刷新。
            busyWith: st?.busyWith ?? null,
          });
          break;
        }

        case 'chainDiff': {
          const rd = await withHost({ op: 'chainDiff', bundleId: msg.bundleId });
          sendResponse({ ok: true, diff: rd.diff });
          break;
        }

        case 'chain': {
          // 覆盖率页「合起来」那个视角。offscreen 读档案，这里只转发。
          const r2 = await withHost({ op: 'chain', bundleId: msg.bundleId });
          sendResponse({ ok: true, chain: r2.chain });
          break;
        }

        case 'desktopUa': {
          // 调试页要显示「我们发出去的 UA 是什么」。**问的是 service worker**，
          // 不是面板自己的 `navigator.userAgent`——规则装在这一侧，而面板与离屏
          // 文档理论上可以不同源。答的是实际生效的那个。
          sendResponse({ ok: true, ...desktopUaState, browserUserAgent: navigator.userAgent });
          break;
        }

        case 'preflight': {
          // 三项都可能是 null——那是「查不了」，不是「没问题」，界面照实显示。
          //
          // `incremental` 只是**预告**：真正的下界要等身份确认之后才挑（判据是数字
          // uid，那时才知道）。所以这里问的是「有没有可用的基准」，界面措辞也照这个
          // 保守程度写。
          const inc = await withHost({ op: 'peekIncremental' }).catch(() => null);
          sendResponse({
            ok: true,
            permissions: await checkHostAccess(),
            storage: await preflightStorage(),
            incremental: inc?.result ?? null,
          });
          break;
        }
        case 'detectSession':
          sendResponse({ ok: true, session: await sessionDetector.detect({ force: Boolean(msg.force) }) });
          break;
        case 'probeTarget': {
          const result = await withHost({ op: 'probeTarget', input: msg.input, targetUserId: msg.targetUserId });
          sendResponse(result);
          break;
        }

        case 'start': {
          // 权限没了就别开始——第一页就会失败，而失败的样子像网络问题。
          const perm = await checkHostAccess();
          if (perm && !perm.granted) {
            throw new Error(
              `豆备没有访问 ${perm.missing.join('、')} 的权限。` +
                '请在浏览器的扩展设置里把站点访问权限改回「在所有网站上」。',
            );
          }

          // 已经有没抓完的？那就别偷偷另起一个——新档案会把指针改掉，旧的那份
          // 从此没人再碰，用户却以为「继续抓」了。
          const existing = await getRunStore().loadCheckpoint();
          if (existing) {
            throw new Error(
              `还有一次没抓完的抓取（档案 ${existing.bundle_id}）。` +
                '请先「继续」把它跑完，或者在档案页确认之后再开始新的。',
            );
          }

          await ensureHost();
          // 身份确认在 offscreen 那侧与 start 一起做——它们必须是一个临界区，
          // 否则两个「开始抓取」会各自发一次身份确认请求。
          const started = await withHost({
            op: 'start',
            options: serializeScope({ ...scopeToOptions(msg?.scope),
              broadcastReplySnapshot: msg.broadcastReplySnapshot ?? false,
              ...(msg.target ? { targetInput: msg.target.input, targetUserId: msg.target.userId,
                operatorUserId: msg.target.operatorUserId, includeCatalog: msg.target.includeCatalog,
                includeCovers: msg.target.includeCovers } : {}),
            }),
            // 全量 / 增量 / 增量+重抓详情页。**默认增量，但由用户决定**。
            mode: msg?.mode ?? 'incremental',
          });
          await getSupervisor().startRun({ bundle_id: started.bundleId });
          await clearAttention({ kv: getKv() });
          void driveDetached(); // 不等它，立刻答复界面
          sendResponse({ ok: true, bundleId: started.bundleId, account: started.account });
          break;
        }

        case 'resume': {
          const cp = await getRunStore().loadCheckpoint();
          if (!cp) throw new Error('没有可恢复的抓取');
          // 全本 checkpoint 在档案里，offscreen 自己读（见上面 onResume 的说明）。
          try {
            await withHost({ op: 'resume' });
          } catch (err) {
            // **「已经有一段在跑」不是「继续失败」。**
            //
            // 锁被推进段占着时 `op: 'resume'` 会被拒。要么它真的在跑（那用户要的
            // 事情已经成立），要么它卡死了（那 5 分钟后会被判死并抢占）——两种都
            // 不该让下面那几行不执行。
            //
            // 而下面那几行里最要紧的是把调度镜像改回哨兵。实测的后果（8494 秒的
            // 那次）：抛在这儿 → `resumeRun()` 没跑 → checkpoint 一直写着
            // `user_paused` → 心跳从此每 30 秒判一次「未恢复：你手动暂停了抓取」。
            // **用户点的那一下「继续」，唯一的效果是让抓取再也不会自己回来。**
            if (/** @type {any} */ (err)?.reason !== 'busy') {
              if (policyFor(err?.reason)?.autoResume === false) {
                await getSupervisor().pauseRun(err.reason);
                await notifyNeedsAction(err.reason, { kv: getKv() });
              }
              throw err;
            }
            debugLog('继续', '上一段还占着锁，镜像照改；卡死的话会被判死后抢占');
          }
          // **调度镜像也要改回哨兵。** 它还写着 user_paused 的话，心跳每 30 秒就会
          // 再弹一条「需要你处理：你手动暂停了抓取」——而用户刚点的正是继续。
          await getSupervisor().resumeRun();
          await clearAttention({ kv: getKv() });
          void driveDetached();
          sendResponse({ ok: true });
          break;
        }

        case 'abort': {
          // 中止这次抓取。**不可逆**：之后不能再继续，界面上必须先确认过。
          const m = await withHost({ op: 'abort' });
          // 调度镜像也要清掉，否则心跳会一直想去恢复一份已经收尾的档案。
          await getSupervisor().finishRun();
          await clearAttention({ kv: getKv() });
          sendResponse({ ok: true, bundleId: m.manifest?.bundle_id });
          break;
        }

        case 'pause':
          // 原因要带过去：档案里的 checkpoint 由 offscreen 写，而**那份才是**
          // 恢复时真正被读的。SW 这边的 `pauseRun` 只更新调度镜像。
          await withHost({ op: 'pause', reason: 'user_paused' });
          await getSupervisor().pauseRun('user_paused');
          sendResponse({ ok: true });
          break;

        case 'tick':
          sendResponse({ ok: true, result: await getSupervisor().tick() });
          break;

        case 'readLog':
          sendResponse({ ok: true, rows: await readLog(getKv()) });
          break;

        case 'clearLog':
          await clearLog(getKv());
          sendResponse({ ok: true });
          break;

        case 'resetPacer': {
          const r = await withHost({ op: 'resetPacer' });
          sendResponse({ ok: true, result: r.result });
          break;
        }

        case 'retryFailed': {
          // 装不回来（没有存档点）与「装回来了但一条失败都没有」是两件不同的事，
          // 界面要能分开说——否则两种情况看起来都是「按了没反应」。
          sendResponse(await retryCommand(msg.routeKey));
          break;
        }

        case 'finishWithGaps': {
          await ensureRunLoaded();
          // 用户看过失败清单之后决定「就这样收尾」。规范允许带着缺口 complete
          // （bundle/v1 §5.0），前提是每处缺口都如实记录、且该路线 advanced=false。
          await withHost({ op: 'finish', status: 'complete', acceptLeafGaps: true });
          await getSupervisor().finishRun();
          await clearAttention({ kv: getKv() });
          sendResponse({ ok: true });
          break;
        }

        case 'deleteBundle': {
          // 删除是**不可逆**的，所以后台这一侧也守一道，不只靠界面上的确认框：
          // 用户可能点得很快，而消息也可能是从别处发来的。真正的检查在 offscreen
          // 那边（只有它知道现在在抓哪一份）。
          if (!msg.bundleId || !msg.dir) throw new Error('缺少 bundleId 或 dir');
          await withHost({ op: 'deleteBundle', bundleId: msg.bundleId, dir: msg.dir });
          // 删掉的正好是指针指向的那一份 → 指针成了悬空的，一起清掉。
          const cur = await getRunStore().loadCheckpoint();
          if (cur?.bundle_id === msg.bundleId) await getRunStore().clearCheckpoint();
          await getKv().remove(exportedKey(msg.bundleId));
          sendResponse({ ok: true });
          break;
        }

        case 'markExported': {
          // 导出成功后由面板记一笔。**派生状态**——丢了不影响档案本身，只影响
          // 删除确认框说得多重。
          //
          // 记的不只是时间，还有**怎么导出的**：写进文件夹那条路回读核对过每一个
          // 文件，交给下载那条路（zip）连读都读不回来。删除是这个面板唯一不可逆
          // 的操作，两种证据强度差得远，不能在那一刻说成同一句话。
          //
          // 老记录是个裸字符串（时间），所以这里写对象、读的那边两种都认——
          // 已经装着的那些不该因为一次升级就变成「没导出过」，那会让人看到一句
          // 假的「可能是唯一的副本」。
          await getKv().set(exportedKey(msg.bundleId), {
            at: msg.at ?? new Date().toISOString(),
            kind: msg.kind === 'zip' ? 'zip' : 'directory',
          });
          sendResponse({ ok: true });
          break;
        }

        case 'exportRecords': {
          /** @type {Record<string, string>} */
          const out = {};
          /** @type {Record<string, string>} */
          const kinds = {};
          for (const id of msg.bundleIds ?? []) {
            const rec = await getKv().get(exportedKey(id));
            if (!rec) continue;
            // 老记录是裸字符串。**认它**——升级不该把一份导出过的档案说成没导出过。
            if (typeof rec === 'string') { out[id] = rec; kinds[id] = 'directory'; } else {
              out[id] = rec.at;
              kinds[id] = rec.kind ?? 'directory';
            }
          }
          sendResponse({ ok: true, exportedAt: out, exportKind: kinds });
          break;
        }

        case 'dryRun': {
          const r = await withHost({ op: 'dryRun', scenario: msg.scenario });
          sendResponse({ ok: true, result: r.result });
          break;
        }

        default:
          sendResponse({ ok: false, error: `未知命令: ${msg?.type}` });
      }
    } catch (e) {
      // 错误码要一路带到界面：它决定那句话该挂在谁头上。「会话失效」不是
      // 「重试失败」，前者有专门的处置界面，后者只会让人以为功能坏了。
      sendResponse({
        ok: false,
        error: String(e?.message ?? e),
        reason: typeof e?.reason === 'string' ? e.reason : null,
      });
    }
  })();
  // 返回 true 表示会异步答复——不返回的话 sendResponse 会失效。
  return true;
});

/**
 * 把界面上的「小范围试跑」翻译成 runner 的参数。
 *
 * 两类选项在性质上完全不同，界面上也必须分开说：
 *
 * - `days` → **下界**。走到那一天就是**干净终止**，跟每一次增量抓取的正常形态
 *   一模一样，水位线照常推进。
 * - `maxCaptures` → **安全阀**。到量就砍断，不是终止条件；水位线不推进，产出的
 *   是残缺档案。
 *
 * `bypassGates` 只给调试用：作品详情页正常要等广播抓完（不能拿最不可替代的东西去换
 * 最可替代的），而小范围试跑要验的恰恰是那条路线，不该先花几小时抓广播。界面上必须
 * 说清它绕过了什么。
 *
 * @param {{days?: number, maxCaptures?: number, routes?: string[], bypassGates?: boolean} | undefined} scope
 */
function scopeToOptions(scope) {
  if (!scope) return {};
  const routes = scope.routes ?? ['broadcast.timeline'];
  /** @type {Record<string, unknown>} */
  const opts = { onlyRoutes: routes };
  if (scope.bypassGates) opts.bypassGates = true;
  if (scope.days) {
    const floor = new Date(Date.now() - scope.days * 86_400_000).toISOString();
    opts.floors = new Map(routes.map((k) => [k, floor]));
  }
  if (scope.maxCaptures) opts.maxCaptures = scope.maxCaptures;
  return opts;
}

debugLog('service worker 已启动', new Date().toISOString());
