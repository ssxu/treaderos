// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// 京东读书（宿主部分）：用宿主共享的浏览器打开京东读书的页面，抓书架、目录和正文，切成段交给设备。
// 不直连接口：京东的请求带风控签名，让页面自己去请求，我们只读它的响应和渲染出来的正文，请求又少又慢。
// JD Read (host half): drives the host's shared browser over JD Read's pages and hands the text to the device in
// pieces. It never calls the APIs itself: JD signs and risk-checks its own requests, so we read the page's responses
// and its rendered text instead, slowly and in small steps.

const ORIGIN = "https://e-m.jd.com";

/* ---- 页面结构：改版了就改这里 / The page shapes: change these if JD redesigns ---- */
const SEL = {
  // 阅读器装正文的容器：横翻是 #horizontal-read-container，竖翻是 #vertical-read-container（老结构是
  // #chapter-<书号>-<章id>）。整章的段落都平铺在这个容器里，所以一次就能读全一章。
  // The reader's text container. The whole chapter sits flat inside it, so one read gets the chapter.
  content: '#horizontal-read-container, #vertical-read-container, [id^="chapter-"]',
  LOGIN_COOKIES: ["pin", "unick", "pt_key"],
};

const SEG0 = 1500;   // 第一章的第一段多少字 / Characters in the first piece of a chapter
const SEG = 5000;    // 之后每段多少字 / Characters in each later piece
const CAP = 40;      // 一次调用最多交几段 / Pieces per call

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = (v, n = 300) => String(v ?? "").slice(0, n);
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

function cfg(ctx) {
  const s = ctx.settings() || {};
  return { gap: Math.max(1, num(s.gap, 4)), maxDay: num(s.maxDay, 80), waitMs: Math.max(0, num(s.waitMs, 900)) };
}

// 节奏：两次动作之间至少隔一会儿，再抖开一点，免得看起来像机器。/ Pacing: keep a gap between actions, with jitter.
let lastAt = 0;
async function pace(ctx, ms) {
  const c = cfg(ctx);
  const want = Math.max(ms || 0, c.waitMs) * (0.7 + Math.random() * 0.6);
  const left = want - (Date.now() - lastAt);
  if (left > 0) await sleep(left);
  lastAt = Date.now();
  if (c.gap) await sleep(c.gap * 1000 * (0.5 + Math.random()));
}

/* ---- 宿主存储 / Host storage ---- */

async function kvGet(ctx, key, dflt) {
  const v = await ctx.kv.get(key);
  return v === undefined || v === null ? dflt : v;
}

const dayKey = () => "day:" + new Date().toISOString().slice(0, 10);

async function usedToday(ctx) {
  return num(await kvGet(ctx, dayKey(), 0), 0);
}

async function countToday(ctx) {
  const k = dayKey();
  const n = (num(await kvGet(ctx, k, 0), 0)) + 1;
  await ctx.kv.set(k, n);
  return n;
}

function dirOf(bookId) {
  return "dl/" + String(bookId).replace(/[^\w.-]/g, "_");
}

const txtPath = (bookId, i) => `${dirOf(bookId)}/${i}.txt`;
const lockPath = (bookId, i) => `${dirOf(bookId)}/${i}.lock`;

// 一章已经在宿主上、而且抓全了：直接读。/ A chapter already captured: read it back.
async function chapterDone(ctx, bookId, i) {
  try {
    const v = await ctx.files.read(txtPath(bookId, i));
    return v == null ? null : String(v);
  } catch {
    return null;
  }
}

// “没有购买”也留一周：到期自动再看一次（免得哪天页面抽风，把能买的章一直锁着）。
// A "not purchased" note lasts a week too: after that we look again, so a bad day cannot lock a chapter forever.
const LOCK_TTL = 7 * 86400e3;
const markLocked = (ctx, bookId, i) => ctx.files.write(lockPath(bookId, i), String(Date.now()));
async function isLocked(ctx, bookId, i) {
  try {
    const v = Number(String(await ctx.files.read(lockPath(bookId, i))));
    if (!v) return true;                       // 老格式的锁，当还有效 / an older-format lock still counts
    return Date.now() - v < LOCK_TTL;
  } catch {
    return false;
  }
}

/* ---- 目录 / The contents ---- */

// 深找数组：元素里带 chapter_index 或 chapter_id 的那一层就是目录。/ Find the array whose items look like chapters.
export function findCatalog(x, out) {
  out = out || [];
  if (!x || out.length > 1) return out;
  if (Array.isArray(x)) {
    if (x.length && x.some((it) => it && typeof it === "object" && ("chapter_index" in it || "chapter_id" in it || "chapter_item" in it))) {
      out.push(x);
      return out;
    }
    for (const it of x.slice(0, 50)) findCatalog(it, out);
    return out;
  }
  if (typeof x === "object") {
    for (const k of Object.keys(x)) findCatalog(x[k], out);
  }
  return out;
}

// 目录项 → 我们用的样子。/ Normalize a catalog item.
export function catalogItem(it, i) {
  if (!it || typeof it !== "object") return null;
  const id = it.chapter_id ?? it.chapter_item ?? it.id ?? it.chapter_item_id;
  if (id === undefined || id === null) return null;
  const title = str(it.name ?? it.title ?? it.chapter_name ?? "", 200) || "第 " + (i + 1) + " 章";
  return {
    i,
    id: String(id),
    title,
    words: num(it.words ?? it.word_count ?? it.length ?? it.char_count, 0),
    buy: it.is_buy === true || it.is_buy === 1 || it.can_read === true,
    free: it.is_try === true || it.is_try === 1,
  };
}

// 目录一直留在宿主上：只有用户点「刷新」才重新去网站拿。/ The contents stay on the host for good; only an explicit
// refresh goes back to the web.
const TOC_TTL = 100 * 365 * 86400e3;
// 目录存成宿主的文件（一本一个 toc/<书号>.json），不存 kv：kv 是一个整份重写的 JSON，几个版本的 worker 同时跑会
// 互相覆盖（宿主自己也是这么提醒的），升级一次刚取到的目录就可能没了。kv 里老版本写的还认。
// The contents live in one file per book (toc/<id>.json), not in kv: kv is a single JSON file rewritten whole, and
// workers of several versions overwrite each other (the host warns about exactly that), so an upgrade could lose a
// catalog just fetched. Entries older versions wrote into kv are still honoured.
const tocPath = (bookId) => "toc/" + bookId + ".json";
async function catalogOf(ctx, bookId, fresh) {
  let hit = null;
  try {
    hit = JSON.parse(String(await ctx.files.read(tocPath(bookId))));
  } catch {
    hit = await kvGet(ctx, "toc:" + bookId, null);
  }
  if (hit && Array.isArray(hit.list) && hit.list.length) {
    if (fresh) return null;
    if (!hit.t || Date.now() - hit.t < TOC_TTL) return hit;
  }
  return null;
}

async function saveCatalog(ctx, bookId, list) {
  const cur = { list, t: Date.now() };
  await ctx.files.write(tocPath(bookId), JSON.stringify(cur));
  return cur;
}

/* ---- 从 HTML 到段落 / HTML to paragraphs ---- */

