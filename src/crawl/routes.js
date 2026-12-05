/**
 * 路线注册表。
 *
 * 设计：DESIGN.md F-03a、§9（v0 范围）
 *
 * 每条路线声明：入口 URL、`intent`、留存等级、翻页方式、枚举方式、安全网、
 * 前置依赖、优先级。**新增一条路线 = 加一条注册项**，不改抓取引擎。
 *
 * ## 每条路线都标了出处
 *
 * `source` 字段记录这条路线的 URL 是怎么来的：
 *
 * - `archive`  —— 在真实旧档案里核对过分页链接，可信
 * - `tofu`     —— 抄自同类实现 doufen-org/tofu，**未经核对**
 * - `unknown`  —— 没有可用来源，需要实地发现
 *
 * 这不是文档洁癖。一份混着「验证过的」与「猜的」URL 的注册表会让人误以为
 * 全都靠谱，而抓错 URL 的代价是白白消耗风控预算。
 *
 * ## 翻页优先跟随页面自己的链接
 *
 * 实测发现前代手搓的电影列表 URL 少了一个 `type=all`——豆瓣自己的分页器
 * 给的是另一套参数。所以：**入口 URL 用模板构造，后续翻页优先跟随页面上
 * 的分页器链接**，构造只作兜底。
 *
 * 这同时符合「绝不相信保存下来的页码，跨会话按内容重新定位」（F-03f）：
 * 跟随页面链接本来就是按内容走。
 */

/** 优先级：数字越小越先抓。按不可替代性排（DESIGN.md F-03d）。 */
export const PRIORITY = {
  IDENTITY: 0, // 身份与声明数量，必须最先
  BROADCAST: 10, // 不可编辑、可静默删除、最时间敏感
  LONGFORM: 20, // 日记、影评书评、读书笔记
  IMAGES: 30, // 用户上传的图
  INTERESTS: 40, // 标记列表
  CATALOG: 90, // 作品详情页，最后
};

/** @param {string} u */
const enc = (u) => encodeURIComponent(u);

/**
 * @typedef {object} RouteDef
 * @property {string} key
 * @property {string} intent
 * @property {'data' | 'assets' | 'catalog'} kind
 * @property {'html' | 'api' | 'asset'} surface
 * @property {number} priority
 * @property {'archive' | 'tofu' | 'unknown'} source
 * @property {'bounded' | 'full'} enumeration
 * @property {'contiguity' | 'contiguity+count'} safetyNet
 * @property {{kind: 'page' | 'start', step: number, first: number}} pagination
 * @property {(p: {username: string, offset: number}) => string} [entryUrl]
 * @property {string[]} [requires]  前置路线，必须先跑到 advanced=true
 * @property {string} [note]
 */

/** 标记列表的三种状态。舞台剧没有 do。 */
const STATUS = /** @type {const} */ (['collect', 'wish', 'do']);

/**
 * 支持的媒介。**这是唯一的一份**——界面上的中文名按它逐条核对
 * （`test/route-names.test.js`），加一种媒介测试会先红。
 */
export const MEDIUMS = /** @type {const} */ (['movie', 'book', 'music', 'game', 'drama']);

/**
 * 各分类标记列表的 URL 构造方式。
 * 参数取自真实档案里页面自己的分页器链接，不是照抄前代的手搓模板。
 */
const INTEREST_URLS = {
  movie: ({ username, offset }) =>
    `https://movie.douban.com/people/${enc(username)}/{status}?start=${offset}` +
    `&sort=time&rating=all&mode=grid&type=all&filter=all`,
  book: ({ username, offset }) =>
    `https://book.douban.com/people/${enc(username)}/{status}?start=${offset}` +
    `&sort=time&rating=all&filter=all&mode=grid`,
  music: ({ username, offset }) =>
    `https://music.douban.com/people/${enc(username)}/{status}?start=${offset}` +
    `&sort=time&rating=all&filter=all&mode=grid`,
  game: ({ username, offset }) =>
    `https://www.douban.com/people/${enc(username)}/games?action={status}&start=${offset}`,
  drama: ({ username, offset }) =>
    `https://www.douban.com/location/people/${enc(username)}/drama/{status}` +
    `?sort=time&start=${offset}&filter=all&mode=grid&tags_sort=count`,
};

