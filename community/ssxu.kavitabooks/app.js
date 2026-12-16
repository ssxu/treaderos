// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Kavita（设备部分）：连自己 NAS 上的 Kavita，点一本就直接用系统阅读页读，进度双向同步。
// - 列表先画上次存下的，再在后台刷新；封面由宿主转好灰度，存在打包缓存里（不在卡上留一堆小文件）。
// - 点一本：问宿主该打开哪一章（Kavita 的继续阅读点，没有就从第一章），下载到 data:books/ 后交给 ui.read。
//   下载的书超过上限从最旧的删（正在读的不删）。
// - 读完或离开时把进度写回 Kavita（可在宿主设置里关掉）；同一台设备会回到上次的字。
// Kavita (device half): your own Kavita on your NAS. Tap a book and read it straight away in the system reader, with
// progress synced both ways.
// - Lists are drawn from storage first and refreshed in the background; covers are grayed by the host and kept in a
//   pack cache rather than as a pile of small files.
// - Tapping a book asks the host which chapter to open (Kavita's continue point, else the first one), downloads it to
//   data:books/ and hands it to ui.read. Past the cap the oldest downloaded book goes (never the one being read).
// - Leaving a chapter writes progress back (can be turned off in settings); on the same device it reopens where you were.

// 多语言：界面文字照旧写中文，用 t() 包起来，按系统语言查 i18n/（固件 0.0.28 起有 os.t；老固件原样显示中文）。
// Multilingual: UI text stays in Chinese wrapped in t(), looked up in i18n/ by the system language (os.t from
// firmware 0.0.28; older firmware shows the Chinese as is).
const t = (s, a) => (os.t ? os.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);
const N_ = (s) => s;

const KEEP_DEFAULT = 8;   // 卡上最多留几本书（宿主设置可以改）/ Books kept on the card by default

let libs = storage.get("libs", []);            // [{id, name}]
let selLib = storage.get("selLib", "");        // "" 是全部 / "" means every library
let view = storage.get("view", "grid");
let lists = storage.get("lists", {});          // 书库 → {items, page, more, t}
let books = storage.get("books", []);          // [{id, path, t}]，新的在前 / newest first
let pos = storage.get("pos", {});              // 章节号 → {offset, pct, t}
let hostProg = storage.get("hostProg", {});    // 系列号 → {chapterId, t}
let caps = { keepBooks: KEEP_DEFAULT, sync: true };

let busy = "";
let note = "";
let askClean = false;
let reading = false;         // 打开书时不再响应别的点击 / ignore taps while a book is opening
let lastBucket = -1;         // 上次报进度到了哪个 25% 段 / last reported 25% bucket

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const key = () => selLib || "all";
const listFor = (k) => lists[k] || (lists[k] = { items: [], page: 0, more: true, t: 0 });
const coverPath = (id) => "data:covers.pack#" + id;
const pctOf = (it) => (it.pages > 0 ? Math.min(100, Math.round((it.pagesRead || 0) * 100 / it.pages)) : 0);

function save() {
  storage.set("libs", libs);
  storage.set("selLib", selLib);
  storage.set("view", view);
  storage.set("lists", lists);
  storage.set("books", books);
  storage.set("pos", pos);
  storage.set("hostProg", hostProg);
}

/* ---- 列表 / Lists ---- */

async function loadLibs(fresh) {
  try {
    const r = await remote.call("libraries", { fresh: !!fresh });
    libs = r.libs || [];
    if (r.caps) {
      if (Number(r.caps.keepBooks) > 0) caps.keepBooks = Number(r.caps.keepBooks);
      caps.sync = r.caps.sync !== false;
    }
    trimBooks();
    save();
  } catch (e) {
    note = t("没取到书库：{msg}", { msg: e.message });
  }
  draw();
}

