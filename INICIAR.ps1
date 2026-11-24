param(
  [ValidateSet('fixture','db-preview','db')]
  [string]$Modo,
  [string]$Fixture
)

$argumentos = @('main.js')
if ($Modo) { $argumentos += @('--modo', $Modo) }
if ($Fixture) { $argumentos += @('--fixture', $Fixture) }
& node @argumentos
exit $LASTEXITCODE