// innerHTML → 一段段的正文。/ Turn the chapter's HTML into paragraphs.
export function toParas(html) {
  if (!html) return [];
  let s = String(html);
  // 块级元素的结尾才是段落分界；<br> 只是段内换行，接回上一行。/ Block ends split paragraphs; <br> joins its line.
  s = s.replace(/<\s*br\s*\/?\s*>/gi, "");
  s = s.replace(/<\s*\/\s*(p|div|li|h[1-6]|tr|section|article)\s*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, "");
  s = s.replace(/&nbsp;/gi, " ").replace(/&ensp;|&emsp;/gi, "　")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
  const out = [];
  for (let part of s.split("\n")) {
    part = part.replace(/[ \t]+/g, " ").trim();
    if (part.length > 1) out.push(part);   // 丢掉标签缝里剩下的一两个符号 / drop stray punctuation between tags
  }
  return out;
}

// 深找一段够长的正文（接口直接把内容放在某个字段里时用）。/ Dig a long text field out of a JSON response.
function findText(x, depth) {
  let best = "";
  const walk = (v, d) => {
    if (d > 6 || v == null) return;
    if (typeof v === "string") {
      const clean = v.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      if (clean.length > best.length && /[一-龥]/.test(clean)) best = v;
      return;
    }
    if (Array.isArray(v)) return v.slice(0, 200).forEach((it) => walk(it, d + 1));
    if (typeof v === "object") for (const k of Object.keys(v).slice(0, 60)) walk(v[k], d + 1);
  };
  walk(x, depth || 0);
  return best;
}

/* ---- 浏览器：看页面自己做了什么 / The browser: watch what the page does itself ---- */

const readerUrl = (bookId, index) =>
  ORIGIN + "/reader/?ebookId=" + encodeURIComponent(bookId) + "&return_url=%2Flogin&index=" + (Number(index) || 0);

// 打开一个页面，把它的响应收回来；after 可以顺便读渲染出来的东西。/ Open a page, collect its responses; `after` may
// read what has been rendered.
async function watch(ctx, url, ms, after) {
  const got = [];
  let out = null;
  await ctx.browser.use(async (page) => {
    const onResp = async (r) => {
      try {
        const u = r.url();
        if (!/jdread|api\.m\.jd\.com|e-m\.jd\.com/i.test(u)) return;
        const ct = String(r.headers()["content-type"] || "");
        if (!/json|text|javascript|octet/.test(ct)) return;
        const body = await r.text();
        if (!body || body.length < 40) return;
        got.push({ url: u, body: body.slice(0, 500000), ct: ct.split(";")[0], t: Date.now() });
      } catch { /* 取不到就跳过 */ }
    };
    page.on("response", onResp);
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 35000 }).catch(() => {});
      await sleep(ms || 2500);
      if (after) out = await after(page).catch(() => null);
    } finally {
      page.off("response", onResp);
    }
  }, { timeoutMs: 280e3 });
  return { got, out };
}

// 页面上现在渲染着的正文：所有 frame 一起找（阅读页可能装在 iframe 里）。
// The chapter text being shown, looking in every frame (the reader may live in an iframe).
async function domText(page) {
  let best = { locked: false, len: 0, html: "", text: "", via: "" };
  for (const f of page.frames()) {
    const one = await f.evaluate((sel) => {
      const body = (document.body && document.body.innerText) || "";
      const head = body.slice(0, 6000);
      const pay = /开通会员|立即购买|购买本章|没有权限|无权限|VIP专享/.test(head);
      const needLogin = /登录后更多|去登录|登录后继续|请登录|账号登录|登录.*阅读/.test(head);
      const take = (el, via) => {
        const t = (el.innerText || "").trim();
        return t ? { html: el.innerHTML, text: t, len: t.length, free: el.getAttribute("isfree"), pay, needLogin, via } : null;
      };
      let b = null;
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const one = take(el, "正文元素");
        if (one && (!b || one.len > b.len)) b = one;
      }
      if (b) return b;
      // 退一步：找文字最多、又不是整页壳子的容器（页面改了 id 时用）。/ Fallback: the largest text container that is
      // not just a wrapper around an equally large child.
      let pickEl = null;
      let pickLen = 0;
      for (const el of Array.from(document.querySelectorAll("div,section,article,main,td"))) {
        const t = (el.innerText || "").trim();
        if (t.length < 400 || t.length > 200000) continue;
        let wrapped = false;
        for (const c of el.children) {
          if ((c.innerText || "").length > t.length * 0.9) { wrapped = true; break; }
        }
        if (wrapped) continue;
        if (t.length > pickLen) { pickLen = t.length; pickEl = el; }
      }
      const g = pickEl ? take(pickEl, "通用正文") : null;
      if (g) return g;
      return { html: "", text: body.slice(0, 200), len: 0, free: null, pay, needLogin, via: "页面" };
    }, SEL.content).catch(() => null);
    if (one && one.len > best.len) best = one;
  }
  if (best && best.pay && best.len < 80) best.locked = true;
  // 没登录和没购买是两回事：失效的登录只报“要登录”，绝不能记成“没有购买”。/ Signed out is not the same as not
  // purchased: an expired sign-in only ever says "sign in", never "not bought".
  return best;
}

// 诊断：把看到的东西都报回来，好判断页面结构对不对。/ Diagnostics: report everything seen, so the shapes can be
// judged without a live login.
async function dump(page) {
  const d = { url: "", title: "", frames: [], n: 0, ids: [], lens: [], textLen: 0, head: "", html: "" };
  d.url = page.url();
  d.title = String(await page.title().catch(() => "")).slice(0, 120);
  for (const f of page.frames()) {
    const u = f.url();
    if (u && u !== "about:blank") d.frames.push(u.slice(0, 140));
    const info = await f.evaluate((sel) => {
      const all = Array.from(document.querySelectorAll("[id]"));
      const ids = all.map((e) => e.id).filter((x) => /chapter|ebook|reader|content/i.test(x)).slice(0, 12);
      const ch = Array.from(document.querySelectorAll(sel));
      const body = document.body ? document.body.innerText : "";
      return {
        ids,
        lens: ch.map((e) => (e.innerText || "").length),
        textLen: body.length,
        head: body.replace(/\s+/g, " ").slice(0, 300),
        html: document.documentElement.outerHTML.replace(/\s+/g, " ").slice(0, 1500),
      };
    }, SEL.content).catch(() => null);
    if (!info) continue;
    if (info.lens.reduce((a, b) => a + b, 0) > d.lens.reduce((a, b) => a + b, 0)) {
      d.n = info.lens.length;
      d.lens = info.lens;
      d.html = info.html;
    }
    if (info.textLen > d.textLen) { d.textLen = info.textLen; d.head = info.head; }
    for (const id of info.ids) if (d.ids.indexOf(id) < 0) d.ids.push(id);
  }
  return d;
}

