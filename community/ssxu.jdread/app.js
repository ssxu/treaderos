// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 京东读书（设备部分）：书架、目录、选章在线看。宿主在共享浏览器里打开京东读书的页面，把正文一段段交过来；
// 这里按“窗口”排版：读到的地方前面留一点（往回翻用）、后面接一些（往后读用），快读完时向宿主要下一段。
// 段存在打包缓存 data:read.pack#<书号哈希>-<章>-<段> 里，不进书库、不占小文件。
// 目录也一样放打包缓存（data:toc.pack#…）：卡上永远只有两个 3 MB 的大文件，不堆小文件。
// JD Read (device half): the shelf, the contents and reading online. The host opens JD Read's pages in the shared
// browser and hands the text over piece by piece; this side lays out a “window” of pieces around the reading spot,
// keeps a little before it (for turning back) and joins more behind as the reader nears the end.

// 多语言：界面文字照旧写中文，用 t() 包起来（只面向中文网站，可以先不翻，老固件没有 os.t 就原样显示）。
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

let shelf = storage.get("shelf", []);        // 宿主书架 [{bookId, title, author, total}]
let extra = storage.get("extra", []);        // 搜索加进来的书（不在宿主书架里的）/ added by search
let opened = storage.get("opened", {});      // bookId → {t, title, author}：在这台机器上打开过 / opened here
let tab = storage.get("tab", 0);             // 0 最近读 1 书架 / 0 recent 1 shelf
let group = 0;                               // 一屏最多 GROUP 本，和 library.books 一样分组 / paged like library.books
let sq = "", sres = [], sbusy = false, askOpen = null;
let packed = storage.get("packed", {});     // bookId → true：打包缓存里有它的封面 / its cover is in the pack cache
let coverBusy = false;
let pos = storage.get("pos", {});            // bookId → {ch, k, off, pct, t}
let rdc = storage.get("rdc", {});            // bookId → {keys: ["章-段"], t}
let rdSize = storage.get("rdSize", 0);       // 这一页的字号（比系统正文字号大几档）
let rdLead = storage.get("rdLead", 2);       // 行距档位
let signedIn = storage.get("signedIn", false);
let grid = storage.get("grid", false);       // 书架用列表还是封面网格
let qr = null;                               // {path, w, h}：登录二维码
let loginTimer = 0;
let page = "list";                           // list | toc | read | login
let cur = null;                              // 正在看的书
let toc = null;                              // {bookId, titles, total}
let tocBack = "list";                        // 目录页按返回回到哪一页 / where the contents' back key goes
let rd = null;                               // 在线看的窗口
let note = "";
let bar = false;                             // 阅读页控制栏开着没有 / is the reader's control bar open
let rdHint = storage.get("rdHint", false);   // 已经说过一次怎么呼出控制栏 / said once how to call the bar
let busy = "";                               // 正在做什么（一行字）
let winSeq = 0;
let ticker = 0;

// 窗口大小：整页正文控制在三四万字以内，排版快。/ Window sizes: keep the laid-out text under ~40k characters.
const BACK = 8000;        // 读到的地方前面留多少字 / Characters kept before the reading spot
const AHEAD = 20000;      // 读到的地方后面备好多少字 / Characters kept ready past the reading spot
const KEEP_SEGS = 10;     // 页面里最多放几段，多了从前面减 / Pieces on the page before the front is dropped
// 一屏最多列这么些本：旧固件一页最多 160 个点按回调，超了书就点不动（和 library.books 一样）。/ At most this many
// books per screen: older firmware allows at most 160 tap callbacks per page.
const GROUP = 120;
const LEADS = ["", N_("紧凑"), N_("适中"), N_("宽松"), N_("很宽")];

// 固件 0.0.36 起才认 tapTurn / text / openAt / ui.page().at；老固件照常显示，只是从读到的段落开始、不能往回翻。
const fwAtLeast = (want) => {
  const v = String(os.info().version || "").split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((v[i] || 0) !== want[i]) return (v[i] || 0) > want[i];
  return true;
};
const readerOpts = fwAtLeast([0, 0, 36]);

for (const [id, p] of Object.entries(pos)) {
  if (!opened[id]) {
    const b = shelf.find((x) => x.bookId === id);
    opened[id] = { t: p.t || 0, title: (b && b.title) || id, author: (b && b.author) || "" };
  }
}

function save() {
  storage.set("shelf", shelf);
  storage.set("extra", extra);
  storage.set("opened", opened);
  storage.set("tab", tab);
  storage.set("packed", packed);
  storage.set("coverTried", coverTried);
  storage.set("pos", pos);
  storage.set("rdc", rdc);
  storage.set("tocIdx", tocIdx);
  storage.set("signedIn", signedIn);
  storage.set("grid", grid);
}

