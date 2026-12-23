// Re-mind（本で決めたこと、やった？帳）の Supabase Edge Function。関数名・表名は最初の仮名 yugen / yg_ のまま
//
// 読み終えた本ごとに「やってみること」を一つ決め、2週間後に「やった？続いてる？」と聞く。
// 続いたものだけが「今年の本で変わったこと」として残る。
//
// アプリから（ログイン済み・ALLOWED_EMAIL のアカウントのみ）:
//   home（全部まとめて読む）/ bookDetail（本の「行動をどう変えるか」などを読む）/ suggest（AIで小さな行動の案）
//   goalCheck（目標の「最近どう？」への答え）/ goalStatus（目標のステータスを変える）/ goalMute（聞く・聞かないの切り替え）
//   save（決める・直す）/ check（やった？への答え）/ retry（もう一度）/ drop（やめる）/ remove（消す）
//   subscribe・unsubscribe・pushStatus・pushTest（通知）
// 定期実行（pg_cron、毎日 12:00 UTC = 21:00 JST）から: ヘッダー x-cron-key が yg_config.cron_key と同じときだけ
//   今日聞く日の「やってみること」と、読み終えたのにまだ決めていない本を通知する。
//
// やってみることは3種類：book（本から）/ goal（年間目標から）/ idea（日々の改善・思いつき。年間目標とは関係なく、年をまたいで残る）
// 年間目標は Notion の「Yearly Goals」ページの中の、年の名前のデータベース（2026 など）を自動で探して読む。
// Notion に書き込むのは年間目標のステータスだけ。Book List は読むだけ。
// 使うシークレット: ALLOWED_EMAIL / NOTION_API_KEY / ANTHROPIC_API_KEY（本クリップと共通）
// 通知の鍵（VAPID）は運動ログ・日記と共通（wl_secrets の vapid_public / vapid_private）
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
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const BOOK_DS = () => env("BOOK_DATA_SOURCE_ID") || "d5aa5bed-c4a2-48c4-a8c4-c60f033f6914";
const APP_URL = "https://quruquruyuki.github.io/Re-mind/";
const CHECK_DAYS = 14;   // 決めてから最初に聞くまで
const AGAIN_DAYS = 28;   // 「続いてる」のあと、もう一度聞くまで
const REMIND_DAYS = 3;   // 答えがないとき、もう一度通知するまで
const GOAL_DAYS = 30;    // 年間目標に「最近どう？」と聞く間隔
const FAR = "2999-12-31"; // もう聞かない
const GOALS_PAGE = () => env("GOALS_PAGE_ID") || "da9a2efb-98dd-4c11-98fd-81a9cca8f204"; // Yearly Goals

// ── 日付（日本時間） ──
const todayJst = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

// ── ログイン確認 ──
async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  const allowed = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes((data.user.email ?? "").toLowerCase())) return null;
  return data.user;
}

// ── 共通設定（app_settings）からモデルを読む ──
async function setting(key: string, fallback: string) {
  const { data } = await admin.from("app_settings").select("value").eq("app", "yugen").eq("key", key).maybeSingle();
  const v = data?.value;
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── Notion（読むだけ） ──
async function notion(path: string, method: string, body?: unknown) {
  const r = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("NOTION_API_KEY", "NOTION_TOKEN")}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) {
    const msg = d.message ?? String(r.status);
    if (r.status === 404 || /Could not find/i.test(msg)) throw new Error("Notionのページが見えません。Book ListとYearly Goalsの「…」→「接続」に、アプリ用のインテグレーションが入っているか確かめてください");
    throw new Error(`Notion: ${msg}`);
  }
  return d;
}
const plain = (rt: any[] = []) => rt.map((t) => t.plain_text ?? t.text?.content ?? "").join("");
const firstLine = (s: string) => s.split("\n").map((x) => x.trim()).find(Boolean) ?? "";