/** 各分类支持的状态。 */
const INTEREST_STATUSES = {
  movie: STATUS,
  book: STATUS,
  music: STATUS,
  game: STATUS,
  drama: /** @type {const} */ (['collect', 'wish']), // 实测没有「在看」
};

/** 分类入口页——声明数量与身份都从这里取。 */
const CATEGORY_ENTRY = {
  movie: (u) => `https://movie.douban.com/people/${enc(u)}/`,
  book: (u) => `https://book.douban.com/people/${enc(u)}/`,
  music: (u) => `https://music.douban.com/people/${enc(u)}/`,
  // 游戏与舞台剧没有独立入口页，总数在列表页的 tab 上
  game: (u) => `https://www.douban.com/people/${enc(u)}/games`,
  drama: (u) => `https://www.douban.com/location/people/${enc(u)}/drama/`,
};

/**
 * 构造 v0 的全部路线。
 *
 * @param {object} opts
 * @param {string} opts.username
 * @param {string[]} [opts.mediums]  要抓哪些分类，默认全部六类
 * @param {boolean} [opts.includeCatalog]  是否抓作品详情页
 * @returns {RouteDef[]}
 */
export function buildRoutes({
  username,
  mediums = [...MEDIUMS],
  includeCatalog = true,
  includeCovers = includeCatalog,
  visibility = 'self',
  operatorMode = 'authenticated',
  broadcastReplySnapshot = false,
}) {
  if (!username) throw new Error('缺少 username');
  /** @type {RouteDef[]} */
  const routes = [];

  // ── 身份与声明数量
  routes.push({
    key: 'profile.overview',
    intent: 'profile.overview',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.IDENTITY,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    // **没有 pagination。** 个人主页只有一页——注意 `entryUrl` 压根不收 offset。
    //
    // 原来这里写着 `{kind:'page', step:1, first:1}`，是假的，而且有实际后果：翻页
    // 路线只能靠**停滞检测**或**到达下界**才算走完，而这两件事在一张不翻页的页面上
    // 永远不会发生。于是它抓完唯一那一页之后既没有下一页、也从没被标成走完，收尾时
    // 被记成「有 1 处缺口，原因：aborted」——真实档案里 6 条这样的路线全是如此。
    entryUrl: () => `https://www.douban.com/people/${enc(username)}/`,
    note: '身份确认（数字用户 ID）必须从这里取——多数页面上没有它',
  });

  for (const medium of mediums) {
    if (!CATEGORY_ENTRY[medium]) continue;
    routes.push({
      key: `profile.category_entry.${medium}`,
      intent: `profile.category_entry.${medium}`,
      kind: 'data',
      surface: 'html',
      priority: PRIORITY.IDENTITY,
      source: 'archive',
      enumeration: 'full',
      safetyNet: 'contiguity',
      // 同上：分类入口页只有一页，`entryUrl` 也不收 offset。
      entryUrl: () => CATEGORY_ENTRY[medium](username),
    });
  }

  // ── 广播：唯一真正紧急的东西
  routes.push({
    key: 'broadcast.timeline',
    intent: 'broadcast.timeline',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.BROADCAST,
    source: 'archive',
    // 只走到时间下界，下界以下没看过——下游【不得】据此推断删除
    enumeration: 'bounded',
    safetyNet: 'contiguity',
    pagination: { kind: 'page', step: 1, first: 1 },
    entryUrl: ({ offset }) =>
      `https://www.douban.com/people/${enc(username)}/statuses?p=${offset}`,
    note: '发布后不可编辑、可静默删除、最时间敏感。每页条数不固定（实测 20/21/22）',
  });

  if (operatorMode === 'authenticated') {
    routes.push({
      key: 'broadcast.item',
      intent: 'broadcast.item',
      kind: 'data',
      surface: 'html',
      withCk: false,
      priority: PRIORITY.LONGFORM + 5,
      source: 'archive',
      enumeration: 'bounded',
      safetyNet: 'contiguity',
      ordered: false,
      note: '个人 topic 长广播全文详情页（及本人回复快照开启时的 status 详情页）；匿名视角不可访问',
    });
  }
  if (broadcastReplySnapshot && visibility === 'self' && operatorMode === 'authenticated') {
    routes.push({
      key: 'broadcast.comments_snapshot',
      intent: 'broadcast.comments_snapshot',
      kind: 'data',
      surface: 'api',
      withCk: false,
      priority: PRIORITY.LONGFORM + 5,
      source: 'archive',
      enumeration: 'bounded',
      safetyNet: 'contiguity',
      ordered: false,
    });
  }

  // ── 广播里用户自己上传的图
  //
  // **这是整份档案里最不可替代的一批字节。** 广播本身就「发布后不可编辑、可静默
  // 删除」，图跟着广播一起消失，而删除不留任何痕迹。作品封面丢了还能重抓（豆瓣
  // 还在就有），这些丢了就是丢了。
  //
  // 归 `assets` 而不是 `catalog`：判据是**谁上传的**（规范 §6.6.2）。`catalog-*`
  // 的存在意义是「可以整批 rm」，把本人的照片放进去等于让那条操作变得危险。
  //
  // URL 从已经抓到的广播页里派生，不需要额外的列表页——图藏在一段 `<script>` 的
  // JSON 里（见 classifier 的 `extractStatusPhotos`），且**只取 data-uid 等于本人的
  // 那些**：转发别人的广播会把对方的附图一并渲染在自己的时间线上，实测 149 个附图
  // 条目里有 30 个是别人的。
  routes.push({
    key: 'asset.status_photo',
    intent: 'asset.image.user_upload',
    kind: 'assets',
    surface: 'asset',
    priority: PRIORITY.IMAGES,
    source: 'archive',
    // 图是从广播页派生的，广播走到哪儿就派生到哪儿——本身没有「整份枚举」的概念。
    // 保守起见标 bounded：下游不得据此推断某张图被删了。
    enumeration: 'bounded',
    safetyNet: 'contiguity',
    // 叶子：一张图取不到不该连累其余的。
    ordered: false,
    note: '广播附图中本人上传的原件；可静默删除且无法重抓，优先级仅次于广播本身',
  });

  // ── 本人的长文：日记与评论
  //
  // 按「补不回来的程度」排，这是仅次于广播的一档：**本人写的**，豆瓣一删就没有第二份。
  // 而它此前一条都没抓过——`buildUnverifiedApiRoutes()` 写了四条 Rexxar 接口路线，
  // 有测试、但生产代码里从没被调用过，是死代码。
  //
  // 这里走**普通 HTML 页面**，不走那个未公开的移动端接口。入口 URL 是从真实档案里
  // 的个人主页上读出来的（`content-menu-item` 那一排），判定锚点是对着真实页面量出来的。
  // Rexxar 那份自己的注释就写着「URL 抄自 tofu，未经核对，随时可能变」。
  //
  // 两条路线差别不小，别当成同一种东西：日记**没有声明数量**（`<h1>我的日记</h1>`），
  // 评论有（`<h1>我的评论(2)</h1>`）。也就是说日记这条线的完整性只有连续性证明这一个
  // 信号，没有第二处可以对账。
  for (const [key, path, intent] of /** @type {const} */ ([
    ['note.list', 'notes', 'note.list'],
    ['review.list', 'reviews', 'review.list'],
  ])) {
    routes.push({
      key,
      intent,
      kind: 'data',
      surface: 'html',
      priority: PRIORITY.LONGFORM,
      source: 'archive',
      // 与标记列表同理：整份列表从头走到尾。有下界时 RouteState 会自动降成 bounded。
      enumeration: 'full',
      safetyNet: 'contiguity',
      // **步长取本页条数，不写死。** 手上的真实页面只有 2 条、一页装下、翻页器没出现，
      // 所以每页装几条是未知的。猜大了会跨过中间的条目静默漏抓，而日记连声明数量都
      // 没有，漏了发现不了。见 loop.js `_enqueueNextPage`。
      pagination: { kind: 'start', step: 'items', first: 0 },
      entryUrl: ({ offset }) =>
        `https://www.douban.com/people/${enc(username)}/${path}?start=${offset}`,
      note: '本人写的长文，豆瓣一删就没有第二份；日记列表没有声明数量',
    });

    // 正文页。**列表页上的正文是截断的**——真实页面上那段摘要以 `number=xxx...`
    // 结尾，全文只在正文页里。不接这一条，长文这一档等于只存了标题和摘要。
    //
    // URL 从列表页上原样取（见 classifier 的 `extractDetailLinks`），不拿 id 拼：
    // 手上两条评论样本都是游戏评论、走 www 域，而影评多半在 movie.douban.com。
    routes.push({
      key: `${key.split('.')[0]}.item`,
      intent: `${key.split('.')[0]}.item`,
      kind: 'data',
      surface: 'html',
      // 紧跟在自己的列表页后面：列表页抓到就能派生，没必要等到最后。
      priority: PRIORITY.LONGFORM + 1,
      source: 'archive',
      enumeration: 'full',
      safetyNet: 'contiguity',
      // **没有 pagination**：它是一个集合，URL 来自列表页。与 interest.item 同理，
      // 有 pagination 会让 `ordered` 推导把它判成有序，于是一篇取不到会堵死其余的。
      ordered: false,
      // 长文正文（日记、影评与小组话题正文）在普通增量模式下跳过已有条目，
      // 仅在用户显式选择「重新抓取可以编辑的内容」模式下全部重抓。
      note: '长文全文；列表页上的只是截断摘要。',
    });
  }

  // ── 长文正文里内嵌的图片
  //
  // 与广播附图同一档：**用户自己上传的，删了就没有第二份**，所以归 `assets`。
  //
  // ── 豆列 ──────────────────────────────────────────────────────────────────
  //
  // **值得抓的不是清单，是挂在每条上的「评语」。** 实测三份真实自建豆列 24/25、
  // 9/15、9/12 条带评语，其中一份是带价格和购买渠道的游戏消费流水。其余字段
  // （标题、简介、评分、封面）全是豆瓣的目录数据，随处可得。
  //
  // **只抓自己编的（`doulists/all`），不抓关注的（`doulists/collect`）。**
  // 关注的那半边里，一份 25 条的样本 0 条评语、每条都指向他人的 `/review/`——
  // 那是个纯书签夹，内容属于第三方。而且那一页会混进 `doubanapp/dispatch?uri=
  // /subject_collection/...`，那是豆瓣自己编的榜单，走另一套移动端渲染（实测
  // 一页 1.27 MB）。两者都记在 spec 的 known_unsupported 里。
  //
  // **条目的目标页也不抓**：豆列页自身已经带了标题/简介/评分/封面（都在 `data-*`
  // 属性上），渲染不需要目标页；跟进去抓等于把大量第三方内容拖进档案。
  routes.push({
    key: 'doulist.list',
    // **必须带 ownership。** 「我编的」与「我关注的」是两类完全不同的东西，而
    // intent 是不可恢复的三个字段之一（bundle 一旦有人跑过就冻结）。现在只抓
    // created，但这个后缀今天就得写对。
    intent: 'doulist.list.created',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.LONGFORM + 2,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    // 与日记同理：这一页装几条是未知的（手上样本 6 条，一页装下，翻页器没出现）。
    // 猜大了会跨过中间的条目静默漏抓。
    pagination: { kind: 'start', step: 'items', first: 0 },
    entryUrl: ({ offset }) =>
      `https://www.douban.com/people/${enc(username)}/doulists/all?start=${offset}`,
    note: '自己编的豆列；条目评语是这条路线的全部价值',
  });

  routes.push({
    key: 'doulist.item',
    intent: 'doulist.item',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.LONGFORM + 3,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    // **这一条自己也分页，而且基址是每个豆列各自的。**
    //
    // 与 note.item / interest.item 不同：那两条是叶子，一个 URL 一页完事。豆列
    // 详情页每页 25 条，超过就得翻——实测 25 条的那份，豆瓣自己的翻页器给出
    // `?start=25` 与 `?start=50`。**页长是量出来的，不是猜的**，所以这里可以写死
    // 25（日记那条写不死，因为那边的页长至今未知）。
    //
    // **刻意不给 `entryUrl`。** 有 `entryUrl` 就会被当成种子路线（见 runner 的
    // `seedFrontier`），而这一条的 URL 全部来自索引页——与 note.item / interest.item
    // 同理。翻页改用 `nextPageUrl`，它拿的是**当前这一页自己的地址**。
    pagination: { kind: 'start', step: 25, first: 0 },
    /** @param {{url?: string}} item @param {number} offset */
    nextPageUrl: (item, offset) => {
      const base = String(item?.url ?? '').split('?')[0].replace(/\/+$/, '');
      if (!/\/doulist\/\d+$/.test(base)) return null;
      return `${base}/?start=${offset}`;
    },
    note: '单个豆列的内容页，用户写的评语在这里',
  });

  // 这条路线在 UNRESOLVED_ROUTES 里挂过一阵（`source: 'no_sample'`）——当时手上两篇
  // 真实日记正文里一个 `<img>` 都没有，结构完全未知。拿到样本的路径正是这套设计
  // 想要的：那篇带图日记第一次抓时判不出来、记了失败，**但页面原样进了档案**。
  //
  // 顺带说明为什么不能省：发日记会生成一条广播，广播卡片把配图一起渲染，于是那些图
  // 常常已经被 `asset.status_photo` 顺手抓到了。但编辑日记时加的图不会再生成广播，
  // 广播卡片也只渲染前几张——**靠副作用拿到的东西不算拿到**。
  routes.push({
    key: 'asset.longform_embed',
    intent: 'asset.image.user_upload',
    kind: 'assets',
    surface: 'asset',
    priority: PRIORITY.IMAGES,
    source: 'archive',
    enumeration: 'bounded',
    safetyNet: 'contiguity',
    ordered: false,
    note: '日记/评论/小组讨论正文里内嵌的图；与广播附图同一档，删了就没有第二份',
  });

  // ── 个人相册 ──────────────────────────────────────────────────────────────
  //
  // 个人自建相册属于有界的个人资产（与公共作品相册严格区分）。
  // 索引页每页 18 个相册，翻页使用 ?start=18。
  routes.push({
    key: 'photo.album_list',
    intent: 'photo.album_list',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.IMAGES + 2,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    pagination: { kind: 'start', step: 18, first: 0 },
    entryUrl: ({ offset }) =>
      `https://www.douban.com/people/${enc(username)}/photos?start=${offset}`,
    note: '个人相册列表；每页18个相册',
  });

  // 单个相册照片列表页：URL 来自相册列表页。
  // 每页 18 张照片，翻页使用 ?m_start=18（注意不是 ?start=）。
  routes.push({
    key: 'photo.album',
    intent: 'photo.album',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.IMAGES + 3,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    ordered: false,
    pagination: { kind: 'start', step: 18, first: 0, param: 'm_start' },
    nextPageUrl: (item, offset) => {
      const base = String(item?.url ?? '').split('?')[0].replace(/\/+$/, '');
      if (!/\/photos\/album\/\d+$/.test(base)) return null;
      return `${base}/?m_start=${offset}`;
    },
    note: '单个相册照片列表页，翻页参数为 m_start，每页18张',
  });

  // 个人相册中用户上传的照片原件/大图：由 photo.album 派生。
  routes.push({
    key: 'asset.photo_image',
    intent: 'asset.image.user_upload',
    kind: 'assets',
    surface: 'asset',
    priority: PRIORITY.IMAGES + 1,
    source: 'archive',
    enumeration: 'bounded',
    safetyNet: 'contiguity',
    ordered: false,
    note: '个人相册中用户上传的照片原件/大图；由 photo.album 派生',
  });

  // ── 豆瓣小组 ──────────────────────────────────────────────────────────────
  //
  // 小组主页包含加入小组与发起讨论的声明数量，是结构性总览页。
  routes.push({
    key: 'group.overview',
    intent: 'group.overview',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.LONGFORM + 4,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    entryUrl: () => `https://www.douban.com/group/people/${enc(username)}/`,
    note: '小组个人主页；包含加入小组数与发起讨论数的声明数量',
  });

  // 加入的小组列表：豆瓣将其全部平铺于单张页面（实测 147 个小组一页展示完整）。
  routes.push({
    key: 'group.joins',
    intent: 'group.joins',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.LONGFORM + 5,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    entryUrl: () => `https://www.douban.com/group/people/${enc(username)}/joins`,
    note: '用户加入与管理的小组列表',
  });

  // 用户发布的小组话题列表：每页 50 条，翻页使用 ?start=50。
  routes.push({
    key: 'group.publish',
    intent: 'group.publish',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.LONGFORM + 6,
    source: 'archive',
    enumeration: 'full',
    safetyNet: 'contiguity',
    pagination: { kind: 'start', step: 50, first: 0 },
    entryUrl: ({ offset }) =>
      `https://www.douban.com/group/people/${enc(username)}/publish?start=${offset}`,
    note: '用户发布的小组话题列表；每页50条',
  });

  // 用户发布的小组话题正文：由 group.publish 派生。
  routes.push({
    key: 'group.item',
    intent: 'group.item',
    kind: 'data',
    surface: 'html',
    priority: PRIORITY.LONGFORM + 7,
    source: 'archive',
    enumeration: 'bounded',
    safetyNet: 'contiguity',
    ordered: false,
    note: '用户发布的小组话题正文；由 group.publish 派生',
  });

  routes.push({
    key: 'asset.account_avatar', intent: 'asset.image.account_avatar', kind: 'assets',
    surface: 'asset', priority: PRIORITY.IMAGES, source: 'archive', enumeration: 'bounded',
    safetyNet: 'contiguity', ordered: false, note: '目标账号头像；由 profile.overview 派生',
  });

  // 加入的小组图标：由 group.joins 派生。
  routes.push({
    key: 'asset.group_icon',
    intent: 'asset.image.catalog_thumbnail',
    kind: 'catalog',
    surface: 'asset',
    priority: PRIORITY.CATALOG + 2,
    source: 'archive',
    enumeration: 'bounded',
    safetyNet: 'contiguity',
    ordered: false,
    note: '加入的小组图标；由 group.joins 派生',
  });

  // ── 标记列表
  for (const medium of mediums) {
    const build = INTEREST_URLS[medium];
    if (!build) continue;
    for (const status of INTEREST_STATUSES[medium]) {
      routes.push({
        key: `interest.${medium}.${status}`,
        intent: `interest.list.${medium}.${status}`,
        kind: 'data',
        surface: 'html',
        priority: PRIORITY.INTERESTS,
        source: 'archive',
        // 整份列表从头走到尾，所以「上次有这次没有」是有意义的信号
        enumeration: 'full',
        safetyNet: 'contiguity',
        pagination: { kind: 'start', step: 15, first: 0 },
        entryUrl: (p) => build({ username, offset: p.offset }).replace('{status}', status),
      });
    }
  }

  // ── 作品详情页：受前置依赖门控
  if (includeCatalog) {
    routes.push({
      key: 'interest.item',
      intent: 'interest.item',
      kind: 'catalog', // 单独成段，可整批丢弃
      surface: 'html',
      priority: PRIORITY.CATALOG,
      source: 'archive',
      enumeration: 'full',
      safetyNet: 'contiguity',
      // **没有 pagination。** 作品详情页不分页——它是一个集合，URL 来自标记列表页上
      // 抽出的链接（见 loop.js 的 `_enqueueSubjects`）。
      //
      // 原来这里写着 `pagination: { kind: 'page', ... }`，那是错的，而且有实际后果：
      // `ordered` 由「有没有 pagination」推导，于是这条路线被判成有序，一个作品页
      // 失败会连带堵死其余的——而那正是「叶子失败不该连带」这条规则要保护的路线。
      ordered: false,
      // 必须等广播抓完。不能拿最不可替代的东西去换最可替代的东西。
      requires: ['broadcast.timeline'],
      note: '生成静态站的必要输入，但占档案九成体积；单独成段以便整批丢弃',
    });

    // ── 作品封面图
    //
    // **不抓图正是「备份必须联网才能看」的病根**（DESIGN F-04e）——不抓的话，
    // 档案里每一页的封面都是指向 doubanio.com 的 URL，豆瓣哪天关了就全是叉。
    //
    // 归 catalog 而不是 assets：判据是**谁上传的**，不是长什么样（规范 §6.6.2）。
    // 封面是目录数据，源站还在就能重抓，所以它跟着作品详情页一起走，
    // 一条 `rm catalog-*` 能把两者一并丢掉。
    //
    // 单独一条路线而不是并进 `interest.item`：并进去的话，覆盖率页上那一行的
    // 「已抓 2915」会在一夜之间变成 5800，而那个数字的含义（抓了多少个作品）
    // 没变——一个看起来像 bug 的正确数字。
    routes.push({
      key: 'asset.subject_cover',
      intent: 'asset.image.catalog_thumbnail',
      kind: 'catalog',
      surface: 'asset',
      // 比作品详情页还靠后：封面是从详情页里抽出来的，详情页没抓到就无从谈起。
      priority: PRIORITY.CATALOG + 1,
      source: 'archive',
      enumeration: 'full',
      safetyNet: 'contiguity',
      // 与 interest.item 同理：叶子，一张图失败不该连带其余的。
      ordered: false,
      requires: ['broadcast.timeline'],
      note: '作品详情页上的封面图；没有它，档案里的封面全都指向豆瓣的服务器',
    });
  }

  if (!includeCovers) {
    const at = routes.findIndex((r) => r.key === 'asset.subject_cover');
    if (at >= 0) routes.splice(at, 1);
  } else if (!includeCatalog) {
    routes.push({ key: 'asset.subject_cover', intent: 'asset.image.catalog_thumbnail', kind: 'catalog',
      surface: 'asset', priority: PRIORITY.CATALOG + 1, source: 'archive', enumeration: 'bounded',
      safetyNet: 'contiguity', ordered: false, note: '轻量化模式：保存标记列表里的封面图' });
  }
  const permitted = visibility === 'public'
    ? routes.filter((r) => !['group.publish', 'group.item'].includes(r.key)) : routes;
  return permitted.sort((a, b) => a.priority - b.priority || (a.key < b.key ? -1 : 1));
}