function hashOf(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// 目录放打包缓存里（data:toc.pack#<书号哈希>）：系统把它们追加进两个 3 MB 的大文件，写满一段就轮掉另一段，
// 卡上不堆小文件。但也不能无限堆：最多留 TOC_KEEP 本、总共 TOC_MAX 字节，超了删最久没看过的；书从书单里
// 没了也删。一本的目录一般几万字到几十万字（章节名），所以这两个上限足够放平时在看的几本书。
// The contents go in the pack cache (data:toc.pack#<book hash>): the system appends every entry into two 3 MB
// segment files, so the card never fills up with small ones. But it must not grow without end either: keep at most
// TOC_KEEP books and TOC_MAX bytes, drop the least recently used past that, and drop books no longer on the shelf.
const TOC_KEEP = 60;
const TOC_MAX = 200 * 1024;
let tocIdx = storage.get("tocIdx", {});      // bookId → {t 存的时间, n 字节数} / when cached, how big
const tocKey = (id) => "data:toc.pack#t" + hashOf(id);
function tocRead(id) {
  const s = fs.readText(tocKey(id));
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return v && Array.isArray(v.titles) && v.titles.length ? v : null;
  } catch (e) { return null; }
}
function tocWrite(id, titles, total) {
  const s = JSON.stringify({ titles, total, t: Date.now() });
  fs.writeText(tocKey(id), s);
  tocIdx[id] = { t: Date.now(), n: s.length };
  trimTocs();
}
function dropToc(id) {
  try {
    fs.remove(tocKey(id));
  } catch (e) { /* 已经被系统轮掉了 / already rotated away */ }
  delete tocIdx[id];
}
// 只留现在书单里的书的目录，再按最久没看的删到上限以内。/ Keep only books still on our lists, then trim to the cap.
function cleanTocs() {
  const have = new Set(allBooks().map((b) => b.bookId));
  for (const id of Object.keys(tocIdx)) if (!have.has(id)) dropToc(id);
  trimTocs();
}
function trimTocs() {
  let n = Object.keys(tocIdx).length;
  let bytes = 0;
  for (const id in tocIdx) bytes += tocIdx[id].n || 0;
  if (n > TOC_KEEP || bytes > TOC_MAX) {
    const ord = sortBy(Object.keys(tocIdx), (id) => String(tocIdx[id].t || 0).padStart(15, "0") + id);
    for (let i = 0; i < ord.length; i++) {
      if (n <= TOC_KEEP && bytes <= TOC_MAX) break;
      if (i === ord.length - 1) break;   // 最新那本不删：刚存进去就删掉等于白写一遍 / never delete the one just written
      const id = ord[i];
      const sz = tocIdx[id] ? tocIdx[id].n || 0 : 0;
      dropToc(id);
      bytes -= sz;
      n--;
    }
  }
  save();
}

// 封面的本地路径；没有就是文字封面。/ The cover's local path; without one the grid draws a text cover.
const coverOf = (b) => (packed[b.bookId] ? "data:covers.pack#" + b.bookId : undefined);

// 分批取封面（一次 12 张，打成 zip）；老固件一张一张取。/ Fetch covers in batches (12 per zip); older firmware one by one.
// 宿主没有封面的书（或者这一趟没取到）不能每画一次就重试一遍——5 分钟内不再问，免得刷日志、压图床。
// A book the host has no cover for (or a batch that failed) must not be re-asked on every redraw: leave it alone for
// 5 minutes, so the log and the image host stop being hammered.
const COVER_TTL = 5 * 60e3;
let coverTried = storage.get("coverTried", {});   // bookId → 上次要的时间 / when we last asked
async function fetchCovers(ids) {
  const now = Date.now();
  const want = (ids || []).filter((id) => id && !packed[id] && !(coverTried[id] && now - coverTried[id] < COVER_TTL));
  if (!want.length || coverBusy) return;
  coverBusy = true;
  try {
    if (remote.unpack) {
      const r = await remote.call("covers", { ids: want.slice(0, 12) });
      if (r.blob) {
        await remote.unpack(r.blob, "data:covers.pack");
        // 只标真正取到图的；missing 里的书宿主没有封面，标了也只会画个空块。/ Mark only the ones really
        // fetched; a missing one has no cover and would just draw an empty block.
        for (const id of want.slice(0, 12)) if (!((r.missing || []).indexOf(id) >= 0)) packed[id] = true;
      }
    } else {
      for (const id of want.slice(0, 4)) {
        const r = await remote.call("cover", { bookId: id });
        if (r.blob) { await remote.save(r.blob, "data:covers.pack#" + id); packed[id] = true; }
      }
    }
    for (const id of want.slice(0, 12)) coverTried[id] = now;
    save();
  } catch (e) { /* 下次再试 / try again later */ }
  coverBusy = false;
  draw();
}

// 能打开的书：宿主书架，加上搜索加进来、书架里没有的。/ Everything openable: the host's shelf plus what search added.
function allBooks() {
  const out = shelf.slice();
  for (const b of extra) if (!out.some((x) => x.bookId === b.bookId)) out.push(b);
  return out;
}
const bookById = (id) => allBooks().find((b) => b.bookId === id) || null;

// 最近读：只算在这台机器上打开过的。/ Recently read: only books opened on this device.
function recentBooks() {
  return Object.entries(opened)
    .map(([id, v]) => {
      const b = bookById(id);
      return {
        bookId: id,
        t: v.t || 0,
        title: ((b && b.title) || v.title || id),
        author: (b && b.author) || v.author || "",
        total: (b && b.total) || 0,
      };
    })
    .sort((a, b) => b.t - a.t);
}

// 自然顺序排序：数字补零当键交给引擎排，不用 JS 比较函数（和 library.books 一样）。
const natKey = (x) => String(x).replace(/\d+/g, (d) => d.padStart(10, "0"));
function sortBy(arr, keyOf) {
  const keyed = arr.map((x, i) => keyOf(x) + "\u0000" + String(i).padStart(7, "0"));
  keyed.sort();
  return keyed.map((k) => arr[Number(k.slice(k.lastIndexOf("\u0000") + 1))]);
}

/* ---- 打包缓存里的段 / The pieces in the pack cache ---- */