// 読み終えた本（Finish Day があり、積読でないもの）を新しい順に
async function finishedBooks() {
  const out: any[] = [];
  let cursor: string | undefined;
  do {
    const d = await notion(`data_sources/${BOOK_DS()}/query`, "POST", {
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
      filter: { property: "Finish Day", date: { is_not_empty: true } },
      sorts: [{ property: "Finish Day", direction: "descending" }],
    });
    for (const p of d.results ?? []) {
      const title = plain(p.properties?.Title?.title).trim();
      const score = p.properties?.Score?.select?.name ?? "";
      if (!title || score === "積読") continue;
      out.push({
        id: p.id,
        title,
        author: plain(p.properties?.["著者"]?.rich_text).trim(),
        score,
        finish: p.properties?.["Finish Day"]?.date?.start?.slice(0, 10) ?? "",
        category: (p.properties?.Category?.multi_select ?? []).map((c: any) => c.name),
        novel: (p.properties?.Category?.multi_select ?? []).some((c: any) => c.name === "小説"),
        url: p.url,
      });
    }
    cursor = d.has_more ? d.next_cursor : undefined;
  } while (cursor && out.length < 400);
  return out;
}

async function children(id: string) {
  const out: any[] = [];
  let cursor = "";
  do {
    const r = await notion(`blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`, "GET");
    out.push(...r.results);
    cursor = r.has_more ? r.next_cursor : "";
  } while (cursor);
  return out;
}
const headingText = (b: any) => (b.type?.startsWith("heading_") ? plain(b[b.type]?.rich_text).trim() : null);

// 本のページの Thoughts の設問（囲み）と答え、Points の頭のほうを読む
async function readThoughts(pageId: string) {
  const list = await children(pageId);
  const ti = list.findIndex((b) => /^thoughts$/i.test(headingText(b) ?? ""));
  const pi = list.findIndex((b) => /^points$/i.test(headingText(b) ?? ""));
  const sectionAfter = (i: number) => {
    if (i < 0) return [];
    let e = i + 1;
    while (e < list.length && headingText(list[e]) === null) e++;
    return list.slice(i + 1, e);
  };
  const qs: { q: string; answer: string }[] = [];
  for (const b of sectionAfter(ti)) {
    if (b.type !== "callout") continue;
    const full = plain(b.callout?.rich_text);
    const q = firstLine(full);
    if (!q) continue;
    let answer = full.slice(full.indexOf(q) + q.length).trim();
    if (b.has_children) {
      const kids = await children(b.id);
      const t = kids.map((k) => plain(k[k.type]?.rich_text)).filter((x) => x.trim()).join("\n");
      answer = [answer, t].filter(Boolean).join("\n");
    }
    qs.push({ q, answer });
  }
  const pts: string[] = [];
  for (const b of sectionAfter(pi)) {
    const t = plain(b[b.type]?.rich_text).trim();
    if (t) pts.push(t);
    if (pts.join("\n").length > 6000) break;
  }
  return { questions: qs, points: pts.join("\n").slice(0, 6000) };
}

