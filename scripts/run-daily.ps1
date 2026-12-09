$ErrorActionPreference = "Continue"
$ProjectDir = Split-Path -Parent $PSScriptRoot
Set-Location $ProjectDir

$LogDir = Join-Path $ProjectDir "logs"
if (-not (Test-Path $LogDir)) {
  New-Item -ItemType Directory -Path $LogDir | Out-Null
}

$Timestamp = Get-Date -Format "yyyy-MM-dd_HH-mm-ss"
$LogFile = Join-Path $LogDir "scheduled-run-$Timestamp.log"

Write-Output "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Iniciando Auto Apply diario em $ProjectDir..." | Tee-Object -FilePath $LogFile -Append
& npm run run:auto 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $LogFile -Append
$AutoExit = $LASTEXITCODE
Write-Output "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] LinkedIn Easy Apply finalizado (ExitCode: $AutoExit). Iniciando coleta multi-portal (npm run sources)..." | Tee-Object -FilePath $LogFile -Append
& npm run sources 2>&1 | ForEach-Object { "$_" } | Tee-Object -FilePath $LogFile -Append
$SourcesExit = $LASTEXITCODE
Write-Output "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Execucao diaria finalizada (EasyApply: $AutoExit | Sources: $SourcesExit)." | Tee-Object -FilePath $LogFile -Append
