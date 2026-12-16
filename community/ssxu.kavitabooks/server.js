// SPDX-FileCopyrightText: 2026 Treader contributors
// SPDX-License-Identifier: Apache-2.0
// Kavita（宿主部分）：只读用户的 Kavita，另加把阅读进度写回去。地址、API Key、账号都只在宿主面板的设置里，不进设备。
// - 书库和系列列表来自 /api/Library/libraries 和 /api/Series/v2，按页取，在 files/ 里缓存几分钟。
// - 目录来自 /api/Series/series-detail，摊平成“卷 › 章”，每章带页数和已读页数。
// - 下载：/api/Download/chapter 给的是一个 zip（一章一个文件），解开取出里面的 EPUB / CBZ / PDF，交给设备存到卡上。
// - 封面：/api/Image/series-cover 转成 300×400 灰度 JPEG，一批 8 张打成一个 zip，设备用 remote.unpack 一次收下。
// - 进度：打开书时用 /api/Reader/continue-point + get-progress 拉回读到哪一章哪一页；读完或离开时 POST /api/Reader/progress
//   （读完再补一个 mark-chapter-read）。
// Kavita (host half): reads the user's own Kavita and writes reading progress back. Address, API key and account live in
// the host panel settings and never reach the device.
// - Libraries and series pages come from /api/Library/libraries and /api/Series/v2, cached in files/ for a few minutes.
// - The table of contents comes from /api/Series/series-detail, flattened to volumes and chapters with page counts.
// - Downloads: /api/Download/chapter answers a zip holding one chapter file; it is unzipped and the EPUB/CBZ/PDF inside
//   is handed to the device to keep on the card.
// - Covers: /api/Image/series-cover grayed to 300x400, eight per zip for the device's pack cache via remote.unpack.
// - Progress: /api/Reader/continue-point plus get-progress say where to resume; leaving a chapter POSTs
//   /api/Reader/progress (plus mark-chapter-read when finished).

// 多语言：给设备看的文字用 tr(ctx, "中文", {占位})，按设备语言查 i18n/（宿主 0.4.13 起有 ctx.t；老宿主原样中文）。
// Multilingual: text for the device goes through tr(ctx, "Chinese", {placeholders}), looked up in i18n/ by the device
// language (ctx.t from host 0.4.13; older hosts keep the Chinese).
const tr = (ctx, s, a) => (ctx.t ? ctx.t(s, a) : a ? s.replace(/\{(\w+)\}/g, (m, k) => (a[k] === undefined ? m : String(a[k]))) : s);

import { inflateRawSync } from "node:zlib";

const PAGE = 100;            // 系列列表一页几条 / Series per list page
const READY_TTL = 3600e3;    // 交给设备的 blob 没取走一小时后删 / Blobs not collected within an hour are dropped
const CFG = { listTtl: 5, cacheMB: 100, keepBooks: 8, sync: true };
const COVER_W = 300, COVER_H = 400;

const str = (v) => (v === undefined || v === null ? "" : String(v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function fail(message, code = 502) {
  return Object.assign(new Error(message), { code });
}

// MangaFormat：0 图片、1 压缩包（CBZ）、3 EPUB、4 PDF。/ 0 image, 1 archive (CBZ), 3 EPUB, 4 PDF.
const FMT = (f) => (f === 3 ? "EPUB" : f === 4 ? "PDF" : f === 1 ? "CBZ" : f === 0 ? "图片" : "");

function cfg(ctx) {
  const s = (ctx.settings && ctx.settings()) || {};
  for (const k of ["listTtl", "cacheMB", "keepBooks"]) {
    const v = Number(s[k]);
    if (Number.isFinite(v) && v > 0) CFG[k] = v;
  }
  CFG.sync = s.sync !== false;
  return {
    url: str(s.url).trim().replace(/\/+$/, ""),
    key: ctx.secret ? str(ctx.secret("apiKey")) : str(s.apiKey),
    user: str(s.username),
    pass: ctx.secret ? str(ctx.secret("password")) : str(s.password),
    sync: CFG.sync,
  };
}

/* ---- 连接 / Connection ---- */

async function login(ctx, c) {
  let r;
  try {
    r = await ctx.fetch(c.url + "/api/Account/login", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ username: c.user, password: c.pass }),
      signal: AbortSignal.timeout(60e3),
    });
  } catch (e) {
    throw fail(tr(ctx, "连不上 Kavita（{err}）", { err: String(e.cause?.code || e.message).slice(0, 60) }));
  }
  if (!r.ok) throw fail(tr(ctx, "Kavita 登录失败（{status}）：用户名或密码不对", { status: r.status }), 401);
  const j = await r.json().catch(() => null);
  const tk = j && str(j.token);
  if (!tk) throw fail(tr(ctx, "Kavita 没给登录令牌"), 401);
  await ctx.kv.set("token", tk);
  return tk;
}

