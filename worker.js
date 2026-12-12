// Readit Bilingual API Worker v20
// 1. 新增 /digest：損友 Mochi 依使用者口味（按讚主題／嗆贏次數）端出「🍉 今日 3 分鐘海外吃瓜頭條」
// 2. /chinglish (icebreaker) 同步回傳 2 個一鍵站隊立場 stances（零額外 API 次數）
// 3. /npc-reply 同步回傳 2 張「⚡ 一鍵反擊嘴砲卡」comebacks，點一下把槓精嗆回去
// 4. 完整保留 v19 所有功能（視覺斷氣、片語中文梯子、單段 A2 降落傘、行前 3 秒生詞預覽、留言黑話拆解、一字多義橋樑、記憶卡）

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

// ---------- Server TTS (quit-reason #3): Cloudflare Workers AI text-to-speech ----------
// Model IDs verified against Cloudflare docs 2026-12-11:
// - "@cf/deepgram/aura-1" exists and is NOT deprecated (English; 12 speakers).
// - "@cf/deepgram/aura-2-en" also exists (English; 40 speakers, pricier).
// - Do NOT use "@cf/myshell-ai/melotts": deprecated 2026-11-20, returns HTTP 410.
// - No Cloudflare-hosted TTS model documents a Chinese option via env.AI.run,
//   so /tts is English-only; non-English requests get {ok:false, error:"tts-en-only"}.
// Aura-1 pricing: $0.015/1k chars (1,363.64 Neurons/1k chars); free tier
// 10,000 Neurons/day (~7,300 chars/day if nothing else uses the pool).
const TTS_MODEL = "@cf/deepgram/aura-1";
const TTS_SPEAKER = "luna";
const TTS_MAX_CHARS = 500;
// Short-post cutoff shared with the frontend (SHORT_WORD_LIMIT in index.html):
// the old predicate (easySubs || wc <= 95 || has image) let 83-word posts
// through as "chill", so the short-post filter never actually excluded them.
const SHORT_WORD_LIMIT = 60;

const ALLOWED_IMG_HOSTS = [
  "i.redd.it",
  "preview.redd.it",
  "external-preview.redd.it",
  "i.imgur.com",
  "theonion.com",
  "www.theonion.com",
  "i0.wp.com",
  "i1.wp.com",
  "i2.wp.com",
  "atlasobscura.com",
  "www.atlasobscura.com",
  "assets.atlasobscura.com",
  "img.atlasobscura.com",
];

function jsonRes(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" },
  });
}

