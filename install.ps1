& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $cpu = $env:PROCESSOR_ARCHITEW6432
    if (!$cpu) { $cpu = $env:PROCESSOR_ARCHITECTURE }
    if ($cpu -ne 'AMD64') { throw 'DoroBot for Windows requires x64.' }

    $base = 'https://github.com/IwannaYuJie/dorobot/releases/download/v1.0.5'
    $file = 'dorobot-windows-x64.zip'
    $dest = $env:DOROBOT_INSTALL_DIR
    if (!$dest) { $dest = Join-Path $env:LOCALAPPDATA 'DoroBot' }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
    $zip = Join-Path $tmp $file
    $sums = Join-Path $tmp 'SHA256SUMS.txt'
    [IO.Directory]::CreateDirectory($tmp) | Out-Null
    try {
        Write-Host "Downloading DoroBot 1.0.5 - $file"
        Invoke-WebRequest -UseBasicParsing "$base/SHA256SUMS.txt" -OutFile $sums
        Invoke-WebRequest -UseBasicParsing "$base/$file" -OutFile $zip
        $line = Get-Content -LiteralPath $sums | Where-Object { ($_ -split '\s+')[1] -eq $file }
        $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
        if (!$line -or $hash -ne ($line -split '\s+')[0]) {
            throw "SHA-256 mismatch for $file. Installation stopped."
        }
        Write-Host 'SHA-256 OK'
        Expand-Archive -LiteralPath $zip -DestinationPath $tmp
        $dest = [IO.Directory]::CreateDirectory($dest).FullName
        Get-ChildItem -LiteralPath (Join-Path $tmp 'DoroBot') -Force |
            Copy-Item -Destination $dest -Recurse -Force
        Write-Host ('Start DoroBot with & "' + (Join-Path $dest 'DoroBot.cmd') + '"')
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force
    }
}