// data:read.pack#<书号哈希>-<章>-<段>，值 {x 正文, l 这章最后一段, t 章名, w 章字数}。系统会轮换，要当缓存用。
// 一段大约 5000 字。打包缓存的段文件上限 3 MB，写满就要整段重写（卡上最慢的操作），所以自己先按住：一本
// SEG_KEEP 段、一共 BOOK_KEEP 本，差不多 2.4 MB，留在同一条段文件里，不兴师动众。
// A piece is about 5000 characters. The pack's segment file is 3 MB and rewriting a full one is the slowest thing
// on the card, so keep it under our own cap first: SEG_KEEP pieces per book and BOOK_KEEP books, about 2.4 MB.
const SEG_KEEP = 40;
const BOOK_KEEP = 12;
const segKey = (id, ch, k) => "data:read.pack#r" + hashOf(id) + "-" + ch + "-" + k;
function segGet(id, ch, k) {
  const s = fs.readText(segKey(id, ch, k));
  if (!s) return null;
  try {
    const v = JSON.parse(s);
    return { ch, k, text: v.x || "", last: !!v.l, title: v.t || "", words: v.w || 0, co: v.o || 0 };
  } catch (e) {
    return null;
  }
}
function segPut(id, it) {
  fs.writeText(segKey(id, it.ch, it.k), JSON.stringify({ x: it.text, l: it.last ? 1 : 0, t: it.title || "", w: it.words || 0, o: it.co || 0 }));
  const e = rdc[id] || (rdc[id] = { keys: [], t: 0 });
  const key = it.ch + "-" + it.k;
  // 再用过就排到最后：删的时候删真正最久没用的，不删还在窗口里的（不然会刚存进去就被删掉）。
  // A repeat use moves it to the end, so eviction drops what is truly least recently used, not a piece still on screen.
  const at = e.keys.indexOf(key);
  if (at >= 0) e.keys.splice(at, 1);
  e.keys.push(key);
  while (e.keys.length > SEG_KEEP) {
    const [c, k] = e.keys.shift().split("-");
    fs.remove(segKey(id, c, k));
  }
  e.t = Date.now();
  // 最多记 BOOK_KEEP 本，超了整本删掉（最久没看的先删）。/ At most BOOK_KEEP books, the stalest whole book goes.
  const ids = sortBy(Object.keys(rdc), (x) => String(rdc[x].t || 0).padStart(15, "0") + x);
  for (const old of ids.slice(0, Math.max(0, ids.length - BOOK_KEEP))) dropRead(old);
}
function dropRead(id) {
  const e = rdc[id];
  if (!e) return;
  for (const key of e.keys) {
    const [c, k] = key.split("-");
    fs.remove(segKey(id, c, k));
  }
  delete rdc[id];
}

const nextOf = (it) => (it.last ? { ch: it.ch + 1, k: 0 } : { ch: it.ch, k: it.k + 1 });

/* ---- 页面 / Pages ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function dock() {
  const d = [];
  if (page === "toc") d.push({ text: N_("刷新"), icon: "refresh", disabled: !!busy, onTap() { openToc(cur, true); } });
  else if (page === "search") d.push({ text: N_("搜"), icon: "search", disabled: !!sbusy, onTap: openSearch });
  else {
    d.push({ text: N_("搜索"), icon: "search", onTap: openSearch });
    d.push({ text: N_("刷新"), icon: "refresh", disabled: !!busy, onTap() { refresh(true); } });
    d.push({ text: grid ? N_("列表") : N_("封面"), icon: grid ? "list" : "grid", onTap() { grid = !grid; save(); draw(); } });
    d.push({
      text: signedIn ? N_("已登录") : N_("登录"),
      icon: "lock",
      disabled: signedIn,
      onTap: showLogin,
    });
  }
  return d;
}

const TABS = [N_("最近读"), N_("书架")];

function listPage() {
  const body = [];
  head(body);
  // 两个栏：最近读（只算在这台机器上打开过的）和书架。/ Two shelves: recent (opened on this device) and the shelf.
  body.push({ type: "tabs", items: TABS.map((x) => t(x)), value: tab, onChange(i) { tab = i; group = 0; save(); draw(); } });

  const books = tab === 1
    ? sortBy(allBooks(), (b) => natKey(b.title))
    : recentBooks();
  const groups = Math.max(1, Math.ceil(books.length / GROUP));
  if (group >= groups) group = groups - 1;
  const from = group * GROUP;
  const list = books.slice(from, from + GROUP);
  const range = (g) => N_("第 ") + (g * GROUP + 1) + "–" + Math.min(books.length, (g + 1) * GROUP) + N_(" 本");

  if (tab === 1) {
    body.push({ type: "section", text: (signedIn ? "" : N_("没登录 · ") + "") + N_("书架") + " · " + books.length + " 本" });
    if (!books.length) {
      body.push({ type: "text", text: N_("一本都没有。点下面的“刷新”让宿主去取你的书架，或者点“搜索”找一本书加进来。") });
      body.push({ type: "text", text: signedIn ? "" : N_("没登录时先点“登录”，扫一下二维码。") });
    }
  } else {
    body.push({ type: "section", text: N_("最近读") + " · " + books.length + " 本" });
    if (!books.length) body.push({ type: "text", text: N_("还没在这台机器上打开过书。随便点一本书开始读，它就会出现在这里。") });
  }
  if (group > 0) body.push({ type: "row", text: N_("上一组"), value: range(group - 1), chevron: true, onTap() { group--; draw(); } });
  if (grid) {
    body.push({
      type: "grid",
      cells: list.map((b) => ({ text: b.title, badge: markOf(b), image: coverOf(b), onTap() { openBook(b); } })),
    });
  } else {
    for (const b of list) body.push({ type: "row", text: b.title, sub: b.author || "", value: markOf(b), chevron: true, onTap() { openBook(b); } });
  }
  if (group < groups - 1) body.push({ type: "row", text: N_("下一组"), value: range(group + 1), chevron: true, onTap() { group++; draw(); } });
  ui.render({ title: t(N_("京东读书")), back: false, body, dock: dock() }, { keepPage: "list-" + tab });
  const ids = list.map((b) => b.bookId);
  if (ids.some((id) => !packed[id])) setTimeout(() => fetchCovers(ids), 500);
}

// 书架行右边的小字：读到第几章 / 未读。/ The small value on a shelf row: where it was read to, or unread.
// 行右边的小字：下架 / 加密 / 读到第几章 / 未读。/ The small value on a row: delisted / encrypted / chapter read / unread.
function markOf(b) {
  if (b.status === "down") return N_("已下架");
  if (b.status === "enc") return N_("正文加密");
  const p = pos[b.bookId];
  if (p && p.ch != null) return N_("读到第 ") + (p.ch + 1) + " 章";
  return N_("未读");
}

/* ---- 搜索书城 / Searching the store ---- */

async function openSearch() {
  page = "search";
  note = "";
  draw();
  const q = await ui.keyboard({ title: t(N_("搜书城")), value: sq, placeholder: t(N_("书名或作者")) });
  if (q === null) { page = "list"; draw(); return; }
  sq = q.trim();
  if (!sq) { page = "list"; draw(); return; }
  sbusy = true;
  sres = [];
  note = "";
  draw();
  try {
    const r = await remote.call("search", { q: sq });
    sres = r.items || [];
    note = sres.length ? "" : (r.why || N_("没找到。换个词试试。"));
  } catch (e) {
    sres = [];
    note = e.message || N_("搜索失败");
  }
  sbusy = false;
  draw();
}

