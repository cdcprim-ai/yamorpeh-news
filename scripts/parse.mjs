// Разбор публичной страницы Telegram-канала https://t.me/s/<канал>.
// Логика повторяет feed.php (PHP-версия ленты). Без внешних зависимостей, Node 20.

const MAX_TEXT = 8000;

export function allowedImageUrl(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 2000) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  const h = u.hostname.toLowerCase();
  if (h === "telesco.pe" || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.telesco\.pe$/.test(h)) return u.toString();
  if (/^cdn[a-z0-9-]*(\.[a-z0-9-]+)*\.telegram\.org$/.test(h)) return u.toString();
  if (/^cdn[a-z0-9-]*(\.[a-z0-9-]+)*\.cdn-telegram\.org$/.test(h)) return u.toString();
  return null;
}

const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (all, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return all;
      try { return String.fromCodePoint(code); } catch { return all; }
    }
    const k = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED, k) ? NAMED[k] : all;
  });
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function bgUrl(style) {
  if (!style) return null;
  const m = /background-image\s*:\s*url\(\s*(['"]?)([\s\S]*?)\1\s*\)/i.exec(style);
  if (!m) return null;
  let raw = decodeEntities(m[2]).trim();
  if (raw.startsWith("//")) raw = "https:" + raw;
  return allowedImageUrl(raw);
}

// ---------- мини-парсер HTML ----------
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(s))) {
    const name = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
    if (!(name in attrs)) attrs[name] = decodeEntities(val);
  }
  return attrs;
}

export function parseHtml(html) {
  const root = { type: "root", tag: "#root", attrs: {}, children: [], parent: null };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<![^>]*>|<\/\s*([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>/g;
  let last = 0;
  let m;
  const addText = (t) => {
    if (!t) return;
    stack[stack.length - 1].children.push({ type: "text", value: decodeEntities(t), parent: stack[stack.length - 1] });
  };
  while ((m = re.exec(html))) {
    addText(html.slice(last, m.index));
    last = re.lastIndex;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) { stack.length = i; break; }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const node = { type: "element", tag, attrs: parseAttrs(m[3] || ""), children: [], parent: stack[stack.length - 1] };
      stack[stack.length - 1].children.push(node);
      if (!VOID.has(tag) && !m[4]) {
        stack.push(node);
        if (tag === "script" || tag === "style") {
          const end = html.toLowerCase().indexOf("</" + tag, re.lastIndex);
          last = end === -1 ? html.length : end;
          re.lastIndex = last;
        }
      }
    }
  }
  addText(html.slice(last));
  return root;
}

function hasClass(node, cls) {
  if (!node || node.type !== "element") return false;
  return (" " + (node.attrs.class || "").trim().replace(/\s+/g, " ") + " ").includes(" " + cls + " ");
}

function* walk(node) {
  for (const c of node.children || []) {
    yield c;
    if (c.type === "element") yield* walk(c);
  }
}

function findAll(node, pred) {
  const out = [];
  for (const n of walk(node)) if (n.type === "element" && pred(n)) out.push(n);
  return out;
}

function isInside(node, pred, stop) {
  let p = node.parent;
  while (p && p !== stop) {
    if (p.type === "element" && pred(p)) return true;
    p = p.parent;
  }
  return false;
}

// ---------- текст и безопасный HTML ----------
const SKIP = new Set(["script", "style", "iframe", "noscript"]);

function textOf(node) {
  let out = "";
  for (const c of node.children) {
    if (c.type === "text") out += c.value;
    else if (c.type === "element") {
      if (SKIP.has(c.tag)) continue;
      if (c.tag === "br") { out += "\n"; continue; }
      out += textOf(c);
    }
  }
  return out;
}

function cleanText(t) {
  t = t.replace(/\u00a0/g, " ").replace(/\r\n?/g, "\n");
  t = t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n");
  return Array.from(t.trim()).slice(0, MAX_TEXT).join("");
}