// ── 年間目標（Yearly Goals） ──
type Goal = { id: string; title: string; status: string; url: string };
type Goals = { year: string; url: string; statuses: string[]; items: Goal[] };
// 今年の名前のDB（なければ、いちばん新しい年のDB）を読む
async function readGoals(): Promise<Goals> {
  const dbs = (await children(GOALS_PAGE())).filter((b) => b.type === "child_database")
    .map((b) => ({ id: b.id, year: String(b.child_database?.title ?? "").match(/20\d\d/)?.[0] ?? "" })).filter((x) => x.year);
  const now = todayJst().slice(0, 4);
  const pick = dbs.find((x) => x.year === now) ?? dbs.filter((x) => x.year < now).sort((a, b) => (a.year < b.year ? 1 : -1))[0];
  if (!pick) throw new Error("Yearly Goalsに、年の名前のデータベース（例：2026）が見つかりません");
  const db = await notion(`databases/${pick.id}`, "GET");
  const dsId = db.data_sources?.[0]?.id;
  if (!dsId) throw new Error("年間目標のデータベースを読めませんでした");
  const [ds, items] = await Promise.all([notion(`data_sources/${dsId}`, "GET"), (async () => {
    const out: any[] = [];
    let cursor: string | undefined;
    do {
      const d = await notion(`data_sources/${dsId}/query`, "POST", { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
      out.push(...(d.results ?? []));
      cursor = d.has_more ? d.next_cursor : undefined;
    } while (cursor);
    return out;
  })()]);
  const st: any = Object.values(ds.properties ?? {}).find((x: any) => x.type === "status");
  return {
    year: pick.year, url: db.url ?? "",
    statuses: (st?.status?.options ?? []).map((o: any) => o.name),
    items: items.map((p: any) => {
      const props: any[] = Object.values(p.properties ?? {});
      return { id: p.id, title: plain(props.find((x) => x.type === "title")?.title).trim(), status: props.find((x) => x.type === "status")?.status?.name ?? "", url: p.url };
    }).filter((g) => g.title),
  };
}
const goalOpen = (g: Goal) => g.status !== "完了";

async function goalRows() {
  const { data, error } = await admin.from("yg_goals").select("*");
  if (error) throw error;
  return data ?? [];
}
// 目標と「次に聞く日」を合わせて返す。初めて見る目標は、明日から2日おきに1つずつ聞く
async function goalsWithChecks() {
  const g = await readGoals();
  let rows = await goalRows();
  const current = g.year === todayJst().slice(0, 4);
  const fresh = current ? g.items.filter((x) => goalOpen(x) && !rows.some((r) => r.goal_id === x.id)) : [];
  if (fresh.length) {
    const { error } = await admin.from("yg_goals").upsert(
      fresh.map((x, i) => ({ goal_id: x.id, next_check: addDays(todayJst(), 1 + i * 2) })), { onConflict: "goal_id", ignoreDuplicates: true });
    if (error) throw error;
    rows = await goalRows();
  }
  return {
    ...g, current,
    items: g.items.map((x) => {
      const r = rows.find((y) => y.goal_id === x.id);
      return { ...x, open: goalOpen(x), next_check: r?.next_check ?? null, checks: r?.checks ?? [], notified_on: r?.notified_on ?? null, muted: r?.next_check === FAR };
    }),
  };
}
async function findGoal(id: string) {
  const g = await goalsWithChecks();
  const it = g.items.find((x) => x.id === id);
  if (!it) throw new Error("今年の目標に見つかりませんでした。読み直してください");
  return { g, it };
}
async function setGoalRow(id: string, patch: Record<string, unknown>) {
  const { error } = await admin.from("yg_goals").upsert({ goal_id: id, next_check: FAR, ...patch, updated_at: new Date().toISOString() });
  if (error) throw error;
}
async function writeGoalStatus(id: string, status: string) {
  const p = await notion(`pages/${id}`, "GET");
  const name = Object.entries(p.properties ?? {}).find(([, v]: any) => v.type === "status")?.[0];
  if (!name) throw new Error("この目標にはステータス欄がありません");
  await notion(`pages/${id}`, "PATCH", { properties: { [name]: { status: { name: status } } } });
}
async function goalStatus(body: any) {
  const { g, it } = await findGoal(String(body.id ?? ""));
  const status = String(body.status ?? "");
  if (!g.statuses.includes(status)) throw new Error("そのステータスはNotionにありません");
  await writeGoalStatus(it.id, status);
  // 完了から戻したときや、初めて動かしたときは、また1か月後に聞く
  if (status !== "完了" && !it.next_check) await setGoalRow(it.id, { next_check: addDays(todayJst(), GOAL_DAYS) });
  return { goals: await goalsWithChecks() };
}
// 「最近どう？」への答え: yes（進んでる）/ stuck（止まってる）/ done（達成した。Notionも完了にする）
async function goalCheck(body: any) {
  const { it } = await findGoal(String(body.id ?? ""));
  const answer = String(body.answer ?? "");
  if (!["yes", "stuck", "done"].includes(answer)) throw new Error("答えが分かりませんでした");
  if (answer === "done") await writeGoalStatus(it.id, "完了");
  const today = todayJst();
  await setGoalRow(it.id, {
    next_check: addDays(today, GOAL_DAYS), notified_on: null,
    checks: [...it.checks, { at: today, answer, note: String(body.note ?? "").slice(0, 500) || undefined }],
  });
  return { goals: await goalsWithChecks() };
}
async function goalMute(body: any) {
  const { it } = await findGoal(String(body.id ?? ""));
  await setGoalRow(it.id, { next_check: body.mute ? FAR : addDays(todayJst(), GOAL_DAYS), notified_on: null, checks: it.checks });
  return { goals: await goalsWithChecks() };
}

async function bookDetail(body: any) {
  const pageId = String(body.pageId ?? "");
  if (!pageId) throw new Error("本を選んでください");
  const { questions, points } = await readThoughts(pageId);
  const pick = (re: RegExp) => questions.find((x) => re.test(x.q))?.answer ?? "";
  return {
    action: pick(/行動/),          // この本を読んだ後、どう行動を変えていくか？
    lacking: pick(/足りなかった/),   // 今までの自分に足りなかった何かに気付いた？
    hit: pick(/刺さった/),          // 一番刺さった箇所
    hasPoints: !!points,
  };
}

// ── AI：小さく具体的な「やってみること」の案を3つ ──
async function suggest(body: any) {
  const pageId = String(body.pageId ?? "");
  const title = String(body.title ?? "");
  const { questions, points } = pageId ? await readThoughts(pageId) : { questions: [], points: "" };
  const answers = questions.filter((x) => x.answer.trim()).map((x) => `Q. ${x.q}\nA. ${x.answer}`).join("\n");
  const goal = String(body.goal ?? "").slice(0, 200);
  const intro = title ? "読み終えた本から「やってみること」を一つ決めるのを手伝ってください。"
    : goal ? "年間目標に近づくための、小さな「やってみること」を一つ決めるのを手伝ってください。"
    : "日々の改善や思いつきを、小さな「やってみること」にするのを手伝ってください。";
  const prompt = `${intro}
${title ? `
本: ${title}
--- 本人の感想（Q&A） ---
${answers || "（まだありません）"}
--- 本人が残した本の一節とメモ（★は本人の感想） ---
${points || "（まだありません）"}
` : ""}${goal ? `--- 本人の年間目標（この目標に近づく行動にする） ---\n${goal}\n` : ""}${body.draft ? `--- 本人が今書いている案 ---\n${String(body.draft).slice(0, 500)}\n` : ""}
条件:
- 2週間後に「やった？」と聞かれて、はい/いいえで答えられる、小さく具体的な行動にする
- いつ・どこで・何をするかが分かる形（例：「朝の通勤の車で、今日決めることを1つ声に出す」）
- 本人が書いたことに沿ったものを優先する。本人が書いていない事情は作らない
- 1つ40字以内。言い切りの形（〜する）
- 違う方向の案を3つ

JSONだけを返してください: {"ideas":["...","...","..."]}`;
  const model = await setting("suggest_model", "claude-haiku-5-5");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 4000, messages: [{ role: "user", content: prompt }] }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`AI: ${d.error?.message ?? r.status}`);
  const text = (d.content ?? []).map((c: any) => c.text ?? "").join("");
  let ideas: string[] = [];
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  try { if (s >= 0 && e > s) ideas = JSON.parse(text.slice(s, e + 1)).ideas ?? []; } catch { /* 下の読み方を試す */ }
  if (!ideas.length) ideas = [...text.matchAll(/"([^"\n]{4,120})"/g)].map((m) => m[1]).filter((x) => x !== "ideas");
  if (!ideas.length) ideas = text.split("\n").map((x) => x.replace(/^\s*(?:[-・*]|\d+[.)．])\s*/, "").trim()).filter((x) => x.length >= 4 && x.length <= 80);
  ideas = ideas.map((x) => String(x).trim()).filter(Boolean).slice(0, 3);
  if (!ideas.length) { console.error("suggest parse", d.stop_reason, text.slice(0, 500)); throw new Error("案を作れませんでした。もう一度お試しください"); }
  return { ideas };
}

