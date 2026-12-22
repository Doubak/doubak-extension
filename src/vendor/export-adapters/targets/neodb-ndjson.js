/* 【自动同步，请勿手改】来自 doubak-export-adapters 的 src/targets/neodb-ndjson.js
 * 改动请在那个仓库里做，然后运行 node tools/sync-vendor.mjs。
 * 理由见 tools/sync-vendor.mjs：两份实现对同一段输入得出不同结论，只是早晚的事。
 */
/**
 * canonical → NeoDB 的 **NDJSON 归档**导入包。
 *
 * ## 为什么又多了一种 NeoDB 产出
 *
 * NeoDB 的维护者在 PR 里说得很直接：
 *
 * > 旧的CSV格式只是为了兼容NiceDB和Doufen，限制太多了。
 *
 * 也就是说 CSV 不只是「旧」，它是为了兼容另外两个工具留下的一层壳。而 NDJSON 是
 * NeoDB 自己导出、自己导入的格式，能装下 CSV **结构上装不下**的东西。拿真实的
 * 2950 条标记量过：
 *
 *   豆列 → Collection          CSV 没有这一档            6 份、134 条
 *   不挂作品的日记 → Article    CSV 的笔记必须挂条目       5 篇长文里的 3 篇
 *   状态历史 → ShelfLog        CSV 一条记录只有一行       2519 条带日期的事件
 *   每条记录各自的可见性        CSV 只有一个全局设置       1 份私密豆列
 *
 * 最后一样才是真正要紧的：豆瓣只存当前状态，**但广播是发出去那一刻就冻住的**，
 * 所以 3411 条广播里藏着一条 想看 → 在看 → 看过 的时间线，还带着当时打的星。
 * 2373 个作品有这样的历史，其中 678 个状态变过不止一次——**这是豆瓣自己都不再
 * 保留的东西**，而这个项目的导出路径里没有第二样能表达它。默认就带上，`--no-shelf-history` 关掉。
 *
 * ## 形状全部是读 `journal/importers/ndjson.py` 定的
 *
 * 老规矩：读导入器的源码，别读它的文档。下面五个坑每一个都是静默的——写错了照样
 * 是合法 JSON、照样解析通过、照样不报错，只是什么都没导进去。
 *
 * 1. **`ShelfLog` 的形状跟其他记录都不一样。** 它读顶层的 `item` / `status` /
 *    `timestamp`，不是 `content.withRegardTo` / `content.status` /
 *    `content.published`。其他每一种记录都是后者。
 * 2. **`ShelfMember` 上没有标签这一项。** CSV 是把标签挤在标记那一行里的，
 *    NDJSON 不从那儿读——`import_shelf_member` 只看 status / published /
 *    withRegardTo / progress。不单独出 `Tag` + `TagMember`，换个格式就等于
 *    丢掉 712 个标签，而且一声不吭。
 * 3. **`progress` 是三态的。** 键不在 = 不动，`null` = **清掉已有进度**，
 *    有值 = 恢复（`restore_progress` 的注释里写着为什么）。豆瓣不记「读到第几页」，
 *    所以这个键必须**整个不写**——写 `null` 会抹掉用户在 NeoDB 上手工填的进度。
 * 4. **这条路上没有 ISBN / IMDb 的 `info` 兜底。** `parse_catalog` 调的是
 *    `get_item_by_info_and_links("", "", links)`——标题空、info 空，只靠 URL。
 *    CSV 那边还能靠 `info` 列里的 `isbn:` 找回一本豆瓣页面已经没了的书，
 *    这边不能。**这是一处真实的倒退**，所以它写在报告里，也写在 README 里。
 * 5. **`_PREFERRED_SITES` 里 IMDb 排在豆瓣前面**，所以照旧把 IMDb 链接放进
 *    `external_resources`——既是提高匹配率，也是替「豆瓣哪天打不开」做准备。
 *
 * ## 故意不做的事
 *
 * - **不出 `actor.ndjson`。** `process_actor` 会拿归档里的名字和简介去覆盖目标
 *   账号的身份。带上它等于用豆瓣数据悄悄改写用户的 NeoDB 个人资料——一次导入的
 *   副作用不该是「你的昵称变了」。
 * - **不出 `attachments/`。** 图片字节在 WARC 里，这个工具只读 canonical 而且
 *   不联网。长文正文里的图片链接原样留着（指向豆瓣的 CDN），但没有随包搬运。
 * - **不写 `posts`。** 上游的 `import_post` 是个空函数，广播变不成嘟文。
 * - **不导出相册与小组。** NeoDB 是文化条目与书架标记系统，无个人相册与小组社区
 *   实体模型（豆列中若包含小组/照片/人物也会被筛出至旁挂清单）。这部分数据保留在
 *   canonical NDJSON 与 Markdown 静态站点中。
 *
 * ## 可见性：NDJSON 这条路上表单里没有这个选项，所以只能写在文件里
 *
 * `import_*` 每一处都是 `data.get("visibility", self.metadata.get("visibility", 0))`
 * ——记录上没有这个键时，用的是任务上的那个。CSV 那边任务上的值来自上传表单里
 * 的三个单选框；**NDJSON 这边没有那三个单选框**：`data.html` 里检测到 ndjson 就把
 * `visibility_settings` 整个隐藏，于是 `request.POST.get("visibility", 0)` 恒为 0。
 *
 * 也就是说：什么都不写 = 全部公开，而且用户在界面上没有别的选择。所以这里给出
 * `--visibility`，把这个选择挪回文件里——**文件能表达表单表达不了的东西**，
 * 这跟私密豆列是同一条理由。
 *
 * 默认仍然是不写（= 公开）：豆瓣的标记本身没有可见性这一说，档案里也没有这个字段，
 * 替用户猜一个「仅关注者可见」出来是无中生有。唯一自己拿主意的地方是**私密豆列
 * → 2**（仅提及者可见，NeoDB 里最接近私密的一档）——那是档案确实知道的一件事，
 * 而且方向是收紧，不是放开。
 */

import { csv } from '../csv.js';
import { fieldsOf } from '../record.js';
import { classify, identifiers } from '../classify.js';

/** canonical 的状态 → NeoDB 的 ShelfType。豆瓣没有「弃了」，所以 dropped 用不上。 */
const SHELF = { wish: 'wishlist', doing: 'progress', done: 'complete' };