// 书架：页面先从接口拿书号（book_ids），再加载每本的详情；卡片本身可能只是能点的 div，没有链接。
// 所以两路都取：优先用页面自己那个书号接口，再用页面上卡片里的文字补书名和作者。
// The shelf page first fetches the book ids from an API, then loads each book's details; a card may be a clickable
// div with no link at all. So take both: the page's own id list first, then the cards' text for titles.
export function findBooks(x, out) {
  out = out || [];
  if (!x || out.length > 4) return out;
  if (Array.isArray(x)) {
    const objs = x.filter((it) => it && typeof it === "object");
    const hit = objs.filter((it) => it.ebook_id !== undefined || it.book_id !== undefined);
    if (hit.length && hit.length >= Math.max(1, Math.floor(objs.length * 0.5))) { out.push(hit); return out; }
    // 有的接口直接给一串书号。/ Some endpoints just give a list of book ids.
    const strs = x.filter((it) => typeof it === "string" && /^\d{5,}$/.test(it));
    if (strs.length && strs.length >= x.length * 0.8) {
      out.push(strs.map((s) => ({ ebook_id: s })));
      return out;
    }
    for (const it of x.slice(0, 120)) findBooks(it, out);
    return out;
  }
  if (typeof x === "object") {
    for (const k of Object.keys(x).slice(0, 80)) findBooks(x[k], out);
  }
  return out;
}

// 接口给的一本书 → 我们用的样子。/ A book from the API → our shape.
export function bookOf(it) {
  if (!it || typeof it !== "object") return null;
  const id = it.ebook_id ?? it.book_id ?? it.id;
  if (id === undefined || id === null) return null;
  const pick = (...ks) => {
    for (const k of ks) { const v = str(it[k], 120); if (v) return v; }
    return "";
  };
  return {
    bookId: String(id),
    title: pick("title", "name", "book_name", "ebook_name", "bookName"),
    author: pick("author", "writer", "author_name", "artist", "translator"),
    image: pick("image_url", "large_image_url", "cover", "image"),
  };
}

// 从卡片文字里找书名和作者：书名是较长的那行，作者是短的那行。/ Title is the longer line, author the short one.
function linesOf(el) {
  return (el.innerText || "").split("\n").map((x) => x.trim()).filter(Boolean);
}
function titled(lines) {
  const noise = /^\d+(\.\d+)?%$|已读|共\s*\d+\s*章|连载中|已完结|万字|免费|会员|立即|阅读$/;
  const title = lines.find((x) => x.length >= 3 && !noise.test(x)) || lines[0] || "";
  const author = lines.find((x) => x !== title && x.length <= 24 && !/\d/.test(x)) || "";
  return { title: title.slice(0, 120), author: author.slice(0, 60) };
}

// 书架在宿主上也存一份，默认留一周：每次打开应用都去翻一遍网页没必要。
// The shelf is kept on the host too (a week by default): no need to re-scrape the page on every open.
const SHELF_TTL = 7 * 86400e3;
async function shelfCache(ctx, fresh) {
  const hit = await kvGet(ctx, "shelf", null);
  if (hit && Array.isArray(hit.books) && !fresh && hit.t && Date.now() - hit.t < SHELF_TTL) return hit;
  return null;
}

// 书的状态：正常 / down 下架 / enc 加密。存在宿主上，设备照着显示，免得每次都去试。
// A book's state: fine / down (delisted) / enc (encrypted). Kept on the host and shown on the device, so it isn't
// retried every time.
const statusPath = (bookId) => "status/" + bookId + ".json";
async function statusOf(ctx, bookId) {
  try {
    const v = JSON.parse(String(await ctx.files.read(statusPath(bookId))));
    return v && v.s ? v : null;
  } catch {
    return null;
  }
}
async function markStatus(ctx, bookId, s, why) {
  await ctx.files.write(statusPath(bookId), JSON.stringify({ s, why: String(why || "").slice(0, 120), t: Date.now() }));
  ctx.log?.(`《${bookId}》标记为${s === "down" ? "已下架" : "正文加密"}${why ? "：" + String(why).slice(0, 60) : ""}`);
}
async function clearStatuses(ctx) {
  for (const n of await ctx.files.list()) if (String(n).indexOf("status/") === 0) await ctx.files.remove(n).catch(() => {});
}
async function withStatus(ctx, books) {
  const out = [];
  for (const b of books) {
    const st = await statusOf(ctx, b.bookId);
    out.push(st ? { ...b, status: st.s, why: st.why } : b);
  }
  return out;
}