// 加入书架：只在设备上记着（宿主书架不替你改），之后出现在「书架」栏。/ Add to the shelf: kept on the device
// only, it shows up under 书架.
function addBook(b) {
  if (bookById(b.bookId)) {
    note = N_("已经在书架里了。");
    draw();
    return;
  }
  extra.push({ bookId: b.bookId, title: b.title, author: b.author || "", total: b.total || 0, t: Date.now() });
  save();
  askOpen = b;
  draw();
}

function searchPage() {
  const body = [];
  head(body);
  body.push({ type: "section", text: sq ? N_("搜") + "“" + sq + "”" : N_("搜书城") });
  if (sbusy) body.push({ type: "text", text: N_("正在搜…") });
  if (!sres.length && !sbusy && note) body.push({ type: "text", text: note });
  for (const b of sres) {
    body.push({
      type: "row",
      text: b.title,
      sub: b.author || "",
      value: N_("加入书架"),
      chevron: true,
      onTap() { addBook(b); },
    });
  }
  if (sres.length) body.push({ type: "text", text: t(N_("点一本就加入书架，加完可以直接打开。")) });
  const dialog = askOpen && {
    title: t(N_("已加入书架")),
    text: askOpen.title,
    buttons: [
      { text: t(N_("打开")), primary: true, onTap() { const b = askOpen; askOpen = null; openBook(b); } },
      { text: t(N_("好")), onTap() { askOpen = null; draw(); } },
    ],
  };
  ui.render({ title: t(N_("搜书城")), back: true, body, dock: dock(), dialog }, { keepPage: "search" });
}

function tocPage() {
  const body = [];
  head(body);
  body.push({ type: "section", text: N_("目录") + " · " + (toc.total || 0) + " 章" });
  if (!toc.titles.length) body.push({ type: "text", text: N_("还没取到目录。点下面的“刷新”。") });
  const p = pos[cur.bookId];
  for (let i = 0; i < toc.titles.length; i++) {
    const v = p && p.ch === i ? N_("在读") : p && p.ch > i ? N_("读过") : "";
    body.push({ type: "row", text: toc.titles[i], value: v, chevron: true, onTap() { openOnline(cur, { ch: i, k: 0, off: 0 }); } });
  }
  ui.render({ title: cur.title + " · " + t(N_("目录")), back: true, body, dock: dock() }, { keepPage: "toc" });
}

/* ---- 扫码登录 / Sign in by scanning ---- */

// 让宿主取一张新的登录二维码，存到卡上画出来。手慢扫不完就再点“更新二维码”。
// Ask the host for a fresh QR code and draw it; tap “更新二维码” when it runs out.
async function showLogin() {
  stopLoginPoll();
  page = "login";
  note = "";
  busy = N_("正在取二维码…");
  draw();
  try {
    const r = await remote.call("loginQr");
    await remote.save(r.blob, qrPath);
    qr = { path: qrPath, w: r.w || 147, h: r.h || 147 };
    note = "";
  } catch (e) {
    qr = null;
    note = e.message || N_("取不到二维码");
  }
  busy = "";
  draw();
  startLoginPoll();
}

const qrPath = "data:qr.png";

// 每几秒看一眼宿主上的登录状态；扫成功了就去取书架。/ Poll the host; once signed in, go get the shelf.
function startLoginPoll() {
  stopLoginPoll();
  loginTimer = setInterval(async () => {
    if (page !== "login") return stopLoginPoll();
    try {
      const s = await remote.call("loginState");
      if (s.signedIn) {
        stopLoginPoll();
        signedIn = true;
        save();
        page = "list";
        refresh(true);   // 刚登录，书架重新拿一次，免得还是上一个人的
      }
    } catch (e) { /* 下次再看 / look again next time */ }
  }, 3000);
}
function stopLoginPoll() {
  if (loginTimer) clearInterval(loginTimer);
  loginTimer = 0;
}

function loginPage() {
  const body = [];
  head(body);
  body.push({ type: "section", text: N_("登录京东读书") });
  if (!qr) {
    body.push({ type: "text", text: note || N_("点下面的“更新二维码”，会显示一张新的二维码。") });
  } else {
    body.push({ type: "text", text: t(N_("用手机上的京东 APP 扫这个二维码，在手机上确认。二维码几分钟就过期，过期了点下面的“更新二维码”。")) });
    // 二维码是黑白的，放大画得清楚一点（屏幕上一张 20 多毫米见方的码最好扫）。
    const s = Math.max(1, Math.min(3, Math.floor(400 / qr.w)));
    body.push({
      type: "canvas",
      width: qr.w * s,
      height: qr.h * s,
      sheet: qr.path,
      cell: qr.w,
      scale: s,
      bg: 15,
      ops: [{ tile: 0, x: 0, y: 0 }],
    });
    body.push({ type: "text", text: t(N_("扫好了就等着，这里会自动跳走。")) });
  }
  ui.render({
    title: t(N_("登录")),
    back: true,
    body,
    dock: [
      { text: N_("更新二维码"), icon: "refresh", disabled: !!busy, onTap: showLogin },
    ],
  }, { keepPage: "login" });
}

function draw() {
  if (page === "search") searchPage();
  else if (page === "style") stylePage();
  else if (page === "read" && rd) readPage();
  else if (page === "login") loginPage();
  else if (page === "toc" && cur) tocPage();
  else listPage();
}

/* ---- 取书架、目录 / Fetching the shelf and the contents ---- */

