<#
  Devuelve a Planeado las OTs que el guardado del 2026-12-03 13:39:55 UTC quito (RULE-OT-058).

  POR QUE ESTE ENVOLTORIO Y NO SOLO EL COMANDO. El token personal de Supabase (`sbp_...`) tiene que
  llegarle al proceso de node sin quedar escrito en un archivo ni en el historial de PowerShell:
  psReadLine guarda historial de TODO lo que se teclea, y un `$env:SUPABASE_ACCESS_TOKEN = '...'`
  se queda ahi en texto plano. Mismo patron que scripts\aplicar-ddl-cierre.ps1.

  DE DONDE SACA EL TOKEN. Del PORTAPAPELES: se copia el token (Supabase -> Account -> Access
  Tokens -> Generate new token), se ejecuta el script y el script lo BORRA del portapapeles al
  terminar. Con -Teclado se pide en un prompt enmascarado, para cuando el portapapeles no sirve.

    Copia el token, y luego:
      powershell -NoProfile -File scripts\restaurar-cola-planeado.ps1            # solo mide
      powershell -NoProfile -File scripts\restaurar-cola-planeado.ps1 -Si        # aplica
      powershell -NoProfile -File scripts\restaurar-cola-planeado.ps1 -Si -Teclado

  QUE HACE. scripts\restaurar-cola-planeado.mjs: una transaccion que levanta `retirada_en` de las
  operaciones de las OTs que vuelven, reescribe `selected_ots` en el orden del borrador del 2-dic y
  sube `app_state.revision` para que una pagina abierta recargue. No toca `work_orders`,
  `materials`, `locked_ots`, `last_schedule` ni los snapshots.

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

$token = $null
if (-not $Teclado) {
  try { $token = Get-Clipboard -Raw -ErrorAction Stop } catch { $token = $null }
  if ($token) { $token = $token.Trim() }
  if ($token) { Write-Host '  Token tomado del portapapeles.' -ForegroundColor DarkGray }
}
if (-not $token) {
  $seguro = Read-Host -AsSecureString 'Token personal de Supabase (sbp_...)'
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($seguro)
  try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) | Out-Null }
  $token = "$token".Trim()
}
if (-not $token) { Write-Host 'Falta el token.' -ForegroundColor Red; exit 1 }
if (-not $token.StartsWith('sbp_')) {
  Write-Host 'Eso no parece un token personal: tiene que empezar con sbp_. La clave publicable no sirve.' -ForegroundColor Red
  exit 1
}

# Se borra del portapapeles ANTES de correr: si node falla, el secreto ya no queda ahi.
try { Set-Clipboard -Value ' ' -ErrorAction SilentlyContinue } catch { }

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
