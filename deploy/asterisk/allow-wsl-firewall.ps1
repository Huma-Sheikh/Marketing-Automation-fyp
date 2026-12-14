# Lets phones / GSM gateways on your Wi-Fi reach Asterisk running in WSL
# (mirrored networking). WSL's Hyper-V firewall blocks all inbound traffic by
# default, so SIP registration and call audio never arrive without this.
#
# Run ONCE in an Administrator PowerShell:
#   powershell -ExecutionPolicy Bypass -File deploy\asterisk\allow-wsl-firewall.ps1
#
# Only devices on your local network (LocalSubnet) are allowed in — not the internet.

$ErrorActionPreference = 'Stop'
$wsl = '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}'   # WSL's Hyper-V VM creator id

$rules = @(
  @{ Name = 'Asterisk-SIP';  Display = 'Asterisk SIP (WSL)';          Ports = '5060' },
  @{ Name = 'Asterisk-RTP';  Display = 'Asterisk call audio RTP (WSL)'; Ports = '10000-10100' }
)

foreach ($r in $rules) {
  if (Get-NetFirewallHyperVRule -Name $r.Name -ErrorAction SilentlyContinue) {
    Remove-NetFirewallHyperVRule -Name $r.Name
  }
  New-NetFirewallHyperVRule -Name $r.Name -DisplayName $r.Display -Direction Inbound -VMCreatorId $wsl `
    -Protocol UDP -LocalPorts $r.Ports -RemoteAddresses LocalSubnet -Action Allow | Out-Null
  Write-Host "Allowed UDP $($r.Ports) from the local network -> WSL"
}
Write-Host 'Done. Phones on your Wi-Fi can now register to Asterisk.'