// fresh：非要重新去网站拿一次（用户点了“刷新”）。平时先用存着的。
async function refresh(fresh) {
  if (busy) return;
  busy = N_("正在取书架…");
  draw();
  try {
    const r = await remote.call("shelf", { fresh: !!fresh });
    shelf = r.books || [];
    cleanTocs();
    if (fresh) coverTried = {};   // 刷新时把封面的退避清零，让它重新问一遍 / On a refresh, clear the cover backoff so it asks again.
    signedIn = !!r.signedIn;
    note = signedIn ? "" : N_("宿主上没登录京东读书。到宿主面板里点“去登录京东读书”，登录一次就行。");
    save();
  } catch (e) {
    note = e.message || N_("取不到书架");
  }
  busy = "";
  draw();
}

// 目录：先看设备上有没有，再用宿主要的；宿主要是不开机就不去网页。
// The contents: use the device's copy first, else ask the host; if the host is asleep we don't go to the web.
async function openToc(b, force) {
  tocBack = page === "read" || page === "style" ? page : "list";
  cur = b;
  page = "toc";
  note = "";
  const hit = !force && tocRead(b.bookId);
  if (hit) {
    toc = { bookId: b.bookId, titles: hit.titles, total: hit.total || hit.titles.length };
    draw();
    return;
  }
  toc = { bookId: b.bookId, titles: [], total: b.total || 0 };
  draw();
  try {
    const r = await remote.call("chapters", { bookId: b.bookId });
    if (!cur || cur.bookId !== b.bookId) return;
    toc = { bookId: b.bookId, titles: r.titles || [], total: r.total || 0 };
    tocWrite(b.bookId, toc.titles, toc.total);
    if (r.signedIn === false) note = N_("宿主上没登录京东读书，可能看不到全部章节。");
    draw();
  } catch (e) {
    if (cur && cur.bookId === b.bookId) { note = e.message || N_("取不到目录"); draw(); }
  }
}

function openBook(b) {
  note = "";
  // 下架 / 加密的书京东不让读：说清楚，别再点一次试一次。/ Delisted or encrypted books can't be read: say so and
  // don't try again on every tap.
  if (b.status === "down" || b.status === "enc") {
    note = b.status === "down"
      ? t(N_("《{title}》京东上已下架，读不了。", { title: b.title }))
      : t(N_("《{title}》的正文是加密的，页面里解不开，读不了。", { title: b.title }));
    draw();
    return;
  }
  // 最近读只认在这台机器上打开过的。/ Recently read counts only what was opened here.
  opened[b.bookId] = { t: Date.now(), title: b.title, author: b.author || "" };
  save();
  openOnline(b, null);
}

/* ---- 在线看 / Reading online ---- */

// 打开在线看：at 是 {ch, k, off}；不写就接着上次读的地方，再没有就从第一章。同一本书刚才读过、还在窗口里，直接回那一页。
function openOnline(b, at) {
  note = "";
  bar = false;
  cur = cur && cur.bookId === b.bookId ? cur : { bookId: b.bookId, title: b.title, author: b.author || "" };
  if (!at && rd && rd.b.bookId === b.bookId && rd.segs.length) {
    page = "read";
    draw();
    return startTick();
  }
  const p = pos[b.bookId];
  if (!at) at = p && p.ch != null ? { ch: p.ch, k: p.k || 0, off: p.off || 0 } : { ch: 0, k: 0, off: 0 };
  rd = {
    b: cur, win: ++winSeq,
    segs: [], P: [], cut: 0, head: 0, blocks: null,
    pending: false, locked: -1, end: false, error: "", fetching: false,
    synced: -1, words: {}, lastPos: "", aheadAt: "", waitUntil: 0,
    start: at, measure: false, pick: true, backGap: false, backFor: "", needLogin: false,
  };
  page = "read";
  const first = segGet(cur.bookId, at.ch, at.k);
  if (first) placeAt(first, at.off);
  draw();
  startTick();
  fetchAhead();
}

// 开一个新窗口：从 it 里 off 所在段落开头显示；新固件把前面大约 BACK 字的段也放进来、翻到读到的段落。
function placeAt(it, off, after) {
  const o = Math.max(0, Math.min(it.text.length, off || 0));
  const nl = o > 0 ? it.text.lastIndexOf("\n", o - 1) : -1;
  rd.cut = nl < 0 ? 0 : nl + 1;
  rd.start = { ch: it.ch, k: it.k, off: o };
  const back = readerOpts ? backOf(it, rd.cut) : { list: [], missing: false };
  rd.segs = [...back.list, it, ...(after || [])];
  rd.head = back.list.length;
  rd.backGap = !!back.missing;
  rd.P = [];
  rd.measure = true;
  rd.win = ++winSeq;
  rd.seenPage = null;
  rd.fresh = true;
  for (const x of rd.segs) if (x.words) rd.words[x.ch] = x.words;
}

// it 前面卡上有的段，凑够大约 BACK 字；中间缺了就停下。
function backOf(it, got) {
  const id = rd.b.bookId;
  const list = [];
  let cur = it;
  let missing = false;
  while (got < BACK && list.length < 4) {
    let p = null;
    if (cur.k > 0) p = segGet(id, cur.ch, cur.k - 1);
    else if (cur.ch > 0) {
      // 上一章的最后一段：从头找到带 last 的。/ The previous chapter's last piece: look for `last`.
      for (let k = 0; k < 40; k++) {
        const x = segGet(id, cur.ch - 1, k);
        if (!x) break;
        if (x.last) { p = x; break; }
      }
    } else break;
    if (!p) { missing = true; break; }
    // 一段可能很长：只留末尾凑够 BACK 的部分（从段落开头起，from 记从哪起），免得窗口太长。
    const need = BACK - got;
    if (p.text.length > need + 2000) {
      const nl = p.text.indexOf("\n", p.text.length - need);
      if (nl > 0) p.from = nl + 1;
    }
    list.unshift(p);
    got += p.text.length - (p.from || 0);
    if (p.from) break;
    cur = p;
  }
  return { list, missing };
}

function startTick() {
  if (!ticker) ticker = setInterval(tick, 1500);
}
function stopTick() {
  if (ticker) clearInterval(ticker);
  ticker = 0;
}

