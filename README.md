# Re-mind

本で決めたこと、やった？帳。読み終えた本ごとに「やってみること」を1つ決めると、2週間後に「やった？続いてる？」と聞くWebアプリ。
「続いてる」なら4週間後にもう一度聞き、2回続いたら「身についた」。続いたものだけが「変わったこと」に残る。

- 画面: GitHub Pages（index.html）https://quruquruyuki.github.io/Re-mind/
- サーバー: Supabase Edge Function `yugen`（quruquruyuki's Project。名前は最初の仮名のまま）
- テーブル: yg_actions / yg_push_subs / yg_config
- 本の一覧と感想: Notionの「Book List」（読むだけ。書き込まない）
- 通知: 毎晩21:00（pg_cron `yugen-nightly-2100`）。鍵（VAPID）は運動ログ・日記と共通
- 使うシークレット: ALLOWED_EMAIL / NOTION_API_KEY / ANTHROPIC_API_KEY
- モデルは共通設定（app = yugen）の `suggest_model` で変えられる
