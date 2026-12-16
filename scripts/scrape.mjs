// Обновляет docs/posts.json и docs/img/ из публичного Telegram-канала.
// Запуск: node scripts/scrape.mjs
// Без внешних зависимостей, Node 20.

import { mkdir, readFile, writeFile, readdir, unlink, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseChannel, allowedImageUrl } from "./parse.mjs";

// ======================= НАСТРОЙКИ =======================
const CHANNEL = process.env.CHANNEL || "yamorpeh"; // имя канала без @
const PAGES_BACK = 3;   // сколько дополнительных страниц истории загрузить (по ~20 постов)
const MAX_POSTS = 60;   // сколько постов хранить в posts.json
// =========================================================

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DOCS = path.join(ROOT, "docs");
const IMG_DIR = path.join(DOCS, "img");
const POSTS_FILE = path.join(DOCS, "posts.json");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

async function fetchWithTimeout(url, accept, ms = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      redirect: "manual",
      signal: ctrl.signal,
      headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "ru,en;q=0.5" },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTelegram(url) {
  for (let hop = 0; hop < 3; hop++) {
    const u = new URL(url);
    if (u.protocol !== "https:" || !["t.me", "telegram.me"].includes(u.hostname)) throw new Error("bad telegram url");
    const res = await fetchWithTimeout(url, "text/html,application/xhtml+xml");
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("redirect without location");
      url = new URL(loc, url).toString();
      continue;
    }
    if (!res.ok) throw new Error("telegram HTTP " + res.status);
    return await res.text();
  }
  throw new Error("too many redirects");
}

function imageType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf.length > 4 && buf.subarray(0, 4).toString("latin1") === "GIF8") return "gif";
  if (buf.length > 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return null;
}

async function downloadImage(url) {
  for (let hop = 0; hop < 3; hop++) {
    if (!allowedImageUrl(url)) return null;
    const res = await fetchWithTimeout(url, "image/avif,image/webp,image/apng,image/*,*/*;q=0.8");
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return null;
      url = new URL(loc, url).toString();
      continue;
    }
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
    const ext = imageType(buf);
    return ext ? { buf, ext } : null;
  }
  return null;
}

async function readOldPosts() {
  try {
    const data = JSON.parse(await readFile(POSTS_FILE, "utf8"));
    const map = new Map();
    for (const p of data.posts || []) map.set(Number(p.id), p);
    return map;
  } catch {
    return new Map();
  }
}

function existingImage(id, n) {
  for (const ext of ["jpg", "png", "webp", "gif"]) {
    const name = n === 0 ? `${id}.${ext}` : `${id}_${n}.${ext}`;
    if (existsSync(path.join(IMG_DIR, name))) return "img/" + name;
  }
  return null;
}

async function ensureImage(id, n, srcUrl) {
  const have = existingImage(id, n);
  if (have) return have;
  if (!srcUrl) return null;
  try {
    const img = await downloadImage(srcUrl);
    if (!img) return null;
    const name = n === 0 ? `${id}.${img.ext}` : `${id}_${n}.${img.ext}`;
    const tmp = path.join(IMG_DIR, name + ".tmp");
    await writeFile(tmp, img.buf);
    await rename(tmp, path.join(IMG_DIR, name));
    return "img/" + name;
  } catch (e) {
    console.warn(`image ${id}/${n}: ${e.message}`);
    return null;
  }
}

async function main() {
  await mkdir(IMG_DIR, { recursive: true });
  const old = await readOldPosts();

  const collected = new Map();
  let before = null;
  let ok = false;
  for (let page = 0; page <= PAGES_BACK; page++) {
    const url = `https://t.me/s/${CHANNEL}` + (before ? `?before=${before}` : "");
    let html;
    try {
      html = await fetchTelegram(url);
    } catch (e) {
      console.error(`fetch failed ${url}: ${e.message}`);
      break;
    }
    const parsed = parseChannel(html, CHANNEL);
    if (!parsed.ok) {
      console.error(`unrecognized page ${url}`);
      break;
    }
    ok = true;
    for (const p of parsed.posts) if (!collected.has(p.id)) collected.set(p.id, p);
    if (!parsed.next_before || parsed.next_before === before) { before = null; break; }
    before = parsed.next_before;
    if (collected.size >= MAX_POSTS) break;
  }

  if (!ok || collected.size === 0) {
    console.error("Telegram недоступен или страница не распознана — оставляем прежний posts.json");
    process.exit(old.size ? 0 : 1);
  }

  const posts = [...collected.values()].sort((a, b) => b.id - a.id).slice(0, MAX_POSTS);
  const out = [];
  for (const p of posts) {
    let photo = null;
    let videoThumb = null;
    if (p.photos.length) photo = await ensureImage(p.id, 0, p.photos[0]);
    if (p.video_thumb_src) videoThumb = await ensureImage(p.id, p.photos.length ? 1 : 0, p.video_thumb_src);
    // если картинку скачать не удалось — оставляем прежнюю локальную, если она была
    const prev = old.get(p.id);
    if (!photo && p.photos.length && prev && prev.photo) photo = prev.photo;
    if (!videoThumb && p.video_thumb_src && prev && prev.video_thumb) videoThumb = prev.video_thumb;
    out.push({
      id: p.id,
      url: `https://t.me/${CHANNEL}/${p.id}`,
      date: p.date,
      text: p.text,
      html: p.html,
      photo,
      video_thumb: videoThumb,
      has_video: !!p.has_video,
      views: p.views,
    });
  }

  // удаляем картинки, на которые больше не ссылается posts.json
  const used = new Set();
  for (const p of out) for (const v of [p.photo, p.video_thumb]) if (v) used.add(path.basename(v));
  let removed = 0;
  for (const f of await readdir(IMG_DIR)) {
    if (f === ".gitkeep") continue;
    if (!used.has(f)) { await unlink(path.join(IMG_DIR, f)); removed++; }
  }

  let updated = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  try {
    const prev = JSON.parse(await readFile(POSTS_FILE, "utf8"));
    if (JSON.stringify(prev.posts) === JSON.stringify(out) && prev.updated) updated = prev.updated;
  } catch {}

  const json = JSON.stringify({ channel: CHANNEL, updated, posts: out, next_before: null }, null, 2) + "\n";
  await writeFile(POSTS_FILE, json);
  console.log(`posts: ${out.length}, images: ${used.size}, removed images: ${removed}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
