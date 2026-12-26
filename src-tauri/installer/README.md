# Windows インストーラー

`installer.nsi` は Tauri CLI 2.13.1 の標準テンプレートを元にしている。

元のファイル: https://github.com/tauri-apps/tauri/blob/tauri-cli-v2.13.1/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi

元ファイルの SHA-256: `e313b8af98f5359f0008aeff78138e3b29e905537d79a30f4c709eaccecf4c10`

標準テンプレートのライセンスは、同梱の [TAURI-LICENSE-MIT.txt](TAURI-LICENSE-MIT.txt) を参照。

変更点はデスクトップショートカットの扱いだけ。

- 完了画面の「デスクトップにショートカットを作成する」は未選択を標準にする。
- サイレント・パッシブインストールでは、既存のショートカットがある場合だけ更新する。
- スタートメニューへの登録と `/NS`・`/UPDATE` の扱いは標準テンプレートに従う。

Tauri CLI を更新するときは、元のテンプレートとの差分も確認する。

`tools/test-installer-shortcuts.ps1` は、組み立てのときに Tauri CLI が書き出す部品（`shortcuts.nsh`）の作成処理と、
テンプレートの自動作成の部分を切り出して実行する。先に開発用のインストーラーを一度組んでおく。
デスクトップ変数を作業フォルダーへ差し替え、既定の抑止、明示的な選択、既存リンクの更新、
`/NS` 相当の抑止を検証する。利用中のインストール先やデスクトップには触れない。