/**
 * 已知存在、但目前**做不了**的路线。
 *
 * 单独列出来而不是塞进 buildRoutes：一条抓不到东西的路线会让覆盖率
 * 报告出现一个永远为 0 的条目，看起来像 bug，实际是「这里还没做」。
 *
 * `source` 说的是为什么做不了：
 *
 * | 取值 | 意思 |
 * |---|---|
 * | `unknown` | **URL 都不知道**，得先实地发现 |
 * | `no_sample` | 知道在哪，但**手上没有一份真实页面**可以量锚点 |
 *
 * `no_sample` 是这个项目的硬约束，不是偷懒：这里每一条选择器都标着「实测」，
 * 凭印象写一套的失败方式是现成的——舞台剧那次抽不到 id，于是停滞检测失效、
 * **第 3 页就停**，而 `contiguous` 还报 true。没有样本就没有锚点，没有锚点就
 * 只能猜，而猜错在这个系统里是静默的。
 */
export const UNRESOLVED_ROUTES = {
};

/**
 * 明确**不支持**的分类。与 `UNRESOLVED_ROUTES` 是两回事：那边是「还没查清」，
 * 这边是「查清了，上游没有了」。两者混在一起，前者会永远显得像个待办。
 *
 * 空着也要留这张表。一条不支持的分类如果只是「代码里没有」，下一个人只会再查一遍
 * ——而查这件事本身要对着真实豆瓣点，是这个项目最贵的一种确认。
 */