export async function shelf(ctx, { fresh = false } = {}) {
  // 点「刷新」是把状态也清掉重新认一遍，书哪天重新上架、加密解开了，刷新一下就能看到。/ "Refresh" clears the
  // states too, so a book that comes back or is decrypted shows up after one refresh.
  if (fresh) await clearStatuses(ctx);
  const signed = await cachedSigned(ctx);
  const cached = await shelfCache(ctx, fresh);
  if (cached) {
    ctx.log?.(`书架用宿主上存着的 ${cached.books.length} 本`);
    return { books: await withStatus(ctx, cached.books), signedIn: signed, dbg: { cache: true, apiArrays: cached.books.length } };
  }
  let cards = [];
  let dbg = { url: "", textLen: 0, resp: 0, apiArrays: 0 };
  const { got, out } = await watch(ctx, ORIGIN + "/bookshelf", 2500, async (page) => {
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => window.scrollBy(0, window.innerHeight * 2)).catch(() => {});
      await sleep(700);
    }
    return page.evaluate(() => {
      const cards = [];
      const seen = new Set();
      const grab = (a, id) => {
        if (!id || seen.has(id)) return;
        let card = a;
        let best = a;
        for (let i = 0; i < 4 && card.parentElement; i++) {
          card = card.parentElement;
          const txt = (card.innerText || "").trim();
          if (txt.length > 220) break;
          if (txt.length > (best.innerText || "").trim().length) best = card;
        }
        const t = titled(linesOf(best));
        if (t.title) { seen.add(id); cards.push({ bookId: id, ...t }); }
      };
      // 卡片上的链接可能带 ebookId，也可能只是一个可点的格子（点进去跳 reader）。
      document.querySelectorAll('a[href*="ebookId="], a[href*="/reader/"]').forEach((a) => {
        const href = a.getAttribute("href") || "";
        const m = /[?&]ebookId=(\d+)/.exec(href) || /\/reader\/(\d+)/.exec(href) || /(\d{6,})/.exec(href);
        grab(a, m ? m[1] : "");
      });
      // 有些卡片把书号放在 data 属性或点击回调里：把整张卡片按出现顺序记下来，留给后面配对。
      const boxes = Array.from(document.querySelectorAll('[class*="book"], [class*="item"], li'))
        .filter((e) => {
          const t = (e.innerText || "").trim();
          return t.length >= 4 && t.length < 220 && e.querySelectorAll('[class*="book"], [class*="item"], li').length === 0;
        })
        .slice(0, 90)
        .map((e) => ({ text: linesOf(e).join("|").slice(0, 160), t: titled(linesOf(e)) }));
      return { cards, boxes, url: location.href, textLen: (document.body ? document.body.innerText.length : 0) };
    }).catch(() => ({ cards: [], boxes: [], url: "", textLen: 0 }));
  });
  cards = (out && out.cards) || [];
  const boxes = (out && out.boxes) || [];
  dbg = { url: (out && out.url) || "", textLen: (out && out.textLen) || 0, resp: got.length, boxes: boxes.length };

  // 接口拿到的书单。书详情接口（/ebooks/lite/<书号列表>）一次就把书名作者都给全了，优先用它；
  // 只有书号的接口排在后面，顶多用来补顺序。/ The details endpoint gives titles and authors in one go, so use it
  // first; id-only responses only fill gaps.
  const apiBooks = [];
  const seenId = new Set();
  const ordered = got.slice().sort((a, b) => (/\/ebooks\/lite\//.test(b.url) ? 1 : 0) - (/\/ebooks\/lite\//.test(a.url) ? 1 : 0));
  for (const g of ordered) {
    let j;
    try { j = JSON.parse(g.body); } catch { continue; }
    for (const arr of findBooks(j)) {
      const named = arr.some((it) => it && typeof it === "object" && bookOf(it) && bookOf(it).title);
      if (!named && apiBooks.length) continue;   // 已经有带书名的了，纯书号列表就不要了
      for (const raw of arr) {
        const b = bookOf(raw);
        if (b && !seenId.has(b.bookId)) { seenId.add(b.bookId); apiBooks.push(b); }
      }
    }
  }
  dbg.apiArrays = apiBooks.length;

  const byId = new Map(cards.map((c) => [c.bookId, c]));
  const boxTitles = boxes.map((b) => b.t);
  let books = apiBooks.map((b, i) => ({
    bookId: b.bookId,
    title: b.title || (byId.get(b.bookId) || {}).title || (boxTitles[i] || {}).title || "",
    author: b.author || (byId.get(b.bookId) || {}).author || (boxTitles[i] || {}).author || "",
    image: b.image || "",
  }));
  // 接口没给、页面上又有的书也补进来。/ Books the API missed but the page shows are added too.
  for (const c of cards) if (!books.some((b) => b.bookId === c.bookId)) books.push(c);
  books = books.filter((b) => b.title);
  ctx.log?.(`书架取到 ${books.length} 本（接口 ${apiBooks.length}，卡片 ${cards.length}）`);
  await remember(ctx, books);
  await ctx.kv.set("shelf", { books, t: Date.now() });
  return { books: await withStatus(ctx, books), signedIn: signed, dbg };
}

// 登录状态：浏览器里有没有京东的登录 Cookie。/ Signed in? Look for JD's login cookies in the browser.
export async function signedIn(ctx) {
  try {
    return await ctx.browser.use(async (page) => {
      await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded", timeout: 25000 }).catch(() => {});
      await sleep(600);
      const ck = await page.evaluate(() => document.cookie).catch(() => "");
      const has = SEL.LOGIN_COOKIES.some((k) => new RegExp("(^|;\\s*)" + k + "=").test(ck));
      const flag = await page.evaluate(() => !!(window.isUserLogin || window.isLogin)).catch(() => false);
      return has || flag;
    }, { timeoutMs: 45e3 });
  } catch {
    return false;
  }
}

// 缓存一会儿：设备一次调用只等约一分钟，别每次都开页面去问。/ Cached briefly: a device call only waits about a
// minute, so don't open a page to ask every time.
async function cachedSigned(ctx) {
  const hit = await kvGet(ctx, "si", null);
  if (hit && hit.t && Date.now() - hit.t < 10 * 60e3) return !!hit.v;
  const v = await signedIn(ctx);
  await ctx.kv.set("si", { v, t: Date.now() });
  return v;
}

export async function status(ctx) {
  const s = await signedIn(ctx);
  const n = Object.keys(await kvGet(ctx, "want", {})).length;
  return { signedIn: s, queued: n, today: await usedToday(ctx), gap: cfg(ctx).gap, maxDay: cfg(ctx).maxDay };
}

// 目录：优先用宿主上存着的那份；只有没有、或者明确要刷新时才去网站。
// The contents: prefer what the host keeps; only go to the web when missing or explicitly refreshed.
export async function chapters(ctx, { bookId, fresh = false } = {}) {
  bookId = String(bookId);
  let cat = await catalogOf(ctx, bookId, fresh);
  // 京东自己会说明为什么拿不到（下架、要登录…），把它的话带出来，比一句“取不到”有用。它明确说了的，两分钟内
  // 不再白开一次页面；没说的话（多半是网络抖一下）照旧每次都重试。
  // JD says why itself (delisted, sign in…) in the catalog reply; carry its words instead of a bare "could not get".
  // When it said something, don't reopen the page for two minutes; when it said nothing (a flaky network) retry as
  // before.
  let why = "";
  const failKey = "tocFail:" + bookId;
  if (!cat) {
    const old = await kvGet(ctx, failKey, null);
    if (old && old.why && Date.now() - old.t < 2 * 60e3) throw fail(`《${bookId}》拿不到目录：${old.why}`);
  }
  if (!cat) {
    // 目录是页面自己发的一个请求，慢的时候三秒不一定等得到，所以给五秒；还没有就再开一次页面。
    // The catalog is one request the page itself makes; when it is slow three seconds may not be enough, so allow
    // five and, if that fails, open the page once more.
    for (let tryN = 0; tryN < 2 && !cat; tryN++) {
      const { got } = await watch(ctx, readerUrl(bookId, 0), 5000);
      for (const g of got) {
        let j;
        try { j = JSON.parse(g.body); } catch { continue; }
        if (!why && /catalog/.test(g.url) && j && j.result_code && j.message) {
          why = String(j.message).slice(0, 80);
          if (/下架|不在架|已下线/.test(why)) await markStatus(ctx, bookId, "down", why);
        }
        const arr = findCatalog(j)[0];
        if (arr) {
          const list = arr.map(catalogItem).filter(Boolean);
          if (list.length) {
            cat = await saveCatalog(ctx, bookId, list);
            ctx.log?.(`《${bookId}》目录 ${list.length} 章`);
            break;
          }
        }
      }
    }
  }
  if (!cat) {
    if (why) await ctx.kv.set(failKey, { why, t: Date.now() });
    throw fail(`《${bookId}》拿不到目录${why ? "：" + why : "（先在宿主面板点“试抓”，看看取到了什么）"}`);
  }
  await ctx.kv.delete(failKey);
  return { titles: cat.list.map((x) => x.title), total: cat.list.length, signedIn: await cachedSigned(ctx) };
}

/* ---- 切段 / Cutting into pieces ---- */

// 一段大约 SEG 字（第一章第一段 SEG0）。/ A piece is about SEG characters (SEG0 for the first of a chapter).
export function splitSegs(text) {
  const paras = String(text || "").split("\n").map((x) => x.trim()).filter(Boolean);
  const segs = [];
  let cur = [];
  let len = 0;
  for (const p of paras) {
    cur.push(p);
    len += p.length;
    if (len >= (segs.length ? SEG : SEG0)) { segs.push(cur.join("\n")); cur = []; len = 0; }
  }
  if (cur.length) segs.push(cur.join("\n"));
  if (!segs.length) segs.push("（这一章网页上没有正文）");
  const co = [];
  let at = 0;
  for (const s of segs) { co.push(at); at += s.length + 1; }
  return { segs, co };
}

// 一章的段。null = 还没取到；{locked} = 没购买。/ A chapter's pieces. null = not fetched; {locked} = not bought.
async function piecesOf(ctx, bookId, ch, list) {
  if (await isLocked(ctx, bookId, ch)) return { locked: true };
  const text = await chapterDone(ctx, bookId, ch);
  if (text == null) return null;
  const { segs, co } = splitSegs(text);
  const it = list[ch] || {};
  return { segs, co, title: it.title || "第 " + (ch + 1) + " 章", words: it.words || 0 };
}

/* ---- 抓一章 / Capturing a chapter ---- */

async function grabChapter(ctx, bookId, ch, item) {
  const { got, out } = await watch(ctx, readerUrl(bookId, ch), 2600, async (page) => {
    // 滚一滚：正文常常是滚动时才一页页渲染出来的。/ Scroll: the text is often rendered as you scroll.
    const wake = async () => {
      await page.evaluate(() => window.scrollBy(0, window.innerHeight)).catch(() => {});
      for (const f of page.frames()) {
        await f.evaluate(() => {
          window.scrollBy(0, window.innerHeight);
          const el = document.scrollingElement || document.body;
          if (el) el.scrollTop += el.clientHeight;
        }).catch(() => {});
      }
    };
    let d = null;
    for (let i = 0; i < 5; i++) {
      await wake();
      await sleep(700);
      d = await domText(page);
      if (d && d.len > 60) break;
      await sleep(1500);
    }
    if (d && d.len > 60) {
      // 再滚一次，把懒加载的第二批也带出来。/ Scroll once more so a second lazy batch lands.
      await wake();
      await sleep(1500);
      const again = await domText(page);
      if (again && again.len > d.len) d = again;
    }
    return { d, diag: await dump(page) };
  });
  const dom = out ? out.d : null;
  const diag = out ? out.diag : null;
  let paras = dom && dom.html ? toParas(dom.html) : [];
  let how = (dom && dom.via) || "页面正文";
  if (paras.join("\n").length < 200) {
    // 页面上没读到：看看页面自己的接口响应里有没有内容。/ Nothing rendered: look in the page's own responses.
    let best = "";
    for (const g of got) {
      let j = null;
      try { j = JSON.parse(g.body); } catch { /* 不是 JSON 也算，可能是纯文本正文 */ }
      const t = j
        ? findText(j, 0)
        : (/[一-龥]/.test(g.body) && g.body.length > 400 && !/<script/i.test(g.body) ? g.body : "");
      if (t.length > best.length) best = t;
    }
    const alt = toParas(best);
    if (alt.join("\n").length > paras.join("\n").length) { paras = alt; how = "接口正文"; }
  }
  const text = paras.join("\n");
  ctx.log?.(`《${bookId}》第 ${ch + 1} 章：${how} ${text.length} 字`);
  const needLogin = !!(dom && dom.needLogin);
  // 页面里一个字都没渲染、接口给的又是一大段不像中文的东西：那是加密的正文，别当正文存下来。
  // Nothing rendered and the API handed over a long non-Chinese blob: that is encrypted text — don't store it as text.
  const cjk = (text.match(/[一-龥]/g) || []).length;
  const encrypted = !(dom && dom.len > 60) && text.length > 200 && cjk / Math.max(1, text.length) < 0.15;
  if (encrypted) {
    return {
      encrypted: true,
      why: "京东给的正文是加密的，页面里解不开",
      diag,
      resp: got.map((g) => `${g.url.replace(/^https?:\/\//, "").slice(0, 80)} [${g.ct || "?"}] ${g.body.length}B`),
    };
  }
  const bad = !text.length || (dom && dom.locked) || text.length < 120;
  if (bad && !(item && item.free && text.length >= 120)) {
    // 没登录不算“没有购买”：不写 .lock，等重新登录后再抓。/ Signed out is not "not purchased": no lock file, so a
    // later sign-in can fetch it.
    return {
      locked: !needLogin,
      needLogin,
      text: text || "",
      sample: (dom && dom.text ? dom.text : "").slice(0, 160),
      diag,
      resp: got.map((g) => `${g.url.replace(/^https?:\/\//, "").slice(0, 80)} [${g.ct || "?"}] ${g.body.length}B`),
    };
  }
  return { text, diag };
}

async function captureChapter(ctx, bookId, list, ch) {
  const item = list[ch] || {};
  const r = await grabChapter(ctx, bookId, ch, item);
  if (r.needLogin) {
    ctx.log?.(`《${bookId}》第 ${ch + 1} 章：宿主上的京东登录失效了，先不抓`);
    return { needLogin: true };
  }
  if (r.encrypted) {
    await markStatus(ctx, bookId, "enc", r.why);
    return { encrypted: true };
  }
  if (r.locked) {
    await markLocked(ctx, bookId, ch);
    ctx.log?.(`《${bookId}》第 ${ch + 1} 章没有购买`);
    return { locked: true };
  }
  await ctx.files.write(txtPath(bookId, ch), r.text);
  await ctx.kv.delete("needLogin");
  await countToday(ctx);
  return { ok: true, n: r.text.length };
}

/* ---- 搜索 / Searching the store ---- */

// 搜索结果里的字段名（从京东自己的搜索页代码里认出来的）：product_id / product_name / author。
// The field names JD's own search page uses: product_id / product_name / author.
const RES_ID = ["product_id", "ebook_id", "ebookId", "book_id", "bookId", "eid"];
const RES_TITLE = ["product_name", "name", "title", "book_name", "bookName", "ebook_name"];

// 深找“书”数组：数组里大多数项都像本书（有书号）才算。/ Find book arrays: most items must look like a book (an id).
export function findResults(x, out) {
  out = out || [];
  if (!x || out.length > 6) return out;
  if (Array.isArray(x)) {
    const objs = x.filter((it) => it && typeof it === "object");
    const hit = objs.filter((it) => RES_ID.some((k) => /^\d{4,}$/.test(String(it[k] ?? ""))));
    if (hit.length && hit.length >= Math.max(1, Math.floor(objs.length * 0.5))) { out.push(hit); return out; }
    for (const it of x.slice(0, 120)) findResults(it, out);
    return out;
  }
  if (typeof x === "object") {
    for (const k of Object.keys(x).slice(0, 80)) findResults(x[k], out);
  }
  return out;
}

export function resultOf(it) {
  if (!it || typeof it !== "object") return null;
  // PDF 走另一个阅读器，我们的 /reader/?ebookId= 打不开，直接不列。/ PDFs open elsewhere; our reader URL cannot.
  if (String(it.file_format_str ?? "").toLowerCase() === "pdf") return null;
  let id = "";
  for (const k of RES_ID) {
    const v = it[k];
    if (v !== undefined && v !== null && /^\d{4,}$/.test(String(v))) { id = String(v); break; }
  }
  if (!id) return null;
  let title = "";
  for (const k of RES_TITLE) { const v = str(it[k], 120); if (v) { title = v; break; } }
  if (!title) return null;
  const author = str(it.author ?? it.writer ?? "", 60);
  return { bookId: id, title, author, image: str(it.image_url ?? it.large_image_url ?? it.cover ?? "", 300) };
}

// 搜书城：还是让页面自己去搜，我们读它的响应。地址就是京东读书搜索页自己的地址（/search?search=词）。
// Search the store: let the page search, read its responses. The URL is the one JD Read's own search page uses.
export async function search(ctx, { q } = {}) {
  const kw = str(q, 60).trim();
  if (!kw) return { items: [], why: "没有搜的词" };
  const { got } = await watch(ctx, ORIGIN + "/search?search=" + encodeURIComponent(kw), 3500);
  const items = [];
  const seen = new Set();
  let cands = 0;
  for (const g of got) {
    let j;
    try { j = JSON.parse(g.body); } catch { continue; }
    for (const arr of findResults(j)) {
      cands++;
      for (const raw of arr) {
        const b = resultOf(raw);
        if (b && !seen.has(b.bookId)) { seen.add(b.bookId); items.push(b); }
      }
    }
  }
  ctx.log?.(`搜“${kw}”：${got.length} 条响应、候选 ${cands} 组，得到 ${items.length} 本`);
  await remember(ctx, items);
  return { items: items.slice(0, 30), dbg: { resp: got.length, cands }, why: items.length ? "" : "页面响应里没认出书号" };
}

/* ---- 封面 / Covers ---- */

// 书的信息（书名、作者、封面地址）在宿主上记一份，最多 400 本，超了删最久没看过的。
// Book metadata (title, author, cover URL) is kept on the host: at most 400, least recently seen dropped.
async function remember(ctx, list) {
  const m = await kvGet(ctx, "books", {});
  for (const b of list) {
    if (!b || !b.bookId) continue;
    m[b.bookId] = { title: b.title || "", author: b.author || "", image: b.image || "", t: Date.now() };
  }
  const ks = Object.keys(m).sort((a, b) => (m[a].t || 0) - (m[b].t || 0));
  for (const k of ks.slice(0, Math.max(0, ks.length - 400))) delete m[k];
  await ctx.kv.set("books", m);
  return m;
}

const COVER_W = 300, COVER_H = 400;   // grid 格子是 3:4 / the grid cell is 3:4
const coverPath = (id) => `covers/${id}.jpg`;

// 封面在宿主上留一份灰度小图，取过就不再取。/ The gray cover stays on the host; fetched once.
async function coverFile(ctx, id) {
  try {
    await ctx.files.read(coverPath(id));
    return true;
  } catch { /* 还没有 */ }
  const m = await kvGet(ctx, "books", {});
  const url = m[id] && m[id].image;
  if (!url) return false;
  try {
    const r = await ctx.fetch(url, { headers: { referer: ORIGIN + "/" }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return false;
    const jpg = await ctx.image.gray(Buffer.from(await r.arrayBuffer()), { width: COVER_W, height: COVER_H, fit: "cover", quality: 82 });
    await ctx.files.write(coverPath(id), jpg);
    return true;
  } catch (e) {
    ctx.warn?.(`封面 ${id} 没取到：${str(e.message || e, 80)}`);
    return false;
  }
}

// 一批封面打成一个 zip（条目名 <书号>.jpg），设备一次 unpack 进打包缓存。/ A batch of covers as one zip; the device
// unpacks it into its pack cache in a single call.
export async function covers(ctx, { ids = [] } = {}) {
  const list = (Array.isArray(ids) ? ids : []).slice(0, 12).map(String);
  const files = [];
  const missing = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const id = list[next++];
      try {
        if (!(await coverFile(ctx, id))) { missing.push(id); continue; }
        files.push([id + ".jpg", Buffer.from(await ctx.files.read(coverPath(id)))]);
      } catch { missing.push(id); }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!files.length) return { blob: null, n: 0, missing };
  // 注意：设备端 remote.unpack 要的是 {$blob} 引用，不是字符串。/ Note: the device's remote.unpack wants a
  // {$blob} reference, not the bare string.
  const blob = await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 900 });
  ctx.log?.(`封面给出去 ${files.length} 张`);
  return { blob, n: files.length, missing };
}

