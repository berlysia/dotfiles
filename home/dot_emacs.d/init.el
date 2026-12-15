;; 置き場所は ~/.emacs.d/init.el にする。
;; ~/.emacs.d があると Emacs は ~/.config/emacs を読まない。~/.emacs.d は初回起動で
;; Emacs 自身が作るため、XDG の置き場所では設定が読まれない機械が出る。

;; バックアップファイル (~) まとめる
(setq backup-directory-alist `(("." . ,(locate-user-emacs-file "backups/"))))

;; 自動保存ファイル (#) まとめる
(let ((dir (locate-user-emacs-file "auto-save/")))
  (make-directory dir t)
  (setq auto-save-file-name-transforms `((".*" ,dir t))))

;; ロックファイル (.#) を作らない
(setq create-lockfiles nil)

;; --- 開いただけの既存の文書を書き換えない ---

;; 改行や } の入力で、すでにある行の字下げを直さない（新しい行は字下げする）。
;; 他人の流儀の文書でも、編集した行以外が差分に出ないようにする。
(setq-default electric-indent-inhibit t)

;; 保存時に末尾の改行を足さない。末尾に改行の無いファイルはそのまま保つ。
(setq require-final-newline nil
      mode-require-final-newline nil)

;; .editorconfig があればそれに従う（Emacs 30 から標準で入っている）。
(when (require 'editorconfig nil t)
  (editorconfig-mode 1))

;; 字下げにタブを使うかは、開いたファイルの既存の行に合わせる。
;; major mode・ファイル内の指定・.editorconfig が決めていればそちらを優先する。
(defun my/follow-file-indent-style ()
  (unless (local-variable-p 'indent-tabs-mode)
    (save-excursion
      (goto-char (point-min))
      (let ((tabs 0) (spaces 0) (limit (min (point-max) 100000)))
        (while (re-search-forward "^\\(\t\\)\\|^  " limit t)
          (if (match-beginning 1) (setq tabs (1+ tabs)) (setq spaces (1+ spaces))))
        (cond ((> tabs spaces) (setq-local indent-tabs-mode t))
              ((> spaces tabs) (setq-local indent-tabs-mode nil)))))))
(add-hook 'find-file-hook #'my/follow-file-indent-style)

;; --- その他便利設定 ---

;; 起動画面を表示しない
(setq inhibit-startup-message t)

;; ビープ音を消す
(setq ring-bell-function 'ignore)

;; y/n で答えられるようにする
(fset 'yes-or-no-p 'y-or-n-p)

;; 行番号表示
(global-display-line-numbers-mode t)

;; 対応する括弧をハイライト
(show-paren-mode t)

;; 選択範囲をタイプで置換
(delete-selection-mode t)

;; クリップボード連携
(setq select-enable-clipboard t)

;; スクロールを1行ずつに
(setq scroll-conservatively 1)

;; タブをスペースに
(setq-default indent-tabs-mode nil)
(setq-default tab-width 4)

;; UTF-8 をデフォルトに
(prefer-coding-system 'utf-8)

;; 最近開いたファイルを記録
(recentf-mode t)
(setq recentf-max-saved-items 50)

;; カーソル位置を記憶
(save-place-mode t)

;; 自動リバート（外部変更を自動反映）
(global-auto-revert-mode t)
