$ErrorActionPreference = "Stop"
Set-Location "P:\Storage-Recovery\overdrive-horizon-source"

$Log = "dev-logs/HOURLY_LOG.md"
$Time = Get-Date -Format "yyyy-MM-dd HH:mm:ss zzz"

Add-Content $Log "- $Time"

git add -- $Log
git commit -m "chore: development timestamp $Time"
if ($LASTEXITCODE -ne 0) { exit 1 }

git push origin HEAD
if ($LASTEXITCODE -ne 0) { exit 1 }