// 老固件没有 remote.unpack，一张一张给。/ Older firmware has no remote.unpack: give them one by one.
export async function cover(ctx, { bookId } = {}) {
  const id = String(bookId);
  if (!(await coverFile(ctx, id))) return { blob: null };
  const blob = await ctx.blob.put(Buffer.from(await ctx.files.read(coverPath(id))), "image/jpeg", { ttl: 900 });
  return { blob };
}

/* ---- 排队：设备要哪章就抓哪章 / Queue: fetch what the device asks for ---- */

async function wantChapter(ctx, bookId, ch) {
  const q = await kvGet(ctx, "want", {});
  const a = q[bookId] || (q[bookId] = []);
  if (a.indexOf(ch) < 0 && !(await isLocked(ctx, bookId, ch))) a.push(ch);
  await ctx.kv.set("want", q);
  kick(ctx);
}

function kick(ctx) {
  if (ctx.isRunning("fetch")) return;
  ctx.background("fetch", () => loop(ctx));
}

async function loop(ctx) {
  const c = cfg(ctx);
  for (let round = 0; round < 40; round++) {
    if (c.maxDay && (await usedToday(ctx)) >= c.maxDay) { ctx.log?.(`今天已经取了 ${c.maxDay} 章，明天再取`); return; }
    const q = await kvGet(ctx, "want", {});
    const ids = Object.keys(q).filter((k) => q[k] && q[k].length);
    if (!ids.length) return;
    const bookId = ids[0];
    let list = (await catalogOf(ctx, bookId) || { list: [] }).list;
    if (!list.length) {
      try { await chapters(ctx, { bookId }); list = (await catalogOf(ctx, bookId)).list; } catch (e) { ctx.log?.(e.message); delete q[bookId]; await ctx.kv.set("want", q); continue; }
    }
    const ch = q[bookId].shift();
    await ctx.kv.set("want", q);
    let r;
    try {
      r = await captureChapter(ctx, bookId, list, ch);
    } catch (e) {
      ctx.log?.(`《${bookId}》第 ${ch + 1} 章失败：${e.message}`);
      await markLocked(ctx, bookId, ch);   // 不再反复试同一章 / don't keep retrying it
      continue;
    }
    if (r.encrypted) {
      // 这本书的正文是加密的：整本别再抓了，设备上会标出来。/ This book's text is encrypted: stop, the device
      // shows it as such.
      delete q[bookId];
      await ctx.kv.set("want", q);
      return;
    }
    if (r.needLogin) {
      // 登录失效：停下，不写任何“没有购买”的标记；重新登录后设备再来要就能接着抓。
      // Sign-in expired: stop, write nothing; once signed in again the device can ask and we carry on.
      ctx.log?.("宿主上的京东登录失效了，先停下（重新登录后会接着抓）");
      await ctx.kv.set("needLogin", { t: Date.now() });
      return;
    }
    await pace(ctx);
  }
}

