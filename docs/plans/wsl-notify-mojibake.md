# WSL のデスクトップ通知で日本語が文字化けする

## 今の形（2026-10-22 に観察）

- `sendSystemNotification`（`home/dot_claude/lib/unified-audio-engine.ts`）は、WSL 環境で `wsl-notify-send.exe` に文言を引数で渡している
- Windows の通知センターでは、日本語が UTF-8 バイト列を Shift_JIS として解釈した形で文字化けする。たとえば「エラー」は「繧ｨ繝ｩ繝ｼ」となり、「Claudeが許可を求めています」も同様に化ける
- ASCII のみの文言（`Claude Code: probe C …`）は正常に表示される
- StopFailure の通知を追加する以前から、permission_prompt の通知でも同様に文字化けしていた

## やりたいこと

通知の日本語を文字化けせずに表示する。

## 決めること

- 修正箇所: `wsl-notify-send` に渡す前に文言の文字エンコーディングを変換するか、通知手段自体を別の方式（PowerShell の BurntToast など）に置き換えるか
- 検証方法: Windows の通知センターで日本語文言が文字化けせずに表示されることを確認する