// ── やってみること ──
async function allActions() {
  const { data, error } = await admin.from("yg_actions").select("*").order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

async function home() {
  // 目標が読めなくても、本と日々の改善は使えるようにする
  const [books, actions, goals] = await Promise.all([finishedBooks(), allActions(),
    goalsWithChecks().catch((e) => { console.error("goals", e); return { error: e instanceof Error ? e.message : String(e) }; })]);
  return { today: todayJst(), books, actions, goals };
}

async function save(body: any) {
  const action = String(body.action_text ?? "").trim();
  if (!action) throw new Error("やってみることを書いてください");
  if (action.length > 200) throw new Error("200字以内にしてください");
  const goal = { goal_id: body.goal?.id ? String(body.goal.id) : null, goal_title: body.goal?.id ? String(body.goal.title ?? "").slice(0, 200) : null };
  if (body.id) {
    const { data, error } = await admin.from("yg_actions")
      .update({ action, ...("goal" in body ? goal : {}), updated_at: new Date().toISOString() }).eq("id", body.id).select().single();
    if (error) throw error;
    return { item: data };
  }
  const kind = ["goal", "idea"].includes(body.kind) ? body.kind : "book";
  const b = kind === "book" ? body.book ?? {} : {};
  if (kind === "book" && (!b.id || !b.title)) throw new Error("本を選んでください");
  if (kind === "goal" && !goal.goal_id) throw new Error("目標を選んでください");
  const next = addDays(todayJst(), CHECK_DAYS);
  const { data, error } = await admin.from("yg_actions").insert({
    kind, ...(kind === "idea" ? {} : goal),
    book_id: b.id ? String(b.id) : null, book_title: b.title ? String(b.title) : null, book_url: b.url ?? null,
    finish_day: b.finish || null, action, source: String(body.source ?? "").slice(0, 4000) || null,
    status: "trying", next_check: next,
  }).select().single();
  if (error) throw error;
  return { item: data };
}

async function getItem(id: string) {
  const { data, error } = await admin.from("yg_actions").select("*").eq("id", id).single();
  if (error) throw new Error("見つかりませんでした");
  return data;
}

// 「やった？続いてる？」への答え: yes（続いてる）/ some（やったけど止まった）/ no（やってない）
async function check(body: any) {
  const it = await getItem(String(body.id ?? ""));
  const answer = String(body.answer ?? "");
  if (!["yes", "some", "no"].includes(answer)) throw new Error("答えが分かりませんでした");
  const today = todayJst();
  const checks = [...(it.checks ?? []), { at: today, answer, note: String(body.note ?? "").slice(0, 500) || undefined }];
  let status = it.status, next = it.next_check;
  if (answer === "yes") {
    // 1回目の「続いてる」→ 4週間後にもう一度。2回目で「身についた」
    if (it.status === "trying") { status = "continuing"; next = addDays(today, AGAIN_DAYS); }
    else { status = "habit"; next = FAR; }
  } else {
    status = "paused"; next = FAR;
  }
  const { data, error } = await admin.from("yg_actions")
    .update({ status, next_check: next, checks, notified_on: null, updated_at: new Date().toISOString() })
    .eq("id", it.id).select().single();
  if (error) throw error;
  return { item: data };
}

async function setStatus(id: string, patch: Record<string, unknown>) {
  const { data, error } = await admin.from("yg_actions").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id).select().single();
  if (error) throw error;
  return { item: data };
}