// 头部：有 API Key 就用 x-api-key；否则登录换 JWT 再用 Bearer。/ Headers: x-api-key when there is one, else a JWT.
async function bearer(ctx, c) {
  if (c.key) return { "x-api-key": c.key };
  let tk = str(await ctx.kv.get("token"));
  if (!tk) {
    if (!c.user) throw fail(tr(ctx, "还没设置 Kavita：在宿主面板“应用 › 设置”里填地址，并填 API Key 或用户名密码"), 400);
    tk = await login(ctx, c);
  }
  return { authorization: "Bearer " + tk };
}

async function api(ctx, method, path, body, as = "json") {
  const c = cfg(ctx);
  if (!c.url) throw fail(tr(ctx, "还没设置 Kavita 地址：在宿主面板“应用 › 设置”里填"), 400);
  const send = (headers) =>
    ctx.fetch(c.url + path, {
      method,
      headers: { accept: as === "json" ? "application/json" : "*/*", ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60e3),
    });
  let r;
  try {
    r = await send(await bearer(ctx, c));
    if (r.status === 401 && !c.key) {
      // 令牌过期就重新登录再试一次。/ Re-login once when the token expired.
      await ctx.kv.set("token", "");
      r = await send(await bearer(ctx, c));
    }
  } catch (e) {
    if (e && e.code) throw e;
    throw fail(tr(ctx, "连不上 Kavita（{err}）", { err: String(e.cause?.code || e.message).slice(0, 60) }));
  }
  if (r.status === 401 || r.status === 403) throw fail(tr(ctx, "Kavita 不认这个 API Key（或账号没权限）"), 401);
  if (r.status === 404) throw fail(tr(ctx, "Kavita 上找不到（书或章节可能被删了）"), 404);
  if (!r.ok) throw fail(tr(ctx, "Kavita 返回 {status}", { status: r.status }));
  if (as === "bytes") return Buffer.from(await r.arrayBuffer());
  const txt = await r.text();
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

/* ---- 宿主缓存 / Host cache ---- */

// 列表缓存：files/ 里的 c_<key>.json，超过 cacheMB 就从最旧的删。/ List cache files, oldest out past cacheMB.
async function cached(ctx, key, fresh, make) {
  const name = "c_" + key + ".json";
  if (!fresh) {
    try {
      const old = JSON.parse((await ctx.files.read(name)).toString("utf8"));
      if (Date.now() - old.t < CFG.listTtl * 60e3) return old.v;
    } catch {}
  }
  const v = await make();
  await ctx.files.write(name, JSON.stringify({ t: Date.now(), v }));
  await trimFiles(ctx);
  return v;
}

async function trimFiles(ctx) {
  const index = (await ctx.kv.get("files")) || {};
  let changed = false;
  for (const f of await ctx.files.list()) {
    const n = str(f);
    if (!/^c_.*\.json$/.test(n) || index[n]) continue;
    index[n] = { t: Date.now(), size: (await ctx.files.read(n)).length };
    changed = true;
  }
  const names = Object.keys(index).sort((a, b) => index[a].t - index[b].t);
  let total = names.reduce((s, n) => s + (index[n].size || 0), 0);
  while (names.length && total > CFG.cacheMB * 1048576) {
    const n = names.shift();
    total -= index[n].size || 0;
    await ctx.files.remove(n).catch(() => {});
    delete index[n];
    changed = true;
  }
  if (changed) await ctx.kv.set("files", index);
}

// 交给设备的 blob：取走就删，没取走的一小时后删。/ Blobs for the device: removed once collected, or after an hour.
async function sweep(ctx) {
  const ready = (await ctx.kv.get("ready")) || {};
  let changed = false;
  for (const [k, v] of Object.entries(ready)) {
    if (Date.now() - (v.t || 0) < READY_TTL) continue;
    await ctx.blob.remove(v.blob).catch(() => {});
    delete ready[k];
    changed = true;
  }
  if (changed) await ctx.kv.set("ready", ready);
  return ready;
}

async function hand(ctx, key, data, type) {
  const ready = await sweep(ctx);
  if (ready[key]) await ctx.blob.remove(ready[key].blob).catch(() => {});
  const blob = await ctx.blob.put(data, type);
  ready[key] = { blob, t: Date.now() };
  await ctx.kv.set("ready", ready);
  return blob;
}

export async function done(ctx, { key } = {}) {
  const ready = (await ctx.kv.get("ready")) || {};
  key = str(key);
  if (ready[key]) {
    await ctx.blob.remove(ready[key].blob).catch(() => {});
    delete ready[key];
    await ctx.kv.set("ready", ready);
  }
  return { ok: true };
}

/* ---- 书库和列表 / Libraries and lists ---- */

export async function libraries(ctx, { fresh = false } = {}) {
  cfg(ctx);
  const libs = await cached(ctx, "libs", fresh, async () => {
    const list = await api(ctx, "GET", "/api/Library/libraries");
    if (!Array.isArray(list)) throw fail(tr(ctx, "Kavita 回复的格式变了，请更新应用"));
    return list
      .map((l) => ({ id: num(l.id), name: str(l.name) || tr(ctx, "（无名书库）"), type: num(l.type) }))
      .filter((l) => l.id)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  });
  return { libs, caps: { keepBooks: CFG.keepBooks, sync: CFG.sync } };
}

// 书库过滤用 Kavita 自己的筛选语句（Libraries 等于）；万一不灵，退回把整库拿回来自己按 libraryId 筛。
// Filter by library through Kavita's own statement; if that answers nothing, fetch everything and filter locally.
async function seriesPage(ctx, lib, page) {
  const body = {
    statements: lib ? [{ field: 19, comparison: 0, value: str(lib) }] : [],
    combination: 1,
    entityType: 0,
    sortOptions: { sortField: 1, isAscending: true },
  };
  const q = `/api/Series/v2?PageNumber=${page}&PageSize=${PAGE}`;
  const arr = await api(ctx, "POST", q, body);
  let items = Array.isArray(arr) ? arr : [];
  if (lib && page === 1 && !items.length) {
    const all = [];
    for (let p = 1; p <= 20; p++) {
      const r = await api(ctx, "POST", `/api/Series/all-v2?PageNumber=${p}&PageSize=${PAGE}`, {});
      const a = Array.isArray(r) ? r : [];
      all.push(...a.filter((x) => String(x.libraryId) === str(lib)));
      if (a.length < PAGE) break;
    }
    if (all.length) {
      ctx.warn("Kavita 的书库筛选没生效，改成自己筛（书库 " + lib + "）");
      return { items: all.slice(0, PAGE), more: false, fallback: true };
    }
  }
  return { items, more: items.length >= PAGE, fallback: false };
}

const brief = (s) => ({
  id: num(s.id),
  name: str(s.name || s.title || "").slice(0, 120),
  libraryId: num(s.libraryId),
  libraryName: str(s.libraryName || "").slice(0, 60),
  pages: num(s.pages),
  pagesRead: num(s.pagesRead),
  format: FMT(num(s.format)),
  words: num(s.wordCount),
});

export async function series(ctx, { lib = "", page = 1, fresh = false } = {}) {
  cfg(ctx);
  lib = str(lib);
  page = Math.max(1, Math.min(10000, num(page) || 1));
  const r = await cached(ctx, `s_${lib}_${page}`, fresh, () => seriesPage(ctx, lib, page));
  const items = (r.items || []).map(brief).filter((x) => x.id && x.name);
  return { items, more: !!r.more, page };
}

/* ---- 真实页数 / Real page counts ---- */

// 几本书的总页数和已读页数：封面上的百分比按这个画，免得用缓存里的旧数。
// Total and read page counts for a few series: the badges use these instead of stale cached numbers.
export async function stats(ctx, { ids = [] } = {}) {
  cfg(ctx);
  const list = (Array.isArray(ids) ? ids : []).map(num).filter((x) => x > 0).slice(0, 12);
  const items = [];
  for (const id of list) {
    try {
      const s = await api(ctx, "GET", `/api/Series/${id}`);
      if (s && s.id) items.push({ id: num(s.id), pages: num(s.pages), pagesRead: num(s.pagesRead) });
    } catch (e) {
      ctx.warn("系列 " + id + " 的进度没取到：" + String((e && e.message) || e).slice(0, 60));
    }
  }
  return { items };
}

/* ---- 目录（内部用）/ Chapter list (internal) ---- */

const extOf = (c) => {
  const f = (c.files || [])[0];
  const e = str(f && f.extension).replace(/^\./, "").toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(e) ? e : "";
};

const briefCh = (c, tr) => ({
  id: num(c.id),
  volumeId: num(c.volumeId),
  title: str(c.title || c.range || c.titleName || "").slice(0, 80) || tr("第 {n} 章", { n: str(c.number || "?") }),
  number: str(c.number || ""),
  pages: num(c.pages),
  pagesRead: num(c.pagesRead),
  format: FMT(num(c.format)),
  ext: extOf(c),
  // Kavita 记的“这一章最后一次被读”的时间。/ When Kavita last saw this chapter being read.
  at: Date.parse(str(c.lastReadingProgressUtc)) || 0,
});

// 一本书的章节，按卷和编号排好。/ A book's chapters, ordered by volume and number.
async function chapterList(ctx, seriesId) {
  cfg(ctx);
  const d = await cached(ctx, "d_" + seriesId, false, () => api(ctx, "GET", `/api/Series/series-detail?seriesId=${seriesId}`));
  if (!d || typeof d !== "object") throw fail(tr(ctx, "Kavita 没给这本书的目录"), 404);
  const vols = Array.isArray(d.volumes) ? d.volumes : [];
  const rows = [];
  for (const v of vols) for (const c of Array.isArray(v.chapters) ? v.chapters : []) rows.push({ c, vol: num(v.number) });
  // 特刊（isSpecial）不在任何卷里，放在最前面。/ Specials live outside volumes and go first.
  for (const c of d.specials || []) rows.unshift({ c, vol: -1 });
  rows.sort((a, b) => (a.vol - b.vol) || (num(a.c.minNumber) - num(b.c.minNumber)) || (num(a.c.sortOrder) - num(b.c.sortOrder)));
  return rows.map(({ c }) => briefCh(c, (s, a) => tr(ctx, s, a))).filter((x) => x.id);
}

/* ---- 进度 / Progress ---- */

// 宿主自己也存一份进度，做设备和 Kavita 之外的第三方：哪边往前走得更远就以哪边为准。
// The host keeps its own copy and arbitrates between device and Kavita: whichever is further along wins.

const progAll = async (ctx) => (await ctx.kv.get("prog")) || {};

const progSeq = async (ctx) => {
  const s = ((await ctx.kv.get("progSeq")) || 0) + 1;
  await ctx.kv.set("progSeq", s);
  return s;
};

// Kavita 那边的进度：continue-point 给章节，get-progress 给页码和最后写入时间。
// Kavita's side: chapter, page and when that progress was last written.
async function kavitaPos(ctx, seriesId) {
  let chapterId = 0;
  let volumeId = 0;
  let page = 0;
  let at = 0;
  try {
    const cp = await api(ctx, "GET", `/api/Reader/continue-point?seriesId=${seriesId}`);
    chapterId = num(cp && cp.id);
    volumeId = num(cp && cp.volumeId);
    at = Date.parse(str(cp && cp.lastReadingProgressUtc)) || 0;
  } catch {}
  if (chapterId) {
    try {
      const p = await api(ctx, "GET", `/api/Reader/get-progress?chapterId=${chapterId}`);
      page = num(p && (p.pageNum ?? p.page));
      at = Date.parse(str(p && p.lastModifiedUtc)) || at;
    } catch {}
  }
  return chapterId ? { chapterId, volumeId, page, at } : null;
}

const atOf = (p) => (p && num(p.at)) || 0;

// 位置打分：章节顺序 + 章内比例。/ Score a position: chapter order plus in-chapter fraction.
function scoreOf(p, order, pagesOf) {
  const i = order.indexOf(num(p.chapterId));
  if (i < 0) return -1;
  const pages = Math.max(1, num(pagesOf(num(p.chapterId))));
  return i + Math.min(1, num(p.page) / pages);
}

// 谁说了算：差得不多（同一章或相邻）就听刚读过的；差得远就听走得远的，免得别人读完的章节被退回去。
// Who wins: when the two are close, the most recent reader leads; far apart, the further one does.
function better(a, b, order, pagesOf) {
  if (!a) return false;
  if (!b) return true;
  const sa = scoreOf(a, order, pagesOf);
  const sb = scoreOf(b, order, pagesOf);
  if (Math.abs(sa - sb) <= 0.5 && atOf(a) && atOf(b)) return atOf(a) > atOf(b);
  return sa > sb;
}

// 该打开哪一章：合并 Kavita、宿主和设备三边的进度，取最靠后的；顺手把这一页带回来。
// Which chapter to open: merge Kavita, host and device, take the furthest; its page comes along.
export async function progress(ctx, { seriesId, seq = 0 } = {}) {
  cfg(ctx);
  seriesId = num(seriesId);
  if (!seriesId) throw fail(tr(ctx, "系列编号不对"), 400);
  const list = await chapterList(ctx, seriesId);
  const order = list.map((x) => x.id);
  const pmap = new Map(list.map((x) => [x.id, x.pages]));
  const pagesOf = (id) => pmap.get(num(id)) || 0;
  const all = await progAll(ctx);
  const local = all[String(seriesId)] || null;
  const kp = await kavitaPos(ctx, seriesId);
  const fromKavita = better(kp, local, order, pagesOf);
  let best = fromKavita ? kp : local;
  const who = fromKavita ? "kavita" : local ? "local" : "none";
  if (best) {
    const ch = list.find((x) => x.id === best.chapterId);
    if (ch) best = { ...best, volumeId: ch.volumeId || best.volumeId, title: ch.title, pages: ch.pages, format: ch.format, ext: ch.ext };
  }
  // 宿主发现 Kavita 走得更远时先记下来，设备下次打开就跟着走。
  // When Kavita is ahead, record it locally so the next open follows it.
  if (fromKavita || !local) {
    all[String(seriesId)] = {
      ...(best || { chapterId: 0, volumeId: 0, page: 0 }),
      seq: await progSeq(ctx),
      at: atOf(best) || Date.now(),
      src: who,
    };
    await ctx.kv.set("prog", all);
  }
  const rec = all[String(seriesId)] || null;
  let targetId = best && best.chapterId ? num(best.chapterId) : 0;
  if (!targetId) {
    const first = list.find((x) => x.pagesRead < x.pages) || list[0];
    targetId = first ? first.id : 0;
  }
  const t = list.find((x) => x.id === targetId) || null;
  return {
    seriesId,
    chapterId: targetId,
    volumeId: t ? t.volumeId : best ? best.volumeId : 0,
    pageNum: best && num(best.chapterId) === targetId ? num(best.page) : 0,
    title: t ? t.title : "",
    pages: t ? t.pages : 0,
    format: t ? t.format : "",
    ext: t ? t.ext : "",
    at: rec ? atOf(rec) : 0,
    seq: rec ? rec.seq : 0,
    who,
  };
}

// 设备报进度：和宿主、Kavita 的比，只有真的往前走才收下并写回 Kavita。
// A report from the device: accepted only when it moves forward, then pushed to Kavita.
export async function save(ctx, a = {}) {
  const c = cfg(ctx);
  const seriesId = num(a.seriesId);
  const chapterId = num(a.chapterId);
  if (!seriesId || !chapterId) throw fail(tr(ctx, "章节信息不全，没能记进度"), 400);
  const list = await chapterList(ctx, seriesId);
  const order = list.map((x) => x.id);
  const pmap = new Map(list.map((x) => [x.id, x.pages]));
  const pagesOf = (id) => pmap.get(num(id)) || 0;
  const ch = list.find((x) => x.id === chapterId) || null;
  const incoming = {
    chapterId,
    volumeId: num(a.volumeId) || (ch ? ch.volumeId : 0),
    page: Math.max(0, num(a.page)),
    pages: ch ? ch.pages : num(a.pages),
    at: num(a.at) || Date.now(),
    src: "device",
  };
  const all = await progAll(ctx);
  const local = all[String(seriesId)] || null;
  // 每次都问一次 Kavita：三边一致比省两个请求重要。/ Ask Kavita every time: consistency beats saving a request.
  const kp = await kavitaPos(ctx, seriesId);
  const base = better(kp, local, order, pagesOf) ? kp : local;
  const accepted = better(incoming, base, order, pagesOf);
  const best = accepted ? incoming : base;
  let rec = local;
  if (accepted) {
    rec = { ...incoming, seq: await progSeq(ctx), at: incoming.at || Date.now(), src: "device" };
    all[String(seriesId)] = rec;
    await ctx.kv.set("prog", all);
    if (c.sync) {
      await api(ctx, "POST", "/api/Reader/progress", {
        libraryId: num(a.libraryId),
        seriesId,
        volumeId: rec.volumeId,
        chapterId: rec.chapterId,
        pageNum: rec.page,
      });
      if (a.done) {
        await api(ctx, "POST", "/api/Reader/mark-chapter-read", {
          seriesId,
          chapterId,
          generateReadingSession: false,
        }).catch(() => {});
      }
      // 记住刚写回去的位置，后面的比较不会落后。/ Remember what we just pushed.
      const kpAll = (await ctx.kv.get("kp")) || {};
      kpAll[String(seriesId)] = { at: Date.now(), v: { chapterId: rec.chapterId, volumeId: rec.volumeId, page: rec.page } };
      await ctx.kv.set("kp", kpAll);
    }
  }
  let next = 0;
  if (a.done) {
    const i = order.indexOf(chapterId);
    if (i >= 0 && list[i + 1]) next = list[i + 1].id;
  }
  return {
    ok: true,
    sync: c.sync,
    accepted,
    chapterId: best ? num(best.chapterId) : chapterId,
    page: best ? num(best.page) : incoming.page,
    at: best ? atOf(best) : 0,
    seq: rec ? rec.seq : 0,
    next,
  };
}

/* ---- 下载 / Downloads ---- */

// 解开 Kavita 给的 zip（store 和 deflate 都认），取出里面的书文件。/ Unzip what Kavita sent and take the book file.
function unzip(buf) {
  let i = buf.length - 22;
  for (; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) break;
  if (i < 0) return [];
  const count = buf.readUInt16LE(i + 10);
  let off = buf.readUInt32LE(i + 16);
  const out = [];
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    let data = null;
    try {
      if (method === 0) data = Buffer.from(raw);
      else if (method === 8) data = inflateRawSync(raw);
    } catch {
      data = null;
    }
    if (data && data.length) out.push({ name, data });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const MIME = {
  epub: "application/epub+zip",
  cbz: "application/vnd.comicbook+zip",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
};

const extName = (name) => (/\.([a-z0-9]+)$/i.exec(str(name)) || [, ""])[1].toLowerCase();

// 扩展名不可信时看内容开头（magic bytes）。/ Sniff the content when the file name cannot be trusted.
function sniff(b) {
  if (!b || !b.length) return "";
  const head = b.toString("latin1", 0, 8);
  if (head.startsWith("%PDF")) return "pdf";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "png";
  if (b[0] === 0x50 && b[1] === 0x4b) return "zip";
  return "";
}

// 像不像纯文本：开头一千字节里几乎没有控制字符。/ Plain text: almost no control bytes in the first KB.
function isText(b) {
  if (!b || !b.length) return false;
  const n = Math.min(b.length, 1024);
  let good = 0;
  for (let i = 0; i < n; i++) {
    const c = b[i];
    if (c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 160) good++;
  }
  return good / n > 0.9;
}

export async function book(ctx, { chapterId } = {}) {
  cfg(ctx);
  chapterId = num(chapterId);
  if (!chapterId) throw fail(tr(ctx, "章节编号不对"), 400);
  const buf = await api(ctx, "GET", `/api/Download/chapter?chapterId=${chapterId}`, undefined, "bytes");
  if (!buf || !buf.length) throw fail(tr(ctx, "Kavita 没给文件"), 422);
  // Kavita 对“单文件且不是图片”的章节直接返回原始文件，只有多文件或图片章节才打成 zip。
  // For a single non-image file Kavita answers the raw file; only multi-file or image chapters come as a zip.
  const files = unzip(buf);
  let data = null;
  let ext = "";
  let name = "chapter";
  // 整块就是一个 EPUB：zip 里有 mimetype 这一项（EPUB 规范要求它在最前面）。/ A whole EPUB: it carries a "mimetype" entry.
  const isEpub = files.some((f) => f.name.toLowerCase() === "mimetype");
  if (isEpub) {
    data = buf;
    ext = "epub";
  } else {
    const named = files.find((f) => /\.(epub|cbz|pdf|txt)$/i.test(f.name));
    if (named) {
      data = named.data;
      ext = extName(named.name);
      name = named.name;
    } else {
      const imgs = files.filter((f) => ["jpg", "jpeg", "png"].includes(extName(f.name)));
      const others = files.filter((f) => !["jpg", "jpeg", "png"].includes(extName(f.name)));
      if (imgs.length && !others.length) {
        // 整个 zip 都是图片，本身就是一个能用的 CBZ，原样交给设备。/ Nothing but pictures: already a usable CBZ.
        data = buf;
        ext = "cbz";
      } else if (imgs.length > 1) {
        // 一章里混着别的文件：只把图片按名字排好打成一屏一张的 CBZ。/ Mixed content: pack just the pictures.
        imgs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        data = ctx.zip(imgs.map((f, i) => [String(i + 1).padStart(3, "0") + ".jpg", f.data]));
        ext = "cbz";
        name = "chapter.cbz";
      } else if (imgs.length === 1) {
        data = imgs[0].data;
        ext = extName(imgs[0].name) || sniff(imgs[0].data);
        name = imgs[0].name;
      } else if (files.length) {
        const pick = files.slice().sort((a, b) => b.data.length - a.data.length)[0];
        data = pick.data;
        ext = extName(pick.name) || sniff(pick.data);
        name = pick.name;
      }
    }
  }
  if (!data || !data.length) {
    // 最后退到整块内容：PDF / 图片 / 纯文本。/ Last resort: the whole payload, sniffed.
    data = buf;
    ext = sniff(buf);
    if (!ext && isText(buf)) ext = "txt";
  }
  if (!ext) ext = "bin";
  const blob = await hand(ctx, "b_" + chapterId, data, MIME[ext] || "application/octet-stream");
  return { blob, key: "b_" + chapterId, ext, name, size: data.length };
}

/* ---- 封面 / Covers ---- */

async function coverJpg(ctx, seriesId) {
  const data = await api(ctx, "GET", `/api/Image/series-cover?seriesId=${seriesId}`, undefined, "bytes");
  if (!data || !data.length) return null;
  try {
    return await ctx.image.gray(data, { width: COVER_W, height: COVER_H, fit: "cover", quality: 80 });
  } catch {
    return null;
  }
}

// 一张封面：设备上没有 remote.unpack 时用。/ One cover, for firmware without remote.unpack.
export async function cover(ctx, { seriesId } = {}) {
  cfg(ctx);
  seriesId = num(seriesId);
  if (!seriesId) return { blob: null };
  const jpg = await coverJpg(ctx, seriesId);
  if (!jpg) return { blob: null };
  return { blob: await hand(ctx, "t_" + seriesId, jpg, "image/jpeg") };
}

// 一批封面（最多 8 张，三路同时取、转灰度）打成一个 zip；十分钟的短期 blob，宿主到期自己删。
// Eight covers at most, three at a time, packed as a ten-minute blob the host deletes itself.
export async function covers(ctx, { ids = [] } = {}) {
  cfg(ctx);
  const list = (Array.isArray(ids) ? ids : []).map(num).filter((x) => x > 0).slice(0, 8);
  const files = [];
  let next = 0;
  async function worker() {
    while (next < list.length) {
      const id = list[next++];
      try {
        const jpg = await coverJpg(ctx, id);
        if (jpg) files.push([id + ".jpg", jpg]);
      } catch (e) {
        ctx.warn("封面 " + id + " 没取到：" + String((e && e.message) || e).slice(0, 80));
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!files.length) return { blob: null };
  return { blob: await ctx.blob.put(ctx.zip(files), "application/zip", { ttl: 600 }) };
}

/* ---- 面板页 / Panel page ---- */

export async function panel(ctx) {
  const c = cfg(ctx);
  if (!c.url) {
    return { blocks: [{ type: "text", muted: true, text: tr(ctx, "先在“设置”里填 Kavita 地址（比如 http://192.168.1.10:5000），再填 API Key 或用户名密码。只读你的 Kavita，另外只把阅读进度写回去。") }] };
  }
  let line = "";
  try {
    const libs = await api(ctx, "GET", "/api/Library/libraries");
    line = Array.isArray(libs) ? tr(ctx, "已连上（{n} 个书库）", { n: libs.length }) : tr(ctx, "Kavita 回复的格式不对");
  } catch (e) {
    line = e.message;
  }
  return {
    blocks: [
      { type: "row", text: "Kavita", sub: line },
      { type: "button", text: tr(ctx, "清空缓存"), fn: "clearCache", confirm: tr(ctx, "清空宿主上 Kavita 的列表缓存和待取文件？Kavita 里的书不受影响。") },
    ],
  };
}

export async function clearCache(ctx) {
  for (const f of await ctx.files.list()) await ctx.files.remove(str(f)).catch(() => {});
  await ctx.kv.set("files", {});
  const ready = (await ctx.kv.get("ready")) || {};
  for (const v of Object.values(ready)) await ctx.blob.remove(v.blob).catch(() => {});
  await ctx.kv.set("ready", {});
  return { ok: true, message: tr(ctx, "已清空") };
}