async function more(list, fresh) {
  if (busy) return;
  busy = t("正在取书库…");
  note = "";
  draw();
  try {
    const page = fresh ? 1 : list.page + 1;
    const r = await remote.call("series", { lib: selLib, page, fresh: !!fresh });
    const have = new Set(fresh ? [] : list.items.map((x) => x.id));
    const all = [...(fresh ? [] : list.items), ...(r.items || []).filter((x) => !have.has(x.id))];
    list.items = all.slice(-400);
    list.page = page;
    list.more = !!r.more && !!all.length;
    list.t = Date.now();
  } catch (e) {
    note = t("没取到：{msg}", { msg: e.message });
  }
  busy = "";
  draw();
  fetchCovers(list);
}

/* ---- 封面 / Covers ---- */

let fetchingCovers = false;
const tried = new Set();

// 一批批取封面（有 remote.unpack 时）：先取眼前这一页附近的，每批 8 张；剩下的走一张张取的老办法。
// Fetch covers in batches when remote.unpack exists, those near the page in view first; the rest go one by one.
async function fetchCovers(list) {
  if (fetchingCovers || !list || !list.items.length || reading) return;
  const active = () => lists[key()] === list && !reading;
  if (remote.unpack) {
    fetchingCovers = true;
    try {
      for (;;) {
        if (!active()) break;
        const span = list.items;
        const todo = nearView(
          span.filter((b) => !tried.has(b.id) && !fs.stat(coverPath(b.id))),
          span
        ).slice(0, 8);
        if (!todo.length) break;
        for (const b of todo) tried.add(b.id);
        try {
          const r = await remote.call("covers", { ids: todo.map((b) => b.id) });
          if (r.blob) await remote.unpack(r.blob, "data:covers.pack");
        } catch (e) {
          console.log("covers: " + e.message);
          for (const b of todo) tried.delete(b.id);
          break;
        }
        if (active()) draw();
      }
    } finally {
      fetchingCovers = false;
    }
  }
  // 老固件没有 remote.unpack：一张一张取。/ Older firmware takes them one at a time.
  for (const b of list.items) {
    if (!active() || tried.has(b.id) || fs.stat(coverPath(b.id))) continue;
    tried.add(b.id);
    try {
      const r = await remote.call("cover", { seriesId: b.id });
      if (r.blob) {
        await remote.save(r.blob, coverPath(b.id));
        await remote.call("done", { key: "t_" + b.id }).catch(() => {});
      }
    } catch (e) {
      console.log("cover " + b.id + ": " + e.message);
    }
    if (active()) draw();
  }
}

// 按眼前这一页排：这一页上的先，后面的接着，前面的最后。/ Those on the page in view first, then after, then before.
function nearView(todo, span) {
  const pg = ui.page ? ui.page() : null;
  if (!pg || pg.pages <= 1 || !span.length) return todo;
  const lo = Math.floor((span.length * pg.page) / pg.pages);
  const at = new Map(span.map((b, i) => [b.id, i]));
  const rank = (b) => {
    const i = at.get(b.id);
    return i >= lo ? i - lo : span.length + lo - i;
  };
  return todo.slice().sort((a, b) => rank(a) - rank(b));
}

/* ---- 书的缓存 / Book cache on the card ---- */

function trimBooks() {
  const keep = Math.max(1, caps.keepBooks || KEEP_DEFAULT);
  const seen = new Set();
  const kept = [];
  for (const b of books) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    kept.push(b);
  }
  for (const old of kept.slice(keep)) fs.remove(old.path);
  books = kept.slice(0, keep);
}

function pushBook(id, path) {
  books = [{ id, path, t: Date.now() }, ...books.filter((b) => b.id !== id)];
  trimBooks();
  save();
}

function cleanCache() {
  for (const b of books) fs.remove(b.path);
  books = [];
  pos = {};
  save();
  note = t("已清空下载的书");
  draw();
}

/* ---- 打开一本书 / Opening a book ---- */