/* ---- 设备取的接口 / What the device calls ---- */

export async function segments(ctx, { bookId, chapter = 0, seg = 0, chars = 20000, before = false } = {}) {
  bookId = String(bookId);
  // 已经标过下架 / 加密的，直接说清楚，别再开页面去试。/ Already marked delisted / encrypted: say so, don't try again.
  const st = await statusOf(ctx, bookId);
  if (st) return { items: [], status: st.s, why: st.why, total: 0, end: true };
  let cat = await catalogOf(ctx, bookId);
  // 目录拿不到时把京东自己的话带出来（下架、要登录…）；也别再一遍遍重开页面。/ Carry JD's own words (delisted,
  // sign in…) and don't reopen the page over and over.
  if (!cat) {
    try {
      await chapters(ctx, { bookId });
    } catch (e) {
      throw fail(String(e && e.message) || `《${bookId}》拿不到目录`);
    }
    cat = await catalogOf(ctx, bookId);
  }
  if (!cat) throw fail(`《${bookId}》拿不到目录`);
  const list = cat.list;
  if (!list.length) throw fail(`《${bookId}》目录是空的（先在宿主面板点“试抓”，看看取到了什么）`);
  const total = list.length;
  const at = Math.trunc(Number(chapter));
  if (!(at >= 0 && at < total)) throw fail("目录里没有这一章", 400);

  const out = { items: [], pending: false, locked: -1, end: false, total };
  if (before) {
    let c = at;
    let k = Math.max(0, Math.trunc(Number(seg)) || 0);
    let got = 0;
    const want = Math.min(Math.max(Number(chars) || 2000, 1), 30000);
    while (got < want && out.items.length < 8 && c >= 0) {
      let p = await piecesOf(ctx, bookId, c, list);
      if (!p || p.locked) break;
      if (k > 0) k--;
      else {
        // 跨过章界时正文要取前一章的，不是刚才那一章的。/ Crossing a chapter boundary: the text must come from
        // the previous chapter, not the one just read.
        c--;
        if (c < 0) break;
        p = await piecesOf(ctx, bookId, c, list);
        if (!p || p.locked) break;
        k = p.segs.length - 1;
      }
      const last = k === p.segs.length - 1;
      out.items.unshift({
        ch: c, k, text: p.segs[k], last, co: p.co[k],
        title: p.title, words: p.words,
      });
      got += p.segs[k].length;
      if (k === 0) { c--; k = 0; }
    }
    return out;
  }

  const limit = Math.min(Math.max(Number(chars) || 20000, 500), 60000);
  let c = at;
  let k = Math.max(0, Math.trunc(Number(seg)) || 0);
  let got = 0;
  while (got < limit && out.items.length < CAP) {
    if (c >= total) { out.end = true; break; }
    const p = await piecesOf(ctx, bookId, c, list);
    if (!p) {
      out.pending = true;
      await wantChapter(ctx, bookId, c);
      break;
    }
    if (p.locked) { out.locked = c; break; }
    if (k >= p.segs.length) { c++; k = 0; continue; }
    const last = k === p.segs.length - 1;
    out.items.push({
      ch: c, k, text: p.segs[k], last, co: p.co[k],
      title: p.title, words: p.words,
    });
    got += p.segs[k].length;
    if (last) { c++; k = 0; } else k++;
  }
  if (out.pending) {
    const nl = await kvGet(ctx, "needLogin", null);
    if (nl && nl.t && Date.now() - nl.t < 30 * 60e3) out.needLogin = true;
  }
  return out;
}

