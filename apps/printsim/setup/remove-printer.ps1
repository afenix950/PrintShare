# PrintSim: удаляет принтер «PrintSim Virtual Printer» и его порты. Запуск: от имени администратора.
param([string]$ResultFile = '')
$ErrorActionPreference = 'Stop'
$Name = 'PrintSim Virtual Printer'
function Done([int]$code, [string]$text) {
  if ($ResultFile) { Set-Content -Path $ResultFile -Value $text -Encoding UTF8 }
  Write-Output $text
  exit $code
}
try {
  if (Get-Printer -Name $Name -ErrorAction SilentlyContinue) {
    Get-PrintJob -PrinterName $Name -ErrorAction SilentlyContinue | Remove-PrintJob -ErrorAction SilentlyContinue
    Remove-Printer -Name $Name
    Start-Sleep 1
  }
  Get-PrinterPort | Where-Object Name -like 'PrintSim_*' | ForEach-Object {
    $n = $_.Name
    if (-not (Get-Printer | Where-Object PortName -eq $n)) { Remove-PrinterPort -Name $n -ErrorAction SilentlyContinue }
  }
  Done 0 "Принтер «$Name» удалён"
} catch {
  Done 1 ("Не удалось удалить принтер: " + $_.Exception.Message)
}
