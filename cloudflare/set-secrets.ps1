# Gives the bot its private settings, read from ..\.env (nothing is shown on screen), then connects
# Telegram to the bot. Run once, from this folder:   powershell -ExecutionPolicy Bypass -File .\set-secrets.ps1
$ErrorActionPreference = 'Stop'
$envFile = Join-Path $PSScriptRoot '..\.env'
$vals = @{}
foreach ($line in Get-Content $envFile -Encoding UTF8) {
  if ($line -match '^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$') { $vals[$Matches[1]] = $Matches[2].Trim('"', "'") }
}
# API_KEY: lets GitHub read the list of approved members. Made once, kept in .env.
if (-not $vals['API_KEY']) {
  $vals['API_KEY'] = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 40 | ForEach-Object { [char]$_ })
  Add-Content $envFile "`n# Lets GitHub read the approved members from the bot (GitHub secret SUBSCRIBERS_KEY)`nAPI_KEY=$($vals['API_KEY'])" -Encoding UTF8
}
foreach ($name in 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'GITHUB_TOKEN', 'WEBHOOK_SECRET', 'API_KEY') {
  if (-not $vals[$name]) { throw "$name is missing in .env" }
  Write-Host "Saving $name ..."
  $vals[$name] | npx wrangler secret put $name | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "wrangler could not save $name" }
}
$base = 'https://bibliophile-bot.nout4sale.workers.dev'
Write-Host 'Connecting Telegram to the bot ...'
(Invoke-WebRequest -UseBasicParsing "$base/setup?key=$($vals['WEBHOOK_SECRET'])").Content
Set-Clipboard $vals['API_KEY']
Write-Host ''
Write-Host 'Last step, on GitHub (bibliophile_bot > Settings > Secrets and variables > Actions > New repository secret):'
Write-Host "  SUBSCRIBERS_URL = $base/subscribers"
Write-Host '  SUBSCRIBERS_KEY = (already copied: just paste with Ctrl+V)'