// ── 通知 ──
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
type Sub = { endpoint: string; p256dh: string; auth: string };
async function send(subs: Sub[], payload: { title: string; body: string; url?: string }) {
  await setupVapid();
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ ...payload, tag: "yugen" }),
        { TTL: 12 * 3600, urgency: "normal" },
      );
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await admin.from("yg_push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, String(e));
    }
  }
  return sent;
}
async function allSubs(): Promise<Sub[]> {
  const { data, error } = await admin.from("yg_push_subs").select("endpoint,p256dh,auth");
  if (error) throw error;
  return data ?? [];
}
async function config(key: string) {
  const { data, error } = await admin.from("yg_config").select("value").eq("key", key).maybeSingle();
  if (error) console.error("yg_config", key, error.message);
  return data?.value ?? "";
}
async function setConfig(key: string, value: string) {
  await admin.from("yg_config").upsert({ key, value });
}
const short = (s: string, n = 18) => (s.length > n ? s.slice(0, n) + "…" : s);

// 毎晩の通知の中身を作る（送るかどうかも決める）
async function nightly(force = false) {
  const today = todayJst();
  const actions = await allActions();
  // 今日聞く日になった（または過ぎた）もの。答えがなければ3日おきにもう一度
  const due = actions.filter((a) => ["trying", "continuing"].includes(a.status) && a.next_check <= today &&
    (force || !a.notified_on || a.notified_on <= addDays(today, -REMIND_DAYS)));
  // 読み終えて7日以内なのに、まだ決めていない本（小説は除く。1冊につき1回だけ）
  let nudge: any = null, nudgedBefore: string[] = [];
  try {
    const nudged: string[] = JSON.parse((await config("nudged")) || "[]");
    const have = new Set(actions.map((a) => a.book_id));
    const books = await finishedBooks();
    nudge = books.find((b) => !b.novel && b.finish >= addDays(today, -7) && !have.has(b.id) && !nudged.includes(b.id)) ?? null;
    nudgedBefore = nudged;
  } catch (e) { console.error("nudge", e); }

  // 年間目標に月1回「最近どう？」（1晩に1つだけ。やってみることを聞く日は、そちらを先にする）
  let goal: any = null;
  try {
    const g = await goalsWithChecks();
    if (g.current) goal = g.items.filter((x) => x.open && x.next_check && x.next_check <= today && (force || !x.notified_on || x.notified_on <= addDays(today, -REMIND_DAYS)))
      .sort((a, b) => (a.next_check! < b.next_check! ? -1 : 1))[0] ?? null;
  } catch (e) { console.error("goals", e); }

  let payload: { title: string; body: string; url: string } | null = null;
  if (due.length) {
    const a = due[0];
    const word = a.status === "continuing" ? "まだ続いてる？" : "やった？続いてる？";
    payload = {
      title: `${a.kind === "idea" ? "💡" : a.kind === "goal" ? "🏆" : "📚"} ${word}`,
      body: `${a.book_title ? `『${short(a.book_title)}』：` : a.goal_title ? `「${short(a.goal_title)}」：` : ""}${a.action}${due.length > 1 ? `（ほか${due.length - 1}件）` : ""}`,
      url: APP_URL + "?check=" + a.id,
    };
  } else if (goal) {
    payload = { title: "🏆 今年の目標、最近どう？", body: goal.title, url: APP_URL + "?goal=" + goal.id };
  } else if (nudge) {
    payload = { title: "📚 やってみることを決めませんか", body: `『${short(nudge.title, 24)}』を読み終えましたね。1つだけ決めておくと、2週間後に聞きます`, url: APP_URL + "?book=" + nudge.id };
    if (!force) await setConfig("nudged", JSON.stringify([...nudgedBefore, nudge.id].slice(-200)));
  }
  return { due, goal: due.length ? null : goal, payload };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POSTのみ対応" }, 405);
  try {
    const body = await req.json().catch(() => ({}));

    // ── 定期実行（毎晩21:00）──
    const key = req.headers.get("x-cron-key");
    if (key) {
      if (key !== (await config("cron_key"))) return json({ error: "forbidden" }, 403);
      if (body.selftest) { // 動作確認（Notionが読めるか・AIが案を出せるか）。通知は送らない
        const books = await finishedBooks();
        const pageId = String(body.pageId ?? books[0]?.id ?? "");
        return json({
          books: books.length,
          detail: pageId ? await bookDetail({ pageId }).catch((e) => String(e)) : null,
          ideas: body.ai && pageId ? await suggest({ pageId, title: books.find((b) => b.id === pageId)?.title ?? "" }).catch((e) => String(e)) : null,
          goals: await readGoals().then((g) => ({ year: g.year, statuses: g.statuses, items: g.items.map((x) => `${x.title}：${x.status}`) })).catch((e) => String(e)),
          tonight: (await nightly(true)).payload,
        });
      }
      const { due, goal, payload } = await nightly();
      if (!payload) return json({ ok: true, skipped: "nothing to ask" });
      const sent = await send(await allSubs(), payload);
      if (due.length && sent) {
        await admin.from("yg_actions").update({ notified_on: todayJst() }).in("id", due.map((a) => a.id));
      }
      if (goal && sent) await admin.from("yg_goals").update({ notified_on: todayJst() }).eq("goal_id", goal.id);
      return json({ ok: true, sent, due: due.length });
    }

    // ── アプリから ──
    const user = await requireUser(req);
    if (!user) return json({ error: "ログインし直してください" }, 401);
    switch (body.action) {
      case "home": return json(await home());
      case "bookDetail": return json(await bookDetail(body));
      case "suggest": return json(await suggest(body));
      case "save": return json(await save(body));
      case "check": return json(await check(body));
      case "goalCheck": return json(await goalCheck(body));
      case "goalStatus": return json(await goalStatus(body));
      case "goalMute": return json(await goalMute(body));
      case "retry": return json(await setStatus(String(body.id), { status: "trying", next_check: addDays(todayJst(), CHECK_DAYS), notified_on: null }));
      case "drop": return json(await setStatus(String(body.id), { status: "dropped", next_check: FAR }));
      case "remove": {
        const { error } = await admin.from("yg_actions").delete().eq("id", String(body.id));
        if (error) throw error;
        return json({ ok: true });
      }
      case "subscribe": {
        const s = body.sub;
        if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) return json({ error: "通知先の情報が足りません" }, 400);
        const { error } = await admin.from("yg_push_subs").upsert({ endpoint: s.endpoint, user_id: user.id, p256dh: s.keys.p256dh, auth: s.keys.auth });
        if (error) throw error;
        return json({ ok: true });
      }
      case "unsubscribe": {
        if (body.endpoint) await admin.from("yg_push_subs").delete().eq("endpoint", body.endpoint);
        return json({ ok: true });
      }
      case "pushStatus": {
        const { data } = await admin.from("yg_push_subs").select("endpoint").eq("endpoint", String(body.endpoint ?? "")).maybeSingle();
        return json({ subscribed: !!data });
      }
      case "pushTest": {
        // 今夜の通知と同じ中身を、今すぐ送る（何もなければ見本の文）
        const { payload } = await nightly(true);
        const { data } = await admin.from("yg_push_subs").select("endpoint,p256dh,auth").eq("user_id", user.id);
        const sent = await send(data ?? [], payload ?? { title: "📚 やった？続いてる？", body: "テスト通知です。聞く日になると、毎晩21:00にこう届きます", url: APP_URL });
        return json({ ok: true, sent });
      }
      default:
        return json({ error: "不明な処理" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
