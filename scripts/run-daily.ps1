$ErrorActionPreference = "Stop"
$ProjectDir = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectDir

$LogDir = Join-Path $ProjectDir "logs"
if (-not (Test-Path $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir | Out-Null
}

$Timestamp = Get-Date -Format "yyyy-MM-dd_HH-mm-ss"
$LogFile = Join-Path $LogDir "scheduled-run-$Timestamp.log"

Write-Output "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Iniciando Auto Apply diario em $ProjectDir..." | Tee-Object -FilePath $LogFile -Append
npm run run:auto 2>&1 | Tee-Object -FilePath $LogFile -Append
Write-Output "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Execucao finalizada (ExitCode: $LASTEXITCODE)." | Tee-Object -FilePath $LogFile -Append
