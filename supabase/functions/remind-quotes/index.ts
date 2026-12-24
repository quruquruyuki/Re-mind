// Re-mind の「刺さった言葉」用 Supabase Edge Function（本体の yugen 関数とは分けている）
//
// アプリから（ログイン済み・ALLOWED_EMAIL のアカウントのみ）:
//   list（全部と今日の3つ）/ add（1つ足す）/ addMany（本から選んだものをまとめて足す）/ update（直す・もう出さない）/ remove（消す）
//   bookPoints（Book Listの本のページの Points と「一番刺さった箇所」を候補として読む。Notionには書き込まない）
//   morningGet / morningSet（毎朝の通知のオン・オフ）/ morningTest（今日の言葉を今すぐ通知）
// 定期実行（pg_cron、毎日 22:00 UTC = 朝7:00 JST）から: ヘッダー x-cron-key が yg_config.cron_key と同じときだけ
//   毎朝の通知がオンなら、今日の言葉を1つ通知する。
//
// 今日の3つ: 出した回数が少ないものから、日付で決まる順にランダムに3つ。1日の中では同じ3つ（yg_config の quotes_day に保存）
// 使うシークレット: ALLOWED_EMAIL / NOTION_API_KEY。通知の鍵と送り先は Re-mind 本体と共通（wl_secrets / yg_push_subs）
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const APP_URL = "https://quruquruyuki.github.io/Re-mind/";
const PER_DAY = 3;
const todayJst = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);

async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  return allowed.includes((data.user.email ?? "").toLowerCase()) ? data.user : null;
}
async function config(key: string) {
  const { data, error } = await admin.from("yg_config").select("value").eq("key", key).maybeSingle();
  if (error) console.error("yg_config", key, error.message);
  return data?.value ?? "";
}
async function setConfig(key: string, value: string) {
  const { error } = await admin.from("yg_config").upsert({ key, value });
  if (error) throw error;
}

// ── 言葉 ──
const clean = (s: unknown, n: number) => String(s ?? "").replace(/\r/g, "").trim().slice(0, n);
async function allQuotes() {
  const { data, error } = await admin.from("yg_quotes").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}
// 日付から決まる並び（同じ日なら何度開いても同じ）
function seeded(s: string) {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => { h = Math.imul(h ^ (h >>> 15), 2246822507); h = Math.imul(h ^ (h >>> 13), 3266489909); return ((h ^= h >>> 16) >>> 0) / 4294967296; };
}
async function todayIds(quotes: any[]) {
  const today = todayJst();
  const live = quotes.filter((q) => !q.hidden);
  try {
    const saved = JSON.parse((await config("quotes_day")) || "{}");
    if (saved.date === today) {
      const keep = (saved.ids as string[]).filter((id) => live.some((q) => q.id === id));
      // 消したり「もう出さない」にした分だけ足す
      if (keep.length >= Math.min(PER_DAY, live.length)) return keep;
      return await pickToday(live, today, keep);
    }
  } catch { /* 作り直す */ }
  return await pickToday(live, today, []);
}
async function pickToday(live: any[], today: string, keep: string[]) {
  const rnd = seeded(today + keep.join());
  const rest = live.filter((q) => !keep.includes(q.id)).map((q) => ({ q, r: rnd() }))
    // 出した回数が少ないもの → 最後に出したのが古いもの → ランダム
    .sort((a, b) => a.q.shown_count - b.q.shown_count || String(a.q.last_shown ?? "").localeCompare(String(b.q.last_shown ?? "")) || a.r - b.r);
  const add = rest.slice(0, PER_DAY - keep.length).map((x) => x.q);
  const ids = [...keep, ...add.map((q) => q.id)];
  await setConfig("quotes_day", JSON.stringify({ date: today, ids }));
  for (const q of add) {
    await admin.from("yg_quotes").update({ shown_count: (q.shown_count ?? 0) + 1, last_shown: today }).eq("id", q.id);
  }
  return ids;
}
async function list() {
  const quotes = await allQuotes();
  const ids = await todayIds(quotes);
  return { today: todayJst(), todayIds: ids, quotes: await allQuotes() };
}
function row(body: any) {
  const text = clean(body.text, 2000);
  if (!text) throw new Error("言葉を書いてください");
  const b = body.book?.id ? body.book : null;
  return {
    text, note: clean(body.note, 1000) || null, source: b ? null : clean(body.source, 200) || null,
    book_id: b ? String(b.id) : null, book_title: b ? clean(b.title, 300) : null, book_url: b?.url ? String(b.url) : null,
  };
}
async function add(body: any) {
  const { data, error } = await admin.from("yg_quotes").insert(row(body)).select().single();
  if (error) throw error;
  return { item: data };
}
async function addMany(body: any) {
  const items = (body.items ?? []).slice(0, 200).map((x: any) => row({ ...x, book: body.book }));
  if (!items.length) throw new Error("取り込む言葉を選んでください");
  const { data, error } = await admin.from("yg_quotes").insert(items).select();
  if (error) throw error;
  return { items: data };
}
async function update(body: any) {
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if ("text" in body) { const t = clean(body.text, 2000); if (!t) throw new Error("言葉を書いてください"); patch.text = t; }
  if ("note" in body) patch.note = clean(body.note, 1000) || null;
  if ("source" in body) patch.source = clean(body.source, 200) || null;
  if ("hidden" in body) patch.hidden = !!body.hidden;
  const { data, error } = await admin.from("yg_quotes").update(patch).eq("id", String(body.id ?? "")).select().single();
  if (error) throw new Error("見つかりませんでした");
  return { item: data };
}

