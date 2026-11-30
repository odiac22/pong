#requires -Version 7.0
# shared-path-20261130: install the timestamp-faithful timeline into the live renderer, or roll it back.
#   deploy  : pwsh -File deploy.ps1
#   rollback: pwsh -File deploy.ps1 -Rollback
# Checkpoints settings/sessions/preset and the replaced source first, refuses to run with active
# sessions or if the live files are not the ones this change was built on, and restarts ONLY the
# ownership-verified renderers (8814 through helper 8787, 8792 uvicorn). Models are not warmed:
# the renderer is left exactly as idle as it was found.
param(
 [string]$Worktree='F:\CodexProjects\pong\.claude\worktrees\perf-audit-20261101',
 [string]$Root='F:\CodexProjects\pong',
 [string]$Version='30.42.1',
 [string]$PriorVersion='30.41.0',
 # Live files this change may replace: the 30.41.0 originals, or this change's own earlier install.
 [string[]]$EngineBaseSha=@('73e444a35977e7ee9313a99db675eda39f57de06940e935e9a8798e74c5466dd','76fe6e7df67377a6f57cfa17ef0d2b5448f354bd8fcbacf0e7fab7203cddb10d'),
 [string[]]$ServiceBaseSha=@('a774f2a08cf7bc483ef03584f9eb56789838da65941a08249acb1348a4e9e84d','b812550fc478e5ca318f9604b4c2ee98b307bfc90933064d18371f9a9a5a1d8b'),
 [switch]$Rollback
)
$ErrorActionPreference='Stop'
$swap=Join-Path $Root 'Pong Swap'
$out=Join-Path $Root 'artifacts\shared-path-20261130\deployment'
$stage=$Rollback ? 'rollback' : 'deploy'
$replace=@('pong_swap_engine.py','pong_swap_service.py')
$added=@('test_timeline_faithful.py','pong_public_snapshot.py','test_public_snapshot.py')
$sha={param($p)(Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLower()}
$null=New-Item -ItemType Directory -Path "$out\source-before" -Force
if($Rollback){
 foreach($f in $replace){ if(-not (Test-Path -LiteralPath "$out\source-before\$f")){throw "No saved copy of $f to roll back to"} }
 $target=$PriorVersion
}else{
 if(Test-Path -LiteralPath "$out\receipt-deploy.json"){throw 'Deployment already recorded'}
 if((& $sha "$swap\pong_swap_engine.py") -notin $EngineBaseSha){throw 'Live engine changed since this fix was built; rebase before deploying'}
 if((& $sha "$swap\pong_swap_service.py") -notin $ServiceBaseSha){throw 'Live service changed since this fix was built; rebase before deploying'}
 $target=$Version
}
$records=@()
foreach($port in @(8814,8792)){
 $base="http://127.0.0.1:$port"
 (Invoke-RestMethod "$base/settings" -NoProxy -TimeoutSec 10).config|ConvertTo-Json -Depth 90|Set-Content -LiteralPath "$out\settings-before-$stage-$port.json"
 Invoke-RestMethod "$base/sessions" -NoProxy -TimeoutSec 10|ConvertTo-Json -Depth 90|Set-Content -LiteralPath "$out\sessions-before-$stage-$port.json"
 $h=Invoke-RestMethod "$base/health" -NoProxy -TimeoutSec 10
 if([int]$h.activeSessions -gt 0){throw "Renderer $port has active sessions; not restarting"}
 $listener=Get-NetTCPConnection -LocalPort $port -State Listen|Select-Object -First 1
 $child=Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
 $parent=Get-CimInstance Win32_Process -Filter "ProcessId=$($child.ParentProcessId)"
 if($child.CommandLine -notmatch 'pong_swap_service'){throw "Renderer ownership mismatch:$port"}
 if($child.ExecutablePath -notlike '*\uv\python\cpython-3.12-windows-x86_64-none\python.exe'){throw "Unexpected renderer executable:$port"}
 $records+=@{port=$port;child=$child;parent=$parent;runtimeReady=[bool]$h.runtimeReady}
}
Copy-Item -LiteralPath "$swap\presets\current.json" -Destination "$out\preset-before-$stage.json"
$presetHash=& $sha "$swap\presets\current.json"
# Keep the FIRST saved copy (the 30.41.0 originals) so rollback always returns to them.
if(-not $Rollback){ foreach($f in $replace){ if(-not (Test-Path -LiteralPath "$out\source-before\$f")){ Copy-Item -LiteralPath "$swap\$f" -Destination "$out\source-before\$f" } } }
$helperAttempts=0
$failure=$null
try{
 foreach($r in $records){
  try{$null=Invoke-RestMethod "http://127.0.0.1:$($r.port)/sessions" -Method Delete -NoProxy -TimeoutSec 25}catch{}
  try{$null=Invoke-RestMethod "http://127.0.0.1:$($r.port)/unload" -Method Post -NoProxy -TimeoutSec 60}catch{}
 }
 if($Rollback){
  foreach($f in $replace){ Copy-Item -LiteralPath "$out\source-before\$f" -Destination "$swap\$f" -Force }
  foreach($f in $added){ Remove-Item -LiteralPath "$swap\$f" -Force -ErrorAction SilentlyContinue }
 }else{
  foreach($f in $replace+$added){ Copy-Item -LiteralPath "$Worktree\Pong Swap\$f" -Destination "$swap\$f" -Force }
 }
 foreach($r in $records){Stop-Process -Id $r.child.ProcessId -ErrorAction SilentlyContinue; if($r.parent.CommandLine -match 'pong_swap_service'){Stop-Process -Id $r.parent.ProcessId -ErrorAction SilentlyContinue}}
 Start-Sleep -Milliseconds 800
 # Main renderer: the helper respawns it on demand. The legacy renderer's own supervisor
 # (start-pong-swap.ps1) respawns it at the same moment, which is exactly the simultaneous
 # start that used to abort one of them; the attempts needed are recorded in the receipt.
 $started=$false
 for($helperAttempts=1;$helperAttempts -le 4 -and -not $started;$helperAttempts++){
  try{$null=Invoke-RestMethod 'http://127.0.0.1:8787/pong-swap/settings' -NoProxy -TimeoutSec 60;$started=$true}catch{Start-Sleep -Seconds 2}
 }
 $helperAttempts--
 if(-not $started){throw 'Helper could not start the main renderer'}
 # Legacy renderer: wait for its supervisor; start it directly only if none brings it back.
 $legacy=$false
 for($attempt=0;$attempt -lt 60 -and -not $legacy;$attempt++){ try{$null=Invoke-RestMethod 'http://127.0.0.1:8792/health' -NoProxy -TimeoutSec 2;$legacy=$true}catch{Start-Sleep -Milliseconds 500} }
 if(-not $legacy){
  $null=Start-Process -FilePath "$swap\runtime\venv\Scripts\python.exe" -ArgumentList @('-m','uvicorn','pong_swap_service:app','--host','127.0.0.1','--port','8792') -WorkingDirectory $swap -WindowStyle Hidden -PassThru -RedirectStandardOutput "$out\legacy-stdout-$stage.log" -RedirectStandardError "$out\legacy-stderr-$stage.log"
 }
 foreach($port in @(8814,8792)){
  $ready=$false
  for($attempt=0;$attempt -lt 120;$attempt++){
   try{$h=Invoke-RestMethod "http://127.0.0.1:$port/health" -NoProxy -TimeoutSec 2;if($h.serviceVersion -eq $target){$ready=$true;break}}catch{}
   Start-Sleep -Milliseconds 500
  }
  if(-not $ready){throw "Service $port did not report $target"}
  if(-not $h.realtimeAcceleration.enabled -or $h.realtimeAcceleration.error){throw "Acceleration not ready:$port"}
  (Invoke-RestMethod "http://127.0.0.1:$port/settings" -NoProxy -TimeoutSec 10).config|ConvertTo-Json -Depth 90|Set-Content -LiteralPath "$out\settings-after-$stage-$port.json"
 }
 if((& $sha "$swap\presets\current.json") -ne $presetHash){throw 'Saved preset changed during deployment'}
}catch{$failure=$_;$_.ToString()|Set-Content -LiteralPath "$out\$stage-error.txt"}
if($failure){throw $failure}
$receipt=foreach($port in @(8814,8792)){
 $h=Invoke-RestMethod "http://127.0.0.1:$port/health" -NoProxy -TimeoutSec 10
 $listener=Get-NetTCPConnection -LocalPort $port -State Listen|Select-Object -First 1
 $process=Get-Process -Id $listener.OwningProcess
 [pscustomobject]@{stage=$stage;port=$port;version=$h.serviceVersion;ok=$h.ok;lastError=$h.lastError;activeSessions=$h.activeSessions;helperAttempts=$helperAttempts;
  processStarted=$process.StartTime.ToString('o');engineSha=(& $sha "$swap\pong_swap_engine.py");engineWritten=(Get-Item -LiteralPath "$swap\pong_swap_engine.py").LastWriteTime.ToString('o')}
}
$receipt|ConvertTo-Json -Depth 10|Set-Content -LiteralPath "$out\receipt-$stage.json"
$receipt|ConvertTo-Json -Depth 10
