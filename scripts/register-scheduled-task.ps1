$ErrorActionPreference = "Stop"
$TaskName = "AutoApplyLinkedInDaily"
$ProjectDir = Split-Path -Parent $PSScriptRoot
$RunnerScript = Join-Path $PSScriptRoot "run-daily.ps1"

$Action = New-ScheduledTaskAction `
  -Execute "powershell.exe" `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File `"$RunnerScript`"" `
  -WorkingDirectory $ProjectDir

$Trigger = New-ScheduledTaskTrigger -Daily -At "09:00"

$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RunOnlyIfNetworkAvailable `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Executa diariamente o Auto Apply MVP (LinkedIn Easy Apply) as 09:00 (ou assim que o PC ligar apos as 09:00)." `
  -Force | Out-Null

Write-Output "Tarefa agendada '$TaskName' registrada com sucesso no Windows Task Scheduler (Diariamente as 09:00 com StartWhenAvailable)."
Get-ScheduledTask -TaskName $TaskName | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskName $TaskName | Select-Object NextRunTime, LastRunTime