export const UNSUPPORTED_CATEGORIES = {
  app: {
    /** 谁量的、什么时候量的。没有这两样，下面那句话过两年就没人敢信。 */
    measuredAt: '2026-08-14',
    reason:
      '豆瓣的移动应用板块已经废弃：标记列表页还打得开，但**所有作品详情页都是 404**。' +
      '也就是说这个分类的目录数据在上游已经没有了，抓下来只会得到一堆 404。' +
      '你自己的标记本身不会因此丢——标记会生成广播，而广播是照抓的（app 类型条目的 ' +
      'data-object-kind=3064）；缺的只是那个已经不存在的作品页。' +
      '这不是「还没做」，是上游没有了，所以不留一条永远抓不到东西的路线。',
  },
};

/**
 * 明确**不做**的路线。与上面两张表各差一格：
 *
 * | 表 | 意思 |
 * |---|---|
 * | `UNRESOLVED_ROUTES` | 还没查清（不知道 URL，或没有样本可量） |
 * | `UNSUPPORTED_CATEGORIES` | 查清了，**上游没有了** |
 * | `UNSUPPORTED_ROUTES` | 查清了，抓得到，**但不在范围内** |
 *
 * 第三格要单列，理由跟前两格分开的理由一样：三者混在一起，「决定不做」会长得
 * 像「还没做」，下一个人于是再查一遍——而这个项目里「查一遍」意味着对着真实
 * 豆瓣去点，是最贵的一种确认。
 */
