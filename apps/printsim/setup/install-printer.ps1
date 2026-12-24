# PrintSim: создаёт принтер Windows «PrintSim Virtual Printer»
# Драйвер — встроенный в Windows (Microsoft Print To PDF, PS Class, XPS v4 или Generic / Text Only),
# порт — стандартный TCP/IP RAW 127.0.0.1:<Port>. Запуск: от имени администратора.
param([int]$Port = 9200, [string]$ResultFile = '')
$ErrorActionPreference = 'Stop'
$Name = 'PrintSim Virtual Printer'
$PortName = "PrintSim_127.0.0.1_$Port"
function Done([int]$code, [string]$text) {
  if ($ResultFile) { Set-Content -Path $ResultFile -Value $text -Encoding UTF8 }
  Write-Output $text
  exit $code
}
try {
  $spooler = Get-Service Spooler
  if ($spooler.Status -ne 'Running') { Start-Service Spooler; Start-Sleep 2 }

  $drivers = 'Microsoft Print To PDF', 'Microsoft PS Class Driver', 'Microsoft XPS Document Writer v4', 'Generic / Text Only'
  $driver = $null
  foreach ($d in $drivers) {
    if (Get-PrinterDriver -Name $d -ErrorAction SilentlyContinue) { $driver = $d; break }
    try { Add-PrinterDriver -Name $d -ErrorAction Stop; $driver = $d; break } catch {}
  }
  if (-not $driver) { Done 2 'Не найден ни один встроенный драйвер Microsoft (Print To PDF, PS Class, XPS, Generic / Text Only)' }

  if (-not (Get-PrinterPort -Name $PortName -ErrorAction SilentlyContinue)) {
    Add-PrinterPort -Name $PortName -PrinterHostAddress '127.0.0.1' -PortNumber $Port
  }
  $p = Get-Printer -Name $Name -ErrorAction SilentlyContinue
  if ($p) {
    $old = $p.PortName
    Set-Printer -Name $Name -PortName $PortName
    if ($p.DriverName -ne $driver -and -not (Get-PrinterDriver -Name $p.DriverName -ErrorAction SilentlyContinue)) { Set-Printer -Name $Name -DriverName $driver }
    if ($old -ne $PortName -and $old -like 'PrintSim_*') {
      if (-not (Get-Printer | Where-Object PortName -eq $old)) { Remove-PrinterPort -Name $old -ErrorAction SilentlyContinue }
    }
  } else {
    Add-Printer -Name $Name -DriverName $driver -PortName $PortName -Comment 'Эмулятор принтера PrintSim' -Location 'Этот компьютер'
  }
  Done 0 "Принтер «$Name» готов: драйвер «$driver», порт 127.0.0.1:$Port"
} catch {
  Done 1 ("Не удалось установить принтер: " + $_.Exception.Message)
}
