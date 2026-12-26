param([string]$ArtifactDirectory = 'test-results/installer-shortcuts')

$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$output = [IO.Path]::GetFullPath((Join-Path $workspace $ArtifactDirectory))
if (-not $output.StartsWith($workspace + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Installer test artifacts must stay inside the workspace'
}
New-Item -ItemType Directory -Force -Path $output | Out-Null
$template = Get-Content -LiteralPath (Join-Path $workspace 'src-tauri/installer/installer.nsi') -Raw
if ($template -notmatch '(?m)^!define MUI_FINISHPAGE_SHOWREADME_NOTCHECKED\s*$') {
    throw 'The desktop shortcut checkbox must default to unchecked'
}
# 作成処理は Tauri CLI が組み立てのときに書き出す部品（shortcuts.nsh）にある。
# cargo の出力は UTF-8。端末の文字コードで読むと、日本語の説明で JSON が壊れる。
[Console]::OutputEncoding = [Text.UTF8Encoding]::new()
$manifest = Join-Path $workspace 'src-tauri/Cargo.toml'
$target = (cargo metadata --manifest-path $manifest --no-deps --format-version 1 | ConvertFrom-Json).target_directory
$parts = Join-Path $target 'debug/nsis/x64'
$shell = Join-Path $parts 'shell.nsh'
$shortcuts = Join-Path $parts 'shortcuts.nsh'
if (-not (Test-Path -LiteralPath $shell) -or -not (Test-Path -LiteralPath $shortcuts)) {
    throw 'Build the debug NSIS installer once before this test'
}
$create = [regex]::Match((Get-Content -LiteralPath $shortcuts -Raw), '(?ms)^Function CreateOrUpdateDesktopShortcut\r?\n.*?^FunctionEnd').Value
$automatic = [regex]::Match($template, '(?ms)^  ; Silent/passive installs.*?(?=^  !ifmacrodef NSIS_HOOK_POSTINSTALL)').Value
if (-not $create -or -not $automatic) { throw 'Could not extract the production shortcut code' }
# 同じ NSIS の命令をここで動かすが、デスクトップの変数は作業場所の中の新しい
# ディレクトリを指す。本物のデスクトップ・インストール済みのアプリ・レジストリは変えない。
$create = $create.Replace('$DESKTOP', '$FixtureDesktop')
$automatic = $automatic.Replace('$DESKTOP', '$FixtureDesktop')
# Tauri CLI は NSIS を版ごとのフォルダー（NSIS-3.13 など）に置く。
$nsis = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'tauri/NSIS-*/makensis.exe') -ErrorAction SilentlyContinue |
    Sort-Object { [version]($_.Directory.Name -replace '^NSIS-', '') } | Select-Object -Last 1
if (-not $nsis) { throw 'Build the debug NSIS installer once before this test' }
$makensis = $nsis.FullName
$harness = @'
Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "@@OUTPUT@@\shortcut-test.exe"
!include LogicLib.nsh
!include FileFunc.nsh
!include "Win\COM.nsh"
!include "Win\Propkey.nsh"
!include "@@SHELL@@"
!define PRODUCTNAME "ShortcutAudit"
!define MAINBINARYNAME "audit-new"
!define BUNDLEID "piep.shortcut-audit"
Var FixtureDesktop
Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var WixUninstallKey
Var ShortcutTargetMatches
Var OldMainBinaryName
Var TestCase
Section
  ${GetOptions} $CMDLINE "/case=" $TestCase
  StrCpy $INSTDIR "@@OUTPUT@@\$TestCase"
  StrCpy $FixtureDesktop "$INSTDIR\desktop"
  CreateDirectory $FixtureDesktop
  StrCpy $PassiveMode 0
  StrCpy $UpdateMode 0
  StrCpy $NoShortcutMode 0
  StrCpy $WixUninstallKey ""
  StrCpy $OldMainBinaryName "audit-old.exe"
  ${If} $TestCase == "manual"
  ${OrIf} $TestCase == "passive"
  ${OrIf} $TestCase == "existing-passive"
  ${OrIf} $TestCase == "opt-in"
  ${OrIf} $TestCase == "no-shortcut"
    SetSilent normal
  ${EndIf}
  ${If} $TestCase == "passive"
  ${OrIf} $TestCase == "existing-passive"
    StrCpy $PassiveMode 1
  ${EndIf}
  ${If} $TestCase == "update"
    StrCpy $UpdateMode 1
  ${EndIf}
  ${If} $TestCase == "existing"
  ${OrIf} $TestCase == "existing-passive"
    StrCpy $UpdateMode 1
    CreateShortcut "$FixtureDesktop\${PRODUCTNAME}.lnk" "$INSTDIR\audit-old.exe"
  ${EndIf}
@@AUTOMATIC@@
  ${If} $TestCase == "opt-in"
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}
  ${If} $TestCase == "no-shortcut"
    StrCpy $NoShortcutMode 1
    Call CreateOrUpdateDesktopShortcut
  ${EndIf}
  SetSilent silent
SectionEnd
@@CREATE@@
'@
$nsisOutput = $output.Replace('$', '$$').Replace('"', '$\"')
$nsisShell = $shell.Replace('$', '$$').Replace('"', '$\"')
$harness = $harness.Replace('@@OUTPUT@@', $nsisOutput).Replace('@@SHELL@@', $nsisShell).Replace('@@AUTOMATIC@@', $automatic).Replace('@@CREATE@@', $create)
$script = Join-Path $output 'shortcut-test.nsi'
$harness | Set-Content -LiteralPath $script -Encoding utf8NoBOM
& $makensis /V2 $script
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the shortcut test harness' }
$results = foreach ($scenario in @('manual', 'silent', 'passive', 'update', 'opt-in', 'no-shortcut', 'existing', 'existing-passive')) {
    $shortcut = Join-Path $output "$scenario/desktop/ShortcutAudit.lnk"
    if (Test-Path -LiteralPath $shortcut) { Remove-Item -LiteralPath $shortcut }
    $process = Start-Process -FilePath (Join-Path $output 'shortcut-test.exe') -ArgumentList @('/S', "/case=$scenario") -PassThru -WindowStyle Hidden
    if (-not $process.WaitForExit(20000)) { Stop-Process -Id $process.Id -Force; throw "NSIS test timed out: $scenario" }
    if ($process.ExitCode -ne 0) { throw "NSIS test failed: $scenario ($($process.ExitCode))" }
    $exists = Test-Path -LiteralPath $shortcut
    $expected = $scenario -in @('opt-in', 'existing', 'existing-passive')
    if ($exists -ne $expected) { throw "Wrong shortcut creation behavior: $scenario" }
    $target = if ($exists) { (New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).TargetPath } else { $null }
    if ($exists -and $target -ne (Join-Path $output "$scenario/audit-new.exe")) { throw "Wrong shortcut target: $scenario" }
    [pscustomobject]@{ Scenario = $scenario; Created = $exists; Target = $target; Passed = $true }
}
$results | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'results.json') -Encoding utf8NoBOM
$results | Format-Table -AutoSize
