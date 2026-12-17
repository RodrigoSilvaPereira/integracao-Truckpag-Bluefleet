param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('Executar','Instalar','Status','Manutencao','Retomar','Remover')]
  [string]$Acao
)
$ErrorActionPreference = 'Stop'
$nome = 'Bluefleet-API-Local-Supervisor'
$diretorio = Join-Path $PSScriptRoot '.bluefleet-api-data'
$pausa = Join-Path $diretorio 'maintenance.flag'
$supervisor = Join-Path $PSScriptRoot 'supervisor.js'
$node = (Get-Command node.exe -CommandType Application).Source
$tarefa = Get-ScheduledTask -TaskName $nome -TaskPath '\' -ErrorAction SilentlyContinue
$argumentos = '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $PSCommandPath + '" -Acao Executar'
if ($tarefa -and ($tarefa.Actions.Count -ne 1 -or $tarefa.Actions[0].Arguments -ne $argumentos)) {
  throw 'Tarefa existente pertence a outra instalacao'
}
switch ($Acao) {
  'Executar' {
    Set-Location -LiteralPath $PSScriptRoot
    & $node $supervisor
    exit $LASTEXITCODE
  }
  'Instalar' {
    if ($tarefa) { throw 'Tarefa ja instalada' }
    $usuario = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $acaoNode = New-ScheduledTaskAction -Execute (Get-Command powershell.exe -CommandType Application).Source -Argument $argumentos -WorkingDirectory $PSScriptRoot
    $gatilho = New-ScheduledTaskTrigger -AtLogOn -User $usuario
    $principal = New-ScheduledTaskPrincipal -UserId $usuario -LogonType Interactive -RunLevel Limited
    $opcoes = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 2)
    Register-ScheduledTask -TaskName $nome -Action $acaoNode -Trigger $gatilho -Principal $principal -Settings $opcoes | Out-Null
  }
  'Status' {
    $config = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'config.local.json') | ConvertFrom-Json
    $porta = if ($config.api.porta) { [int]$config.api.porta } else { 8787 }
    [PSCustomObject]@{Instalada=($null -ne $tarefa); Estado=$tarefa.State; Manutencao=(Test-Path -LiteralPath $pausa)}
    try { Invoke-RestMethod -Uri "http://127.0.0.1:$porta/health" -TimeoutSec 5 -MaximumRedirection 0 | ConvertTo-Json -Depth 6 }
    catch { Write-Warning 'API indisponivel' }
  }
  'Manutencao' {
    [IO.Directory]::CreateDirectory($diretorio) | Out-Null
    [IO.File]::WriteAllText($pausa, 'maintenance')
    Write-Output 'Parada solicitada ao supervisor. Confirme o encerramento antes de trocar arquivos.'
  }
  'Retomar' {
    if (!$tarefa -or $tarefa.State -eq 'Running') { throw 'Exige tarefa instalada e parada' }
    if (Test-Path -LiteralPath $pausa) { Remove-Item -LiteralPath $pausa }
    Start-ScheduledTask -TaskName $nome -TaskPath '\'
  }
  'Remover' {
    if (!$tarefa -or $tarefa.State -eq 'Running' -or !(Test-Path -LiteralPath $pausa)) { throw 'Solicite manutencao e aguarde a parada' }
    Unregister-ScheduledTask -TaskName $nome -TaskPath '\' -Confirm:$false
  }
}