export const UNSUPPORTED_ROUTES = {
  'asset.album_photo': {
    /** 谁量的、什么时候量的。没有这两样，下面那句话过两年就没人敢信。 */
    measuredAt: '2026-09-06',
    /** 抓得到吗？抓得到——这一格记的是范围决定，不是能力问题。 */
    reachable: true,
    reason:
      '**传进作品相册的照片属于那个条目，不属于你的档案。** 实测这个账号有 17 条广播'
      + '写着「上传了 N 张照片到《寂静之人》的相册」，一共 51 张，其中 46 张的缩略图'
      + '早就躺在已经抓下来的时间线页里——所以这不是「没有样本」，样本一直都在。\n\n'
      + '不抓的判据是**它属于谁**，不是**谁上传的**：上传这个动作是你的，上传的东西'
      + '跟着条目走。所有人都看得见，保留与删除由条目那边决定，注销账号也不必然带走它'
      + '——正是「用户创作内容与目录数据永远不放在一张表里」那条规矩，所以它归目录那一侧。\n\n'
      + '那 17 条广播本身照抓：你写的那句话、日期、指向哪个相册，都是你的。'
      + '不进档案的是那 51 张照片本身。真要留是 enricher 之后的事，甚至不是 enricher。\n\n'
      + '个人相册另说：属于个人资产，相册页面与照片大图已通过 photo.album 与 asset.photo_image 路线支持。',
  },
};