// 下载一章到卡上，返回路径。/ Download one chapter to the card and give its path.
async function ensureBook(chapterId, title) {
  const hit = books.find((b) => b.id === chapterId);
  if (hit && fs.stat(hit.path)) return hit.path;
  busy = t("正在下载《{title}》…", { title: title || "" });
  note = "";
  draw();
  const r = await remote.call("book", { chapterId });
  if (r.ext === "pdf") throw new Error(t("这本是 PDF，当前版本还不支持读 PDF"));
  if (!/^(epub|cbz|txt|jpe?g|png)$/.test(r.ext || "")) {
    throw new Error(t("这个格式还不支持（{ext}）", { ext: r.ext || "?" }));
  }
  const path = "data:books/" + chapterId + "." + r.ext;
  await remote.save(r.blob, path);
  await remote.call("done", { key: r.key }).catch(() => {});
  pushBook(chapterId, path);
  return path;
}

async function openBook(s) {
  if (reading) return;
  reading = true;
  busy = t("正在打开《{title}》…", { title: s.name });
  note = "";
  draw();
  let pr;
  try {
    const hp = hostProg[String(s.id)] || {};
    pr = await remote.call("progress", { seriesId: s.id, seq: hp.seq || 0 });
  } catch (e) {
    reading = false;
    busy = "";
    note = t("打不开：{msg}", { msg: e.message });
    return draw();
  }
  if (!pr || !pr.chapterId) {
    reading = false;
    busy = "";
    note = t("这本书没有章节");
    return draw();
  }
  hostProg[String(s.id)] = { chapterId: pr.chapterId, page: pr.pageNum, seq: pr.seq, t: Date.now() };
  save();
  let path;
  try {
    path = await ensureBook(pr.chapterId, pr.title || s.name);
  } catch (e) {
    reading = false;
    busy = "";
    note = e.message;
    return draw();
  }
  busy = "";
  lastBucket = -1;
  const lp = pos[String(pr.chapterId)] || {};
  const r = await ui.read({
    src: path,
    chapter: lp.chapter || 0,
    offset: lp.offset || 0,
    px: storage.get("px", 40),
    onProgress(x) {
      pos[String(pr.chapterId)] = { chapter: x.chapter || 0, offset: x.offset, pct: x.pct, t: Date.now() };
      save();
      sendProgress(s, pr, x.pct, false, false);
    },
  }).catch((e) => ({ error: e.message }));
  reading = false;
  if (r.error) {
    note = t("打不开：{msg}", { msg: r.error });
  } else {
    pos[String(pr.chapterId)] = { chapter: r.chapter || 0, offset: r.offset, pct: r.pct, t: Date.now() };
    storage.set("px", r.px);
    note = "";
    sendProgress(s, pr, r.pct, (r.pct || 0) >= 97, true);
    refreshStats(s);
  }
  save();
  draw();
}

// 进度按 25% 一段报给宿主（宿主再和 Kavita 对齐），退出时一定报一次。
// Report progress in 25% steps (the host reconciles it with Kavita), and always once at the end.
function pageOf(pr, pct) {
  const total = pr.pages || 0;
  return total ? Math.max(0, Math.min(total, Math.round(((pct || 0) * total) / 100))) : 0;
}

function sendProgress(s, pr, pct, done, force) {
  if (!caps.sync) return;
  const bucket = Math.min(3, Math.floor((pct || 0) / 25));
  if (!force && bucket === lastBucket) return;
  lastBucket = bucket;
  remote
    .call("save", {
      libraryId: s.libraryId,
      seriesId: s.id,
      volumeId: pr.volumeId,
      chapterId: pr.chapterId,
      page: pageOf(pr, pct),
      pct: Math.round(pct || 0),
      at: Date.now(),
      done,
    })
    .then((res) => {
      if (res && res.ok) {
        // 宿主可能采用了别处更新的进度，以它返回的为准。/ The host may have a newer position; follow it.
        hostProg[String(s.id)] = { chapterId: res.chapterId, page: res.page, seq: res.seq, t: Date.now() };
        save();
        refreshStats(s);
      }
    })
    .catch((e) => console.log("save: " + e.message));
}

