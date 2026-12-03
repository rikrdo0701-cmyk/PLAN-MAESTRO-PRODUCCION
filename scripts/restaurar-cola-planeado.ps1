<#
  Devuelve a Planeado las OTs que el guardado del 2026-12-03 13:39:55 UTC quito (RULE-OT-058).

  POR QUE ESTE ENVOLTORIO Y NO SOLO EL COMANDO. El token personal de Supabase (`sbp_...`) tiene que
  llegarle al proceso de node sin quedar escrito en un archivo ni en el historial de PowerShell:
  psReadLine guarda historial de TODO lo que se teclea, y un `$env:SUPABASE_ACCESS_TOKEN = '...'`
  se queda ahi en texto plano. Mismo patron que scripts\aplicar-ddl-cierre.ps1.

  DE DONDE SACA EL TOKEN, EN ESTE ORDEN:
    1. la variable SUPABASE_ACCESS_TOKEN, si ya esta puesta;
    2. el PORTAPAPELES (se copia el token y se ejecuta: no hay que teclear nada a ciegas);
    3. con -Teclado, un prompt enmascarado.
  Si no hay token ni en el entorno ni en el portapapeles, SALE AL INSTANTE diciendo que hay que
  copiarlo. No se queda esperando: un prompt invisible es lo que hacia parecer que el script se
  colgaba.

    Copia el token, y luego:
      powershell -NoProfile -File scripts\restaurar-cola-planeado.ps1            # solo mide
      powershell -NoProfile -File scripts\restaurar-cola-planeado.ps1 -Si        # aplica

  QUE HACE. scripts\restaurar-cola-planeado.mjs: una transaccion que levanta `retirada_en` de las
  operaciones de las OTs que vuelven, reescribe `selected_ots` en el orden del borrador del 2-dic y
  sube `app_state.revision` para que una pagina abierta recargue. No toca `work_orders`,
  `materials`, `locked_ots`, `last_schedule` ni los snapshots. Habla con la API en dos viajes y va
  diciendo que hace y cuanto tarda.

  QUE NO HACE. No imprime el token. No lo escribe en disco. No lo deja en el historial.
#>
[CmdletBinding()]
param(
  [switch]$Si,
  [switch]$Teclado
)

$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
$rutaJs = Join-Path $raiz 'scripts\restaurar-cola-planeado.mjs'
if (-not (Test-Path $rutaJs)) { Write-Host "No existe: $rutaJs" -ForegroundColor Red; exit 1 }

$token = $env:SUPABASE_ACCESS_TOKEN
$origen = 'la variable SUPABASE_ACCESS_TOKEN'
if (-not $token -and -not $Teclado) {
  try { $token = Get-Clipboard -Raw -ErrorAction Stop } catch { $token = $null }
  if ($token) { $token = $token.Trim() }
  if ($token) { $origen = 'el portapapeles' }
}
if (-not $token -and $Teclado) {
  $seguro = Read-Host -AsSecureString 'Token personal de Supabase (sbp_...)'
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguro)
  try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) | Out-Null }
  $token = "$token".Trim()
  if ($token) { $origen = 'el teclado' }
}
if (-not $token) {
  Write-Host 'No hay token: copia tu token personal (sbp_...) al portapapeles y vuelve a correrlo,' -ForegroundColor Red
  Write-Host 'o pasalo con -Teclado. La clave publicable de la pagina no sirve para este endpoint.' -ForegroundColor Red
  exit 1
}
if (-not $token.StartsWith('sbp_')) {
  Write-Host 'Eso no parece un token personal: tiene que empezar con sbp_. La clave publicable no sirve.' -ForegroundColor Red
  exit 1
}
Write-Host ("  Token tomado de " + $origen + ".") -ForegroundColor DarkGray
if ($origen -eq 'el portapapeles') {
  # Se limpia ANTES de correr: si node falla, el secreto ya no queda ahi.
  try { Set-Clipboard -Value ' ' -ErrorAction SilentlyContinue } catch { }
}

$argumentos = @($rutaJs)
if ($Si) { $argumentos += '--apply' }

$anterior = $env:SUPABASE_ACCESS_TOKEN
$env:SUPABASE_ACCESS_TOKEN = $token
$codigo = 1
try {
  & node @argumentos
  $codigo = $LASTEXITCODE
} finally {
  if ($null -eq $anterior) { Remove-Item Env:SUPABASE_ACCESS_TOKEN -ErrorAction SilentlyContinue }
  else { $env:SUPABASE_ACCESS_TOKEN = $anterior }
  $token = $null
}
if (-not $Si) {
  Write-Host ''
  Write-Host '  Fue un DRY RUN: no se escribio nada. Repite con -Si para aplicar.' -ForegroundColor Yellow
}
exit $codigo