/**
 * 目标分类 → NeoDB 条目的 AP 类型名（`Item.ap_object_type` 就是类名）。
 *
 * 导入器**不读这个字段**——`parse_catalog` 只看 `id` 和 `external_resources`。
 * 写它是为了 2040 年有人 `jq` 这个文件的时候看得懂，这就是整个项目的前提。
 */
const AP_TYPE = {
  book: 'Edition',
  movie: 'Movie',
  tv: 'TVShow',
  music: 'Album',
  game: 'Game',
  performance: 'Performance',
};

/** NeoDB 的五个豆瓣站点规则认得的 URL 形状（逐条核对过 `catalog/sites/douban_*.py`）。 */
const RESOLVABLE = [
  /^https?:\/\/movie\.douban\.com\/subject\/\d+\/?$/,
  /^https?:\/\/book\.douban\.com\/subject\/\d+\/?$/,
  /^https?:\/\/music\.douban\.com\/subject\/\d+\/?$/,
  /^https?:\/\/www\.douban\.com\/game\/\d+\/?$/,
  /^https?:\/\/www\.douban\.com\/location\/drama\/\d+\/?[^#]*$/,
];

/**
 * 广播的 `target_type` → canonical 的 medium。别的值（doulist / sns / ilmen / rec /
 * fav / app / board）不是作品，直接跳过。
 *
 * **舞台剧那一档叫 `loc`，不叫 `drama`。** 是量出来的：3411 条广播里
 * `target_type` 一共出现 12 种值，其中根本没有 `drama`，而 `loc` 那 6 条指的是
 * `www.douban.com/location/drama/` 下面的条目（第一条是「音乐剧《剧院魅影》25周年
 * 纪念演出」）。照着 medium 的名字去猜键名，这 6 条会一声不吭地全部漏掉。
 */
const BROADCAST_MEDIUM = {
  movie: 'movie', book: 'book', music: 'music', game: 'game', loc: 'drama', drama: 'drama',
};

/** 长文指向的 URL → 分类，只在那个作品不在档案里时用。 */
function categoryFromUrl(url) {
  if (!url) return null;
  if (url.includes('book.douban.com')) return 'book';
  if (url.includes('music.douban.com')) return 'music';
  if (url.includes('/game/')) return 'game';
  if (url.includes('/location/drama/')) return 'performance';
  if (url.includes('movie.douban.com')) return 'movie'; // 剧集判不了，退回电影
  return null;
}

/** 一行 NDJSON。`undefined` 的键不会进 JSON，正好用来表达「这个键不写」。 */
function line(obj) {
  return `${JSON.stringify(obj)}\n`;
}

/**
 * canonical → NeoDB NDJSON 包。
 *
 * @param {ReturnType<import('../canonical.js').loadCanonical>} data
 * @param {{shelfHistory?: boolean, visibility?: number, generator?: string}} [options]
 *   `shelfHistory` 默认**开**：这段历史豆瓣自己已经不留了，不带走就是永久丢掉。
 *   写错的代价是 NeoDB 上多几行日期不对的历史——不动标记、不发时间线、也不联邦。
 *   `visibility` 默认 0（不写这个键，服务端就是公开）；1 = 仅关注者，2 = 仅提及者。
 * @returns {{files: {name: string, text: string}[],
 *            sidecars: {name: string, text: string}[], report: object}}
 *   `files` 进 zip，`sidecars` 写在 zip 旁边——后者是给人看的，不会被导入。
 */
/**
 * 认不出隐私容器时，让人去报一声的地方。
 *
 * **抽取器在解析器那个仓库里，修也修在那儿**，所以指过去的是它而不是本仓库。
 * 三个界面（CLI、包里那份说明、扩展的导出卡片）共用这一个常量：同一个地址写三遍
 * 必然漂，而漂掉的那一份会把人送到一个空页面。
 *
 * 之所以要主动请人报：`unknown` 几乎只有一个成因——豆瓣改了日记页的结构——而
 * **碰上的人是唯一能告诉我们的人**。那一页已经如实躺在他自己的档案里，改好抽取器
 * 重跑就救得回来；没人报的话，它会一直安静地按不公开处理下去。
 */
export const FEEDBACK_URL = 'https://github.com/Doubak/doubak-data-parser/issues';

/**
 * 读不出隐私状态的日记，默认写成什么可见性。
 *
 * **默认值只许有一处。** 两个宿主（CLI 与扩展面板）都要在「用户没选」的时候用它，
 * 而各自写一个 `2` 的话，改默认值时必然漏掉一个——**漏掉是静默的**：一边收着、
 * 一边发出去，两边都不报错。所以宿主的规矩是「没选就别传这个键」，让这一行说了算。
 *
 * 取 2（仅提及者可见）而不是 0：两个方向的代价差着一个量级——收错了用户在 NeoDB
 * 那一页点一下就改回来，发错了 Article 联邦出去撤不回来。
 */
/**
 * 日记（Article / Note）默认导出成什么可见性。
 *
 * `0` = 跟 `visibility` 那个总基线走，也就是默认公开。**这是刻意保留的现状**：
 * 这份存档存在的理由之一，就是让被豆瓣拿下的日记还有一个能重新说话的地方
 * （见 README〈在豆瓣上「仅自己可见」的日记〉）。改的不是默认值，是**把这个选择
 * 摆到导出按钮前面**——用户至少看得见、也改得动。
 *
 * **只管日记，不管影评书评。** 面板上那个控件写的就是「日记」，而影评书评在豆瓣上
 * 本来就挂在作品页上给所有人看、豆瓣也没给它们私密这个设置——把它们一起收起来，
 * 是拿一个用户没做过的决定去改他的东西。
 */
export const NOTES_VISIBILITY_DEFAULT = 0;

export const UNKNOWN_VISIBILITY_DEFAULT = 2;

/**
 * 保留 NeoDB 已有旧修改（保守增量模式）默认关闭，维持既有全量/多轮同步行为不变。
 * 开启后：仅在跨 revision 确实观测到字段变化时写 `content.updated`，并省略顶层 `Tag` 记录
 * （由 `TagMember` 触发 NeoDB 的 `Tag.objects.get_or_create`），避免首次导入覆盖用户在
 * NeoDB 手动改过的旧条目、豆坟精确到秒的时间戳，或已置顶/私密的同名标签。
 */
export const PRESERVE_EXISTING_DEFAULT = false;

export function buildNeodbNdjson(data, options = {}) {
  const {
    shelfHistory = true, visibility = 0,
    notesVisibility = NOTES_VISIBILITY_DEFAULT,
    unknownVisibility = UNKNOWN_VISIBILITY_DEFAULT,
    preserveExisting = PRESERVE_EXISTING_DEFAULT,
    generator = 'doubak-export-adapters',
  } = options;
  if (typeof preserveExisting !== 'boolean') {
    throw new Error(`preserveExisting 只能是布尔值，收到 ${preserveExisting}`);
  }
  if (![0, 1, 2].includes(visibility)) {
    throw new Error(`visibility 只能是 0（公开）/ 1（仅关注者）/ 2（仅提及者），收到 ${visibility}`);
  }
  if (![0, 1, 2].includes(notesVisibility)) {
    throw new Error('notesVisibility 只能是 0（跟基线走）/ 1（仅关注者）/ 2（仅提及者），'
      + `收到 ${notesVisibility}`);
  }
  if (![0, 1, 2].includes(unknownVisibility)) {
    throw new Error('unknownVisibility 只能是 0（跟基线走）/ 1（仅关注者）/ 2（仅提及者），'
      + `收到 ${unknownVisibility}`);
  }
  /** 0 的时候不写这个键：少一个键，服务端的默认就是公开，两边意思一样。 */
  const vis = visibility === 0 ? undefined : visibility;
  // **`unknownVisibility=0` 的意思是「跟基线走」，不是「一律公开」。** 与豆瓣锁掉
  // 的那一栏用同一个词：基线由 `visibility` 说了算，所以基线本身是 1 的时候，
  // 「不单独收紧」得到的是 1 而不是 0。写成「强制公开」的话，`--visibility=1`
  // 配上它就会把认不出来的那几篇发得**比别的记录还开**，而那是撤不回来的方向。
  // **三级，每一级的 `0` 都是「跟上一级走」，所以每一级只收紧、不放松。**
  //
  //   visibility        所有记录的总基线
  //     └ notesVisibility   日记这一档（影评书评不在内）
  //         └ unknownVisibility   其中「看不出公不公开」的那几篇
  //
  // 写成「强制公开」的话，`--visibility=1` 配上 `--notes-visibility=0` 会把日记发得
  // **比别的记录还开**，而那是撤不回来的方向。同理 `--unknown-visibility=0` 继承的是
  // 日记那一档而不是总基线——否则 `--notes-visibility=2 --unknown-visibility=0`
  // 会让「读不出来」的那几篇比读得出来的日记还公开，正好是反的。
  const notesVis = notesVisibility === 0 ? vis : notesVisibility;
  const unknownVis = unknownVisibility === 0 ? notesVis : unknownVisibility;

  const report = {
    // 说明文件与卡片要照实说「这一份里写成了几」，所以把这次的取值带上。
    notesVisibility,
    unknownVisibility,
    preserveExisting,
    marks: 0,
    ratings: 0,
    comments: 0,
    tags: 0, // 不同的标签名有几个
    tagMembers: 0, // 标签贴在作品上有几次
    reviews: 0,
    notes: 0,
    articles: 0, // 不挂作品的长文，CSV 那边没有去处
    unresolvableLongform: 0, // 长文指向 NeoDB 不支持的条目类型（如豆瓣 App），已改为独立 Article 保留正文
    // 在豆瓣上不公开的长文，逐篇点名（标题 + 是谁让它不公开的）。**要点名而不是
    // 计数**：这两种的方向相反，看的人得能分出「这是我自己藏的」和「这是豆瓣锁的」。
    restricted: [],
    collections: 0,
    collectionItems: 0,
    emptyCollections: 0, // 整份豆列一条都没剩下（里面全是评论/小组之类）
    shelfLogs: 0,
    shelfLogsMerged: 0, // 跟标记自己那条事件是同一件事，并进那一行而不是另开一行
    shelfLogsMergedEmpty: 0, // 同上，但广播什么都没冻住，那一行整个不写
    catalogItems: 0,
    noLink: 0, // 作品在豆瓣被删掉，canonical 里连 URL 都没有
    noDetailPage: 0, // 没读到详情页，电影/剧集分不开，按电影处理
    noMarkedAt: 0, // 没有标记日期，`published` 整个不写
    noStatus: 0, // 状态认不出来，不替用户猜成「想看」
    emptyTags: 0, // 空标签，写进去会变成一个叫「_」的标签
    duplicateTags: 0, // 同一条标记上重复的标签
    privateCollections: 0,
    doulistEntriesDropped: 0, // 不是条目（评论 / 小组 / 人物 / 照片…），收藏单装不下
    doulistEntriesOutsideArchive: 0, // 是条目，但档案里没有——交给 NeoDB 自己去抓
    byCategory: {},
  };

  // ---- catalog 登记处 ------------------------------------------------------
  //
  // 每条 journal 记录靠 `withRegardTo` 指向这里的 `id`，而 `parse_catalog` 把
  // `id` 本身也当成一条匹配用的链接。所以 id 直接用豆瓣 URL：既是键，又是线索。

  /** @type {Map<string, {id: string, type?: string, title?: string, external_resources?: {url: string}[]}>} */
  const catalog = new Map();

  /**
   * 登记一个条目，返回它的 catalog id（也就是那个 URL）。
   * @param {string} url
   * @param {{category?: string, title?: string, imdb?: string|null, isbn?: string|null}} [meta]
   */
  const ref = (url, meta = {}) => {
    if (!catalog.has(url)) {
      const entry = { id: url };
      if (meta.category && AP_TYPE[meta.category]) entry.type = AP_TYPE[meta.category];
      if (meta.title) entry.title = meta.title;
      // NeoDB `parse_catalog` 自 a3b55e4 起会把顶层 `isbn` / `imdb` 拼成 info 兜底查找，
      // 豆瓣图书页失效或暂抓不下来时可靠 ISBN 命中 NeoDB 库里已有版本。
      if (meta.isbn) entry.isbn = meta.isbn;
      if (meta.imdb) entry.external_resources = [{ url: `https://www.imdb.com/title/${meta.imdb}/` }];
      catalog.set(url, entry);
    }
    return url;
  };
  const updatedOf = (record, fields) => changedAt(record, fields, { onlyWhenChanged: preserveExisting });

  const byUrl = new Map();
  for (const s of data.subjects) if (s.url) byUrl.set(s.url, s);
  /** 豆瓣的 subject id 在不同 medium 下会撞号，所以按 id 查只在唯一命中时才算数。 */
  const byId = new Map();
  for (const s of data.subjects) {
    if (!byId.has(s.id)) byId.set(s.id, []);
    byId.get(s.id).push(s);
  }

  // ---- 标记 ---------------------------------------------------------------

  const marksOut = [];
  const ratingsOut = [];
  const commentsOut = [];
  const tagMembersOut = [];
  /** 标签名 → 第一次用到它的时间，用来给 `Tag` 记录一个稳定的次序。 */
  const tagNames = new Set();
  /** 出现在 zip 里的作品，状态历史只给这些作品写。 */
  const markedItems = new Map();

  /** 一条链接都没有的那些。写在 zip 外面——它们不该被导入，只该被看见。 */
  const noLink = [];

  for (const mark of data.marks) {
    const f = fieldsOf(mark);
    const subject = data.subjectOf(mark);
    const sf = subject ? fieldsOf(subject) : null;
    const { category, guessed } = classify(mark.medium, sf);
    if (guessed) report.noDetailPage += 1;

    const url = mark.subject?.url ?? subject?.url ?? null;
    if (!url) {
      // 一条链接都没有 = 作品在豆瓣被删掉，canonical 里连 URL 都没留下。
      // 这一行**注定失败**：NDJSON 这条路只靠 URL 匹配，连 CSV 那边的
      // `info: isbn:…` 兜底都没有，所以比 CSV 更没救。
      //
      // 不再把它塞进 zip：**一条永远会失败的记录，代价不是那一行本身，
      // 是它教会用户忽略失败清单。**
      report.noLink += 1;
      noLink.push([mark.medium, mark.subject?.id ?? '', sf?.title ?? '（档案里也没有标题）',
        SHELF[f.status] ?? '', '条目已被豆瓣删除，canonical 里没有链接，NeoDB 无从定位']);
      continue;
    }

    // 状态是这条记录的全部内容，没有状态就没有东西可写。
    // `import_shelf_member` 自己会把缺失的 status 当成 wishlist，但**替用户
    // 宣称他想看一部作品，跟漏掉这一条不是一个量级的错**——所以挑出来给人看。
    // 实测这份档案 2950 条里 0 条命中，这一条是给别人的档案留的。
    const shelf = SHELF[f.status];
    if (!shelf) {
      report.noStatus += 1;
      noLink.push([mark.medium, mark.subject?.id ?? '', sf?.title ?? '（档案里也没有标题）',
        '', `状态是 ${JSON.stringify(f.status ?? null)}，认不出来；不替你猜一个`]);
      continue;
    }

    const ids = identifiers(sf);
    const item = ref(url, { category, title: sf?.title ?? undefined, imdb: ids.imdb, isbn: ids.isbn });
    const published = f.marked_at?.iso ?? undefined;
    if (!published) report.noMarkedAt += 1;

    marksOut.push(line({
      type: 'ShelfMember',
      visibility: vis,
      metadata: {},
      content: {
        type: 'Status',
        status: shelf,
        published,
        updated: updatedOf(mark, ['status', 'marked_at']),
        withRegardTo: item,
      },
      // `progress` 故意不写。它是三态的，`null` 是「清掉已有进度」——
      // 豆瓣不记进度，我们无话可说，那就一个字都别说。
    }));
    report.marks += 1;
    // 状态历史那边要认出「哪条广播就是标记自己那条事件」，所以连状态、日期，
    // 还有标记当前的星和短评一起记——并行时要拿它们垫底，见下面 `mergedMeta`。
    markedItems.set(`${mark.medium}:${mark.subject?.id}`, {
      item, shelf, published, rating: f.rating ? f.rating * 2 : undefined, comment: f.comment ?? undefined,
    });

    const cat = report.byCategory[category] ?? (report.byCategory[category] = { marks: 0 });
    cat.marks += 1;

    if (f.rating) {
      ratingsOut.push(line({
        type: 'Rating',
        visibility: vis,
        metadata: {},
        // 豆瓣 1–5 星 → NeoDB 1–10 分。**永远不写 0**：「没打分」和「打了 0 分」
        // 是两件事，而且 `import_rating` 把 0 当成删除评分。
        content: {
          type: 'Rating',
          best: 10,
          worst: 1,
          value: f.rating * 2,
          published,
          updated: updatedOf(mark, ['rating']),
          withRegardTo: item,
        },
      }));
      report.ratings += 1;
    }

    if (f.comment) {
      commentsOut.push(line({
        type: 'Comment',
        visibility: vis,
        metadata: {},
        content: {
          type: 'Comment',
          content: f.comment,
          published,
          updated: updatedOf(mark, ['comment']),
          withRegardTo: item,
        },
      }));
      report.comments += 1;
    }

    const seenTags = new Set();
    for (const tag of f.tags ?? []) {
      // 标签走独立记录，所以 CSV 那边「标签里有 `|` 会被拆成两个」的问题
      // 在这条路上根本不存在——那是 `parse_tags` 按竖线切造成的。
      //
      // 空标签丢掉：`Tag.cleanup_title` 会把空串变成字面量 `_`，
      // 于是档案里多出一个叫「_」的标签，而它在豆瓣上并不存在。
      // 同一条标记上重复的标签也只写一次——`update_or_create` 那边虽然幂等，
      // 但产出里出现两条一模一样的记录，只会让人以为数据有问题。
      if (!tag || !tag.trim() || seenTags.has(tag)) {
        if (tag && seenTags.has(tag)) report.duplicateTags += 1;
        else report.emptyTags += 1;
        continue;
      }
      seenTags.add(tag);
      tagNames.add(tag);
      tagMembersOut.push(line({
        type: 'TagMember',
        visibility: vis,
        metadata: {},
        content: { type: 'Tag', tag, published, withRegardTo: item },
      }));
      report.tagMembers += 1;
    }
  }

  // `import_tag` 是 `update_or_create(defaults={visibility, pinned: False})`，会把用户在
  // NeoDB 上已置顶或设私密的同名标签重置。`preserveExisting` 模式下省略顶层 `Tag` 记录，
  // 让 `import_tag_member` 的 `Tag.objects.get_or_create` 只建缺的、不动已有的。
  const tagsOut = preserveExisting
    ? []
    : [...tagNames].map((name) => line({ type: 'Tag', name, visibility: vis, pinned: false }));
  report.tags = tagNames.size;

  // ---- 长文：挂作品的进 Review / Note，不挂的进 Article ---------------------

  const reviewsOut = [];
  const notesOut = [];
  const articlesOut = [];

  for (const piece of data.longform) {
    const f = fieldsOf(piece);
    const published = f.published_at?.iso ?? undefined;
    // **在豆瓣上不公开的日记：作者自己藏的收起来，豆瓣锁掉的照常公开。**
    //
    // 这两种长得一模一样（页面上都写着「仅自己可见」），意思却相反：
    //
    //   作者设的     「别给人看」          → 收成 visibility=2
    //   豆瓣锁的     「它公开过，然后被拿下了」 → **按公开导入**
    //
    // 后一条是档案主人定的（2026-09-07），而它的道理正是这个项目的道理：那篇日记
    // 之所以是「仅自己可见」，**恰恰因为它曾经是公开的**。作者本来就要它公开，
    // 是豆瓣把它关掉的。把它收成私密等于沿用豆瓣的处置，而这份存档存在的全部理由
    // 是让被拿掉的东西还能重新说话——NeoDB 是它今天唯一还能公开说话的地方。
    //
    // **代价照说**：NeoDB 的 Article 会联邦出去，而这是撤不回来的。所以这一条
    // 逐篇印在 CLI、`怎么导入.md` 和扩展的导出卡片上，导入之前看得到；要收起来，
    // `--visibility=2` 一次性收紧全部。
    //
    // `visibility` 的取值：0 公开 / 1 仅关注者 / 2 仅提及者。2 是 NeoDB 最接近
    // 「私密」的一档，与私密豆列走同一条。
    //
    // 收起来那一边的判据是「**不是 public 也不是豆瓣锁的，就收起来**」：`unknown`
    // （豆瓣改版认不出来）和没有这个字段的老 canonical 都归这一边。把「认不出来」
    // 并进「公开」的话，一次导入就能把该拦的全推上联邦——**认不出来不等于豆瓣锁的**，
    // 后者要正面证据（豆瓣自己那条通告），前者什么证据都没有。
    //
    // **`null` 与「缺这个字段」是两件事，这里必须分开看。** canonical 里评论恒为
    // `null`，因为豆瓣压根没给评论这个功能（实测 2 篇评论页上「私密」「仅自己」
    // 「可见」一个字都没有，连容器都不存在）——那不是「不知道」，是「不适用」。
    // 把它并进「不知道」的话，每个人的每一篇影评书评都会被收成 visibility=2，
    // 而它们在豆瓣上本来就挂在作品页上给所有人看。
    //
    // 日记那边相反：**缺这个字段的老 canonical 算不公开**。解析器是 0.12.0 才开始
    // 写它的，而两个方向的代价差着一个量级——把公开的收成 visibility=2，用户在
    // NeoDB 上点一下就能改回来；把私密的推上联邦，撤不回来。重跑一次解析器就没这
    // 一栏了。
    // **`platform` 要两个条件同时成立，不能只看 `restricted_by`。** 这一栏是唯一
    // 会被公开导出的「不公开」，所以它的判据必须是正面证据：先判定为 `private`，
    // 而且豆瓣自己那条通告在。只看 `restricted_by` 的话，`unknown` 配上一个
    // `platform`（schema 上合法，我们的解析器不产出，但别的产出方或手改的
    // canonical 可以）就会被当成豆瓣锁的、按公开发出去——正好绕过
    // 「认不出来 ≠ 豆瓣锁的」这条，而绕过的方向是撤不回来的那个方向。
    const 谁定的 = (f.visibility === 'private' && f.restricted_by === 'platform') ? 'platform'
      : f.visibility === 'private' ? 'author' : 'unsure';
    const 不公开 = piece.kind !== 'review' && f.visibility !== 'public';
    // 豆瓣锁的那一份照常走基线（`--visibility` 说了算），不单独收紧。
    const restricted = 不公开 && 谁定的 !== 'platform';
    // **作者自己藏的恒为 2，只有「说不准」那一栏可调。** 作者的意思是明确的，
    // 没有可商量的余地；而「说不准」是我们没读出来，用户比我们更清楚自己那几篇
    // 日记到底公不公开，所以那一栏交回给他。开关只在这一栏起作用，就不可能被
    // 用来把一篇**确认是作者藏起来的**日记发出去。
    // 影评书评走总基线（豆瓣没给它们私密这个设置，面板上那个控件也只写「日记」）；
    // 日记走日记那一档。作者自己设成私密的恒为 2，三个开关都动不了它。
    const 本档 = piece.kind === 'review' ? vis : notesVis;
    const pieceVis = !restricted ? 本档 : (谁定的 === 'unsure' ? unknownVis : 2);
    // **报告里两边都点名，连豆瓣锁的那一篇一起。** 它是被公开导出的那一篇，
    // 恰恰更该说——联邦出去撤不回来，而看的人得知道自己正在把什么重新发出去。
    // 带上网址：`unsure` 那一栏的下一步动作是**去看那一页**（多半是豆瓣改了 markup，
    // 解析器的 `note_visibility` 告警里有类名线索），而只报个标题的话，还得先自己
    // 把它找出来。
    // `unsure` 有**两个成因，下一步动作正好相反**，所以必须分开报：`unrecognized`
    // 是豆瓣改了 markup、抽取器认不出隐私容器（重跑解析器救不回来，要改抽取器），
    // `legacy` 是这份 canonical 生成时解析器还没写这三个字段（重跑一次就有了）。
    // 合成一句话必然说错一半，而说错的方向是**让人去做那件做不成的事**——与
    // 站点那边把「缺图」和「图烂了」分开报是同一条。
    if (不公开) {
      report.restricted.push({
        title: f.title ?? '(无标题)',
        by: 谁定的,
        why: 谁定的 !== 'unsure' ? null : (f.visibility === 'unknown' ? 'unrecognized' : 'legacy'),
        url: piece.url ?? null,
      });
    }
    const rawUrl = f.subject_url ?? null;
    const url = resolveLongformUrl(rawUrl, { byUrl, byId });
    const subject = url ? byUrl.get(url) ?? null : null;

    if (!url) {
      // 没有挂作品，或者挂在 NeoDB 不支持的条目类型上（实测遇到 `www.douban.com/app/<id>/`
      // 豆瓣应用评论：硬写进 catalog + Review 在 NeoDB 侧 100% 失败）。降级成独立 Article，
      // 既保留正文不丢字，也不往 zip 里塞注定失败的记录。
      if (rawUrl) report.unresolvableLongform += 1;
      articlesOut.push(line({
        type: 'Article',
        visibility: pieceVis,
        metadata: {},
        cover: null,
        content: {
          type: 'Article',
          name: f.title ?? '',
          summary: '',
          sensitive: false,
          tag: [],
          // 正文是 markdown（解析器对长文开着 preserveListMarkers），
          // 所以走 `source`；`import_article` 只在没有 source 的时候才退回 content。
          source: { content: f.body ?? '', mediaType: 'text/markdown' },
          published,
          updated: updatedOf(piece, ['title', 'body']),
        },
      }));
      report.articles += 1;
      continue;
    }

    const category = subject
      ? classify(subject.medium, fieldsOf(subject)).category
      : categoryFromUrl(url);
    const ids = identifiers(subject ? fieldsOf(subject) : null);
    const item = ref(url, {
      category: category ?? undefined,
      title: subject ? fieldsOf(subject).title ?? undefined : undefined,
      imdb: ids.imdb,
      isbn: ids.isbn,
    });

    if (piece.kind === 'review') {
      reviewsOut.push(line({
        type: 'Review',
        visibility: pieceVis,
        metadata: {},
        content: {
          type: 'Review',
          name: f.title ?? '',
          content: f.body ?? '',
          mediaType: 'text/markdown',
          published,
          updated: updatedOf(piece, ['title', 'body']),
          withRegardTo: item,
        },
      }));
      report.reviews += 1;
    } else {
      notesOut.push(line({
        type: 'Note',
        visibility: pieceVis,
        metadata: {},
        content: {
          type: 'Note',
          title: f.title ?? '',
          content: f.body ?? '',
          sensitive: false,
          published,
          updated: updatedOf(piece, ['title', 'body']),
          withRegardTo: item,
          // progress 同样不写：豆瓣不记「读到第几页」，编一个出来就是无中生有。
        },
      }));
      report.notes += 1;
    }
  }

  // ---- 豆列 → Collection ---------------------------------------------------
  //
  // CSV 那边这一档整个不存在，README 里写着「与其照着猜一个出来，不如明说这一路
  // 没做」。NDJSON 里它是一等公民，于是这句话可以撤了。

  const collectionsOut = [];
  const dropped = [];

  for (const doulist of data.doulists) {
    const f = fieldsOf(doulist);
    const items = [];
    for (const entry of f.items ?? []) {
      const resolved = resolveDoulistEntry(entry, { byUrl, byId });
      if (!resolved) {
        report.doulistEntriesDropped += 1;
        dropped.push([f.title ?? '', entry.category ?? '', entry.url ?? '',
          entry.title ?? '', '不是作品条目，NeoDB 的收藏单装不下']);
        continue;
      }
      if (!resolved.inArchive) report.doulistEntriesOutsideArchive += 1;
      const item = ref(resolved.url, {
        category: resolved.category ?? undefined,
        title: resolved.title ?? undefined,
      });
      // `append_item` 的 docstring 说具名字段要直接传、不要塞进 metadata dict，
      // 照着读会以为这条路不通。但 NeoDB 自己的测试
      // （`test_ndjson_member_note_edit_reindexes_collection`）就是拿
      // `append_item(item, metadata={"note": …})` 写、再读出 `member.note` 的——
      // metadata 这条路正是它自己在用的那条。**又一次：读源码，别读文档。**
      items.push(entry.comment ? { item, metadata: { note: entry.comment } } : { item, metadata: {} });
      report.collectionItems += 1;
    }

    const isPrivate = f.visibility && f.visibility !== 'public';
    if (isPrivate) report.privateCollections += 1;
    // 一条都没剩下的豆列照样写出去：这份单子存在过、叫什么、简介是什么，
    // 本身就是内容。但要数出来——**一个空收藏单看起来像出了错**，
    // 而它其实是「里面 43 项全是别人的影评，收藏单装不下」。
    if (items.length === 0) report.emptyCollections += 1;

    collectionsOut.push(line({
      type: 'Collection',
      // 只有这一处写 visibility：私密豆列 → 2（仅提及者可见）。
      // 档案知道、而上传表单表达不了，而且方向是收紧。
      visibility: isPrivate ? 2 : vis,
      metadata: {},
      collaborative: 0,
      query: null,
      cover: null,
      content: {
        name: f.title ?? '',
        content: f.description ?? '',
        published: firstObservedAt(doulist),
        updated: updatedOf(doulist, ['title', 'description', 'items']),
      },
      items,
    }));
    report.collections += 1;
  }

  // ---- 状态历史（默认开，`--no-shelf-history` 关掉） ------------------------

  const shelfLogsOut = [];
  if (shelfHistory) {
    // 只给 zip 里真的有标记的作品写历史。既是为了 `--sample` 切出来的那份还是
    // 自洽的（`sample()` 不削广播），也是因为**给一个不在这份导出里的作品写历史
    // 是没有意义的**——导入时它连条目都定位不到。
    //
    // ## 标记自己就会生成一条历史，别跟它撞车
    //
    // `import_shelf_member` 走的是 `Mark.update`，里面 `ensure_log_entry()` 按
    // (owner, shelf_type, item, created_time) 建一条 ShelfLogEntry，
    // `_update_log_entry` 再把标记**当前**的短评和评分写进那条的 metadata。
    // 也就是说「作品现在这个状态」这个事件，NeoDB 那边本来就有一行。
    //
    // 而豆瓣的 marked_at **只有日期**（实测 2942 条全是 +08:00 的 00:00:00），
    // 广播带的是真实时刻，两者永远不相等；ShelfLogEntry 的唯一键里带 timestamp，
    // 于是同一件事在页面上排成两行。实测 40 条样本的 54 条历史里有 38 条是这样。
    //
    // 更难看的是**跨天**：00:00+08:00 和当天 22:38+08:00 渲染到 +10 的时区就成了
    // 两个日期，读起来像「隔天又标了一次」。
    //
    // 所以对得上标记那条的广播**不另开一行**，而是写成标记那个时间戳，让
    // `import_shelf_log` 的 update_or_create 正好落到同一行上，把广播冻住的那颗星
    // 和那段短评补进去（`import_funcs` 里 ShelfLog 排在 ShelfMember 后面，所以
    // 补得进去）。结果是一件事一行，而且那一行是**当时**那份快照。
    const seen = new Set();
    /** `item|status` → 并进标记那一行的广播，同一件事有多条时取最晚的。 */
    const merged = new Map();

    for (const b of data.broadcasts) {
      const f = fieldsOf(b);
      if (!f.status || !SHELF[f.status]) continue;
      const medium = BROADCAST_MEDIUM[f.target_type];
      if (!medium) continue; // doulist / sns / ilmen…——不是作品
      const mark = markedItems.get(`${medium}:${f.target_id}`);
      if (!mark) continue;
      const timestamp = f.posted_at?.iso;
      if (!timestamp) continue;
      const status = SHELF[f.status];

      const metadata = {};
      // 广播是**发出去那一刻冻住的**，所以这颗星是「你那天打的分」，
      // 跟标记上那颗（豆瓣每次编辑都覆盖、不留历史）不是同一件事。
      if (f.rating) metadata.rating_grade = f.rating * 2;
      // 被豆瓣截断的正文不写。并进标记那一行时 `defaults` 是**覆盖**语义，
      // 拿一段「…（全文）」去换标记刚写进去的完整短评是净亏。实测这份档案里
      // 带状态的广播 0 条截断，这一条是给别人的档案留的。
      if (f.text && !f.text_truncated) metadata.comment_text = f.text;

      // 是不是标记自己那条事件：同状态 + 同一天。两边都是 +08:00 的字符串，
      // 切前 10 位比就够，不用碰时区。
      const sameEvent = status === mark.shelf && mark.published
        && timestamp.slice(0, 10) === mark.published.slice(0, 10);
      if (sameEvent) {
        const key = `${mark.item}|${status}`;
        const prev = merged.get(key);
        if (!prev || prev.at < timestamp) {
          merged.set(key, { at: timestamp, item: mark.item, status, timestamp: mark.published, frozen: metadata, mark });
        }
        continue;
      }

      // `import_shelf_log` 是按 (owner, item, shelf_type, timestamp) 做
      // update_or_create 的，重复本来无害；这边照样先去重，产出干净一点。
      const key = `${mark.item}|${status}|${timestamp}`;
      if (seen.has(key)) continue;
      seen.add(key);

      shelfLogsOut.push(line({
        // 注意形状：顶层的 item / status / timestamp。
        // 其他每一种记录都是 content.withRegardTo / content.published。
        type: 'ShelfLog',
        item: mark.item,
        status,
        timestamp,
        metadata,
        // `posts` 不写：上游的 import_post 是空函数。
      }));
      report.shelfLogs += 1;
    }

    for (const ev of merged.values()) {
      // 什么都没冻住就整条不写。那一行 NeoDB 已经有了，而且比我们全：
      // 少写一行不会丢东西，写一行空的会——见下面 `defaults` 是覆盖语义。
      if (Object.keys(ev.frozen).length === 0) { report.shelfLogsMergedEmpty += 1; continue; }
      report.shelfLogsMerged += 1;

      // **`defaults={"metadata": …}` 是整块覆盖，不是合并。** 所以只带一颗星的
      // 广播并上去，会把 `_update_log_entry` 刚写进那一行的短评一起抹掉。
      // 拿标记当前的值垫底、广播冻住的值盖在上面：结果正好是「NeoDB 本来会写的
      // 那一行，加上广播替它记住的那一刻」，两边都不丢。
      const metadata = {};
      if (ev.mark.rating !== undefined) metadata.rating_grade = ev.mark.rating;
      if (ev.mark.comment !== undefined) metadata.comment_text = ev.mark.comment;
      Object.assign(metadata, ev.frozen);

      shelfLogsOut.push(line({
        type: 'ShelfLog',
        item: ev.item,
        status: ev.status,
        timestamp: ev.timestamp, // 标记的时间戳，不是广播的——这就是「并进去」
        metadata,
      }));
      report.shelfLogs += 1;
    }
  }

  // ---- 组文件 --------------------------------------------------------------

  report.catalogItems = catalog.size;

  // 表头行。**里面不许有墙上时钟**——`zip.js` 把时间戳钉在 1980-01-01 就是为了
  // 「同一份 canonical 导两次，产物逐字节相同」，表头里塞个 now() 会把这条毁掉。
  // `parse_header` 只要求 `server` 非空，其余它只拿去打日志。
  const header = {
    server: 'doubak.com',
    generator,
    username: data.account?.username ?? '',
    user_id: data.account?.user_id ?? '',
  };

  const catalogText = line(header) + [...catalog.values()].map(line).join('');
  // 次序照 `import_funcs` 的次序写。`process_journal` 先按 type 分桶，所以次序
  // 对导入没影响——是为了这个文件 diff 起来能读。
  const journalText = line(header) + [
    ...tagsOut, ...tagMembersOut, ...ratingsOut, ...commentsOut, ...marksOut,
    ...reviewsOut, ...notesOut, ...collectionsOut, ...shelfLogsOut, ...articlesOut,
  ].join('');

  const files = [
    { name: 'catalog.ndjson', text: catalogText },
    { name: 'journal.ndjson', text: journalText },
  ];

  const sidecars = [];
  if (noLink.length) {
    sidecars.push({
      name: 'neodb-needs-check.csv',
      text: csv(['medium', 'subject_id', 'title', 'status', 'why'], noLink),
    });
  }
  if (dropped.length) {
    sidecars.push({
      name: 'neodb-doulist-needs-check.csv',
      text: csv(['doulist', 'category', 'url', 'title', 'why'], dropped),
    });
  }

  return { files, sidecars, report };
}

/**
 * 一条豆列条目能不能变成 NeoDB 收藏单里的一项。
 *
 * 实测这份档案 6 份豆列共 134 条：58 条压根不是条目（43 篇评论、5 个小组、
 * 5 篇日记、2 个人物、1 张照片、2 个站点），剩下的里只有 7 条能直接对上档案里的
 * 作品 URL。差距几乎全在游戏上：
 *
 * **分类 3114、写成 `www.douban.com/subject/<id>/` 的条目其实是游戏**，而
 * `DoubanGame.URL_PATTERNS` 不认这个形状，它要 `www.douban.com/game/<id>/`。
 * 这个改写是量出来的不是猜的：31 条 id 在档案里的条目里，30 条是游戏、1 条是电影，
 * 而那 30 条在档案里存的 URL 全部是 `www.douban.com/game/<id>/`。
 *
 * 对不上档案、但 URL 形状是 NeoDB 认得的，照样出一行 catalog——NeoDB 会自己去
 * 豆瓣抓，跟它处理没见过的标记是同一套。
 *
 * @param {{url?: string, category?: string, title?: string}} entry
 * @param {{byUrl: Map<string, object>, byId: Map<string, object[]>}} index
 * @returns {{url: string, category: string|null, title: string|null, inArchive: boolean}|null}
 */
function resolveDoulistEntry(entry, { byUrl, byId }) {
  const url = entry.url ?? '';
  if (!url) return null;

  const known = byUrl.get(url);
  if (known) {
    const kf = fieldsOf(known);
    return { url, category: classify(known.medium, kf).category, title: kf.title ?? null, inArchive: true };
  }

  const m = /\/(?:subject|game)\/(\d+)\/?$/.exec(url);
  if (!m) return null;

  // 档案里按 id 唯一命中：直接用档案里存的那个 URL，那是**查出来的**，不是推的。
  const hits = byId.get(m[1]) ?? [];
  if (hits.length === 1 && hits[0].url) {
    const hf = fieldsOf(hits[0]);
    return {
      url: hits[0].url,
      category: classify(hits[0].medium, hf).category,
      title: hf.title ?? null,
      inArchive: true,
    };
  }

  // 档案里没有。分类 3114 + `www.douban.com/subject/` 是游戏，改写成游戏的 URL。
  if (entry.category === '3114' && /^https?:\/\/www\.douban\.com\/subject\/\d+\/?$/.test(url)) {
    return { url: `https://www.douban.com/game/${m[1]}/`, category: 'game', title: entry.title ?? null, inArchive: false };
  }

  // 形状本来就是 NeoDB 认得的，原样交给它。
  if (RESOLVABLE.some((p) => p.test(url))) {
    return { url, category: categoryFromUrl(url), title: entry.title ?? null, inArchive: false };
  }
  return null;
}


/**
 * 把长文的 `subject_url` 规整成 NeoDB 认得的豆瓣条目 URL；认不出来（如豆瓣 App
 * `www.douban.com/app/<id>/`）返回 null，调用方据此降级为独立 Article。
 *
 * @param {string|null} url
 * @param {{byUrl: Map<string, object>, byId: Map<string, object[]>}} index
 * @returns {string|null}
 */
function resolveLongformUrl(url, { byUrl, byId }) {
  if (!url) return null;
  if (RESOLVABLE.some((p) => p.test(url))) return url;
  const known = byUrl.get(url);
  if (known?.url && RESOLVABLE.some((p) => p.test(known.url))) return known.url;
  const m = /\/(?:subject|game)\/(\d+)\/?$/.exec(url);
  if (m) {
    const hits = byId.get(m[1]) ?? [];
    if (hits.length === 1 && hits[0].url && RESOLVABLE.some((p) => p.test(hits[0].url))) {
      return hits[0].url;
    }
  }
  return null;
}

/**
 * 一条记录的**这几个字段**最后一次变成现在这个样子，是什么时候。
 *
 * ## 为什么要有这个东西
 *
 * 上游 2026-08-23 给 NDJSON 加了 `content.updated`，`_is_current` 优先拿它跟目标的
 * `edited_time` 比，比不出来才退回 `created_time` vs `published`。
 *
 * 退回去那条路对豆瓣是**错的**：`marked_at` 是「标记那天」，改短评根本不动它。
 * 于是第一次导完之后，用户在豆瓣上改了短评、重新抓一份、再导一次——`published`
 * 没变，目标的 `created_time` 正好等于它，`_is_current` 判定「目标已经是最新的」，
 * **这次编辑一声不吭地不生效**。
 *
 * ## canonical 恰好能答对，而且是唯一能答对的
 *
 * 一条 revision 是在**字段摘要变了**的时候才产生的。所以从最新那条往回走，只要这几个
 * 字段的摘要跟最新一致就继续走，走到头那条的 `first_observed_at`，就是「这份内容最早
 * 被看见」的时刻——正是 `updated` 要的语义。
 *
 * **不能用 `last_observed_at`**：它每抓一次就变，等于宣称每条记录每次都被编辑过，
 * 于是每次导入都把所有东西重写一遍，`edited_time` 全被推到今天。
 *
 * 按字段而不是按整条记录来判，也是有代价才这么做的：一条标记的 revision 只要任意字段
 * 变了就会新增，所以拿整条记录的时间去当短评的 `updated`，会在只改了评分的时候
 * **谎称短评也编辑过**。摘要是按字段存的，这个精度不用白不用。
 *
 * @param {{revisions?: object[]}} record
 * @param {string[]} fields 这条产出记录真正携带的字段
 * @param {{onlyWhenChanged?: boolean}} [opts]
 *   为 true 时，只在跨 revision 确实观测到变更（`start !== revs[0]`）时返回时间；
 *   首次观测（单条或全程未变）返回 undefined，避免让 NeoDB 误以为老条目在今天被编辑过。
 * @returns {string|undefined} ISO 时间；档案里没有摘要/时间时返回 undefined（那就不写这个键）
 */
function changedAt(record, fields, { onlyWhenChanged = false } = {}) {
  const revs = [...(record?.revisions ?? [])]
    .sort((a, b) => (a.last_observed_at ?? '').localeCompare(b.last_observed_at ?? ''));
  if (revs.length === 0) return undefined;

  /** 一个字段在某条 revision 里的指纹。没有摘要就退回字段值本身。 */
  const sig = (rev, f) => (rev.digests?.[f] !== undefined
    ? `d:${JSON.stringify(rev.digests[f])}`
    : `v:${JSON.stringify(rev.fields?.[f] ?? null)}`);

  const latest = revs[revs.length - 1];
  let start = latest;
  for (let i = revs.length - 2; i >= 0; i -= 1) {
    if (!fields.every((f) => sig(revs[i], f) === sig(latest, f))) break;
    start = revs[i];
  }
  if (onlyWhenChanged && start === revs[0]) return undefined;
  return start.first_observed_at ?? undefined;
}

/** 长文和豆列的 `published`：没有就整个不写，不编一个。 */
/**
 * 一条记录**最早**被看见的时间。
 *
 * 豆列没有「创建时间」这个字段——豆瓣页面上不给——所以拿观测时间当 `published`，
 * 而不是编一个。用最早那次，不用最晚那次，理由是硬的：
 *
 * `import_collection` 认收藏单靠的是 `(owner, title, created_time)`
 * （它自己的 TODO 里就写着这一条），而 `created_time` 就是这里的 `published`。
 * 拿「最后一次观测」当它，**每导一次都会变**，于是第二次导入认不出第一次那份，
 * 直接新建一个同名收藏单。最早那次是钉死的：一条豆列被看见过一回之后，
 * 它就再也不会变了。
 *
 * @param {{revisions?: {first_observed_at?: string}[]}} record
 */
function firstObservedAt(record) {
  let best;
  for (const r of record.revisions ?? []) {
    const at = r.first_observed_at;
    if (at && (!best || at < best)) best = at;
  }
  return best ?? undefined;
}
