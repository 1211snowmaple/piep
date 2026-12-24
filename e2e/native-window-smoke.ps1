param(
  [Parameter(Mandatory = $true)][string]$Executable,
  [string]$ArtifactDirectory = "test-results/native"
)

$ErrorActionPreference = "Stop"
$resolvedExecutable = (Resolve-Path -LiteralPath $Executable).Path
$resolvedWorkspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
if (-not $resolvedExecutable.StartsWith($resolvedWorkspace + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Executable must stay inside the workspace"
}

New-Item -ItemType Directory -Force -Path $ArtifactDirectory | Out-Null
$resolvedArtifacts = (Resolve-Path -LiteralPath $ArtifactDirectory).Path
# 実窓の試験は、開発者や実行役の本物のライブラリを開いたり移行したりしてはいけない。
# Windows の Known Folders は APPDATA/LOCALAPPDATA の上書きを無視する。アプリは
# プラグイン・ライブラリ・WebView2 を初期化する前に Tauri の identifier を変える。
$previousRunId = $env:PIEP_SMOKE_TEST_ID
$env:PIEP_SMOKE_TEST_ID = [guid]::NewGuid().ToString('N')
# 棚の置き場の上書きが残っていると、その指す先のライブラリで走ってしまう。
$previousLibraryDir = $env:PIEP_SHELF_DIR
$env:PIEP_SHELF_DIR = $null
$identifier = "io.github.u1211snowmaple.piep.smoke.$($env:PIEP_SMOKE_TEST_ID)"
$appDataRoot = [System.IO.Path]::GetFullPath([Environment]::GetFolderPath('ApplicationData'))
$localAppDataRoot = [System.IO.Path]::GetFullPath([Environment]::GetFolderPath('LocalApplicationData'))
$appData = [System.IO.Path]::GetFullPath((Join-Path $appDataRoot $identifier))
$localAppData = [System.IO.Path]::GetFullPath((Join-Path $localAppDataRoot $identifier))
# 後始末で消してよいのは、新しい名前を付けたこの直下の2つのディレクトリだけ。
if (-not [System.IO.Path]::GetDirectoryName($appData).Equals($appDataRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
    -not [System.IO.Path]::GetDirectoryName($localAppData).Equals($localAppDataRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
    -not [System.IO.Path]::GetFileName($appData).Equals($identifier, [System.StringComparison]::OrdinalIgnoreCase) -or
    -not [System.IO.Path]::GetFileName($localAppData).Equals($identifier, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Smoke-test cleanup paths must be direct children of their AppData roots"
}
if ((Test-Path -LiteralPath $appData) -or (Test-Path -LiteralPath $localAppData)) {
  throw "Smoke-test directories must be new"
}
$process = $null
try {
  $process = Start-Process -FilePath $resolvedExecutable -PassThru -WindowStyle Hidden
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class PiepNativeWindow {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  public delegate bool EnumWindowProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hwnd, EnumWindowProc callback, IntPtr lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder text, int maxCount);
}
"@
  # **取っ手ができたことと、大きさが決まったことは別。** 取っ手が出た瞬間に
  # 読むと、まだ形の決まっていない窓が 16x16 で返る。実際にそれで、同じ
  # コミットが Quality では通りリリースでだけ落ちた。大きさが決まるまで待つ。
  # 窓が出ないまま時間切れになれば、それはそれで失敗として残る。
  $deadline = [DateTime]::UtcNow.AddSeconds(45)
  $rect = New-Object PiepNativeWindow+RECT
  $width = 0
  $height = 0
  do {
    Start-Sleep -Milliseconds 250
    $process.Refresh()
    if ($process.HasExited) { throw "piep exited before opening a window" }
    if ($process.MainWindowHandle -eq 0) { continue }
    if (-not [PiepNativeWindow]::GetWindowRect($process.MainWindowHandle, [ref]$rect)) { continue }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
  } until (($width -ge 900 -and $height -ge 600) -or [DateTime]::UtcNow -gt $deadline)
  if ($process.MainWindowHandle -eq 0) { throw "piep did not create a main window" }
  if ($width -lt 900 -or $height -lt 600) { throw "Initial window is smaller than 900x600: ${width}x${height}" }

  # 全体へのキー送信はしない。focus が利用者の普段のアプリにあるかもしれない。
  # 新しい棚は、起動の途中で作られる時に manifest を書く。
  $manifest = Join-Path (Join-Path $appData 'library') 'library.json'
  while (-not (Test-Path -LiteralPath $manifest)) {
    if ($process.HasExited -or [DateTime]::UtcNow -gt $deadline) {
      throw "Smoke test did not initialize its isolated library"
    }
    Start-Sleep -Milliseconds 250
    $process.Refresh()
  }

  $classes = [System.Collections.Generic.List[string]]::new()
  $callback = [PiepNativeWindow+EnumWindowProc]{ param($hwnd, $lParam)
    $name = New-Object System.Text.StringBuilder 256
    [void][PiepNativeWindow]::GetClassName($hwnd, $name, $name.Capacity)
    $classes.Add($name.ToString())
    return $true
  }
  [PiepNativeWindow]::EnumChildWindows($process.MainWindowHandle, $callback, [IntPtr]::Zero) | Out-Null
  if (-not ($classes | Where-Object { $_ -match "Chrome_WidgetWin|WebView" })) { throw "No WebView2 child surface was found" }

  [pscustomobject]@{ Width = $width; Height = $height; ChildWindowClasses = $classes; Identifier = $identifier; AppData = $appData; LocalAppData = $localAppData } |
    ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $ArtifactDirectory "native-window.json") -Encoding utf8
}
finally {
  if ($null -ne $process -and -not $process.HasExited) { Stop-Process -Id $process.Id -Force }
  # ファイルを消すには、先にライブラリが放されていないといけない。
  if ($null -ne $process) { [void]$process.WaitForExit(10000) }
  # ログは残す。この回のディレクトリはこれから消すが、ここでの失敗は、
  # 起動の途中にアプリが書いた内容で分かることが多い。
  $log = Join-Path $appData "logs"
  if (Test-Path -LiteralPath $log) {
    Copy-Item -LiteralPath $log -Destination (Join-Path $ArtifactDirectory "logs") -Recurse -Force -ErrorAction SilentlyContinue
  }
  # 回ごとに新しい identifier を作るので、これらのディレクトリはこの回だけのもの。
  # 残すと、開発者の AppData の本物の隣に使い捨てのライブラリが毎回増える。
  # WebView2 は自分のプロセスを本体より少し長く残し、その間 EBWebView を
  # 開いたままにする。残さず、やり直して消す。
  foreach ($directory in @($appData, $localAppData)) {
    for ($attempt = 0; $attempt -lt 20 -and $directory -and (Test-Path -LiteralPath $directory); $attempt++) {
      Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $directory) { Start-Sleep -Milliseconds 500 }
    }
    if ($directory -and (Test-Path -LiteralPath $directory)) {
      Write-Warning "Could not remove the smoke-test directory: $directory"
    }
  }
  $env:PIEP_SMOKE_TEST_ID = $previousRunId
  $env:PIEP_SHELF_DIR = $previousLibraryDir
}
