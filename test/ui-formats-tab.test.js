/**
 * 「导出」页的界面判据。
 *
 * 这些都是**只能静态查**的东西：真正的失败要在一个装好的扩展里、点开那个标签页、
 * 选一个文件夹之后才会发生，而那个环境没有任何测试进得去。所以这里读源码，
 * 并且每条都断言自己真的扫到了东西——正则写坏之后变成空跑、永远绿，是这类检查
 * 最常见的失效方式。
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (rel) => readFile(new URL(`../${rel}`, import.meta.url), 'utf-8');

/**
 * 只切出 NeoDB 那一张卡片。
 *
 * **边界必须断言自己找到了。** 原来这两处各写一遍
 * `slice(indexOf('doubak-neodb/'), indexOf('结构化数据（canonical）'))`，而
 * 2026-09-15 把第二个标题删掉了（三种产出改成小标签，标题由标签本身承担）——
 * `indexOf` 返回 -1，`slice(x, -1)` 就一路切到文件末尾：**两条测试仍然全绿，
 * 检查的却是整份 panel.html 的后半截**。这个文件里已经记过一次「判据比要守的
 * 性质宽」，那次是测试自己犯的，这次也是。
 *
 * @param {string} html
 */
/**
 * 帮助页里某一节的源码，按 `<h2>` 的 **id** 切。
 *
 * **不按标题原文切。** 这个文件里原来五处都写着
 * `slice(indexOf('<h2>各标签页的用途</h2>'))`——标题一加 `id` 属性，那个字面量就
 * 再也匹配不上，`indexOf` 返回 -1，`slice(-1)` 得到最后一个字符，检查悄悄变成空转。
 * 2026-09-15 给这一页加目录时四条测试同时红，就是这么来的（红是对的，它们至少
 * 没有默默通过）。id 是拿来被引用的，标题文字是拿来读的——判据该钉在前者上。
 *
 * @param {string} html @param {string} id
 */
function helpSection(html, id) {
  const from = html.indexOf(`<h2 id="${id}"`);
  assert.ok(from >= 0, `帮助页里找不到 #${id} 那一节 —— 下面几条会空切`);
  const next = html.indexOf('<h2 ', from + 1);
  return html.slice(from, next > from ? next : undefined);
}

function neodbCard(html) {
  const from = html.indexOf('<div class="format-card" id="format-neodb"');
  const to = html.indexOf('<div class="format-card" id="format-canonical"');
  assert.ok(from >= 0 && to > from, 'NeoDB 那张卡片的边界没找到 —— 下面几条会空切');
  return html.slice(from, to);
}

// **能跑就别只是找。** 这个文件里静态检查是常态（真正的失败要在装好的扩展里点开
// 标签页才发生），但 `summary()` 是个纯函数，跑得起来——实测过：把
// `r.restricted?.length` 改成 `false && r.restricted?.length`，找字符串的那版
// 测试一条都不红，而跑函数的这版当场红。
const { FORMATS } = await import('../src/ui/panel/formats.js');

