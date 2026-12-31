$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$abc = Split-Path -Parent $here
$pcb = Join-Path $abc 'server-B'
$pcc = Join-Path $abc 'server-C'
$files = @('FileBridge-Server.pyw', 'ws_tunnel.py', 'cproxy.py', 'transfer.py')

foreach ($name in $files) {
    $src = Join-Path $pcb $name
    $dst = Join-Path $pcc $name
    if (-not (Test-Path $src)) { throw "missing: $src" }
    Copy-Item $src $dst -Force
}

Write-Host 'server-C code synced. Hashes:'
$ok = $true
foreach ($name in $files) {
    $a = (Get-FileHash (Join-Path $pcb $name) -Algorithm SHA256).Hash
    $b = (Get-FileHash (Join-Path $pcc $name) -Algorithm SHA256).Hash
    $same = ($a -eq $b)
    if (-not $same) { $ok = $false }
    Write-Host ("  {0,-26} {1}" -f $name, $(if ($same) { 'OK' } else { 'MISMATCH' }))
}
if (-not $ok) { exit 1 }