// ── Notion（読むだけ）：本のページから候補を拾う ──
async function notion(path: string) {
  const r = await fetch(`https://api.notion.com/v1/${path}`, {
    headers: { Authorization: `Bearer ${env("NOTION_API_KEY", "NOTION_TOKEN")}`, "Notion-Version": "2025-09-03" },
  });
  const d = await r.json();
  if (!r.ok) throw new Error(r.status === 404 ? "NotionのBook Listが見えません" : `Notion: ${d.message ?? r.status}`);
  return d;
}
async function children(id: string) {
  const out: any[] = [];
  let cursor = "";
  do {
    const r = await notion(`blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : "";
  } while (cursor);
  return out;
}
const plain = (rt: any[] = []) => rt.map((t) => t.plain_text ?? t.text?.content ?? "").join("");
const textOf = (b: any) => plain(b?.[b?.type]?.rich_text).trim();
const headingText = (b: any) => (b.type?.startsWith("heading_") ? textOf(b) : null);
// ★や💭で始まる行は、本の一節ではなく自分のメモ
const isMemo = (s: string) => /^[★☆💭]/.test(s);
const stripMemo = (s: string) => s.replace(/^[★☆💭\s]+/, "").trim();

async function bookPoints(body: any) {
  const pageId = String(body.pageId ?? "");
  if (!pageId) throw new Error("本を選んでください");
  const list = await children(pageId);
  const at = (re: RegExp) => list.findIndex((b) => re.test(headingText(b) ?? ""));
  const section = (i: number) => {
    if (i < 0) return [];
    let e = i + 1;
    while (e < list.length && headingText(list[e]) === null) e++;
    return list.slice(i + 1, e);
  };
  const out: { text: string; note: string; from: string }[] = [];
  let open = false; // 直前が段落で、まだメモ（★）が付いていない＝同じ一節の続き
  for (const b of section(at(/^points$/i))) {
    if (b.type === "divider") { open = false; continue; }
    const t = textOf(b);
    let kids: string[] = [];
    if (b.has_children && b.type !== "child_page" && b.type !== "child_database") {
      kids = (await children(b.id)).map(textOf).filter(Boolean);
    }
    if (!t && !kids.length) continue;
    if (t && isMemo(t)) {
      // 直前の一節へのメモ
      const last = out[out.length - 1];
      if (last) last.note = [last.note, stripMemo(t)].filter(Boolean).join("\n");
      open = false;
      continue;
    }
    if (!t) continue;
    const note = kids.map(stripMemo).join("\n");
    // 段落が続くときは、★が来るまで1つの一節にまとめる（箇条書きは1項目ずつ）
    if (b.type === "paragraph" && open && out.length && !note) out[out.length - 1].text += "\n" + t;
    else out.push({ text: t, note, from: "Points" });
    open = b.type === "paragraph" && !note;
  }
  // Thoughts の「一番刺さった箇所」の答えも候補に
  for (const b of section(at(/^thoughts$/i))) {
    if (b.type !== "callout") continue;
    const full = plain(b.callout?.rich_text);
    const q = full.split("\n").map((x) => x.trim()).find(Boolean) ?? "";
    if (!/刺さった/.test(q)) continue;
    let ans = full.slice(full.indexOf(q) + q.length).trim();
    if (b.has_children) ans = [ans, ...(await children(b.id)).map(textOf)].filter(Boolean).join("\n");
    if (ans) out.unshift({ text: ans, note: "", from: "一番刺さった箇所" });
  }
  const have = new Set((await allQuotes()).filter((q) => q.book_id === pageId).map((q) => q.text));
  return { items: out.slice(0, 200).map((x) => ({ ...x, have: have.has(x.text) })) };
}

// ── 毎朝の通知 ──
let vapidReady = false;
async function setupVapid() {
  if (vapidReady) return;
  const { data, error } = await admin.from("wl_secrets").select("name,value").in("name", ["vapid_public", "vapid_private"]);
  if (error) throw error;
  const s = Object.fromEntries((data ?? []).map((r) => [r.name, r.value]));
  if (!s.vapid_public || !s.vapid_private) throw new Error("通知用の鍵（VAPID）が見つかりません");
  webpush.setVapidDetails(APP_URL, s.vapid_public, s.vapid_private);
  vapidReady = true;
}
async function send(subs: any[], payload: Record<string, string>) {
  await setupVapid();
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ ...payload, tag: "remind-quote" }), { TTL: 6 * 3600, urgency: "low" });
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await admin.from("yg_push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, String(e));
    }
  }
  return sent;
}
async function morningPayload() {
  const { todayIds: ids, quotes } = await list();
  const q = quotes.find((x) => x.id === ids[0]);
  if (!q) return null;
  const t = q.text.length > 90 ? q.text.slice(0, 90) + "…" : q.text;
  return { title: "💬 今日の言葉", body: `${t}${q.book_title ? `\n『${q.book_title.slice(0, 24)}』` : ""}`, url: APP_URL + "?quotes=1" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const key = req.headers.get("x-cron-key");
    if (key) {
      if (key !== (await config("cron_key"))) return json({ error: "forbidden" }, 403);
      if (body.selftest) return json({ ...(await list()), points: body.pageId ? await bookPoints({ pageId: body.pageId }) : null });
      if ((await config("quote_push")) !== "1") return json({ ok: true, skipped: "morning push is off" });
      const p = await morningPayload();
      if (!p) return json({ ok: true, skipped: "no quotes" });
      const { data } = await admin.from("yg_push_subs").select("endpoint,p256dh,auth");
      return json({ ok: true, sent: await send(data ?? [], p) });
    }
    const user = await requireUser(req);
    if (!user) return json({ error: "ログインし直してください" }, 401);
    switch (body.action) {
      case "list": return json(await list());
      case "add": return json(await add(body));
      case "addMany": return json(await addMany(body));
      case "update": return json(await update(body));
      case "remove": {
        const { error } = await admin.from("yg_quotes").delete().eq("id", String(body.id ?? ""));
        if (error) throw error;
        return json({ ok: true });
      }
      case "bookPoints": return json(await bookPoints(body));
      case "morningGet": return json({ on: (await config("quote_push")) === "1" });
      case "morningSet": await setConfig("quote_push", body.on ? "1" : "0"); return json({ on: !!body.on });
      case "morningTest": {
        const p = await morningPayload();
        if (!p) return json({ ok: true, sent: 0, empty: true });
        const { data } = await admin.from("yg_push_subs").select("endpoint,p256dh,auth").eq("user_id", user.id);
        return json({ ok: true, sent: await send(data ?? [], p) });
      }
      default: return json({ error: "不明な処理" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