function safeHref(href, channel) {
  href = String(href || "").trim();
  if (!href) return null;
  if (href.startsWith("?q=")) return "https://t.me/s/" + channel + href;
  if (href.startsWith("//")) href = "https:" + href;
  else if (href.startsWith("/")) href = "https://t.me" + href;
  if (/^(https?:\/\/|tg:\/\/|mailto:)/i.test(href) && !/[\s"'<>]/.test(href)) return href;
  return null;
}

const ALLOWED = new Set(["a", "b", "i", "strong", "em"]);
const DROP = new Set(["script", "style", "iframe", "object", "embed", "noscript", "svg"]);

function sanitize(node, channel) {
  let out = "";
  for (const c of node.children) {
    if (c.type === "text") { out += escapeHtml(c.value); continue; }
    if (c.type !== "element") continue;
    if (DROP.has(c.tag)) continue;
    if (c.tag === "br") { out += "<br>"; continue; }
    const inner = sanitize(c, channel);
    if (c.tag === "a") {
      const href = safeHref(c.attrs.href, channel);
      out += href ? '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener">' + inner + "</a>" : inner;
      continue;
    }
    if (c.tag === "i" && hasClass(c, "emoji")) { out += inner; continue; }
    if (ALLOWED.has(c.tag)) {
      const parentEmoji = c.parent && c.parent.type === "element" && hasClass(c.parent, "emoji");
      out += parentEmoji ? inner : "<" + c.tag + ">" + inner + "</" + c.tag + ">";
      continue;
    }
    out += inner;
  }
  return out;
}

// ---------- разбор канала ----------
export function parseChannel(html, channel = "yamorpeh") {
  const root = parseHtml(html);
  const byId = new Map();
  const idRe = new RegExp("^" + channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/([1-9]\\d{0,11})$", "i");

  for (const msg of findAll(root, (n) => n.tag === "div" && hasClass(n, "tgme_widget_message") && "data-post" in n.attrs)) {
    const m = idRe.exec(msg.attrs["data-post"] || "");
    if (!m) continue;
    const id = Number(m[1]);
    if (byId.has(id)) continue;

    let date = null;
    const t = findAll(msg, (n) => n.tag === "time" && "datetime" in n.attrs)[0];
    if (t) {
      const ts = Date.parse(t.attrs.datetime);
      if (!Number.isNaN(ts)) date = new Date(ts).toISOString().replace(/\.\d{3}Z$/, "Z");
    }

    let text = "";
    let htmlText = "";
    let textNodes = findAll(msg, (n) => n.tag === "div" && hasClass(n, "tgme_widget_message_text") && !hasClass(n, "js-message_reply_text"));
    if (!textNodes.length) textNodes = findAll(msg, (n) => n.tag === "div" && hasClass(n, "tgme_widget_message_text"));
    const tn = textNodes[textNodes.length - 1];
    if (tn) {
      text = cleanText(textOf(tn));
      htmlText = sanitize(tn, channel).trim().replace(/^(<br>)+|(<br>)+$/g, "");
    }

    const photos = [];
    for (const ph of findAll(msg, (n) => n.tag === "a" && hasClass(n, "tgme_widget_message_photo_wrap"))) {
      const u = bgUrl(ph.attrs.style);
      if (u && !photos.includes(u)) photos.push(u);
    }

    let videoThumb = null;
    let hasVideo = false;
    const vt = findAll(msg, (n) => hasClass(n, "tgme_widget_message_video_thumb") || hasClass(n, "tgme_widget_message_roundvideo_thumb"));
    if (vt.length) {
      hasVideo = true;
      for (const v of vt) {
        const u = bgUrl(v.attrs.style);
        if (u) { videoThumb = u; break; }
      }
    }
    if (!hasVideo && findAll(msg, (n) => hasClass(n, "tgme_widget_message_video_player") || hasClass(n, "tgme_widget_message_roundvideo_player")).length) {
      hasVideo = true;
    }

    if (!photos.length && !videoThumb) {
      for (const lp of findAll(msg, (n) => n.tag === "a" && hasClass(n, "tgme_widget_message_link_preview"))) {
        for (const n of findAll(lp, (x) => (x.attrs.style || "").includes("background-image"))) {
          if (hasClass(n, "emoji")) continue;
          const u = bgUrl(n.attrs.style);
          if (u) { photos.push(u); break; }
        }
        if (photos.length) break;
      }
    }

    let views = null;
    const vn = findAll(msg, (n) => n.tag === "span" && hasClass(n, "tgme_widget_message_views"))[0];
    if (vn) views = textOf(vn).trim();

    byId.set(id, { id, date, text, html: htmlText, photos, video_thumb_src: videoThumb, has_video: hasVideo, views });
  }

  const posts = [...byId.values()].sort((a, b) => b.id - a.id);
  let nextBefore = null;
  const more = findAll(root, (n) => hasClass(n, "tme_messages_more") && "data-before" in n.attrs)[0];
  if (more && /^[1-9]\d{0,11}$/.test(more.attrs["data-before"])) nextBefore = Number(more.attrs["data-before"]);

  const ok = posts.length > 0
    || findAll(root, (n) => hasClass(n, "tgme_channel_history")).length > 0
    || findAll(root, (n) => n.tag === "meta" && n.attrs.property === "og:site_name" && n.attrs.content === "Telegram").length > 0;

  return { ok, posts, next_before: nextBefore };
}