/* ---- 扫码登录 / Sign in by scanning a QR code ---- */

// 取登录二维码：在浏览器里打开京东登录页，把页面正在显示的那张二维码取成图片文件给设备画。
// 每次取都是新的一张（旧的一扫就失效），所以设备可以点“更新二维码”。
export async function loginQr(ctx) {
  const got = await ctx.browser.use(async (page) => {
    await page.goto(ORIGIN + "/login", { waitUntil: "domcontentloaded", timeout: 35000 }).catch(() => {});
    let info = null;
    for (let i = 0; i < 8 && !info; i++) {
      await sleep(1500);
      info = await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll("img"));
      let im = null;
      for (const x of imgs) {
        if (/qr\.m\.jd\.com|\/show\?/i.test(x.src || "") && x.naturalWidth > 40) { im = x; break; }
      }
      if (!im) return { err: "页面上没有二维码" };
      const w = im.naturalWidth, h = im.naturalHeight;
      try {
        // 在页面里取，带上登录页自己的 Cookie——这样交出去的和用户看到的是同一张。
        const r = await fetch(im.src, { credentials: "include" });
        const b = await r.arrayBuffer();
        const u8 = new Uint8Array(b);
        let bin = "";
        for (let i = 0; i < u8.length; i += 8192) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
        return { b64: btoa(bin), ct: r.headers.get("content-type") || "", w, h };
      } catch (e) {
        return { err: String(e), w, h };
      }
      }).catch((e) => ({ err: String(e) }));
    }
    return info || { err: "页面上一直没出现二维码" };
  }, { timeoutMs: 180e3 });
  if (!got || got.err || !got.b64) throw fail("取不到登录二维码" + (got && got.err ? "：" + got.err : ""));
  const data = Buffer.from(got.b64, "base64");
  const type = got.ct.indexOf("png") >= 0 ? "image/png" : got.ct.indexOf("jpeg") >= 0 || got.ct.indexOf("jpg") >= 0 ? "image/jpeg" : "application/octet-stream";
  const blob = await ctx.blob.put(data, type, { ttl: 900 });
  ctx.log?.(`登录二维码 ${got.w}x${got.h}，${data.length} 字节`);
  return { blob: blob.$blob, w: got.w, h: got.h };
}

// 只看一眼登录状态，不导航、不刷新——免得把登录页（和那张二维码）弄丢了。
// A look at the sign-in state without navigating: never disturb the login page and its QR code.
export async function loginState(ctx) {
  try {
    return await ctx.browser.use(async (page) => {
      const r = await page.evaluate(() => ({ url: location.href, ck: document.cookie })).catch(() => ({ url: "", ck: "" }));
      const url = String(r.url || "");
      const ck = String(r.ck || "");
      const has = SEL.LOGIN_COOKIES.some((k) => new RegExp("(^|;\\s*)" + k + "=").test(ck));
      if (has) { await ctx.kv.set("si", { v: true, t: Date.now() }); await ctx.kv.delete("needLogin"); }
      return { url: url.slice(0, 120), signedIn: has, onLoginPage: /passport\.jd\.com|\/login/.test(url) };
    }, { timeoutMs: 40e3 });
  } catch {
    return { url: "", signedIn: false, onLoginPage: false };
  }
}

export async function signOut(ctx) {
  try {
    await ctx.browser.use(async (page, context) => {
      await context.clearCookies().catch(() => {});
    }, { timeoutMs: 60e3 });
  } catch { /* 没有浏览器就算了 */ }
  // 只有这里、也只有用户明确点「退出登录」才会走到：书架和目录缓存清掉（换账号了，旧书架不能留）。
  // 登录失效不算——失效时上面只是记一条提示，一个字都不删。已经抓下来的章节正文也都留着。
  // This is the only place caches are deleted, and only when the user explicitly signs out. An expired sign-in is
  // not a sign-out: it only leaves a hint above and deletes nothing. Downloaded chapter texts stay too.
  await ctx.kv.set("want", {});
  await ctx.kv.set("si", { v: false, t: Date.now() });
  await ctx.kv.delete("needLogin");
  await ctx.kv.set("shelf", { books: [], t: 0 });
  for (const k of await ctx.kv.keys()) if (String(k).indexOf("toc:") === 0) await ctx.kv.delete(k);
  for (const n of await ctx.files.list()) if (String(n).indexOf("toc/") === 0) await ctx.files.remove(n).catch(() => {});
  await clearStatuses(ctx);
  return { message: "已退出登录（清了宿主浏览器里的京东 Cookie、书架和目录缓存；抓下来的章节还留着）" };
}