// 读完拿这本书的真实页数改封面上的百分比（缓存里的数常常是旧的）。
// After reading, fetch the real page counts so the badge is right (cached numbers are often stale).
function refreshStats(s) {
  remote
    .call("stats", { ids: [s.id] })
    .then((res) => {
      const it = res && res.items && res.items[0];
      if (!it) return;
      const row = listFor(key()).items.find((x) => x.id === it.id);
      if (row) {
        row.pages = it.pages;
        row.pagesRead = it.pagesRead;
        save();
        draw();
      }
    })
    .catch((e) => console.log("stats: " + e.message));
}

/* ---- 页面 / Page ---- */

function head(body) {
  if (busy) body.push({ type: "text", text: busy });
  if (note) body.push({ type: "text", text: note });
}

function cells(list) {
  return list.items.map((it) => ({
    text: it.name,
    image: fs.stat(coverPath(it.id)) ? coverPath(it.id) : undefined,
    badge: pctOf(it) > 0 ? pctOf(it) + "%" : "",
    onTap: () => openBook(it),
  }));
}

function rows(list) {
  return list.items.map((it) => ({
    type: "row",
    text: it.name,
    sub: it.libraryName || "",
    value: pctOf(it) > 0 ? pctOf(it) + "%" : "",
    chevron: true,
    onTap: () => openBook(it),
  }));
}

function mainPage() {
  const list = listFor(key());
  const tabs = [N_("全部"), ...libs.map((l) => l.name)];
  const at = selLib ? libs.findIndex((l) => String(l.id) === selLib) + 1 : 0;
  const body = [
    {
      type: "tabs",
      items: tabs.map((x) => t(x)),
      value: at,
      onChange(i) {
        selLib = i ? String(libs[i - 1].id) : "";
        save();
        note = "";
        const L = listFor(key());
        if (!L.items.length && L.more) more(L, false);
        else {
          draw();
          fetchCovers(L);
        }
      },
    },
  ];
  head(body);
  if (!libs.length && !busy) body.push({ type: "text", text: t("还没有书库。点下面“刷新”，并确认宿主设置里填了 Kavita 地址和 API Key。") });
  if (view === "grid") {
    if (list.items.length) body.push({ type: "grid", cells: cells(list) });
    else if (!busy && !list.more) body.push({ type: "text", text: t("这个书库是空的。") });
  } else {
    body.push(...rows(list));
  }
  if (list.more && list.items.length && !busy) body.push({ type: "button", text: t("加载更多"), onTap: () => more(list, false) });
  ui.render(
    {
      title: "Kavita",
      back: true,
      body,
      dialog: askClean
        ? {
            title: t("清空下载的书？"),
            text: t("卡上下载的书和阅读位置都会删掉，Kavita 里的书不受影响。"),
            buttons: [
              { text: t("取消"), onTap: () => { askClean = false; draw(); } },
              { text: t("清空"), primary: true, onTap: () => { askClean = false; cleanCache(); } },
            ],
          }
        : undefined,
      dock: [
        { text: t("刷新"), icon: "refresh", disabled: !!busy, onTap: () => loadLibs(true).then(() => more(listFor(key()), true)) },
        { text: view === "grid" ? t("列表") : t("封面"), icon: view === "grid" ? "list" : "grid", onTap: () => { view = view === "grid" ? "list" : "grid"; save(); draw(); fetchCovers(listFor(key())); } },
        { text: t("清缓存"), icon: "trash", onTap: () => { askClean = true; draw(); } },
      ],
    },
    { keepPage: "main-" + key() }
  );
}

function draw() {
  mainPage();
}

app.onBack(() => app.exit());

draw();
loadLibs(false);
const first = listFor(key());
if (first.items.length) fetchCovers(first);
else if (first.more) more(first, false);
