# For source checkouts. Accepts --backend auto, cuda, rocm or cpu.
# The portable distribution has its own launcher.
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    throw 'Use this setup on Windows.'
}
& node.exe (Join-Path $PSScriptRoot '..\..\companion\windows\setup.mjs') @args
if ($LASTEXITCODE -ne 0) {
    throw 'Windows cloth setup failed. Review the errors above.'
}