/* ---- 面板：登录和试抓 / Panel: sign-in and a capture test ---- */

// 试抓一章：告诉人取到了什么，好判断选择器要不要改。/ Try one chapter and report what was found, so the shapes can be
// corrected without guesswork.
export async function probe(ctx, { values = {} } = {}) {
  const q = str(values && values.probeBook).trim();
  const chNo = Math.max(1, Math.trunc(Number(values && values.probeCh) || 1));
  if (!q) return { message: "先填书号（reader 网址里 ebookId= 后面那串数字），或者填书名。" };
  let bookId = /^\d+$/.test(q) ? q : "";
  if (!bookId) {
    const s = await shelf(ctx);
    const hit = s.books.find((b) => b.title.indexOf(q) >= 0);
    if (!hit) return { message: "书架上没找到这个书名。直接把 reader 网址里 ebookId= 后面那串数字填进来。" };
    bookId = hit.bookId;
  }
  // 顺手报一下书架：设备上看不到书时，多半是这里出了问题。/ Also report the shelf: an empty device shelf usually
  // means this is what broke.
  let sh = null;
  try { sh = await shelf(ctx); } catch (e) { sh = { books: [], dbg: { err: String(e.message) } }; }
  const sd = sh.dbg || {};
  const shelfLine = `书架：${sh.books.length} 本（接口 ${sd.apiArrays ?? "?"} 条 / 卡片 ${sd.boxes ?? "?"} 块）；前几本：${sh.books.slice(0, 3).map((b) => b.title || b.bookId).join("、") || "（没有）"}`;
  if (sd.err) return { message: shelfLine + "\n书架取不到：" + sd.err };
  let c;
  try {
    c = await chapters(ctx, { bookId });
  } catch (e) {
    return { message: shelfLine + "\n目录取不到：" + e.message };
  }
  const ch = Math.min(chNo - 1, Math.max(0, c.total - 1));
  const t0 = Date.now();
  let r;
  try {
    r = await grabChapter(ctx, bookId, ch, { free: true });
  } catch (e) {
    return { message: shelfLine + `\n《${bookId}》第 ${ch + 1} 章抓取时报错：` + e.message };
  }
  const ms = ((Date.now() - t0) / 1000).toFixed(1);
  const signed = await signedIn(ctx);
  const head = `《${bookId}》目录 ${c.total} 章；第 ${ch + 1} 章用了 ${ms} 秒；宿主登录状态：${signed ? "已登录" : "未登录"}。`;
  if (!r.locked) {
    const paras = toParas(r.text);
    await ctx.files.write(txtPath(bookId, ch), r.text);
    await countToday(ctx);
    return { message: head + `拿到 ${r.text.length} 字、${paras.length} 段。开头：“${paras.slice(0, 2).join(" / ").slice(0, 60)}”\n` + shelfLine };
  }
  // 没抓到：把看到的都报回来。/ Nothing captured: report everything that was seen.
  const d = r.diag || {};
  const parts = [head + (r.needLogin ? "页面提示没登录京东读书。" : "没抓到正文。")];
  if (d.url) parts.push(`网址 ${String(d.url).slice(0, 110)}`);
  if (d.title) parts.push(`标题 ${d.title}`);
  if (d.frames && d.frames.length) parts.push(`frame ${d.frames.join(" | ").slice(0, 130)}`);
  parts.push(`正文元素 ${d.n || 0} 个，各元素字数 ${JSON.stringify(d.lens || [])}`);
  parts.push(`页面上像章节的 id：${(d.ids || []).join(",") || "（没有）"}`);
  parts.push(`页面文字共 ${d.textLen || 0} 字，开头：“${(d.head || "").slice(0, 120)}”`);
  parts.push(`接口响应 ${r.resp ? r.resp.length : 0} 条：`);
  for (const x of (r.resp || []).slice(0, 6)) parts.push("· " + x);
  parts.push(shelfLine);
  parts.push(`HTML 片段：${(d.html || "").slice(0, 500)}`);
  await ctx.files.write(`${dirOf(bookId)}/probe.json`, JSON.stringify({ diag: d, resp: r.resp }, null, 1));
  return { message: parts.join("\n") };
}

// 试搜：报告搜到了什么，好判断字段名对不对。/ Try a search and report what came back, so the field shapes can be
// checked.
export async function probeSearch(ctx, { values = {} } = {}) {
  const kw = str(values && values.probeSearch, 60).trim();
  if (!kw) return { message: "先填一个搜索词。" };
  const r = await search(ctx, { q: kw });
  const head = `搜“${kw}”：${r.items.length} 本（响应 ${r.dbg.resp} 条、候选 ${r.dbg.cands} 组）`;
  if (!r.items.length) return { message: head + "\n一本都没认出来，把这条发我。" };
  return { message: head + "\n" + r.items.slice(0, 5).map((b) => `${b.title} / ${b.author || "（无作者）"}（${b.bookId}）`).join("\n") };
}

export async function panel(ctx) {
  const s = await status(ctx);
  const blocks = [];
  blocks.push({ type: "section", text: "登录" });
  blocks.push({
    type: "text",
    text: s.signedIn
      ? "已登录京东读书。"
      : "还没登录。点下面的按钮，在远程画面里打开京东读书登录一次，登录状态留在宿主上。",
  });
  blocks.push({ type: "button", text: "去登录京东读书", primary: !s.signedIn, login: ORIGIN + "/" });
  if (s.signedIn) blocks.push({ type: "button", text: "退出登录", danger: true, fn: "signOut", confirm: "清掉宿主上的京东登录？" });

  blocks.push({ type: "section", text: "抓取测试" });
  blocks.push({ type: "input", key: "probeBook", label: "书号或书名（reader 网址里 ebookId= 后面那串数字）" });
  blocks.push({ type: "input", key: "probeCh", label: "第几章（默认 1）" });
  blocks.push({ type: "button", text: "试抓一章", fn: "probe" });
  blocks.push({ type: "text", muted: true, text: "看这条消息就知道抓得对不对：字数太少或判成“没有购买”，通常是页面结构变了。" });

  blocks.push({ type: "section", text: "搜索测试" });
  blocks.push({ type: "input", key: "probeSearch", label: "搜索词（比如：三体）" });
  blocks.push({ type: "button", text: "试搜", fn: "probeSearch" });
  blocks.push({ type: "text", muted: true, text: "设备上点“搜索”也是走这条路；搜不出来时先用这里看看宿主要到了什么。" });
  blocks.push({ type: "section", text: "今天" });
  blocks.push({ type: "text", text: `已经取了 ${s.today} 章（上限 ${s.maxDay || "不限"}），每翻一页停 ${s.gap} 秒。` });
  return { blocks };
}