async function fetchTimeout(url, opts = {}, ms = 6500) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function decodeHtml(str = "") {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#8217;/g, "’")
    .replace(/&#8216;/g, "‘")
    .replace(/&#8220;/g, "“")
    .replace(/&#8221;/g, "”")
    .replace(/&#8212;/g, "—")
    .replace(/&#8211;/g, "–")
    .replace(/&nbsp;/g, " ")
    // Numeric entities: AI sometimes emits "&#x0D;" (carriage return) or
    // "&#13;" inside a Chinese meaning. Decode them, then drop the CR/LF
    // they stand for so "治療&#x0D;" becomes "治療", not a mismatch.
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/\r/g, " ");
}

// One clean Chinese string for one meaning: decode entities, collapse
// whitespace. Used on every zh field the Worker returns, so a stored
// meaning can never contain a stray "&#x0D;" or trailing \r again.
function cleanZh(str = "") {
  return decodeHtml(String(str)).replace(/\s+/g, " ").trim();
}

// Money-unit guard for AI-written digest hooks. $X million = X*100 萬美元
// (e.g. $7.2M -> 720 萬美元), NEVER 億. Only amounts >= $100M may use 億.
function fixMoneyUnits(text, sourceTitles = []) {
  let out = String(text || "");
  const millions = [];
  for (const t of sourceTitles) {
    const m = String(t || "").match(/\$\s*([0-9]+(?:\.[0-9]+)?)\s*(?:million|M)\b/i);
    if (m) millions.push(parseFloat(m[1]));
  }
  for (const x of millions) {
    // The AI wrote "7.2 億" for $7.2M: rewrite to the correct 萬 figure.
    const wrong = new RegExp(String(x).replace(".", "\\.") + "\\s*億", "g");
    out = out.replace(wrong, `${Math.round(x * 100)} 萬美元`);
  }
  // Catch-all for any other "N 億" the AI wrote: N 億 means N×100
  // million dollars, so it is only correct when some source amount is
  // about N×100 million (e.g. 1.2 億 is right for $120M, because
  // 120/100 = 1.2). Otherwise the AI meant millions and wrote 億 by
  // mistake, so rewrite N 億 -> N×100 萬. (The old code compared N
  // against 100, which wrongly rewrote a correct "1.2 億" for $120M.)
  if (millions.length > 0 && /[0-9]+(?:\.[0-9]+)?\s*億/.test(out)) {
    out = out.replace(/([0-9]+(?:\.[0-9]+)?)\s*億/g, (m, n) => {
      const v = parseFloat(n);
      const justified = millions.some((x) => Math.abs(x / 100 - v) < 0.01);
      return justified ? m : `${Math.round(v * 100)} 萬`;
    });
  }
  return out;
}

function stripTags(html = "") {
  return decodeHtml(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function toParagraphObjects(title, rawBody) {
  const clean = String(rawBody || "").replace(/\s+/g, " ").trim();
  if (!clean) {
    return title ? [{ en: title, zh: "", idioms: [] }] : [];
  }
  // Protect decimals ($7.2, 3.5) so "sold for almost $7.2 million" is never
  // split into "sold for almost $7." + "2 million...".
  const protectedText = clean.replace(/(\d)\.(\d)/g, "$1§DOT§$2");
  let sents = (protectedText.match(/[^.!?\n]+(?:[.!?]+["'\])]*)?/g) || [protectedText])
    .map((s) => s.trim().replace(/§DOT§/g, "."))
    .filter((s) => s.length >= 12 && !/^(read more|click here|subscribe|sign up|photo by|originally published)/i.test(s));
  // Safety merge: a chunk ending in a dangling "$7." / "7." whose next chunk
  // starts with a digit is a split decimal — join them back together.
  const merged = [];
  for (const s of sents) {
    const prev = merged[merged.length - 1];
    if (prev && /[$€£¥]?\d+\.$/.test(prev) && /^\d/.test(s)) merged[merged.length - 1] = `${prev} ${s}`;
    else merged.push(s);
  }
  sents = merged;

  const kept = [];
  let totalLen = 0;
  for (const s of sents) {
    if (kept.length >= 3 || (kept.length >= 2 && totalLen + s.length > 380)) break;
    kept.push(s);
    totalLen += s.length;
  }
  if (kept.length === 0) {
    kept.push(clean.slice(0, 360).replace(/\s+\S*$/, "") + (clean.length > 360 ? "…" : ""));
  }
  if (kept.length <= 2) {
    return [{ en: kept.join(" "), zh: "", idioms: [] }];
  }
  return [
    { en: kept.slice(0, 2).join(" "), zh: "", idioms: [] },
    { en: kept.slice(2).join(" "), zh: "", idioms: [] },
  ];
}

function countWords(title, paragraphs) {
  const all = [title, ...paragraphs.map((p) => p.en)].join(" ");
  return (all.match(/[a-zA-Z]+(?:'[a-zA-Z]+)?/g) || []).length;
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) {
      try { return JSON.parse(m[0]); } catch {}
    }
    return null;
  }
}

const hasCJK = (s = "") => /[\u4e00-\u9fff]/.test(String(s));
const countLowerEnWords = (s = "") => (String(s).match(/\b[a-z]{3,}\b/g) || []).length;
const MAX_POST_BYTES = 24576; // 24 KB payload limit for POST endpoints

function isUsablePolishedEn(s) {
  const t = String(s || "").trim();
  if (t.length < 2) return false;
  if (/^(r|u)\/[A-Za-z0-9_-]+$/i.test(t)) return false;
  const latinWords = t.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) || [];
  if (latinWords.length >= 2) return true;
  return latinWords.length === 1 && !hasCJK(t);
}

// ---------- AI Providers: Cloudflare Workers AI + Gemini ----------
async function callWorkersAI(env, prompt, { asJson = false, maxTokens = 380, temp = 0.45, startIdx = 0, models: customModels } = {}) {
  if (!env.AI) return { ok: false, error: "未綁定 Workers AI (env.AI)" };
  const models = (
    customModels && customModels.length
      ? customModels
      : [
          "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
          "@cf/google/gemma-4-26b-a4b-it",
          "@cf/qwen/qwen3-30b-a3b-fp8",
        ]
  ).slice(startIdx);
  let lastErr = "";
  for (const model of models) {
    try {
      const messages = [
        {
          role: "system",
          content: asJson
            ? "You are a witty, practical Taiwanese English tutor. Follow language requirements per JSON field strictly. Reply with valid JSON only, no markdown fences."
            : "You are a witty, practical Taiwanese English tutor. Reply concisely in Traditional Chinese (Taiwan).",
        },
        { role: "user", content: prompt },
      ];
      const tokenBudget = model.includes("qwen3") ? Math.max(maxTokens, 600) : maxTokens;
      const out = await env.AI.run(model, {
        messages,
        max_tokens: tokenBudget,
        temperature: temp,
      });
      const text =
        (typeof out?.response === "string" && out.response) ||
        out?.choices?.[0]?.message?.content ||
        "";
      const clean = String(text).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
      if (clean) return { ok: true, text: clean, model, provider: "workers-ai" };
      lastErr = `${model}: empty response`;
    } catch (e) {
      lastErr = `${model}: ${e?.message || e}`;
    }
  }
  return { ok: false, error: lastErr || "Workers AI 暫時無法回應" };
}

async function callGemini(env, prompt, { asJson = false, maxTokens = 400, temp = 0.5 } = {}) {
  if (!env.GEMINI_API_KEY) return { ok: false, error: "未設定 GEMINI_API_KEY" };
  const models = [
    "gemini-3.5-flash-lite",
    "gemini-2.5-flash-lite",
  ];
  let lastErr = "";
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const body = {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: temp,
          maxOutputTokens: maxTokens,
          ...(asJson ? { responseMimeType: "application/json" } : {}),
        },
      };
      const res = await fetchTimeout(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY,
          },
          body: JSON.stringify(body),
        },
        5000
      );
      if (!res.ok) {
        const errTxt = (await res.text()).slice(0, 180);
        lastErr = `${model} (${res.status}): ${errTxt}`;
        continue;
      }
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      if (text) return { ok: true, text, model, provider: "gemini" };
      lastErr = `${model}: empty`;
    } catch (e) {
      lastErr = `${model}: ${e?.message || e}`;
    }
  }
  return { ok: false, error: lastErr || "Gemini 暫時無法回應" };
}

async function callBestAI(env, prompt, { prefer = "workers-ai", asJson = true, maxTokens = 380, temp = 0.45, models } = {}) {
  const first = prefer === "gemini" ? callGemini : callWorkersAI;
  const second = prefer === "gemini" ? callWorkersAI : callGemini;
  let res = await first(env, prompt, { asJson, maxTokens, temp, models });
  if (!res.ok) res = await second(env, prompt, { asJson, maxTokens, temp, models });
  return res;
}

// ---------- Feed Helpers (Reddit + The Onion + Atlas Obscura) ----------
async function fetchRedditPosts(subsList, workerOrigin) {
  const picked = subsList.slice(0, 6);
  const easySubs = new Set(["mildlyinteresting", "showerthoughts", "dadjokes", "jokes"]);
  const results = await Promise.all(
    picked.map(async (sub) => {
      try {
        const url = `https://arctic-shift.photon-reddit.com/api/posts/search?subreddit=${encodeURIComponent(sub)}&limit=18&sort=desc`;
        const r = await fetchTimeout(url, {}, 5500);
        if (!r.ok) return [];
        const d = await r.json();
        const items = Array.isArray(d?.data) ? d.data : [];
        return items
          .filter((p) => p && p.title && !p.over_18 && (p.selftext || p.url))
          .filter((p) => p.selftext !== "[removed]" && p.selftext !== "[deleted]")
          .map((p) => {
            const rawImg =
              p.preview?.images?.[0]?.source?.url?.replace(/&amp;/g, "&") ||
              (/\.(jpg|jpeg|png|webp)(\?.*)?$/i.test(p.url || "") ? p.url : "");
            const image = rawImg ? `${workerOrigin}/img?url=${encodeURIComponent(rawImg)}` : "";
            const title = decodeHtml(p.title);
            const paragraphs = toParagraphObjects(title, decodeHtml(p.selftext || "").slice(0, 900));
            const wc = countWords(title, paragraphs);
            const subName = p.subreddit || sub;
            // Image posts always count as chill: images are the core of
            // the short mode, so they stay in the short flow at any length.
            const isChill = wc <= SHORT_WORD_LIMIT || !!image;
            return {
              id: String(p.id),
              sub: `r/${subName}`,
              tag: `${isChill ? "⚡ 輕鬆短篇" : "💬 鄉民討論"} · ${wc} 字`,
              chill: isChill,
              score: Number(p.score || 0),
              title,
              image,
              url: `https://www.reddit.com${p.permalink || ""}`,
              preread: [],
              paragraphs,
              comments: [],
              _created: Number(p.created_utc || 0),
            };
          });
      } catch {
        return [];
      }
    })
  );
  return results.flat().sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 24);
}

async function fetchRssItems(feedUrl, sourceLabel, isChill, workerOrigin, limit = 6) {
  try {
    const r = await fetchTimeout(feedUrl, { headers: { "User-Agent": "ReaditBot/1.0" } }, 5500);
    if (!r.ok) return [];
    const xml = await r.text();
    const items = [];
    const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    let m;
    while ((m = itemRe.exec(xml)) !== null && items.length < limit) {
      const block = m[1];
      const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
      const descMatch = block.match(/<description[^>]*>([\s\S]*?)<\/description>/i);
      const contentMatch = block.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i);
      const mediaMatch =
        block.match(/<media:content[^>]+url=["']([^"']+)["']/i) ||
        block.match(/<enclosure[^>]+url=["']([^"']+)["']/i) ||
        (contentMatch?.[1] || descMatch?.[1] || "").match(/<img[^>]+src=["']([^"']+)["']/i);

      const title = stripTags(titleMatch?.[1] || "");
      const bodyRaw = stripTags(contentMatch?.[1] || descMatch?.[1] || "");
      const link = decodeHtml((linkMatch?.[1] || "").trim());
      if (!title) continue;

      const rawImg = mediaMatch?.[1] ? decodeHtml(mediaMatch[1]) : "";
      const image = rawImg ? `${workerOrigin}/img?url=${encodeURIComponent(rawImg)}` : "";
      const paragraphs = toParagraphObjects(title, bodyRaw.slice(0, 900));
      const wc = countWords(title, paragraphs);
      items.push({
        id: `${sourceLabel.replace(/\W/g, "")}_${items.length}_${title.slice(0, 16).replace(/\W/g, "")}`,
        sub: sourceLabel,
        tag: `${isChill ? "🧅 幽默洋蔥" : "🧭 奇聞短篇"} · ${wc} 字`,
        chill: wc <= SHORT_WORD_LIMIT || !!image,
        score: 999 - items.length,
        title,
        image,
        url: link,
        preread: [],
        paragraphs,
        comments: [],
      });
    }
    return items;
  } catch {
    return [];
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method === "POST") {
      const cl = Number(request.headers.get("content-length") || 0);
      if (cl > MAX_POST_BYTES) {
        return jsonRes({ ok: false, error: "payload-too-large" }, 413);
      }
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const workerOrigin = url.origin;

    if (path === "/img") {
      const target = url.searchParams.get("url") || "";
      try {
        const parsed = new URL(target);
        if (!ALLOWED_IMG_HOSTS.some((h) => parsed.hostname === h || parsed.hostname.endsWith(`.${h}`))) {
          return new Response("Forbidden host", { status: 403, headers: CORS });
        }
        const imgRes = await fetchTimeout(target, { headers: { "User-Agent": "ReaditBot/1.0" } }, 6000);
        if (!imgRes.ok) return new Response("Image fetch failed", { status: 502, headers: CORS });
        const ct = imgRes.headers.get("content-type") || "image/jpeg";
        return new Response(imgRes.body, {
          status: 200,
          headers: { ...CORS, "Content-Type": ct, "Cache-Control": "public, max-age=86400" },
        });
      } catch {
        return new Response("Invalid URL", { status: 400, headers: CORS });
      }
    }

    if (path === "/feed") {
      const subsParam = url.searchParams.get("subs") || "WutheringWaves,ZZZ_Discussion,mildlyinteresting,Showerthoughts,dadjokes";
      const subsList = subsParam.split(",").map((s) => s.trim()).filter(Boolean).slice(0, 10);
      const cacheKey = `feed:v21:${[...new Set(subsList.map((s) => s.toLowerCase()))].sort().join(",")}`;

      if (env.FEED_CACHE) {
        try {
          const cached = await env.FEED_CACHE.get(cacheKey, "json");
          if (cached && Array.isArray(cached.posts) && cached.posts.length > 0) {
            return new Response(JSON.stringify({ ...cached, _cached: true }), {
              status: 200,
              headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "X-Feed-Cache": "HIT" },
            });
          }
        } catch {}
      }

      const [redditPosts, onionPosts, atlasPosts] = await Promise.all([
        fetchRedditPosts(subsList, workerOrigin),
        fetchRssItems("https://www.theonion.com/rss", "TheOnion", true, workerOrigin, 6),
        fetchRssItems("https://www.atlasobscura.com/feeds/latest", "AtlasObscura", false, workerOrigin, 6),
      ]);
      const combined = [];
      const maxLen = Math.max(redditPosts.length, onionPosts.length, atlasPosts.length);
      for (let i = 0; i < maxLen; i++) {
        if (redditPosts[i]) combined.push(redditPosts[i]);
        if (onionPosts[i]) combined.push(onionPosts[i]);
        if (atlasPosts[i]) combined.push(atlasPosts[i]);
      }
      const posts = combined.slice(0, 36);
      const payload = { ok: true, count: posts.length, posts, _v: 21 };

      if (env.FEED_CACHE && posts.length > 0) {
        const putPromise = env.FEED_CACHE.put(cacheKey, JSON.stringify(payload), { expirationTtl: 300 }).catch(() => {});
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(putPromise);
      }

      return new Response(JSON.stringify({ ...payload, _cached: false }), {
        status: 200,
        headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "X-Feed-Cache": "MISS" },
      });
    }

    // POST /tts：server-side TTS fallback for browsers with no usable voice.
    // Request: { text, lang } (lang must be "en"; text capped at TTS_MAX_CHARS).
    // Success: raw audio bytes (audio/mpeg) — NOT JSON, so the frontend plays it
    // directly in an <audio> element. Failure: {ok:false, error} JSON.
    // English only: no Cloudflare TTS model documents Chinese via env.AI.run.
    if (path === "/tts" && request.method === "POST") {
      if (!env.AI) return jsonRes({ ok: false, error: "no-ai-binding" }, 503);
      let body = {};
      try { body = await request.json(); } catch { return jsonRes({ ok: false, error: "bad-json" }, 400); }
      const lang = String(body.lang || "en").toLowerCase();
      if (lang !== "en" && lang !== "en-us" && lang !== "en-gb") {
        return jsonRes({ ok: false, error: "tts-en-only" }, 400);
      }
      const text = String(body.text || "").replace(/\s+/g, " ").trim();
      if (!text) return jsonRes({ ok: false, error: "missing-text" }, 400);
      const clipped = text.slice(0, TTS_MAX_CHARS);
      try {
        const out = await env.AI.run(TTS_MODEL, {
          text: clipped,
          speaker: TTS_SPEAKER,
          encoding: "mp3",
        }, { returnRawResponse: true });
        if (!out || !out.ok) return jsonRes({ ok: false, error: "tts-failed" }, 502);
        return new Response(out.body, {
          status: 200,
          headers: { ...CORS, "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
        });
      } catch (e) {
        return jsonRes({ ok: false, error: `tts-error: ${e?.message || e}` }, 502);
      }
    }

    // 新增 /digest：損友 Mochi 依使用者喜好端出「🍉 今日 3 分鐘海外吃瓜頭條」
    if (path === "/digest" && request.method === "POST") {
      try {
        const { posts = [], taste = {} } = await request.json();
        const picked = (Array.isArray(posts) ? posts : []).slice(0, 3);
        if (picked.length === 0) return jsonRes({ ok: false, error: "missing posts" }, 400);

        const likedTitles = Array.isArray(taste.likedTitles) ? taste.likedTitles.slice(0, 3) : [];
        const clapbackWins = Number(taste.clapbackWins || 0);
        const tasteCtx =
          (likedTitles.length > 0 ? `User recently liked posts about: ${likedTitles.join(" | ")}. ` : "") +
          (clapbackWins > 0 ? `User has roasted/won ${clapbackWins} Reddit comment debates so far.` : "");

        const listStr = picked.map((p, i) => `${i + 1}. [${p.id}] (${p.sub}) ${p.title}`).join("\n");
        const prompt =
          `You are Mochi, the user's witty, slightly sassy Taiwanese best-friend cat who curates fresh overseas Reddit/news gossip.\n` +
          `${tasteCtx}\n` +
          `Money rule (do NOT get this wrong): $1 million = 100 萬美元. $7.2 million = 720 萬美元. NEVER write 億 for a millions amount; use 億 ONLY when the amount is $100M or more.\n` +
          `Here are today's top 3 fresh overseas posts:\n${listStr}\n` +
          `Write:\n` +
          `1. "mochiGreeting": ONE super natural, playful Taiwanese Mandarin opener (<=42 chars) teasing or hyping the user based on their taste/past likes to check out today's 3 gossips.\n` +
          `2. "headlines": For each of the ${picked.length} posts (in exact same order and id), write a juicy 1-sentence Taiwanese Mandarin click-worthy hook (<=34 chars) keeping 1 to 2 key English words inline (with spaces around English words).\n` +
          `Return ONLY valid JSON:\n` +
          `{\n` +
          `  "mochiGreeting": "欸你上次才笑完怪奇故事，今天外網又爆三個超扯的瓜，快挑一個看！",\n` +
          `  "headlines": [{"id": "${picked[0].id}", "emoji": "🔥", "hook": "老外為了新角色 nerf 吵翻天，留言區超好笑"}]\n` +
          `}`;

        const ai = await callBestAI(env, prompt, { prefer: "workers-ai", asJson: true, maxTokens: 380, temp: 0.65 });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
            const srcTitles = picked.map((pp) => pp.title || "");
          if (parsed && Array.isArray(parsed.headlines) && parsed.headlines.length > 0) {
            return jsonRes({
              ok: true,
              mochiGreeting: fixMoneyUnits(cleanZh(parsed.mochiGreeting || "欸今天外網剛出爐三個超有趣的瓜，先挑一個開胃吧！"), srcTitles),
              headlines: parsed.headlines.slice(0, 3).map((h, i) => ({
                id: String(h.id || picked[i]?.id || ""),
                emoji: String(h.emoji || ["🔥", "🍉", "🤯"][i] || "🍉"),
                hook: fixMoneyUnits(cleanZh(h.hook || picked[i]?.title || ""), srcTitles),
              })),
              provider: ai.provider,
            });
          }
        }
        return jsonRes({ ok: false, error: ai.error || "吃瓜速報生成失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/comments") {
      const sub = url.searchParams.get("sub") || "";
      const postId = url.searchParams.get("id") || "";
      if (!postId || sub === "TheOnion" || sub === "AtlasObscura") {
        return jsonRes({ ok: true, comments: [] });
      }
      try {
        const cleanSub = sub.replace(/^r\//i, "");
        const cUrl = `https://arctic-shift.photon-reddit.com/api/comments/search?link_id=${encodeURIComponent(postId)}&limit=8&sort=desc`;
        const r = await fetchTimeout(cUrl, {}, 5000);
        if (!r.ok) return jsonRes({ ok: true, comments: [] });
        const d = await r.json();
        const items = Array.isArray(d?.data) ? d.data : [];
        const comments = items
          .filter((c) => c && c.body && c.body !== "[removed]" && c.body !== "[deleted]" && c.body.length <= 260)
          .slice(0, 4)
          .map((c) => ({
            author: c.author || "anon",
            score: Number(c.score || 1),
            en: decodeHtml(c.body).replace(/\s+/g, " ").trim(),
            zh: "",
            idioms: [],
          }));
        return jsonRes({ ok: true, sub: cleanSub, comments });
      } catch {
        return jsonRes({ ok: true, comments: [] });
      }
    }

    if (path === "/lookup" && (request.method === "GET" || request.method === "POST")) {
      try {
        let word = "", sentence = "";
        if (request.method === "GET") {
          word = url.searchParams.get("word") || "";
          sentence = url.searchParams.get("sentence") || "";
        } else {
          const body = await request.json();
          word = body.word || "";
          sentence = body.sentence || "";
        }
        if (!word && !sentence) return jsonRes({ ok: false, error: "missing word" }, 400);
        const prompt = word
          ? `Explain the English word/phrase "${word}" in this context: "${String(sentence).slice(0, 240)}" for a CEFR A2 Taiwanese learner.\n` +
            `Reply in natural Traditional Chinese (Taiwan) ONLY for meaning and note. NEVER translate idioms literally.\n` +
            `For "note" (<=26 chars): if "${word}" has a common basic meaning that differs from how it's used here, bridge them clearly (e.g., "原本是記號，這裡當動詞指見證"); otherwise give a super short practical usage tip.\n` +
            `Return valid JSON only: {"meaning":"簡短自然繁中語境意思（12字內）","pos":"詞性如 n./v./adj./片語","note":"26字內一字多義橋樑或語感提醒"}`
          : `Translate this English sentence into natural Traditional Chinese (Taiwan): "${String(sentence).slice(0, 320)}". Return JSON only: {"meaning":"自然繁中翻譯","pos":"句","note":""}`;
        const ai = await callBestAI(env, prompt, { prefer: "gemini", asJson: true, maxTokens: 220, temp: 0.25 });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
          if (parsed && (parsed.meaning || parsed.zh)) {
            const zh = cleanZh(parsed.meaning || parsed.zh);
            return jsonRes({
              ok: true,
              zh,
              meaning: zh,
              pos: String(parsed.pos || "vocab").trim(),
              note: cleanZh(parsed.note || ""),
              source: "gemini",
              provider: ai.provider,
              model: ai.model,
            });
          }
        }
        return jsonRes({ ok: false, error: ai.error || "查字失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/translate" && request.method === "POST") {
      try {
        const { text = "" } = await request.json();
        if (!text) return jsonRes({ ok: false, error: "missing text" }, 400);
        const prompt =
          `Translate this English text into natural, fluent Traditional Chinese (Taiwan). Keep internet slang/humor natural.\n` +
          `Text: "${String(text).slice(0, 900)}"\n` +
          `Return valid JSON only: {"zh":"自然台灣繁中翻譯"}`;
        const ai = await callBestAI(env, prompt, { prefer: "gemini", asJson: true, maxTokens: 360, temp: 0.3 });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
          if (parsed && parsed.zh) {
            return jsonRes({ ok: true, zh: cleanZh(parsed.zh), provider: ai.provider });
          }
          return jsonRes({ ok: true, zh: cleanZh(ai.text), provider: ai.provider });
        }
        return jsonRes({ ok: false, error: ai.error || "翻譯失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/onion-hint" && request.method === "POST") {
      try {
        const { text = "", knownWords = [], extraHelp = false, mode = "paragraph" } = await request.json();
        const clean = String(text).trim().slice(0, 480);
        if (!clean) return jsonRes({ ok: false, error: "missing text" }, 400);
        const knownSet = new Set((Array.isArray(knownWords) ? knownWords : []).map((w) => String(w).toLowerCase().trim()));

        if (mode === "comment") {
          const prompt =
            `Decode internet slang, abbreviations (e.g. ngl, tbh, fr, imo, peak, copium, skill issue), phrasal verbs, or tricky phrases in this English Reddit comment for a Taiwanese A2 learner:\n` +
            `Comment: "${clean}"\n` +
            `Pick up to 4 tricky slang/phrases/words (EXACT substrings from Comment) and give a concise Traditional Chinese gloss (include full English expansion if it's an abbreviation, e.g. "not gonna lie 老實說").\n` +
            `Return ONLY valid JSON: {"glosses":[{"word":"ngl","zh":"老實說(not gonna lie)"},{"word":"skill issue","zh":"技術問題(嘴砲)"}],"skeletonZh":"15字內這句留言的白話意思"}`;
          let ai = await callWorkersAI(env, prompt, { asJson: true, maxTokens: 240, temp: 0.25, startIdx: 0 });
          let parsed = ai.ok ? parseJsonSafe(ai.text) : null;
          if (!parsed || (!Array.isArray(parsed.glosses) && !parsed.skeletonZh)) {
            ai = await callBestAI(env, prompt, { prefer: "gemini", asJson: true, maxTokens: 240, temp: 0.25 });
            parsed = ai.ok ? parseJsonSafe(ai.text) : null;
          }
          if (parsed) {
            const glosses = Array.isArray(parsed.glosses)
              ? parsed.glosses
                  .filter((g) => g && g.word && g.zh)
                  .slice(0, 4)
                  .map((g) => ({ word: String(g.word).trim(), zh: cleanZh(g.zh).slice(0, 18) }))
              : [];
            return jsonRes({
              ok: true,
              mode: "comment",
              glosses,
              skeletonZh: cleanZh(parsed.skeletonZh || ""),
              provider: ai.provider,
            });
          }
          return jsonRes({ ok: false, error: ai.error || "黑話拆解失敗" }, 502);
        }

        const maxGloss = extraHelp ? 6 : 4;
        const knownStr = knownSet.size > 0 ? `Skip these already-known words: ${[...knownSet].slice(0, 40).join(", ")}.\n` : "";

        const prompt =
          `Help a CEFR A2 Taiwanese learner read this English passage effortlessly without stress.\n` +
          `Passage: "${clean}"\n` +
          knownStr +
          `Do ALL 4 things:\n` +
          `1. "chunks": Split Passage into 2 to 4 natural, easy-to-breathe lines by meaning (keep EXACT original English words, do NOT rewrite in chunks).\n` +
          `2. "subject" & "verb": EXACT verbatim substrings of the main subject and core verb of the first sentence.\n` +
          `3. "glosses": Pick up to ${maxGloss} tricky items—PRIORITIZE multi-word idioms/phrasal verbs (like "put to death", "on their way to", "end up") first, then harder words beyond junior-high A1—with a 2-to-5-char Traditional Chinese gloss each.\n` +
          `4. "easyEn": Rewrite Passage into 1 to 2 super simple, direct CEFR A2 English sentences (short Subject+Verb, basic everyday words, keeping the exact same meaning).\n` +
          `CRITICAL: Every chunk in "chunks" must be a NON-OVERLAPPING part of Passage (never repeat the same sentence twice).\n` +
          `Return ONLY valid JSON with these exact keys:\n` +
          `{"chunks":["<part 1 of Passage>","<part 2 of Passage>"],"subject":"<verbatim subject>","verb":"<verbatim verb>","skeletonZh":"<12字內繁中主幹意思>","glosses":[{"word":"<phrase or hard word from Passage>","zh":"<2-5字繁中>"}],"easyEn":"<1-2 simple A2 English sentences>"}`;

        let ai = await callGemini(env, prompt, { asJson: true, maxTokens: 420, temp: 0.25 });
        let parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        const ohEcho = (p) => String(p?.subject || "").toLowerCase().includes("baroque chapel") && !clean.toLowerCase().includes("chapel");
        if (!parsed || ohEcho(parsed) || (!parsed.subject && !parsed.verb && !Array.isArray(parsed.glosses))) {
          ai = await callWorkersAI(env, prompt, { asJson: true, maxTokens: 420, temp: 0.25, startIdx: 0 });
          parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        }
        if (parsed && (parsed.subject || parsed.verb || parsed.skeletonZh || Array.isArray(parsed.glosses))) {
          const glosses = Array.isArray(parsed.glosses)
            ? parsed.glosses
                .filter((g) => g && g.word && g.zh && !knownSet.has(String(g.word).toLowerCase().trim()))
                .slice(0, maxGloss)
                .map((g) => ({ word: String(g.word).trim(), zh: cleanZh(g.zh).slice(0, 10) }))
            : [];
          let chunks = Array.isArray(parsed.chunks)
            ? parsed.chunks.map((c) => String(c || "").trim()).filter(Boolean).slice(0, 5)
            : [];
          // Validate chunks: reject overlapping/duplicated chunks
          const joinedChunksLen = chunks.join(" ").length;
          const hasOverlap = chunks.some((c, i) => chunks.some((other, j) => i !== j && c.length >= 12 && other.toLowerCase().includes(c.toLowerCase())));
          if (chunks.length < 2 || joinedChunksLen > clean.length * 1.18 || joinedChunksLen < clean.length * 0.65 || hasOverlap) {
            chunks = [];
          }
          const easyEn = parsed.easyEn && !hasCJK(parsed.easyEn) ? String(parsed.easyEn).trim() : "";
          return jsonRes({
            ok: true,
            chunks,
            subject: String(parsed.subject || "").trim(),
            verb: String(parsed.verb || "").trim(),
            skeletonZh: cleanZh(parsed.skeletonZh || ""),
            glosses,
            easyEn,
            provider: ai.provider,
          });
        }
        return jsonRes({ ok: false, error: ai.error || "斷句提示生成失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/comp-quiz" && request.method === "POST") {
      try {
        const { word = "", meaning = "", kind = "paraphrase" } = await request.json();
        if (!word) return jsonRes({ ok: false, error: "missing word" }, 400);

        const prompt =
          kind === "vibe"
            ? `Create a 1-sentence casual English Reddit comment (8-16 words) using the word "${word}" (${meaning}) with a clear emotional tone (either genuine praise, helpless self-deprecation, or sarcastic irony).\n` +
              `Return ONLY valid JSON:\n` +
              `{\n` +
              `  "sentence": "English comment using ${word}",\n` +
              `  "question": "這句話的語氣比較像？",\n` +
              `  "options": ["😇 真心讚美", "🫠 無奈自嘲", "🤡 陰陽怪氣反諷"],\n` +
              `  "answer": 1,\n` +
              `  "explain": "Traditional Chinese (Taiwan), <=30 chars explaining which cue/word reveals the tone"\n` +
              `}`
            : `Move the English word "${word}" (${meaning}) into a brand-new everyday/gaming/workplace 1-sentence English remark (8-16 words).\n` +
              `Write 3 concrete Traditional Chinese (Taiwan) interpretations of THAT specific sentence (1 accurate Taiwanese translation + 2 plausible wrong guesses). NEVER output generic meta-labels!\n` +
              `Return ONLY valid JSON:\n` +
              `{"sentence":"<8-16 word natural English sentence using ${word}>","question":"這句話其實是在說？","options":["<具體台灣白話翻譯>","<似是而非的錯誤猜測1>","<完全相反的錯誤猜測2>"],"answer":0,"explain":"<30字內解釋關鍵片語>"}`;

        const ai = await callBestAI(env, prompt, {
          prefer: "workers-ai",
          asJson: true,
          maxTokens: 340,
          temp: 0.6,
          models: [
            "@cf/google/gemma-4-26b-a4b-it",
            "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
            "@cf/qwen/qwen3-30b-a3b-fp8",
          ],
        });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
          const opts = Array.isArray(parsed?.options) ? parsed.options.slice(0, 3).map((o) => String(o).trim()).filter(Boolean) : [];
          const badEcho = opts.some((o) => o.includes("白話意思") || o.includes("誤解") || o.includes("錯誤猜測"));
          if (parsed && parsed.sentence && opts.length >= 2 && !hasCJK(parsed.sentence) && !badEcho) {
            let ansIdx = Math.max(0, Math.min(opts.length - 1, Number(parsed.answer) || 0));
            const tagged = opts.map((text, idx) => ({ text, isAns: idx === ansIdx }));
            for (let i = tagged.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [tagged[i], tagged[j]] = [tagged[j], tagged[i]];
            }
            return jsonRes({
              ok: true,
              kind,
              word,
              meaning,
              sentence: String(parsed.sentence).trim(),
              question: String(parsed.question || "這句話的意思是？").trim(),
              options: tagged.map((t) => t.text),
              answer: Math.max(0, tagged.findIndex((t) => t.isAns)),
              explain: String(parsed.explain || "").trim(),
              provider: ai.provider,
              model: ai.model,
            });
          }
        }
        return jsonRes({ ok: false, error: ai.error || "理解測驗生成失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    // 晶晶體破冰（同步回傳 coreVerb + preread + stances 2個一鍵站隊立場）+ 全篇晶晶體
    if (path === "/chinglish" && request.method === "POST") {
      try {
        const { title = "", paragraphs = [], mode = "icebreaker" } = await request.json();
        const joined = (Array.isArray(paragraphs) ? paragraphs : []).slice(0, 3).join("\n").slice(0, 800);
        const prompt =
          mode === "full"
            ? `Rewrite the English post below into Taiwanese Mandarin mixed with 4 to 7 IMPORTANT English content words/phrases from the original post (verbs, adjectives, or key nouns—NOT just city/person names). Put a space before and after each English word.\n` +
              `Good example: "在克羅埃西亞有座小教堂，以前是 condemned 死囚去 execution 路上最後 confession 的地方。"\n` +
              `NEVER translate everything into Chinese, and NEVER mention the word "晶晶體".\n` +
              `Title: ${title}\nContent: ${joined}\n` +
              `Return ONLY valid JSON: {"paragraphs":["mixed paragraph 1","mixed paragraph 2"]}`
            : `For a CEFR A2 Taiwanese learner, analyze this English post and return 4 compact things:\n` +
              `1. "icebreaker": ONE casual Taiwanese Mandarin sentence (<=45 chars) keeping 2 to 4 IMPORTANT English words (with spaces around English words). NEVER mention "晶晶體".\n` +
              `2. "coreVerb": 1 practical English ACTION VERB {word, zh, collocation}.\n` +
              `3. "preread": 2 to 3 hardest words/phrases from the post [{word, hint}].\n` +
              `4. "stances": 2 short, spicy Reddit comment reactions the user can 1-tap to take a side (if it's a joke, make it laugh vs roast; if discussion/news, make it two opposing hot takes). Each has {emoji, en (<=9 natural English words), zh (<=12 natural Taiwanese Mandarin chars — NEVER translate idioms literally, e.g. "Not my cup of tea" MUST be "不是我的菜", NOT "不是我的杯子")}.\n` +
              `Title: ${title}\nContent: ${joined}\n` +
              `CRITICAL: Base EVERY field ONLY on the Title and Content above. Never invent unrelated topics.\n` +
              `Return ONLY valid JSON with these exact keys:\n` +
              `{"icebreaker":"<1句繁中夾2-4個原文重要英文單字>","coreVerb":{"word":"<1個實用英文動詞>","zh":"<繁中意思>","collocation":"<2-4字英文搭配>"},"preread":[{"word":"<原文難字1>","hint":"<短繁中>"},{"word":"<原文難字2>","hint":"<短繁中>"}],"stances":[{"emoji":"🔥","en":"<short English reaction A>","zh":"<短繁中A>"},{"emoji":"🤡","en":"<short English reaction B>","zh":"<短繁中B>"}]}`;

        let ai = await callGemini(env, prompt, { asJson: true, maxTokens: 460, temp: 0.45 });
        let parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        const srcLower = `${title} ${joined}`.toLowerCase();
        const isEchoExample = (p) => {
          const ice = String(p?.icebreaker || "");
          if ((ice.includes("死囚") || ice.includes("教堂")) && !srcLower.includes("chapel") && !srcLower.includes("prisoner")) return true;
          if (ice.includes("<1句")) return true;
          return false;
        };
        const okIce = (p) => p && p.icebreaker && countLowerEnWords(p.icebreaker) >= 2 && !String(p.icebreaker).includes("晶晶體") && !isEchoExample(p);
        const okFull = (p) => p && Array.isArray(p.paragraphs) && p.paragraphs.length > 0 && countLowerEnWords(p.paragraphs.join(" ")) >= 3;

        if ((mode === "icebreaker" && !okIce(parsed)) || (mode === "full" && !okFull(parsed))) {
          ai = await callWorkersAI(env, prompt, { asJson: true, maxTokens: 480, temp: 0.4, startIdx: 0 });
          parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        }

        if (mode === "full" && parsed && Array.isArray(parsed.paragraphs) && parsed.paragraphs.length > 0) {
          return jsonRes({
            ok: true,
            mode: "full",
            paragraphs: parsed.paragraphs.map((p) => String(p).trim()).filter(Boolean),
            provider: ai.provider,
          });
        }
        if (parsed && parsed.icebreaker) {
          const cv = parsed.coreVerb && parsed.coreVerb.word
            ? {
                word: String(parsed.coreVerb.word).trim(),
                zh: String(parsed.coreVerb.zh || "").trim(),
                collocation: String(parsed.coreVerb.collocation || "").trim(),
              }
            : null;
          const preread = Array.isArray(parsed.preread)
            ? parsed.preread
                .filter((x) => x && x.word && x.hint && !hasCJK(x.word))
                .slice(0, 3)
                .map((x) => ({ word: String(x.word).trim(), hint: String(x.hint).trim().slice(0, 12) }))
            : [];
          const stances = Array.isArray(parsed.stances)
            ? parsed.stances
                .filter((s) => s && s.en && s.zh && !hasCJK(s.en))
                .slice(0, 2)
                .map((s, i) => ({
                  emoji: String(s.emoji || (i === 0 ? "🔥" : "🤡")),
                  en: String(s.en).trim(),
                  zh: String(s.zh).trim().slice(0, 16),
                }))
            : [];
          return jsonRes({
            ok: true,
            mode: "icebreaker",
            icebreaker: String(parsed.icebreaker).trim(),
            coreVerb: cv,
            preread,
            stances,
            provider: ai.provider,
          });
        }
        return jsonRes({ ok: false, error: ai.error || "晶晶體生成失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/theater" && request.method === "POST") {
      try {
        const { words = [], recentPhrases = [] } = await request.json();
        const picked = (Array.isArray(words) ? words : []).slice(0, 3);
        if (picked.length === 0) return jsonRes({ ok: false, error: "missing words" }, 400);
        const wordListStr = picked.map((w) => `${w.word} (${w.meaning || ""})`).join(", ");
        const phraseList = (Array.isArray(recentPhrases) ? recentPhrases : []).slice(0, 2).filter(Boolean);
        const phraseNote = phraseList.length > 0
          ? `Also try to naturally weave in this expression the learner just practiced: "${phraseList[0]}".\n`
          : "";
        const prompt =
          `Write a hilarious, super relatable 3-sentence Reddit-style micro-story (in natural everyday A2-B1 English, 40-65 words total) that naturally uses ALL of these target words: ${wordListStr}.\n` +
          phraseNote +
          `Also write a punchy English title and a 1-sentence Taiwanese Mandarin summary keeping these English words inline.\n` +
          `Return ONLY valid JSON: {"title":"funny short English title","paragraphs":["sentence 1 and 2","sentence 3 punchline"],"icebreaker":"一句中英夾雜破冰"}`;

        const ai = await callBestAI(env, prompt, { prefer: "workers-ai", asJson: true, maxTokens: 340, temp: 0.72 });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
          if (parsed && Array.isArray(parsed.paragraphs) && parsed.paragraphs.length > 0) {
            return jsonRes({
              ok: true,
              title: String(parsed.title || "Today's Mini Chaos").trim(),
              paragraphs: parsed.paragraphs.map((p) => String(p).trim()).filter(Boolean),
              icebreaker: String(parsed.icebreaker || "").trim(),
              provider: ai.provider,
            });
          }
        }
        return jsonRes({ ok: false, error: ai.error || "小劇場生成失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/word-tip" && request.method === "POST") {
      try {
        const { word = "", sentence = "", meaning = "" } = await request.json();
        if (!word) return jsonRes({ ok: false, error: "missing word" }, 400);
        const prompt =
          `Create a genuinely clever, memorable study card strictly for the English word "${word}" (meaning: ${meaning || "from context"}; context: "${String(sentence).slice(0, 200)}").\n` +
          `Return ONLY valid JSON with these exact keys:\n` +
          `{\n` +
          `  "blocks": [{"part": "<prefix/root ONLY if ${word} has real morphemes, else return []>", "gloss": "<短繁中>"}],\n` +
          `  "note": "<<=45字台灣繁中：針對 '${word}' 給有畫面感的故事、詞源或用法記憶梗，絕不講同義重複廢話>",\n` +
          `  "collocations": [{"en": "<2-4字常用英文搭配，必須包含 ${word}>", "zh": "<短繁中>"}, {"en": "<第2個常用搭配，必須包含 ${word}>", "zh": "<短繁中>"}],\n` +
          `  "scene": "<MUST BE ENGLISH ONLY: 7-13 word everyday English sentence using ${word}>",\n` +
          `  "sceneZh": "<自然台灣繁中翻譯>",\n` +
          `  "quiz": {\n` +
          `    "q": "<台灣繁中情境題，考 '${word}' 的真實搭配用法，不可用反義詞作弊>",\n` +
          `    "options": ["<正確英文片語>", "<常見誤用英文片語>"],\n` +
          `    "answer": 0\n` +
          `  }\n` +
          `}\n` +
          `Strict rules:\n` +
          `- Every single field ("blocks", "note", "collocations", "scene", "quiz") MUST be about "${word}".\n` +
          `- "blocks": ONLY include parts whose letters spell "${word}". For simple/irregular words (like struck, go, big), return [].\n` +
          `- "scene", "collocations[].en", and "quiz.options" MUST be English only; "note", "sceneZh", "collocations[].zh", and "quiz.q" MUST be Traditional Chinese (Taiwan).`;

        const wLow = word.toLowerCase().trim();
        const isEchoWT = (p) => {
          if (!p || !p.note) return true;
          const n = String(p.note).toLowerCase();
          if (wLow !== "conquest" && (n.includes("conquest") || n.includes("征服") || n.includes("打怪任務"))) return true;
          if (!p.scene || hasCJK(p.scene)) return true;
          return false;
        };

        let ai = await callGemini(env, prompt, { asJson: true, maxTokens: 420, temp: 0.45 });
        let parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        if (isEchoWT(parsed)) {
          ai = await callWorkersAI(env, prompt, { asJson: true, maxTokens: 420, temp: 0.45, startIdx: 0 });
          parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        }

        if (parsed && parsed.note && !isEchoWT(parsed)) {
          const cleanScene = parsed.scene && !hasCJK(parsed.scene) ? String(parsed.scene).trim() : "";
          const rawBlocks = Array.isArray(parsed.blocks)
            ? parsed.blocks.filter((b) => b && b.part && b.gloss).slice(0, 3)
            : [];
          const joinedLetters = rawBlocks.map((b) => String(b.part).toLowerCase().replace(/[^a-z]/g, "")).join("");
          const cleanBlocks = (joinedLetters.length >= 3 && wLow.startsWith(joinedLetters.slice(0, 3))) ? rawBlocks : [];
          const cleanCollocs = Array.isArray(parsed.collocations)
            ? parsed.collocations.filter((c) => c && c.en && c.zh && !hasCJK(c.en) && (wLow === "conquest" || !String(c.en).toLowerCase().includes("conquest"))).slice(0, 2)
            : [];
          const validQuiz =
            parsed.quiz &&
            Array.isArray(parsed.quiz.options) &&
            parsed.quiz.options.length === 2 &&
            !hasCJK(parsed.quiz.options[0]) &&
            !hasCJK(parsed.quiz.options[1])
              ? parsed.quiz
              : null;

          return jsonRes({
            ok: true,
            blocks: cleanBlocks,
            note: String(parsed.note).trim(),
            collocations: cleanCollocs,
            scene: cleanScene,
            sceneZh: cleanScene ? String(parsed.sceneZh || "").trim() : "",
            quiz: validQuiz,
            provider: ai.provider,
            model: ai.model,
          });
        }
        return jsonRes({ ok: false, error: ai.error || "記憶卡生成失敗" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    // 升級 /npc-reply：量身打造 2 張有梗的「⚡ 一鍵反擊嘴砲卡」（依貼文與槓精發言客製，絕不給罐頭句）
    if (path === "/npc-reply" && request.method === "POST") {
      try {
        const { userReply = "", title = "", sub = "", body = "" } = await request.json();
        const prompt =
          `The user just commented "${userReply}" on a Reddit post in ${sub}: "${title}" (snippet: "${String(body).slice(0, 240)}").\n` +
          `1. Write 2 short, authentic Reddit NPC replies (<=16 English words each):\n` +
          `   - Reply 1 (vibe: "🤝 同溫層"): MUST strongly AGREE with and hype up the user's comment (never disagree!).\n` +
          `   - Reply 2 (vibe: "😏 槓精吐槽"): Playfully roast or challenge the user's specific take.\n` +
          `2. Write 2 SPECIFIC, witty, high-personality English comebacks ("comebacks", <=11 English words each) that DIRECTLY reference the post topic or Reply 2's exact roast—one classy sarcastic clapback and one hilarious savage mic-drop. NEVER use generic canned lines like "Fair point" or "skill issue"!\n` +
          `Return ONLY valid JSON with these exact keys:\n` +
          `{"replies":[{"author":"<Reddit username without u/>","body":"<English ally reply>","vibe":"🤝 同溫層","zh":"<自然台灣繁中>"},{"author":"<Reddit username without u/>","body":"<English playful roast>","vibe":"😏 槓精吐槽","zh":"<自然台灣繁中>"}],"comebacks":[{"en":"<specific classy sarcastic comeback>","zh":"<14字內台灣白話意思>"},{"en":"<specific hilarious savage comeback>","zh":"<14字內台灣白話意思>"}]}`;

        const ai = await callBestAI(env, prompt, { prefer: "gemini", asJson: true, maxTokens: 440, temp: 0.8 });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
          if (parsed && Array.isArray(parsed.replies) && parsed.replies.length > 0) {
            const comebacks = Array.isArray(parsed.comebacks)
              ? parsed.comebacks
                  .filter((c) => c && c.en && c.zh && !hasCJK(c.en))
                  .slice(0, 2)
                  .map((c) => ({ en: String(c.en).trim(), zh: String(c.zh).trim().slice(0, 18) }))
              : [];
            return jsonRes({
              ok: true,
              replies: parsed.replies.slice(0, 2).map((r) => ({
                author: String(r.author || "reddit_ghost").replace(/^u\//i, ""),
                body: String(r.body || "").trim(),
                vibe: String(r.vibe || "💬 鄉民回嘴"),
                zh: String(r.zh || "").trim(),
                score: 8 + Math.floor(Math.random() * 45),
              })).filter((r) => r.body),
              comebacks,
              provider: ai.provider,
            });
          }
        }
        return jsonRes({ ok: false, error: ai.error || "鄉民暫時離線" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    if (path === "/explain" && request.method === "POST") {
      try {
        const { sub = "", title = "", body = "" } = await request.json();
        const prompt =
          `你是講話精準好懂、帶一點點冷幽默的台灣英文老師。\n` +
          `請用「先講清楚意思，再微加一點小幽默」的原則，解析以下英文貼文或留言（限 45～75 字繁體中文）：\n` +
          `1. 先用白話講清楚這句/這篇到底在表達什麼，並點出 1 個關鍵英文片語或反諷語氣（例："Imagine blaming..." 就是「竟然還敢怪罪…」）。\n` +
          `2. 最後用半句自然的小幽默收尾即可。\n` +
          `3. 嚴禁浮誇過頭的網路套話（禁止出現：森七七、血流成河、嘲諷值拉滿、直接封神、狠狠戳破）。\n` +
          `來源：${sub}\n標題：${title}\n內容：${String(body).slice(0, 900)}\n` +
          `請只回傳 JSON：{"sarcasm": 65, "explanation": "精準白話解析＋一點點幽默"}`;

        const ai = await callBestAI(env, prompt, { prefer: "gemini", asJson: true, maxTokens: 260, temp: 0.45 });
        if (ai.ok) {
          const parsed = parseJsonSafe(ai.text);
          if (parsed && parsed.explanation) {
            const sarcasm = Math.max(0, Math.min(100, Number(parsed.sarcasm) || 40));
            return jsonRes({
              ok: true,
              sarcasm,
              explanation: String(parsed.explanation).trim(),
              provider: ai.provider,
              model: ai.model,
            });
          }
          return jsonRes({ ok: true, sarcasm: 45, explanation: ai.text, provider: ai.provider });
        }
        return jsonRes({ ok: false, explanation: `AI 回應失敗（${ai.error}）` }, 502);
      } catch (e) {
        return jsonRes({ ok: false, explanation: `解析發生錯誤：${e?.message || e}` }, 500);
      }
    }

    if (path === "/reply" && request.method === "POST") {
      try {
        const bodyJson = await request.json();
        const text = String(bodyJson?.text || "").trim().slice(0, 400);
        const title = String(bodyJson?.title || "").trim().slice(0, 240);
        const sub = String(bodyJson?.sub || "").trim().slice(0, 60);
        if (!text) return jsonRes({ ok: false, error: "missing text" }, 400);
        const prompt =
          `使用者想在英文論壇（${sub}）的貼文「${title}」底下留言，他輸入了：「${text}」。\n` +
          `請幫他翻寫成一句自然、道地、有 Reddit 鄉民語感的「完整英文短回覆」（至少 2 個英文單字；嚴禁只回傳 r/...、u/... 看板或帳號標籤，也不要硬加多餘的 lol），附上一句 25 字內的台灣繁中語感小撇步，以及一個「中式直譯 vs 道地說法」小提醒（若無明顯中式直譯就給一個更好用的替換片語）。\n` +
          `請只回傳 JSON：{"en": "道地英文回覆句子", "tip": "語感小撇步", "calque": "🩺 語感對照（限 30 字內）"}`;

        let ai = await callBestAI(env, prompt, { prefer: "gemini", asJson: true, maxTokens: 250, temp: 0.65 });
        let parsed = ai.ok ? parseJsonSafe(ai.text) : null;
        if (!parsed || !isUsablePolishedEn(parsed.en)) {
          // Retry once with the opposite provider if output was unusable (e.g. bare "r/me_irl")
          const retryFn = ai.provider === "gemini" ? callWorkersAI : callGemini;
          const retryAi = await retryFn(env, prompt, { asJson: true, maxTokens: 250, temp: 0.55 });
          if (retryAi.ok) {
            const retryParsed = parseJsonSafe(retryAi.text);
            if (retryParsed && isUsablePolishedEn(retryParsed.en)) {
              ai = retryAi;
              parsed = retryParsed;
            }
          }
        }
        if (parsed && isUsablePolishedEn(parsed.en)) {
          return jsonRes({
            ok: true,
            en: String(parsed.en).trim(),
            tip: cleanZh(parsed.tip || "✨ 已轉換為自然口語回覆！"),
            calque: cleanZh(parsed.calque || ""),
            provider: ai.provider,
            model: ai.model,
          });
        }
        return jsonRes({ ok: false, error: ai.error || "回覆生成失敗（非有效英文句）" }, 502);
      } catch (e) {
        return jsonRes({ ok: false, error: String(e?.message || e) }, 500);
      }
    }

    return jsonRes({
      ok: true,
      service: "Readit Bilingual API v21",
      hasAI: Boolean(env.AI),
      hasGemini: Boolean(env.GEMINI_API_KEY),
      hasFeedCache: Boolean(env.FEED_CACHE),
    });
  },
};