// 显示的段落每段前面加了两个全角空格：显示文字里的第 d 个字换回原文的下标。
function rawOf(raw, d) {
  let r = 0;
  let disp = 0;
  for (const p of raw.split("\n")) {
    const len = p.length + 2;
    if (d <= disp + len) return r + Math.max(0, d - disp - 2);
    disp += len + 1;
    r += p.length + 1;
  }
  return raw.length;
}

// 现在这页在窗口里的第几段、段里第几个字。新固件照 ui.page().at 算得准；老固件按页数估。
function where(u) {
  if (u.at && rd.blocks) {
    let b = u.at.block;
    let m = rd.blocks[b];
    let d = u.at.offset;
    if (!m) {
      while (b < rd.blocks.length && !rd.blocks[b]) b++;
      m = rd.blocks[b];
      d = 0;
      if (!m) {
        const j = rd.segs.length - 1;
        return { j, it: rd.segs[j], off: rd.segs[j].text.length };
      }
    }
    const it = rd.segs[m.j];
    return { j: m.j, it, off: m.base + rawOf(it.text.slice(m.base, m.end), d) };
  }
  const p = u.page;
  const P = rd.P;
  let j = 0;
  while (j < rd.segs.length - 1 && P[j] != null && p >= P[j]) j++;
  const start = j === 0 ? 0 : P[j - 1] - 1;
  const span = Math.max(1, (P[j] || start + 1) - start);
  const it = rd.segs[j];
  const from = j === 0 ? rd.cut : 0;
  const frac = Math.max(0, Math.min(1, (p - start) / span));
  return { j, it, off: Math.round(from + frac * (it.text.length - from)) };
}

// 窗口最前面那段的再前一段卡上没有：向宿主要（每个开头只要一次），回来了就从读到的地方重开窗口。
// The piece just before the window's front is not on the card: ask the host once per window start, then reopen.
async function fetchBack() {
  const r0 = rd;
  const first = r0.segs[0];
  if (!first || r0.fetching || r0.backFor === first.ch + "-" + first.k) return;
  r0.backFor = first.ch + "-" + first.k;
  r0.fetching = true;
  try {
    const r = await remote.call("segments", { bookId: r0.b.bookId, chapter: first.ch, seg: first.k, before: true, chars: BACK });
    if (rd !== r0) return;
    for (const it of r.items) segPut(r0.b.bookId, it);
    save();
    rd.backGap = false;
    if (r.items.length && page === "read") rewindow(where(ui.page()));
  } catch (e) {
    // 要不到就算了，不影响往后读。/ Never mind: reading on is unaffected.
  } finally {
    r0.fetching = false;
  }
}

function tick() {
  if (page !== "read" || !rd) return stopTick();
  if (!rd.segs.length) {
    if (!rd.fetching) fetchAhead();
    return;
  }
  const u = ui.page();
  if (rd.measure) {
    rd.P[rd.segs.length - 1] = u.pages;
    rd.measure = false;
  }
  const w = where(u);
  notePos(w);
  // 翻页了（或者刚换了一个窗口）：标题栏的章名和本章进度要跟着变，重画一次（还是同一页，系统只刷变的那点）。
  // 控制栏也顺手收起来——它是临时呼出来用的，不是常亮的。/ The control bar closes again: it is summoned for a
  // moment, not left on while reading.
  if (rd.seenPage !== u.page) {
    rd.seenPage = u.page;
    bar = false;
    draw();
  }
  if (readerOpts && rd.backGap) fetchBack();
  // 前面的段太多：从读到的这段起重新开一个窗口（落在这一段落的开头，差不了几行）。
  if (rd.segs.length > KEEP_SEGS && w.j >= 3) return rewindow(w);
  const tail = rd.segs[rd.segs.length - 1];
  if (u.page >= u.pages - 3 && (u.at || rd.P.length === rd.segs.length)) {
    const n = nextOf(tail);
    const it = segGet(rd.b.bookId, n.ch, n.k);
    if (it) {
      rd.segs.push(it);
      if (it.words) rd.words[it.ch] = it.words;
      rd.measure = true;
      rd.pending = false;
      draw();
    } else if (tail.last && n.ch >= (rd.b.total || 1e9)) {
      if (!rd.end) { rd.end = true; draw(); }
    } else if (!rd.pending && !rd.end) {
      rd.pending = true;
      draw();
    }
  }
  const at = w.it.ch + "-" + w.it.k;
  if (at !== rd.aheadAt || rd.pending) {
    rd.aheadAt = at;
    fetchAhead(w);
  }
}

// 这一章叫什么：段上带了章名就用它，没有就按章号写。/ The chapter's name: the piece carries it, else fall back to its number.
function chName(r, i) {
  const it = r.segs[i];
  const ch = it ? it.ch : r.start.ch;
  return (it && it.title) || N_("第 ") + (ch + 1) + N_(" 章");
}

// 读到这一章的几分之几（0～1）。/ How far into this chapter the reading spot is (0–1).
function chFrac(r, w) {
  const it = w.it;
  if (!it) return 0;
  const words = r.words[it.ch] || 0;
  if (!words) return 0;
  return Math.max(0, Math.min(1, ((it.co || 0) + w.off) / words));
}

// 现在屏幕上是哪一段、段里第几个字。/ Which piece is on screen and how far into it.
function spot() {
  if (!rd || !rd.segs.length) return null;
  let w = null;
  try {
    w = where(ui.page());
  } catch (e) {
    w = null;
  }
  return w || { j: rd.head, it: rd.segs[rd.head], off: 0 };
}

function notePos(w) {
  const it = w.it;
  const key = it.ch + "-" + it.k + "-" + w.off;
  if (key === rd.lastPos) return;
  rd.lastPos = key;
  const b = rd.b;
  const words = rd.words[it.ch] || 0;
  const chOff = (it.co || 0) + w.off;
  const frac = words ? Math.min(0.95, chOff / words) : 0;
  pos[b.bookId] = { ch: it.ch, k: it.k, off: w.off, pct: b.total ? Math.round(((it.ch + frac) / b.total) * 100) : 0, t: Date.now() };
  save();
}

function rewindow(w) {
  placeAt(w.it, w.off, readerOpts ? rd.segs.slice(w.j + 1, w.j + 3) : []);
  draw();
}

