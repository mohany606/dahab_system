/** Read-only queue inventory; optional port metadata identifies aliases of one destination. */
export const DETECT_WINDOWS_PRINTERS_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  $ports = @{}
  try { Get-CimInstance -ClassName Win32_TCPIPPrinterPort -Property Name,HostAddress,PortNumber | ForEach-Object { $ports[$_.Name] = $_ } } catch { }
  Get-CimInstance -ClassName Win32_Printer -Property Name,Default,PrinterStatus,WorkOffline,DriverName,PortName |
    Select-Object Name,Default,PrinterStatus,WorkOffline,DriverName,PortName,
      @{Name='HostAddress';Expression={if ($_.PortName -and $ports.ContainsKey($_.PortName)) { $ports[$_.PortName].HostAddress }}},
      @{Name='PortNumber';Expression={if ($_.PortName -and $ports.ContainsKey($_.PortName)) { $ports[$_.PortName].PortNumber }}} |
    ConvertTo-Json -Compress
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  [Console]::Error.Flush()
  exit 1
}
`;
