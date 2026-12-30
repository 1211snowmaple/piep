# 単独サーバーの配布物を作り、空のフォルダーで動くことを確かめる。
#
# release.yml が使う。手元でも同じ確認ができる（要: Visual Studio の dumpbin）。
param(
    [Parameter(Mandatory)][string]$Version,
    [string]$Executable,
    [string]$OutputDir = 'target-server'
)
$ErrorActionPreference = 'Stop'
if (-not $Executable) {
    $manifest = Join-Path $PSScriptRoot '../src-tauri/Cargo.toml'
    $target = (cargo metadata --manifest-path $manifest --no-deps --format-version 1 | ConvertFrom-Json).target_directory
    $Executable = Join-Path $target 'release/examples/piep-server.exe'
}

# 読み込む DLL の一覧。Windows に含まれないものが増えていたら、ここで止める。
# VC++ ランタイムは同梱する。
$allowed = '^(advapi32|bcrypt|bcryptprimitives|combase|crypt32|d3d12|dbghelp|directml|dxgi|gdi32|iphlpapi|kernel32|msvcp140|msvcp140_1|ncrypt|ntdll|ole32|oleaut32|powrprof|psapi|rpcrt4|secur32|setupapi|shell32|shlwapi|user32|userenv|vcruntime140|vcruntime140_1|version|winhttp|ws2_32|api-ms-win-.*)\.dll$'
$companions = 'msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
$dumpbin = & $vswhere -latest -products * -find '**/Hostx64/x64/dumpbin.exe' | Select-Object -First 1
if (-not $dumpbin) { throw 'dumpbin が見つかりません' }
$imports = & $dumpbin /nologo /dependents $Executable |
    ForEach-Object { $_.Trim() } |
    Where-Object { $_ -match '\.dll$' }
if (-not $imports) { throw '読み込む DLL を読み取れません' }
$unknown = $imports | Where-Object { $_ -notmatch $allowed }
if ($unknown) { throw "同梱していない DLL を読み込みます: $($unknown -join ', ')" }

New-Item -ItemType Directory -Force $OutputDir | Out-Null
$stage = Join-Path $OutputDir 'stage'
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
New-Item -ItemType Directory $stage | Out-Null
Copy-Item $Executable (Join-Path $stage 'piep-server.exe')
foreach ($name in $companions) {
    Copy-Item (Join-Path $env:SystemRoot "System32/$name") (Join-Path $stage $name)
}
# 添付 PDF の本文を読むのに要る。読み込みは実行時なので、上の DLL の検査では気づけない。
$pdfium = 'src-tauri/vendor/pdfium'
Copy-Item (Join-Path $pdfium 'pdfium.dll') (Join-Path $stage 'pdfium.dll')
# 更新は平らな決まった名前しか受け取らないので、許諾の文は一つのファイルにまとめる。
$licenses = @(Get-Item (Join-Path $pdfium 'LICENSE')) +
    @(Get-ChildItem -File (Join-Path $pdfium 'BUILD_LICENSES') | Sort-Object Name)
if ($licenses.Count -lt 2) { throw 'pdfium の許諾の文が見つかりません' }
$sections = foreach ($license in $licenses) {
    "==== $($license.Name) ====`n`n" + (Get-Content -LiteralPath $license.FullName -Raw).Trim() + "`n"
}
Set-Content -LiteralPath (Join-Path $stage 'pdfium-licenses.txt') -Value ($sections -join "`n") -Encoding utf8NoBOM
$zip = Join-Path $OutputDir "piep-server-$Version-windows-x64.zip"
Remove-Item -Force $zip -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip

# 空のフォルダーへ展開して、版と起動を確かめる。
$trial = Join-Path ([System.IO.Path]::GetTempPath()) ("piep-server-trial-" + [guid]::NewGuid())
Expand-Archive -Path $zip -DestinationPath $trial
$program = Join-Path $trial 'piep-server.exe'
$data = Join-Path $trial 'data'
$expected = @('piep-server.exe', 'pdfium.dll', 'pdfium-licenses.txt') + $companions | Sort-Object
try {
    # 知らない名前が一つでもあると、動いているサーバーの更新が zip を丸ごと断る。
    $packed = Get-ChildItem -LiteralPath $trial -Name | Sort-Object
    if (Compare-Object $expected $packed) { throw "配布物の中身が違います: $($packed -join ', ')" }
    $reported = (& $program --version).Trim()
    if ($reported -ne $Version) { throw "版が違います: $reported（期待は $Version）" }
    # 登録文字列を画面に出さない。
    & $program init --data $data | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'init に失敗しました' }
    # 並行した組み立てが同じ口を使わないよう、試運転の設定だけに空いたポートを割り当てる。
    $reservation = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $reservation.Start()
    try {
        $port = $reservation.LocalEndpoint.Port
        $config = Join-Path $data 'server.toml'
        $text = Get-Content -LiteralPath $config -Raw
        $listen = '(?m)^listen\s*=\s*"127\.0\.0\.1:[0-9]+"'
        if ($text -notmatch $listen) { throw '試運転用の待ち受け設定が見つかりません' }
        $text -replace $listen, ('listen = "127.0.0.1:{0}"' -f $port) | Set-Content -LiteralPath $config -NoNewline
    } finally {
        $reservation.Stop()
    }
    $server = Start-Process -FilePath $program -ArgumentList 'serve', '--data', "`"$data`"" -PassThru -WindowStyle Hidden
    try {
        $hello = $null
        for ($attempt = 0; $attempt -lt 60 -and -not $hello; $attempt++) {
            Start-Sleep -Milliseconds 500
            if ($server.HasExited) { throw "試運転用のサーバーが終了しました（終了コード $($server.ExitCode)）" }
            # 予約を手放してから立ち上がるまでに、別の処理がポートを使ったら応答を採用しない。
            if (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort $port -State Listen -OwningProcess $server.Id -ErrorAction SilentlyContinue) {
                try { $hello = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/hello" -NoProxy -TimeoutSec 2 } catch { }
            }
        }
        if ($server.HasExited -or -not $hello -or -not $hello.apiVersion) { throw '試運転用のサーバーが hello に答えません' }
    } finally {
        Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
        $server.WaitForExit()
    }
} finally {
    Remove-Item -Recurse -Force $trial -ErrorAction SilentlyContinue
}
Remove-Item -Recurse -Force $stage
Write-Output $zip
