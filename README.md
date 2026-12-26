# Re-mind

決めたこと、やった？帳。読み終えた本・年間目標・日々の思いつきから「やってみること」を1つ決めると、2週間後に「やった？続いてる？」と聞くWebアプリ。
「続いてる」なら4週間後にもう一度聞き、2回続いたら「身についた」。続いたものだけが「続いた」に残る。
年間目標には月1回「最近どう？」と聞く。日々の改善は年間目標とは別で、年をまたいで残る。
「刺さった言葉」は、本や毎日で刺さった一文をためておくと、毎朝3つ「いま」と「言葉」に出す（出した回数が少ないものから、日付で決まるランダム）。

- 画面: GitHub Pages（index.html）https://quruquruyuki.github.io/Re-mind/
- サーバー: Supabase Edge Function `yugen`（quruquruyuki's Project。名前は最初の仮名のまま）
- テーブル: yg_actions / yg_goals / yg_quotes / yg_push_subs / yg_config
- 刺さった言葉: Supabase Edge Function `remind-quotes`（本体とは別）。Book ListのPointsと「一番刺さった箇所」を候補として読む（書き込まない）。毎朝7:00の通知は設定でオン（pg_cron `remind-quotes-morning-0700`、yg_config の quote_push）
- 本の一覧と感想: Notionの「Book List」（読むだけ）
- 年間目標: Notionの「Yearly Goals」の中の、年の名前のデータベース（年が変わると自動で切り替え）。書き込むのはステータスだけ
- 通知: 毎晩21:00（pg_cron `yugen-nightly-2100`）。鍵（VAPID）は運動ログ・日記と共通
- 使うシークレット: ALLOWED_EMAIL / NOTION_API_KEY / ANTHROPIC_API_KEY
- モデルは共通設定（app = yugen）の `suggest_model` で変えられる

## 動き

全アプリ共通の動き（`/motion/motion.css`・`/motion/motion.js`、リポジトリ quruquruyuki.github.io）を読んでいる。ボタンは押すと円が回ってチェックに変わる、タブを切り替えると中身が順にふわっと出る、身についた・目標を達成したら紙吹雪、ホーム画面から開いたときは上で引っぱると読み直す。
