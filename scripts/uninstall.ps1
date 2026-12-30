param(
    [switch]$KeepModels,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$AppRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$HostJson = Join-Path $AppRoot 'host\host.lab.json'
$RegKey = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\local.dragon.lab'

function Remove-IfExists([string]$Path, [string]$Label) {
    if (-not (Test-Path $Path)) { return }
    if ($DryRun) {
        Write-Host "[DRY-RUN] Would remove $Label`: $Path"
    } else {
        Remove-Item -Path $Path -Recurse -Force
        Write-Host "[REMOVED] $Label`: $Path"
    }
}

Write-Host "Uninstalling LingoPulse runtime from $AppRoot"

# Stop only processes executing from inside THIS installation directory
$rootNorm = $AppRoot.TrimEnd('\').ToLower() + '\'
$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($rootNorm)) -or
    ($_.CommandLine -and $_.CommandLine.ToLower().Contains($rootNorm))
}
foreach ($p in $procs) {
    if ($p.ProcessId -eq $PID) { continue }
    if ($DryRun) {
        Write-Host "[DRY-RUN] Would stop PID $($p.ProcessId) ($($p.Name))"
    } else {
        try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; Write-Host "[STOPPED] PID $($p.ProcessId)" } catch { }
    }
}

# Remove registry entry ONLY if it points to this installation
if (Test-Path $RegKey) {
    $cur = (Get-ItemProperty -Path $RegKey -ErrorAction SilentlyContinue).'(default)'
    if ($cur -and ([System.IO.Path]::GetFullPath($cur).ToLower() -eq [System.IO.Path]::GetFullPath($HostJson).ToLower())) {
        if ($DryRun) {
            Write-Host "[DRY-RUN] Would remove registry key $RegKey"
        } else {
            Remove-Item -Path $RegKey -Force
            Write-Host "[REMOVED] Registry key $RegKey"
        }
    } else {
        Write-Host "[KEEP] Registry key points elsewhere: $cur"
    }
}

Remove-IfExists (Join-Path $AppRoot '.venv') 'Python environment'
Remove-IfExists (Join-Path $AppRoot 'bin') 'Inference engine'
Remove-IfExists (Join-Path $AppRoot 'tmp') 'Temporary files'
Remove-IfExists (Join-Path $AppRoot 'logs') 'Log directory'
Remove-IfExists (Join-Path $AppRoot 'host\config.defaults.json') 'Generated config'
Remove-IfExists (Join-Path $AppRoot 'host\host.lab.json') 'Generated host manifest'
Remove-IfExists (Join-Path $AppRoot 'install-state.json') 'Install state'
if (-not $KeepModels) {
    Remove-IfExists (Join-Path $AppRoot 'models') 'Models'
} else {
    Write-Host '[KEEP] Models directory preserved (-KeepModels)'
}

Write-Host "`nDone. Remove the unpacked extension in chrome://extensions/ if you no longer need it."