// 读到的地方后面备好了不到 AHEAD 字就向宿主要（一次一个请求）；宿主还在抓就过一会儿再问。
async function fetchAhead(w) {
  if (!rd || rd.fetching) return;
  if (rd.waitUntil && Date.now() < rd.waitUntil) return;
  const r0 = rd;
  const id = rd.b.bookId;
  let need;
  let ready = 0;
  if (!rd.segs.length) {
    if ((rd.locked >= 0 && rd.locked <= rd.start.ch) || rd.end) return;
    need = { ch: rd.start.ch, k: rd.start.k };
  } else {
    let it = w ? w.it : rd.segs[0];
    ready = it.text.length - (w ? w.off : 0);
    for (;;) {
      const n = nextOf(it);
      const x = segGet(id, n.ch, n.k);
      if (!x) { need = n; break; }
      ready += x.text.length;
      it = x;
      if (ready >= AHEAD) return;
    }
    if (ready >= AHEAD / 2 && !rd.pending) return;
    if (rd.locked >= 0 && need.ch >= rd.locked) return;
    if (rd.end) return;
  }
  rd.fetching = true;
  try {
    const at = w ? w.it.ch : rd.start.ch;
    const r = await remote.call("segments", { bookId: id, chapter: need.ch, seg: need.k, read: at, pick: r0.pick });
    if (rd !== r0) return;
    r0.pick = false;
    // 下架 / 加密：说清楚，别再一遍遍去要。/ Delisted / encrypted: say so and stop asking.
    if (r.status) {
      rd.status = r.status;
      rd.why = r.why || "";
      rd.end = true;
      if (page === "read") draw();
      return;
    }
    for (const it of r.items) segPut(id, it);
    save();
    rd.locked = r.locked;
    rd.needLogin = !!r.needLogin;
    rd.end = r.end && !r.items.length;
    rd.error = "";
    rd.waitUntil = r.items.length ? 0 : Date.now() + 3000;
    if (!rd.segs.length && r.items.length && r.items[0].ch === rd.start.ch && r.items[0].k === rd.start.k) {
      placeAt(r.items[0], rd.start.off);
      draw();
    } else if ((rd.pending || !rd.segs.length) && page === "read") draw();
  } catch (e) {
    if (rd !== r0) return;
    rd.error = e.message;
    rd.waitUntil = Date.now() + 10000;
    if (page === "read") draw();
  } finally {
    r0.fetching = false;
  }
}

// 离开阅读页：记下读到的地方、停掉定时器。回哪一页由调用的人决定（返回键去目录，控制栏的「书架」去书架）。
// Leave the reader: note where we were and stop the ticker. Whoever calls it decides the page (the back key goes to
// the contents, the control bar's "书架" goes to the shelf).
function leaveOnline() {
  stopTick();
  if (!rd) return;
  if (rd.segs.length) notePos(where(ui.page()));
  bar = false;
}

/* ---- 阅读页 ---- */

const para = (text) => text.split("\n").map((x) => "　　" + x).join("\n");

function readPage() {
  const r = rd;
  const body = [];
  // 只在第一次读的时候说一次怎么呼出控制栏（设备没给「点中间」的回调，只能点右上角）。
  // Say once, the first time, how to call the control bar (the device gives no "tap the centre" callback).
  if (!rdHint) {
    rdHint = true;
    storage.set("rdHint", true);
    body.push({ type: "text", text: t(N_("点右上角的进度可以呼出控制栏：书架、上一章、下一章、目录、排版。")) });
  }
  if (!r.segs.length) {
    const name = N_("第 ") + (r.start.ch + 1) + N_(" 章");
    if (r.status) body.push({ type: "text", text: r.status === "down" ? t(N_("这本书京东上已下架，读不了。")) : t(N_("这本书的正文是加密的，页面里解不开，读不了。")) + (r.why ? t(N_("（{why}）", { why: r.why })) : "") });
    else if (r.needLogin) body.push({ type: "text", text: t(N_("宿主上的京东登录过期了。按返回，点底栏「登录」重新扫一下，再回来接着读——已经抓下来的都还在。")) });
    else if (r.locked >= 0 && r.locked <= r.start.ch) body.push({ type: "text", text: name + t(N_("没有购买（或者要重新登录京东读书后才能看）。")) });
    else if (r.error) body.push({ type: "text", text: t(N_("没取到：")) + r.error + t(N_("。过一会儿自动再试。")) });
    else {
      body.push({ type: "text", text: t(N_("正在取")) + name + t(N_("…")) });
      body.push({ type: "text", text: t(N_("开头一段好了一点显示。不想等可以先按返回，过一会儿再进来。")) });
    }
  }
  // 记下正文每一块是哪一段的哪一截，好把 ui.page().at 换回读到的地方；读到的那段从段落处分成两块，页面翻到后一块。
  r.blocks = [];
  let openAt = -1;
  const textBlock = (i, from, to) => {
    r.blocks[body.length] = { j: i, base: from, end: to };
    body.push({ type: "text", text: para(r.segs[i].text.slice(from, to)) });
  };
  r.segs.forEach((it, i) => {
    const isHead = i === r.head;
    const from = isHead && !readerOpts ? r.cut : (!isHead && it.from) || 0;
    if (it.k === 0 && from === 0) {
      if (isHead && r.cut === 0) openAt = body.length;
      const name = it.title || N_("第 ") + (it.ch + 1) + N_(" 章");
      body.push(readerOpts ? { type: "text", style: "heading", text: name } : { type: "section", text: name });
    }
    if (isHead && readerOpts && r.cut > 0) {
      textBlock(i, 0, r.cut - 1);
      openAt = body.length;
      textBlock(i, r.cut, it.text.length);
    } else {
      if (isHead && openAt < 0) openAt = body.length;
      textBlock(i, from, it.text.length);
    }
  });
  if (r.segs.length) {
    const tail = r.segs[r.segs.length - 1];
    const n = nextOf(tail);
    if (r.end) body.push({ type: "text", text: t(N_("（全书完）")) });
    else if (r.locked >= 0 && n.ch >= r.locked) body.push({ type: "text", text: N_("第 ") + (r.locked + 1) + t(N_(" 章起没有购买（或者要登录后才能看）。")) });
    else if (r.pending) body.push({ type: "text", text: r.error ? t(N_("没取到：")) + r.error : t(N_("正在取第 ")) + (n.ch + 1) + t(N_(" 章…")) });
  }
  const opts = { keepPage: "rd-" + r.win };
  if (readerOpts) {
    opts.tapTurn = true;
    if (openAt >= 0) opts.openAt = openAt;
    opts.text = { size: rdSize, lead: rdLead };
  }
  // 左上章节名、右上本章进度：标题栏当阅读的头用，正文那一整页都留给文字。/ Chapter name top-left, progress
  // top-right: the title bar is the reader's header and the body is all text.
  // 刚换了新窗口时，屏幕还停在上一窗口的页码上，照它算章节会是上一章；这种时候读到的就是窗口开头那一段。
  // Right after a new window opens the screen still reports the previous window's page, so the chapter would come out
  // as the previous one; at that moment the reading spot is the window's head piece.
  const sp = r.fresh && r.segs.length ? { j: r.head, it: r.segs[r.head], off: r.start.off } : spot();
  if (r.fresh) r.fresh = false;
  r.chName = chName(r, sp ? sp.j : r.head);
  r.chPct = sp ? Math.round(chFrac(r, sp) * 100) : 0;
  ui.render({
    title: r.chName,
    back: true,
    body,
    // 点右上角的进度就出/收控制栏（设备只把左、右三分之一的点按给翻页，中间那一下没有回调）。/ Tap the progress
    // top-right to show or hide the control bar (the device only reports taps as left/right thirds for paging).
    actions: [{ text: r.chPct + "%", onTap() { bar = !bar; draw(); } }],
    dock: bar ? readDock() : undefined,
  }, opts);
}