describe('导出页的骨架', () => {
  test('标签按钮与 section 对得上', async () => {
    const html = await read('src/ui/panel.html');
    assert.match(html, /<button data-tab="formats"[^>]*>导出<\/button>/);
    assert.match(html, /<section id="tab-formats" hidden>/);
  });

  test('三种产出各有一个按钮，一个都不能少', async () => {
    const html = await read('src/ui/panel.html');
    for (const id of ['export-neodb', 'export-canonical', 'export-markdown']) {
      assert.match(html, new RegExp(`id="${id}"`), `少了 ${id}`);
    }
  });

  test('**每一种都要给出「拿它干什么」的去处**', async () => {
    // 一个导出按钮旁边没有任何说明，等于把「接下来干什么」整个丢给用户——
    // 而在此之前，面板里唯一提到下游的地方是帮助页那张仓库链接表，那是一排
    // 代码仓库，不是一句「你可以这么做」。
    const html = await read('src/ui/panel.html');
    const section = html.slice(html.indexOf('<section id="tab-formats"'), html.indexOf('<section id="tab-debug"'));
    const cards = section.split(/<div class="format-card"[^>]*>/).slice(1);
    assert.equal(cards.length, 3, `卡片数不对：${cards.length}`);
    for (const card of cards) {
      assert.match(card, /<a href="https:\/\/[^"]+"[^>]*>[^<]*↗<\/a>/,
        '每张卡片至少要有一个指向文档或上传页的链接');
    }
  });

  test('**每张卡片都画出产出的目录结构**', async () => {
    // 「文件夹要怎么准备」是一定会冒出来的问题，而答案是「不用准备」。不说的话，
    // 人会先自己建一个空目录，再担心导第二种会不会盖掉第一种。
    const html = await read('src/ui/panel.html');
    const section = html.slice(html.indexOf('<section id="tab-formats"'), html.indexOf('<section id="tab-debug"'));
    const trees = [...section.matchAll(/<pre class="tree">([\s\S]*?)<\/pre>/g)].map((m) => m[1]);
    assert.equal(trees.length, 3, `三张卡片各要一棵树，实际 ${trees.length}`);
    // 每棵树的第一行必须是那个子目录名，而且要与 formats.js 里的 dir 对得上 ——
    // 两处写的不一样的话，界面说的路径和真写出去的路径就不是一回事。
    const js = await read('src/ui/panel/formats.js');
    const dirs = [...js.matchAll(/dir: '([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(trees.map((t) => t.split('\n')[0].replace('/', '')), dirs);
  });

  test('**说清楚不用先建文件夹**，也说清楚三种不会互相覆盖', async () => {
    const html = await read('src/ui/panel.html');
    assert.match(html, /不用先建文件夹/);
    assert.match(html, /不会互相覆盖/);
  });

  test('外链一律带 rel="noreferrer noopener"', async () => {
    const html = await read('src/ui/panel.html');
    const section = html.slice(html.indexOf('<section id="tab-formats"'), html.indexOf('<section id="tab-debug"'));
    const externals = [...section.matchAll(/<a href="https:[^>]*>/g)].map((m) => m[0]);
    assert.ok(externals.length >= 5, `只找到 ${externals.length} 个外链，正则大概坏了`);
    for (const a of externals) {
      assert.match(a, /rel="noreferrer noopener"/, `这个外链没带 rel：${a}`);
      assert.match(a, /target="_blank"/, `这个外链没带 target：${a}`);
    }
  });

  test('**三张小标签、三块面板、三种产出，三者一一对上**', async () => {
    // 加第四种产出而忘了加标签，症状是**那一种从此点不到**——按钮还在 DOM 里、
    // 事件也绑上了，只是它所在的那一块永远 hidden。不抛错，测试也不会红，
    // 除非有人把这三者拴在一起数。
    const html = await read('src/ui/panel.html');
    const section = html.slice(html.indexOf('<section id="tab-formats"'), html.indexOf('<section id="tab-debug"'));
    const tabs = [...section.matchAll(/<button class="subtab" id="([\w-]+)" role="tab" data-format="(\w+)"/g)];
    assert.equal(tabs.length, 3, `小标签数不对：${tabs.length}`);
    // 顺序也钉住：第一张是默认选中的那张，而「先摆哪个」是有理由的
    // （NeoDB 是维护者与用户都在等的那条路）。
    assert.deepEqual(tabs.map((m) => m[2]), Object.keys(FORMATS));
  });

  test('**恰好一张选中，而且选中的那块才是露出来的**', async () => {
    // 两块都不 hidden 的话，页面上就是两张卡片摞着——正是这次要修掉的样子，
    // 而它看起来只是「没生效」，不像出错。
    const html = await read('src/ui/panel.html');
    const section = html.slice(html.indexOf('<section id="tab-formats"'), html.indexOf('<section id="tab-debug"'));
    const selected = [...section.matchAll(/<button class="subtab"[^>]*aria-selected="true"/g)];
    assert.equal(selected.length, 1, `默认选中了 ${selected.length} 张标签`);

    const panels = [...section.matchAll(/<div class="format-card" id="([\w-]+)"[^>]*?(hidden)?>/gs)]
      .map((m) => ({ id: m[1], hidden: /\bhidden\b/.test(m[0]) }));
    assert.equal(panels.length, 3, `面板数不对：${panels.length}`);
    assert.equal(panels.filter((x) => !x.hidden).length, 1,
      `露出来的面板有 ${panels.filter((x) => !x.hidden).length} 块，应当恰好 1 块`);
    assert.equal(panels[0].hidden, false, '露出来的那块不是第一块');
  });

  test('**标签与面板互相指着对方**，不是靠名字拼出来的', async () => {
    // `aria-controls` / `aria-labelledby` 一对一。少了任何一半，读屏都说不出
    // 「这一块属于哪张标签」；而更要紧的是切换逻辑就读 `aria-controls`——
    // 指错了就是点了没反应，且不抛异常（`getElementById` 拿不到就是 null）。
    const html = await read('src/ui/panel.html');
    const section = html.slice(html.indexOf('<section id="tab-formats"'), html.indexOf('<section id="tab-debug"'));
    const tabs = [...section.matchAll(/<button class="subtab" id="([\w-]+)"[\s\S]*?aria-controls="([\w-]+)"/g)]
      .map((m) => ({ tab: m[1], panel: m[2] }));
    assert.equal(tabs.length, 3, `扫到 ${tabs.length} 张标签，正则大概坏了`);
    for (const { tab, panel } of tabs) {
      assert.match(section, new RegExp(`<div class="format-card" id="${panel}"`), `${tab} 指向的面板不存在`);
      assert.match(section, new RegExp(`id="${panel}"[\\s\\S]{0,120}?aria-labelledby="${tab}"`),
        `${panel} 没有指回 ${tab}`);
    }
  });

  test('**切换按 aria-controls 走，而且键盘走得动**', async () => {
    const js = await read('src/ui/panel/formats.js');
    assert.match(js, /getAttribute\('aria-controls'\)/, '切换没读 aria-controls —— 拼 id 的话两边会各说各的');
    assert.ok(!/formats?-\$\{|'format-' \+/.test(js), '又去拼面板 id 了');
    // 一组标签在 Tab 键序列里只占一站，进去之后靠左右键换。
    assert.match(js, /ArrowLeft/, '左右键没接');
    assert.match(js, /tabIndex = on \? 0 : -1/, '没有漫游 tabindex —— 三张全可 Tab，键盘要多按两下');
    // 选中跟着焦点走：漫游 tabindex 之后不 focus 的话，下一次按键还是从原处算。
    assert.match(js, /next\.focus\(\)/, '换了标签但焦点没跟过去');
  });

  test('**有一条通往档案页的出口**', async () => {
    // 「我要的是档案本身，不是这些算出来的东西」是一定会出现的念头，
    // 而这一页上没有任何东西提到 WARC。
    const html = await read('src/ui/panel.html');
    assert.match(html, /id="go-archive"/);
    const js = await read('src/ui/panel/formats.js');
    // **点那个标签按钮，不自己复制一遍切换逻辑**：那段逻辑还负责按需加载。
    assert.match(js, /button\[data-tab="archive"\]/);
  });
});

describe('导出页的行为约束', () => {
  test('**一次只跑一个**：跑起来其余按钮全禁掉', async () => {
    const js = await read('src/ui/panel/formats.js');
    assert.match(js, /function setBusy/, '没有 setBusy');
    assert.match(js, /btn\.disabled = on/, 'setBusy 没有真的禁按钮');
    assert.match(js, /if \(running\) return;/, '点击时没有挡住并发');
  });

  test('**灰掉的那两个按钮要说出自己为什么是灰的**', async () => {
    // `#13` 之前三张卡片竖着摞，正在跑的那张就在旁边，灰掉的关系一眼看得出。
    // 改成小标签之后，切过去只剩一个灰按钮——而**一个不说原因的禁用控件，与一个
    // 坏掉的按钮长得一模一样**。顶上那条进度条还在，但那要求人自己把两件事连起来。
    const js = await read('src/ui/panel/formats.js');
    const body = js.slice(js.indexOf('function setBusy'), js.indexOf('async function runExport'));
    assert.ok(body.length > 100, 'setBusy 的正文没切出来，正则大概坏了');
    const m = body.match(/exceptId \? '([^']+)' : '([^']+)'/);
    assert.ok(m, '忙的时候两种按钮写的是同一句话');
    const [, running, others] = m;
    assert.notEqual(others, running, '灰掉的那两个与正在跑的那个写的一样');
    assert.notEqual(others, '导出…', '灰掉的那两个还写着「导出…」 —— 灰着却不说为什么');
  });

  test('**进度条不写宽度**，样式全在 CSS 里', async () => {
    // 面板有一条硬规则：JS 里不许出现行内样式（`test/ui.test.js` 守着）。
    // 这里再钉一次那个具体的解法：用原生 <progress>，靠 value 属性表达进度。
    const html = await read('src/ui/panel.html');
    assert.match(html, /<progress id="formats-bar" max="100">/);
    const js = await read('src/ui/panel/formats.js');
    assert.ok(!/\.style\./.test(js), 'formats.js 里出现了行内样式');
  });

  test('**没有分母时不写 value**，让它进不确定状态', async () => {
    // 「正在生成文件」这种阶段算不出总数。显示 0% 会看起来像卡住了，
    // 而卡住与「在动但不知道还有多久」是两件必须分清的事。
    const js = await read('src/ui/panel/formats.js');
    assert.match(js, /else bar\.removeAttribute\('value'\)/);
  });

  test('**三种产出各占一个子目录**', async () => {
    // 平铺的话 README 之类会互相覆盖 —— 档案页早就为这件事付过一次代价：
    // 用户的下载目录里只剩最后一次导出的 manifest。
    const js = await read('src/ui/panel/formats.js');
    const dirs = [...js.matchAll(/dir: '([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(dirs, ['doubak-neodb', 'doubak-canonical', 'doubak-markdown']);
    assert.equal(new Set(dirs).size, dirs.length, '子目录名撞了');
  });

  test('**用 createWritable 写，不先攒后写**', async () => {
    // 它写的是临时文件，只在 close() 那一刻整体换上去 —— 中断留下的是
    // 「没有这个文件」，而不是「半个文件」。档案导出器依赖的是同一个性质。
    //
    // 这段实现 2026-09-09 搬进了 `destination.js`：那时目的地多了「一个 zip」这一种
    // （Firefox 没有 File System Access），而**两份写入器对同一个相对路径迟早会
    // 摊出不同的目录结构**。检查跟着实现走，不留在这儿看一个已经不在的东西。
    const js = await read('src/ui/panel/destination.js');
    assert.match(js, /createWritable\(\)/);
    assert.match(js, /await w\.close\(\)/);
    // 而 formats.js 自己不许再长回一份。判据是「有没有再定义一个」，不是「正文里
    // 出现没出现 createWritable」——文件头正要讲这条规矩，按后者查就是一条天天
    // 误报的检查，而一条天天误报的检查等于没有检查。
    const f = await read('src/ui/panel/formats.js');
    assert.doesNotMatch(f, /^(function|const) (writerFor|directoryWriter)\b/m,
      'formats.js 又自己写了一份目录写入器');
    assert.match(f, /import \{[\s\S]*?directoryWriter[\s\S]*?\} from '\.\/destination\.js'/);
  });

  test('**不往 OPFS 里中转**：这一页不碰任何写入接口', async () => {
    // 中间产物落盘就是第二个真相来源。这一页只读 OPFS（解析要读档案），
    // 写只往用户选的文件夹写。
    const js = await read('src/ui/panel/formats.js');
    // 挑的是**存储层特有**的名字。`append(` / `replace(` 不能用来判断 ——
    // 前者是 DOM 的，后者是字符串的，那样查出来的全是误报，而一条天天误报的
    // 检查等于没有检查。
    for (const bad of ['opfs-rw-worker', 'store.append(', 'store.truncate(', 'store.remove(']) {
      assert.ok(!js.includes(bad), `导出页不该用到 ${bad}`);
    }
    // 反过来钉一条正的：它确实在用只读那个 worker。
    assert.match(js, /getOpfsWorker/);
  });

  test('**混了账号时给的是这一侧能做的事**，不是命令行的开关', async () => {
    // 解析器那条消息的结尾是「加 --ignore-warnings」——给命令行写的。原样印在
    // 面板上等于让人去找一个不存在的开关。同时**不做**一个「照样合并」的按钮：
    // 那道拦截存在的理由是合并过的 canonical 事后拆不开，而一个就在旁边的按钮
    // 会把「停下来」变成一次点击。
    const js = await read('src/ui/panel/formats.js');
    assert.match(js, /混着 \\d\+ 个账号/, '没有识别那条错误');
    assert.match(js, /到「档案」页/, '没有给出这一侧能做的事');
    // 正常路径已经被账号选择器接管了，这条只剩兜底。
    assert.match(js, /上面已经按账号分开了/);
    assert.ok(!js.includes('ignoreWarnings: true'), '面板上不该有「照样合并」这条路');
  });

  test('**解析告警必须明确展示**，禁止静默忽略', async () => {
    // 静静吞掉会让这一页看起来比实际可靠。混了两个账号尤其要说 ——
    // 合并过的 canonical 事后拆不开。
    const js = await read('src/ui/panel/formats.js');
    assert.match(js, /data\.warnings/);
    assert.match(js, /multiple_accounts/);
    // 认不出来的告警要原样印出去，不能被 `return null` 吃掉。
    assert.match(js, /lines\.push\(JSON\.stringify\(w\)\)/);
  });
});

describe('依赖方向', () => {
  test('formats.js 只 import shared 与 pipeline，不反过来依赖别的标签页', async () => {
    // 面板的依赖是单向的，破了就等于摊成十个文件的 panel.js。
    const js = await read('src/ui/panel/formats.js');
    const local = [...js.matchAll(/from '\.\/([\w-]+)\.js'/g)].map((m) => m[1]);
    // `destination` 与 `shared` 同一档：谁也不 import 别的标签页，两边都只被 import。
    assert.deepEqual(local, ['shared', 'destination'], `formats.js 多依赖了：${local.join('、')}`);
  });

  test('panel.js 显式调用 initFormats / resetFormats', async () => {
    // 「模块加载 == 面板打开」在拆分之后不再成立，所以每一页都要显式清、显式绑。
    const js = await read('src/ui/panel.js');
    assert.match(js, /import \{ initFormats, resetFormats, loadFormats \}/);
    // 切到这一页时要现扫一遍：库里混了几个账号只有扫过才知道。
    assert.match(js, /'formats'\) loadFormats\(\)/);
    assert.match(js, /^resetFormats\(\);$/m);
    assert.match(js, /^initFormats\(\);$/m);
  });
});

describe('告警怎么显示', () => {
  test('**同一类合成一行**——一个永远有内容的清单没人看', async () => {
    // 实测：一次真实导出出了 41 条 implausible_full，每条一行原始 JSON。
    // 而它们是**永久性的**：那几份档案在生产者 bug 修好之前就写下了假的
    // enumeration: full，而 bundle 是冻结的。也就是说每一次导出都会看到这 41 行，
    // 足够盖住第 42 行真的问题。
    const { warningLines } = await import('../src/ui/panel/formats.js');
    const many = Array.from({ length: 41 }, (_, i) => ({
      type: 'implausible_full', bundle: `b${i % 6}`, route_key: 'interest.movie.collect',
      claimed: 1336, captured: 15,
    }));
    const lines = warningLines(many);
    assert.equal(lines.length, 1, `41 条应该合成 1 行，实际 ${lines.length} 行`);
    assert.match(lines[0], /41 处/);
    assert.match(lines[0], /6 份档案/);
    // **必须说清它不代表这次少了东西**，否则用户会以为导出坏了。
    assert.match(lines[0], /不代表这次导出少了东西/);
  });

  test('**真的覆盖空洞与那个说不通的声明，措辞必须相反**', async () => {
    // implausible_full 是「别信那句声明」，missing_floor_bundle 是「真的缺了一块」。
    // 两者都只是一行 ⚠，措辞是唯一能区分它们的东西。
    const { warningLines } = await import('../src/ui/panel/formats.js');
    const [gap] = warningLines([
      { type: 'missing_floor_bundle', bundle: 'b1', route_key: 'r', missing: 'b0' },
    ]);
    assert.match(gap, /真的缺了一块/);
    assert.match(gap, /导入/, '要给出下一步');
    const [claim] = warningLines([
      { type: 'implausible_full', bundle: 'b1', route_key: 'r', claimed: 1336, captured: 15 },
    ]);
    assert.ok(!/真的缺了一块/.test(claim), '两条的措辞不能混起来');
  });

  test('**未识别的告警类型每条单独成行展示**，禁止折叠收纳为「其他」', async () => {
    // 上游加一个新类型时，折叠等于把一条我们还不理解的告警藏起来。
    // 难看的东西会被人看见，然后被处理掉。
    const { warningLines } = await import('../src/ui/panel/formats.js');
    const lines = warningLines([
      { type: 'brand_new_thing', a: 1 },
      { type: 'brand_new_thing', a: 2 },
    ]);
    assert.equal(lines.length, 2, '认不出来的不许合并');
    assert.match(lines[0], /brand_new_thing/);
    assert.match(lines[0], /"a":1/);
  });

  test('每一种已知类型都说人话，没有一个漏成 JSON', async () => {
    // 漏掉一种的表现是页面上突然出现一行原始 JSON —— 那正是这次要修的毛病。
    const { warningLines } = await import('../src/ui/panel/formats.js');
    const known = [
      { type: 'multiple_accounts', accounts: ['1', '2'] },
      { type: 'implausible_full', bundle: 'b', route_key: 'r', claimed: 9, captured: 1 },
      { type: 'missing_floor_bundle', bundle: 'b', route_key: 'r', missing: 'a' },
      { type: 'unreadable', capture: 'c1', error: 'x' },
      { type: 'extractor_stale', capture: 'c1', kind: 'broadcast' },
      { type: 'unknown_verdict', verdict: 'weird', capture: 'c1' },
      { type: 'no_owner', capture: 'c1' },
      { type: 'series_extract', capture: 'c1', reason: 'unrecognized_series_container' },
      { type: 'series_time_conflict', subject: 'movie:1', capture: 'c1' },
    ];
    for (const w of known) {
      const [line] = warningLines([w]);
      assert.ok(!line.startsWith('{'), `${w.type} 漏了，印成了 JSON：${line}`);
    }
  });
});

describe('库里混了两个账号', () => {
  const mk = (id, name, n) => Array.from({ length: n }, (_, i) => ({
    bundleId: `${id}-${i}`, dir: `d${id}${i}`,
    manifest: { account: { user_id: id, username: name } },
  }));

  test('按数字 id 分组，改过名不算另一个人', async () => {
    // 与导入那边的 `isOtherAccount` 同一条判据 —— 两处不一致的话，
    // 导得进来的档案导不出去，而两边都不报错。
    const { groupByAccount } = await import('../src/ui/panel/formats.js');
    const entries = [
      ...mk('82160871', 'mewcatcher', 3),
      // 同一个 id、不同用户名：改名，不是别人
      { bundleId: 'x', dir: 'x', manifest: { account: { user_id: '82160871', username: '改了名' } } },
      ...mk('999', 'someone', 1),
    ];
    const { groups, unattributed } = groupByAccount(entries);
    assert.equal(groups.length, 2, `改名被当成了另一个账号：${groups.length} 组`);
    assert.equal(groups[0].entries.length, 4, '按档案数从多到少排');
    assert.equal(groups[0].userId, '82160871');
    assert.equal(unattributed.length, 0);
  });

  test('**认不出账号的不丢掉**，单独列出来', async () => {
    // 没有 manifest 多半是抓到一半被打断的。扔掉它等于因为它残缺而惩罚它，
    // 而残缺恰恰是它最需要被带走的理由（INGESTION.md §2.3）。
    const { groupByAccount } = await import('../src/ui/panel/formats.js');
    const { groups, unattributed } = groupByAccount([
      ...mk('1', 'a', 2),
      { bundleId: 'broken', dir: 'b', manifest: null },
      { bundleId: 'noacct', dir: 'c', manifest: {} },
    ]);
    assert.equal(groups.length, 1);
    assert.equal(unattributed.length, 2, '认不出账号的必须被数出来，不能静静并进某一组');
  });

  test('同一个账号的多份档案归为一个导出对象', async () => {
    const { groupByAccount } = await import('../src/ui/panel/formats.js');
    const { groups } = groupByAccount(mk('1', 'a', 5));
    assert.equal(groups.length, 1);
  });

  test('保留账号昵称，改名或增量时合并昵称', async () => {
    const { groupByAccount } = await import('../src/ui/panel/formats.js');
    const entries = [
      { bundleId: 'b1', dir: 'd1', manifest: { account: { user_id: '123', username: 'mew', nickname: 'MewX' } } },
      { bundleId: 'b2', dir: 'd2', manifest: { account: { user_id: '123', username: 'mew' } } },
    ];
    const { groups } = groupByAccount(entries);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].nickname, 'MewX');
    assert.equal(groups[0].username, 'mew');
  });

  test('选择器与解析器一样取最新非空资料，而不是列表先到的名字', async () => {
    const { groupByAccount } = await import('../src/ui/panel/formats.js');
    const old = { bundleId: '20260701T000000Z-aaaaaa', manifest: {
      account: { user_id: '123', username: 'old', nickname: '旧昵称' },
    } };
    const renamed = { bundleId: '20260801T000000Z-bbbbbb', manifest: {
      account: { user_id: '123', username: 'new', nickname: '新昵称' },
    } };
    const blank = { bundleId: '20260901T000000Z-cccccc', manifest: {
      account: { user_id: '123', username: null, nickname: '  ' },
    } };
    for (const entries of [[old, renamed, blank], [blank, renamed, old]]) {
      const { groups } = groupByAccount(entries);
      assert.equal(groups.length, 1);
      assert.equal(groups[0].username, 'new');
      assert.equal(groups[0].nickname, '新昵称');
    }
  });

  test('**面板上没有「照样合并」这条路**，因为合出来的东西会说谎', async () => {
    // 实测（两个账号一起解析）：产出的 `account` 只有其中一个，而 marks 里两个
    // 账号的记录都在 —— NeoDB 的包会在文件头写着 A 的用户名，装着 B 的记录。
    // 命令行的 --ignore-warnings 还在，给「确实是同一个人的两个号」用。
    const js = await read('src/ui/panel/formats.js');
    assert.ok(!js.includes('ignoreWarnings: true'), '面板上不该有「照样合并」这条路');
    assert.match(js, /entriesFor\(all, selectedAccount\)/, '导出必须走按账号筛过的那批');
  });
});

describe('帮助文档必须覆盖全部功能标签页', () => {
  test('**「各标签页的用途」那张表要盖住每一个标签**', async () => {
    // 这条是被真事逼出来的：加完「导出」页之后，帮助页的三处（使用步骤、标签页
    // 用途表、按钮表）全都还停在原来那五页上，而三处都不会报错——用户点开帮助，
    // 看到的是一份**说这个扩展没有这个功能**的说明书。
    const html = await read('src/ui/panel.html');
    const tabs = [...html.matchAll(/<button data-tab="(\w+)"/g)].map((m) => m[1]);
    assert.ok(tabs.length >= 6, `只找到 ${tabs.length} 个标签，正则大概坏了`);

    const table = helpSection(html, 'tab-purpose');
    const rows = table.slice(0, table.indexOf('</table>'));
    const NAMES = {
      overview: '概览', coverage: '覆盖率', archive: '档案',
      formats: '导出', log: '日志', debug: '调试', help: '帮助',
    };
    const missing = tabs.filter((t) => !rows.includes(`<b>${NAMES[t] ?? t}</b>`));
    assert.deepEqual(missing, [],
      `帮助页的标签页表漏了：${missing.map((t) => NAMES[t] ?? t).join('、')}`);
  });

  test('**按钮表要提到三种产出各自写进哪个目录**', async () => {
    const html = await read('src/ui/panel.html');
    const js = await read('src/ui/panel/formats.js');
    const dirs = [...js.matchAll(/dir: '([^']+)'/g)].map((m) => m[1]);
    const table = helpSection(html, 'buttons');
    const rows = table.slice(0, table.indexOf('</table>'));
    for (const d of dirs) {
      assert.ok(rows.includes(d), `按钮表里没提到 ${d}/`);
    }
  });

  test('**使用步骤要走到「导出」页**，并说清它可以省略而上一步不能', async () => {
    // 「档案没导出就可能永远没了」与「派生数据随时能重算」是这套界面最重要的
    // 一组对比。步骤里把两者摆在一起，读的人才知道哪一步是不能跳的。
    const html = await read('src/ui/panel.html');
    const steps = helpSection(html, 'steps');
    const list = steps.slice(0, steps.indexOf('</ol>'));
    assert.match(list, /「导出」页/, '使用步骤没提到导出页');
    assert.match(list, /此步骤不可省略/, '没说档案那一步不能跳');
    assert.match(list, /此步骤可以省略/, '没说派生数据那一步可以跳');
  });
});

describe('空档案', () => {
  test('**照样导，但卡片不能是绿的**', async () => {
    // 空的导出是正当的——用户点了按钮就该拿到文件。危险的是那张卡片：
    // 一张写着「已导出：6 个文件」的绿卡片，跟一份真有内容的导出长得一模一样，
    // 而空在哪儿要等他传到 NeoDB、看到「导入 0 条」才知道 —— 失败发生在别人的
    // 服务器上，离原因最远的地方。
    const js = await read('src/ui/panel/formats.js');
    assert.match(js, /const empty = records === 0/, '没有判空');
    assert.match(js, /tone-\$\{empty \? 'warn' : 'ok'\}/, '空的时候卡片还是绿的');
    assert.match(js, /导出的是一份空档案/, '标题没说清是空的');
    assert.match(js, /文件已经写出去了，只是内容是空的/, '没说清文件确实写了');
  });

  test('**判据是「九类全空」，不是「标记为 0」**', async () => {
    // 只抓了广播、或者只有几篇日记的档案，都是完全正当的导出。
    // 拿 marks.length === 0 当判据会把它们一起误报成空。
    const js = await read('src/ui/panel/formats.js');
    const m = /const records = ([^;]+);/.exec(js);
    const count = new Function('data', `return (${m[1]});`);
    const old = { marks: [], subjects: [], broadcasts: [], longform: [], doulists: [] };
    assert.equal(count(old), 0, '旧输入允许缺少新增记录类型');
    for (const type of ['marks', 'subjects', 'broadcasts', 'longform', 'doulists', 'albums', 'groupTopics', 'groupJoins', 'profile']) {
      assert.equal(count({ ...old, [type]: [{}] }), 1, `${type} 单独存在不该被报为空档案`);
    }
    assert.ok(m, '找不到那个合计');
    for (const kind of ['marks', 'subjects', 'broadcasts', 'longform', 'doulists']) {
      assert.match(m[1], new RegExp(`data\\.${kind}\\.length`), `合计里漏了 ${kind}`);
    }
  });

  test('**一份档案都没有时，不弹选文件夹**', async () => {
    // 让人选一个文件夹、再告诉他没东西可导，是白白浪费一次点击。
    const js = await read('src/ui/panel/formats.js');
    const emptyAt = js.indexOf('扩展里一份档案都没有');
    const pickerAt = js.indexOf('showDirectoryPicker({');
    assert.ok(emptyAt > 0 && pickerAt > 0);
    assert.ok(emptyAt < pickerAt, '「没有档案」的拦截必须在选文件夹之前');
  });

  test('**先解析再建目录**，半路失败不留一个空文件夹', async () => {
    // 一个空的 doubak-xxx/ 看起来像「导出过了，只是东西不见了」。
    const js = await read('src/ui/panel/formats.js');
    const parseAt = js.indexOf('await parseLibrary({');
    // 目的地在解析之后才开——两种目的地都是：目录那条会建出一个空的 doubak-xxx/，
    // zip 那条会在 OPFS 里留一个半截中转文件。两个都长得像「导出过了，东西不见了」。
    const mkdirAt = js.indexOf('directoryDestination(picked)');
    const zipAt = js.indexOf('await zipDestination({');
    assert.ok(parseAt > 0 && mkdirAt > 0 && zipAt > 0);
    assert.ok(parseAt < mkdirAt, '目录在解析之前就建了');
    assert.ok(parseAt < zipAt, 'zip 的中转文件在解析之前就建了');
  });
});

/**
 * 豆瓣上不公开的日记，卡片上要说。
 *
 * 按下「导出」的人下一步就是把 zip 传到 NeoDB，而包里那份「怎么导入.md」要解压
 * 才看得到。**一句正确的话出现在做决定的人读不到的地方，等于没说**——这个项目
 * 已经为这件事付过一次代价（2026-09-04 那两个对话框）。
 *
 * 这里也是静态检查：真正的失败要在装好的扩展里点开那个标签页、跑完一次导出才看得见。
 */
describe('不公开的日记要出现在导出卡片上', () => {
  /** 造一份 report，只填这条测试关心的部分。 */
  const sum = (restricted, extra = {}) => FORMATS.neodb.summary({
    marks: 1, ratings: 0, comments: 0, tags: 0, reviews: 0, notes: 0, articles: 0,
    collections: 0, shelfLogs: 0, restricted, ...extra,
  }).join('\n');

  test('一篇都没有的时候，不多出一行', () => {
    // 一份永远有条目的清单是没人看的清单。
    assert.doesNotMatch(sum([]), /不公开|被豆瓣锁/);
    assert.doesNotMatch(sum(undefined), /不公开|被豆瓣锁/);
  });

  test('**三栏各说各的** —— 豆瓣锁的、作者藏的、读不出来的', () => {
    // 合成一句话就是拿豆瓣的审查冒充用户的意愿；在这一版里还更糟——
    // 豆瓣锁的那一篇是**按公开导入**的，混在「不对外可见」里说，
    // 会让人以为自己没在往联邦上发东西。
    // 「读不出来」也得单独一栏：它与作者藏的处置看着一样（都收起来），但成因
    // 和下一步完全不同，而且它是唯一一栏用户能自己拨回去的。混进作者那一栏，
    // 用户会以为是自己当年设的。
    const t = sum([
      { title: 'a', by: 'platform' }, { title: 'b', by: 'platform' },
      { title: 'c', by: 'author' }, { title: 'd', by: 'unsure' },
    ]);
    assert.match(t, /2 篇日记是被豆瓣锁成「仅自己可见」的/);
    assert.match(t, /按公开导入/);
    assert.match(t, /1 篇日记你自己在豆瓣上设成了「仅自己可见」/);
    assert.match(t, /1 篇日记读不出在豆瓣上公不公开/);
    assert.match(t, /仅提及者可见/);
  });

  test('**读不出来的那一栏要照实说这一次写成了几**', () => {
    // 卡片上那个选项框能把它拨成「跟其它记录一样」。写死「仅提及者可见」的话，
    // 用户勾了框之后这句话就成了假话——而这张卡片的全部作用就是让他知道
    // 刚才发生了什么。
    const one = [{ title: 'd', by: 'unsure', why: 'legacy' }];
    assert.match(sum(one, { unknownVisibility: 2 }), /写成「仅提及者可见」/);
    assert.match(sum(one, { unknownVisibility: 0 }), /写成跟其它记录一样/);
  });

  test('**读不出来的时候要请人去 GitHub 报一声，别的时候不要**', () => {
    // 碰上的人是唯一能告诉我们的人，而那几页已经如实躺在他的档案里——
    // 改好抽取器重跑就救得回来。但**一句永远在的求助等于没人看的求助**，
    // 所以两个方向都要测。
    assert.match(
      sum([{ title: 'd', by: 'unsure', why: 'unrecognized' }]),
      /github\.com\/Doubak\/doubak-data-parser\/issues/,
    );
    for (const r of [
      [{ title: 'd', by: 'unsure', why: 'legacy' }],
      [{ title: 'c', by: 'author' }],
      [{ title: 'a', by: 'platform' }],
      [],
    ]) assert.doesNotMatch(sum(r), /doubak-data-parser\/issues/);
  });

  test('**公开导入那一句要带上「撤不回来」**', () => {
    // 联邦出去之后别的实例会有副本。这是这张卡片上唯一一个不可逆的后果，
    // 而做这个决定的人只在这里读得到。
    assert.match(sum([{ title: 'a', by: 'platform' }]), /联邦|撤不回来/);
  });

  test('只有一类时不带出空的另一句', () => {
    assert.doesNotMatch(sum([{ title: 'a', by: 'author' }]), /被豆瓣锁/);
    assert.doesNotMatch(sum([{ title: 'a', by: 'platform' }]), /仅提及者/);
  });

  test('认不出是谁设的，跟作者自己藏的一样收起来', () => {
    // 认不出来不等于豆瓣锁的——后者要正面证据，前者什么都没有。
    assert.match(sum([{ title: 'a', by: 'unsure' }]), /仅提及者可见/);
  });

  test('**说清「东西还在你账号里」** —— 不然它读起来像丢了东西', () => {
    // 「不公开」与「不导出」是两件事。收起来的是可见性，不是内容；用户以为那篇
    // 日记根本没导出去的话，他会去做完全不同的事。
    assert.match(sum([{ title: 'a', by: 'author' }]), /照样在你账号里/);
  });
});

/**
 * 「读不出隐私状态」那个选项框。
 *
 * 这是**面板上第一个选项框**——在它之前，整个界面一个 `<input>` 都没有，所有
 * 行为都是写死的。所以这几条钉的不只是这一个控件，还有它周围那套判据：默认
 * 站在安全那一边、平时不露面、露面的时候紧挨着解释它的那句话。
 */
describe('看不出公不公开的那几篇日记，用户可以自己拨', () => {
  test('选项框常驻，而且跟上面那两个单选同属一组', async () => {
    const html = await read('src/ui/panel.html');
    const m = /<label class="opt" id="export-neodb-unknown-row"([^>]*)>/.exec(html);
    assert.ok(m, 'panel.html 里找不到那个选项框');
    // **不许再藏。** 藏的那一版判据是「上一次导出发现了这种日记」，而
    // `unsure` 是**抽取器在解析那一刻的判断，不是档案的属性**：同一批冻住的
    // bundle，扩展升级换了抽取器就可能不再是 unsure。那个条件描述的是
    // 「档案 × 抽取器版本」这个组合，于是升级一次控件就会在用户可能正需要它的
    // 时候消失。（它此前也从没真藏住过——`.opt { display:flex }` 盖掉了 hidden。）
    assert.ok(!/\bhidden\b/.test(m[1]), '这个选项框不许再默认藏起来');
    // 必须在 fieldset 里面：它是「日记导出设置为」这一个问题的子项，不是另一件事。
    const start = html.indexOf('<fieldset class="opt-group">');
    const group = html.slice(start, html.indexOf('</fieldset>', start));
    assert.ok(group.includes('export-neodb-unknown-row'), '得在那一组里面，否则版式上会离得老远');
    assert.match(html, /<input type="checkbox" id="export-neodb-unknown">/);
    // **这句话只许用用户在豆瓣上见过的词，而且要把默认值写在括号里。**
    // 上一版是「读不出隐私状态的那几篇，也按其它记录一样导出（不单独收紧）」——
    // 三处黑话：「隐私状态」他不知道是什么，「按其它记录一样」要先知道其它记录
    // 怎样，「不单独收紧」纯粹是我们的词。
    assert.match(html, /将豆瓣上无法检测私密状态的日记导出成公开状态（默认为私密）/);
    for (const 黑话 of ['不单独收紧', '按其它记录一样', 'visibility']) {
      assert.ok(!m[0].includes(黑话), `选项框的文字里不该有「${黑话}」`);
    }
    // 必须在 NeoDB 那张卡片里、在导出按钮**前面**——决定和动作挨着，
    // 而且是先看见选项再按导出。
    const card = neodbCard(html);
    assert.ok(card.includes('export-neodb-unknown-row'), '得在 NeoDB 那张卡片里');
    assert.ok(
      card.indexOf('export-neodb-unknown-row') < card.indexOf('id="export-neodb"'),
      '得排在导出按钮前面',
    );
  });

  test('**勾上才放开，不勾则不传** —— 默认值只许有一处', async () => {
    // 两个方向的代价差着一个量级：收错了用户在 NeoDB 那一页点一下就改回来，
    // 发错了 Article 联邦出去撤不回来。所以默认必须是收紧的那个——而这个「默认」
    // **只许住在共用那份实现里**。面板这边再兜一个 2 的话，两处各自为政，
    // 改一处不改另一处不会有任何东西报错，而后果是一个宿主收着、另一个发出去。
    const src = await read('src/ui/panel/formats.js');
    assert.match(
      src,
      /\$\('export-neodb-unknown'\)\?\.checked && !\$\('export-neodb-unknown'\)\?\.disabled\s*\n?\s*\? \{ unknownVisibility: 0 \} : \{\}/,
      '勾上且没被禁用才传 0，其余情形整个不传这个键',
    );
    // 面板里任何地方都不许再出现一个 unknownVisibility 的数字兜底。
    assert.doesNotMatch(src, /unknownVisibility\s*(\?\?|:)\s*[12]\b/,
      'formats.js 里不该再写一个默认值');
  });

  test('**共用那份实现的默认值是收紧的那一边**', async () => {
    // 值本身在这里断言一次，而它只有这一个来源——两个宿主都靠不传这个键落到它上面。
    const { UNKNOWN_VISIBILITY_DEFAULT } = await import(
      '../src/vendor/export-adapters/targets/neodb-ndjson.js');
    assert.equal(UNKNOWN_VISIBILITY_DEFAULT, 2, '读不出来的默认必须是仅提及者可见');
  });

  test('**formats.js 严禁包含该控件的动态显隐控制逻辑**', async () => {
    // 显隐一旦跟「上一次导出的结果」挂钩，控件就在描述「档案 × 抽取器版本」这个
    // 组合，而不是用户的数据——升级一次抽取器它就会消失，而那正是用户可能需要它的
    // 时候。常驻反而是诚实的。
    const src = await read('src/ui/panel/formats.js');
    assert.doesNotMatch(src, /export-neodb-unknown-row/,
      'formats.js 不该再碰这一行的显隐');
    assert.doesNotMatch(src, /optRow/);
  });
});

test('**帮助页要讲清日记可见性的四种情形**', async () => {
  // 卡片上写得下的是「发生了什么」，写不下的是「为什么」——而问「为什么我的
  // 日记被收起来了」的人会来帮助页找。这一节缺席的话，那三行 ⚠ 就没有落脚处。
  // 与「加了一个标签页，帮助页三处全没跟上」是同一条：都不会报错。
  const html = await read('src/ui/panel.html');
  const sec = helpSection(html, 'note-visibility');
  assert.ok(sec.length > 200, '帮助页里找不到那一节');
  for (const 要有 of [
    '你自己设成「仅自己可见」',   // 收成仅提及者
    '被豆瓣锁成「仅自己可见」',   // 照常公开——这一条最反直觉，必须写出来
    '读不出来',                   // 默认收起来，可拨
    '影评、书评',                 // 不适用，不是不知道
    'doubak-data-parser/issues',  // 请人报一声
  ]) assert.ok(sec.includes(要有), `帮助页那一节没提到「${要有}」`);

  // **而且不许说它是「碰上了才出现」的。** 那个控件 2026-09-09 改成常驻，帮助页
  // 这一句一直停在旧行为上（2026-09-15 才发现，改导出页布局时读到的）——一份说
  // 控件会自己出现的说明书，配上一个一直在那儿的控件，读者只会以为自己看错了页。
  // 判据钉的是「别再说它会出现」，而不是某一句具体的措辞。
  assert.doesNotMatch(
    sec, /碰上的话卡片上会出现|碰上了才(会)?(出现|显示)/,
    '帮助页又说那个选项框是碰上才出现的 —— 它是常驻的，有测试钉着',
  );
});

/**
 * 「日记导出设置为」那一组单选。
 *
 * 起因是一条真实的用户反馈：日记导入 NeoDB 之后全都公开了，那人花了一个小时
 * 逐篇去锁、去删。而卡片上此前对**普通公开日记**一个字都没说——「日记 4」只是
 * 一个数字，「联邦」二字在整份「怎么导入.md」里只出现一次，还挂在被豆瓣锁掉的
 * 那一篇上。所以这一组不是「多一个开关」，是**把一个不可逆的后果摆到按钮前面**。
 */
describe('日记导出设置为', () => {
  test('常驻、默认公开、两档，且在导出按钮前面', async () => {
    const html = await read('src/ui/panel.html');
    const card = neodbCard(html);
    assert.ok(card.includes('<legend>日记导出设置为</legend>'), '卡片里找不到这一组');
    // **不许藏。** 与那个 unknown 选项框相反：日记是人人都有的东西，藏起来等于
    // 这条反馈里的人第二次也看不见。
    const group = card.slice(card.indexOf('<fieldset class="opt-group">'), card.indexOf('</fieldset>'));
    // **只看开标签。** 上一版扫的是整段，于是段里一句解释 `hidden` 的注释就把它绊倒了
    // ——「这一组藏没藏」是开标签上的一个属性，不是「这段文字里有没有这个词」。
    // 又一次「判据比要守的性质宽」，只是这次是测试自己犯的。
    assert.ok(!/\bhidden\b/.test(/<fieldset[^>]*>/.exec(group)[0]), '这一组不许默认藏起来');
    // 默认是「公开」——保留现状，改的是可见性不是行为。
    assert.match(group, /id="export-neodb-notes-public" checked/);
    assert.doesNotMatch(group, /id="export-neodb-notes-private"[^>]*checked/);
    // 两档，不是三档：在一个不可逆的选择上，每多一档就多一种快速选错的方式。
    assert.equal((group.match(/type="radio"/g) ?? []).length, 2, '两档，不是三档');
    // 那个复选框也在这一组里（它是这个问题的子项），但它是 checkbox 不是第三档。
    assert.equal((group.match(/type="checkbox"/g) ?? []).length, 1);
    assert.ok(card.indexOf('opt-group') < card.indexOf('id="export-neodb"'), '得排在导出按钮前面');
  });

  test('**那句 ⚠ 要说全三件事**：会变成什么、撤不回来、什么不受影响', async () => {
    // 少了第一件，用户不知道日记在 NeoDB 上是一篇会出现在时间线上的东西；
    // 少了第二件，这个选择读起来像随时能改；少了第三件，已经在豆瓣上设成私密的
    // 人会以为自己非选「私密」不可——而那会把他本来就想公开的日记一起收掉。
    const html = await read('src/ui/panel.html');
    const note = /<p class="opt-note">([\s\S]*?)<\/p>/.exec(html)[1];
    assert.match(note, /会变成「文章」/);
    assert.match(note, /联邦/);
    assert.match(note, /无法撤回/);
    assert.match(note, /已经设成私密的日记将不受影响/);
  });

  test('**默认那一边不传值** —— 默认只许住在共用实现里', async () => {
    const src = await read('src/ui/panel/formats.js');
    assert.match(
      src,
      /\.\.\.\(\$\('export-neodb-notes-private'\)\?\.checked \? \{ notesVisibility: 2 \} : \{\}\)/,
      '选「私密」传 2，选「公开」必须整个不传这个键',
    );
    assert.doesNotMatch(src, /notesVisibility\s*(\?\?|:)\s*0\b/, 'formats.js 里不该再写一个默认值');
  });

  test('**HTML 预选的那一档，必须和共用实现的默认值是同一件事**', async () => {
    // 这是这一组唯一一处真正的重复：HTML 里 `checked` 在「公开」上，而共用实现的
    // 默认值是 0。两者对不上的话，界面显示的和实际导出的就是两回事，**而且不报错**。
    const { NOTES_VISIBILITY_DEFAULT } = await import(
      '../src/vendor/export-adapters/targets/neodb-ndjson.js');
    const html = await read('src/ui/panel.html');
    const checked = /id="export-neodb-notes-(public|private)" checked/.exec(html)[1];
    assert.equal(checked === 'public' ? 0 : 2, NOTES_VISIBILITY_DEFAULT,
      '界面预选的那一档与共用实现的默认值对不上');
  });
});

test('**「按公开导入」那句要跟着单选走**，选了私密就不能还那么说', () => {
  // 写死的话，用户选了「私密」之后这句话就成了假话——而这张卡片的全部作用就是
  // 让他知道自己正在把什么重新发出去。这个项目已经栽过三次「消息说错后果」：
  // 封面回退那次、`remote` 数封面那次、「有 5 张图没取到」那次。
  const one = [{ title: '想看的被河蟹的电影', by: 'platform' }];
  const 公开 = FORMATS.neodb.summary({
    marks: 1, ratings: 0, comments: 0, tags: 0, reviews: 0, notes: 0, articles: 0,
    collections: 0, shelfLogs: 0, restricted: one,
  }).join('\n');
  const 私密 = FORMATS.neodb.summary({
    marks: 1, ratings: 0, comments: 0, tags: 0, reviews: 0, notes: 0, articles: 0,
    collections: 0, shelfLogs: 0, restricted: one, notesVisibility: 2,
  }).join('\n');
  assert.match(公开, /按公开导入/);
  assert.match(公开, /撤不回来/);
  assert.doesNotMatch(私密, /按公开导入/, '已经收起来了，不能还说按公开导入');
  assert.doesNotMatch(私密, /撤不回来/, '已经收起来了，不必再吓一次');
  assert.match(私密, /上面选「公开」/, '得告诉他怎么把它重新公开');
});

test('**选择「私密」时禁用该复选框** —— 避免无实际效果的选项误导用户', async () => {
  // 判据链是「每一级只收紧、不放松」，所以选「私密」时勾不勾都是私密。行为是对的，
  // 问题在于那个勾**什么都没做，而它的标签写着「导出成公开状态」**——说了要做某事、
  // 实际什么也不做、还不吭声，正是这个项目反复栽的那一类。
  const src = await read('src/ui/panel/formats.js');
  assert.match(src, /box\.disabled = !!\$\('export-neodb-notes-private'\)\?\.checked/);
  // 两个单选都要挂监听，否则从「私密」拨回「公开」时它解不了禁。
  assert.match(src, /for \(const id of \['export-neodb-notes-public', 'export-neodb-notes-private'\]\)/);
  // **开机时也要同步一次**：否则浏览器恢复表单状态（刷新后 Firefox/Chrome 会记住
  // 单选）时，界面是「私密」而那个勾还是可点的。
  assert.match(src, /syncUnknownEnabled\(\);/);
  // 禁用要看得出来。
  const css = await read('src/ui/panel.css');
  assert.match(css, /\.opt:has\(input:disabled\)/);
  // 只禁不清：替用户把勾清掉是又一次替他拿主意，而他并没有改变那个意愿。
  assert.doesNotMatch(src, /export-neodb-unknown'\)\.checked = false/);
});

/**
 * 三张产出卡片**一张一行**，而且正文不许再吸掉剩余高度。
 *
 * 这两条是同一次报告逼出来的（2026-09-09，原话「each .format-card in a row are
 * having the same height, resulted in the paragraph gap been super big」），
 * 但坏的其实是两件事，量出来的（headless Firefox 截图对比）：
 *
 * ① **正文里裂了个几百像素的洞**：等高布局 ＋ `p { flex: 1 }`，最矮的那两张卡片
 *    把富余高度全塞进了正文那一段里。NeoDB 那张带一整组单选框、高一倍，洞就有那么大。
 * ② **三棵目录树一直是被裁掉的**：`main` 封顶 1000px，三列每列约 300px，而树最宽
 *    的一行要 430px 上下。`.tree` 的 `overflow-x: auto` 上写着「窄面板下让它自己
 *    横向滚」——**那是常态，不是兜底**：没有哪个窗口宽度能让它不裁。而这三棵树
 *    正是「按下去会得到什么」的全部交代。
 *
 * 第②条谁都没报，因为**被裁掉的东西看不出来**：那一行末尾就是没有省略号的截断。
 */
test('产出卡片一张一行，正文不吸高度', async () => {
  const css = await read('src/ui/panel.css');
  const block = css.slice(css.indexOf('.formats {'), css.indexOf('/*', css.indexOf('.format-card a')));

  assert.match(block, /grid-template-columns:\s*1fr;/,
    '又并排了 —— main 封顶 1000px，一并排那三棵目录树就被裁掉，而没人看得出来');
  assert.doesNotMatch(block, /auto-fit|repeat\(/,
    '又用回多列了');
  assert.doesNotMatch(block, /\.format-card p \{[^}]*flex:/,
    '正文又写上 flex —— 那正是「paragraph gap 特别大」的成因');

  // 等高那套东西一起收掉：留着不起作用的规则，下一个人会以为它还在管事。
  assert.doesNotMatch(block, /\.format-card \.btn-row \{[^}]*margin-top:\s*auto/,
    'btn-row 还留着 margin-top:auto —— 一行一张之后它什么都不做');
});

test('**Markdown 导出也要筛掉豆瓣上不公开的东西**', async () => {
  // 这一条是被一次真实的疏漏逼出来的：命令行那边筛选在 `generate.js` 里，而
  // `generate.js` 是 I/O、不在 vendor 名单上——于是判据搬过来了、调用没搬，
  // 扩展这条路照样把私密日记、私密豆列、只有自己看得见的广播写进 Markdown 树。
  // **规则在一个宿主上有、在另一个上没有**，正是最初那条泄漏的同一形状。
  const src = await read('src/pipeline/targets.js');
  assert.match(src, /project\(withoutPrivate\(data, \{ includePrivate \}\)(?:\)|,)/,
    'buildMarkdown 必须先筛再投影');
  assert.match(src, /from '\.\.\/vendor\/site-generator\/private\.js'/,
    '判据必须是搬过来的那一份字节，不许在这儿另写一个');

  // 判据本身也得真的在 vendor 名单里，否则上面那个 import 指向一个会过期的副本。
  const list = await read('tools/sync-vendor.mjs');
  assert.match(list, /'private\.js',/);
});

describe('NeoDB 导出卡片：分品类统计、0 标记告警、保留旧修改与「怎么导入.md」', () => {
  test('NeoDB 汇总展示分品类计数，0 条标记时明确给出 ⚠ 告警', () => {
    const withMarks = FORMATS.neodb.summary({
      marks: 12,
      byCategory: { movie: { marks: 8 }, book: { marks: 4 }, music: { marks: 0 } },
      ratings: 10, comments: 5, tags: 2, reviews: 1, notes: 0, articles: 3, collections: 1, shelfLogs: 0,
      noLink: 2, noStatus: 1, unresolvableLongform: 1, preserveExisting: true,
    }).join('\n');
    assert.match(withMarks, /标记 12 条（电影 8 · 图书 4）/);
    assert.doesNotMatch(withMarks, /没有书影音标记/);
    assert.match(withMarks, /保留 NeoDB 已有旧修改/);
    assert.match(withMarks, /1 篇长文指向 NeoDB 不支持的条目类型/);
    assert.match(withMarks, /2 条标记因作品已被豆瓣删除/);
    assert.match(withMarks, /1 条标记状态无法识别/);

    const zeroMarks = FORMATS.neodb.summary({
      marks: 0, byCategory: {}, ratings: 0, comments: 0, tags: 0,
      reviews: 11, notes: 0, articles: 77, collections: 9, shelfLogs: 0,
    }).join('\n');
    assert.match(zeroMarks, /⚠ 这份导出里没有书影音标记（0 条）/);
  });

  test('「保留 NeoDB 已有旧修改」开关在 NeoDB 卡片上且默认不传值', async () => {
    const html = await read('src/ui/panel.html');
    const card = neodbCard(html);
    assert.match(card, /<input type="checkbox" id="export-neodb-preserve">/);
    assert.ok(card.indexOf('export-neodb-preserve') < card.indexOf('id="export-neodb"'), '应排在导出按钮之前');
    const { PRESERVE_EXISTING_DEFAULT } = await import(
      '../src/vendor/export-adapters/targets/neodb-ndjson.js');
    assert.equal(PRESERVE_EXISTING_DEFAULT, false);
    const src = await read('src/ui/panel/formats.js');
    assert.match(src, /\$\('export-neodb-preserve'\)\?\.checked \? \{ preserveExisting: true \} : \{\}/);
  });

  test('扩展端 buildNeodb 生成的「怎么导入.md」包含完整的 NeoDB 章节与真实计数', async () => {
    const { buildNeodb } = await import('../src/pipeline/targets.js');
    const data = {
      account: { user_id: '1', username: 'u' },
      marks: [{
        medium: 'movie',
        subject: { id: '1', url: 'https://movie.douban.com/subject/1/' },
        revisions: [{ first_observed_at: '2026-12-20T00:00:00+08:00', last_observed_at: '2026-12-20T00:00:00+08:00', fields: { status: 'done', rating: 5, comment: '好' } }],
      }],
      subjects: [{
        medium: 'movie', id: '1', url: 'https://movie.douban.com/subject/1/',
        revisions: [{ fields: { title: '测试电影' } }],
      }],
      longform: [{
        kind: 'review',
        revisions: [{ fields: { title: 'App 评', body: '正文', subject_url: 'https://www.douban.com/app/34872396/', published_at: { iso: '2024-01-01T00:00:00+08:00' } } }],
      }],
      doulists: [],
      broadcasts: [],
      multiRevisionMarks: 0,
      subjectOf: (m) => (m.subject?.id === '1' ? {
        medium: 'movie', id: '1', url: 'https://movie.douban.com/subject/1/',
        revisions: [{ fields: { title: '测试电影' } }],
      } : null),
    };
    const built = await buildNeodb(data, { preserveExisting: true });
    const guideFile = built.files.find((f) => f.name === '怎么导入.md');
    assert.ok(guideFile, '缺少怎么导入.md');
    const guide = new TextDecoder().decode(guideFile.bytes);
    assert.match(guide, /## NeoDB/, '怎么导入.md 缺失 NeoDB 章节（targets.js 传参遗漏 { neodb } 回归）');
    assert.match(guide, /\*\*1 条标记\*\*/);
    assert.match(guide, /保留 NeoDB 已有旧修改/);
    assert.match(guide, /1 篇长文挂在 NeoDB 不支持的条目类型上/);
  });
});
