# Schedule the RenderHaus off-site backup on this Windows computer (no administrator rights).
#   pwsh -File scripts/install-backup-pull.ps1 [-Destination <folder>] [-ServerHost renderhaus-host]
# Copies backup-pull.mjs next to the backups, so the schedule never depends on a checkout, and
# runs it every six hours from 02:45 local time while you are signed in. A run missed while the
# computer was off or asleep starts as soon as it is back. Needs Node.js and SSH access to the
# server (the same access `npm run deploy` uses).
param(
  [string]$Destination = (Join-Path $HOME "Backups\RenderHaus"),
  [string]$ServerHost = "renderhaus-host"
)
$ErrorActionPreference = "Stop"

$node = (Get-Command node -ErrorAction Stop).Source
$tool = Join-Path $Destination "tool"
New-Item -ItemType Directory -Force -Path $tool | Out-Null
$script = Join-Path $tool "backup-pull.mjs"
Copy-Item -Force (Join-Path $PSScriptRoot "backup-pull.mjs") $script

# conhost --headless gives node a console that is never shown, so no window opens or flashes.
$conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
$arguments = "--headless `"$node`" `"$script`" --host $ServerHost --dest `"$Destination`""
$action = New-ScheduledTaskAction -Execute $conhost -Argument $arguments -WorkingDirectory $tool
$trigger = New-ScheduledTaskTrigger -Daily -At "02:45"
$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At "02:45" -RepetitionInterval (New-TimeSpan -Hours 6) -RepetitionDuration (New-TimeSpan -Days 1)).Repetition
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RunOnlyIfNetworkAvailable -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskPath "\RenderHaus\" -TaskName "Off-site backup" -Action $action -Trigger $trigger `
  -Settings $settings -Principal $principal -Force `
  -Description "Pulls the newest RenderHaus backup from $ServerHost into $Destination and reports it to Studio health." | Out-Null

"Scheduled \RenderHaus\Off-site backup: every 6 hours from 02:45, into $Destination."
"Run it now with: Start-ScheduledTask -TaskPath '\RenderHaus\' -TaskName 'Off-site backup'"