// 控制栏：退回书架、目录、排版。都是文字按钮，不看图标也知道是什么；临时的，翻页就收起来。
// The control bar: back to the shelf, contents, layout — all text buttons so they read at a glance. It is transient:
// turning a page puts it away.
function readDock() {
  return [
    { text: N_("书架"), onTap() { leaveOnline(); page = "list"; draw(); } },
    { text: N_("目录"), onTap() { openToc(rd.b); } },
    { text: N_("排版"), onTap() { page = "style"; draw(); } },
  ];
}

// 按 at 重开一个窗口：清掉旧的，重新要段（换字号后走这里）。/ Reopen the window at `at`: drop the old one and ask
// for the pieces again (used when the font changes).
function restartAt(r, at) {
  r.segs = [];
  r.P = [];
  r.blocks = null;
  r.head = 0;
  r.cut = 0;
  r.pending = false;
  r.end = false;
  r.error = "";
  r.backGap = false;
  r.backFor = "";
  r.aheadAt = "";
  r.seenPage = null;
  r.start = { ch: at.ch, k: at.k || 0, off: at.off || 0 };
  r.win = ++winSeq;
  pos[r.b.bookId] = {
    ch: r.start.ch, k: r.start.k, off: r.start.off,
    pct: r.b.total ? Math.round((r.start.ch / r.b.total) * 100) : 0, t: Date.now(),
  };
  save();
  draw();
  fetchAhead();
}

// 排版页：字号、行距。改了按存着的读到的地方重排，回阅读页时还在那里。/ The layout page: font size and leading.
// A change re-lays-out from the saved reading spot, so the reader returns to the same place.
function stylePage() {
  const r = rd;
  const body = [];
  if (r) body.push({ type: "section", text: (r.chName || r.b.title) + " · " + (r.chPct || 0) + "%" });
  body.push({ type: "section", text: N_("正文字号") });
  body.push({
    type: "stack",
    items: [
      { type: "button", text: "A-", disabled: rdSize <= -3, onTap() { setReader(rdSize - 1, rdLead); } },
      { type: "button", text: "A+", disabled: rdSize >= 12, onTap() { setReader(rdSize + 1, rdLead); } },
    ],
  });
  body.push({ type: "text", text: N_("在系统“设置 › 显示 › 正文字号”上再加减，从 -3 到 12 档，现在是第 ") + rdSize + N_(" 档") });
  body.push({ type: "section", text: N_("行距") });
  body.push({ type: "tabs", items: LEADS.slice(1).map((x) => t(x)), value: rdLead - 1, onChange(i) { setReader(rdSize, i + 1); } });
  ui.render({
    title: t(N_("排版")),
    back: true,
    body,
    dock: [{ text: N_("返回阅读"), icon: "book", onTap() { page = "read"; draw(); } }],
  });
}

// 换字号、行距：重新排版后原来的页码对不上了，从正在读的这一段落开头重新开一页。
function setReader(size, lead) {
  rdSize = size;
  rdLead = lead;
  storage.set("rdSize", rdSize);
  storage.set("rdLead", rdLead);
  if (!rd || !rd.segs.length) return draw();
  if (page !== "read") {
    // 在排版页上改的：按存着的读到的地方重开窗口。/ Changed on the layout page: reopen at the saved reading spot.
    const p = pos[rd.b.bookId];
    restartAt(rd, p && p.ch != null ? { ch: p.ch, k: p.k || 0, off: p.off || 0 } : rd.start);
    return;
  }
  rewindow(where(ui.page()));
}

/* ---- 进出应用 / Lifecycle ---- */

app.onBack(() => {
  if (page === "read") { leaveOnline(); page = "list"; draw(); return; }
  if (page === "style") { page = "read"; draw(); return; }
  if (page === "login") { stopLoginPoll(); page = "list"; draw(); return; }
  if (page === "search") { page = "list"; draw(); return; }
  if (page === "toc") { page = tocBack; draw(); return; }
  app.exit();
});

// 先画存着的书架，再悄悄刷新一次；没登录就拿出二维码。/ Draw what is stored first, then refresh; show the QR if signed out.
draw();
refresh().then(() => {
  if (!signedIn) showLogin();
});
