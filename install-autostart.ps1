# Adds two shortcuts to the Windows Startup folder:
#   1) llama-server (start-llama-hidden.vbs)
#   2) WhatsApp bot (start-bot-hidden.vbs)
# Run from the project folder: powershell -ExecutionPolicy Bypass -File install-autostart.ps1
$startup = [Environment]::GetFolderPath('Startup')
$ws = New-Object -ComObject WScript.Shell
$targets = @(
  @{ Name = 'AI WA - LLM.lnk'; Script = (Join-Path $PSScriptRoot 'start-llama-hidden.vbs') },
  @{ Name = 'AI WA - Bot.lnk'; Script = (Join-Path $PSScriptRoot 'start-bot-hidden.vbs') }
)
foreach ($t in $targets) {
  $lnk = $ws.CreateShortcut((Join-Path $startup $t.Name))
  $lnk.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
  $lnk.Arguments = '"' + $t.Script + '"'
  $lnk.WorkingDirectory = $PSScriptRoot
  $lnk.WindowStyle = 7
  $lnk.Description = 'AI WhatsApp assistant'
  $lnk.Save()
}
Write-Output "Installed to: $startup"
Get-ChildItem $startup | Select-Object -ExpandProperty Name