/**
 * 长文与相册路线：URL 来自 tofu，**尚未核对**。
 *
 * 单独放一组并显式标注出处，避免与已核对的路线混在一起。启用前需要实地
 * 确认——移动端 Rexxar 是未公开接口，随时可能变。
 *
 * @param {object} opts
 * @param {string} opts.userId  这些接口用数字 ID，不是用户名
 * @returns {RouteDef[]}
 */
export function buildUnverifiedApiRoutes({ userId }) {
  if (!userId) throw new Error('Rexxar 接口需要数字用户 ID');
  const base = `https://m.douban.com/rexxar/api/v2/user/${enc(userId)}`;
  /** @param {string} key @param {string} path @param {string} intent */
  const api = (key, path, intent) => ({
    key,
    intent,
    kind: /** @type {const} */ ('data'),
    surface: /** @type {const} */ ('api'),
    priority: PRIORITY.LONGFORM,
    source: /** @type {const} */ ('tofu'),
    enumeration: /** @type {const} */ ('full'),
    safetyNet: /** @type {const} */ ('contiguity'),
    pagination: { kind: /** @type {const} */ ('start'), step: 50, first: 0 },
    entryUrl: ({ offset }) => `${base}/${path}?start=${offset}&count=50&for_mobile=1`,
    note: 'URL 抄自 tofu，未经核对。Rexxar 是未公开接口，启用前需实地确认',
  });

  return [
    api('note.list', 'notes', 'note.list'),
    api('review.list', 'reviews', 'review.list'),
    api('annotation.list', 'annotations', 'annotation.list'),
    { ...api('photo.album_list', 'photo_albums', 'photo.album_list'), priority: PRIORITY.IMAGES },
  ];
}

/**
 * 判断一条路线的前置依赖是否已满足。
 *
 * @param {RouteDef} route
 * @param {Set<string>} completedRouteKeys  已达成 advanced=true 的路线
 * @returns {{ready: boolean, waitingFor: string[]}}
 */
export function checkPrerequisites(route, completedRouteKeys) {
  const waitingFor = (route.requires ?? []).filter((k) => !completedRouteKeys.has(k));
  return { ready: waitingFor.length === 0, waitingFor };
}
