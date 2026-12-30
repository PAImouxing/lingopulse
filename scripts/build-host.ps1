$ErrorActionPreference = 'Stop'
$AppRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Src = Join-Path $AppRoot 'host\DragonLabHost.cs'
$Out = Join-Path $AppRoot 'host\DragonLabHost.exe'
$Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $Csc)) { throw "csc.exe not found at $Csc" }
& $Csc /nologo /target:exe /optimize+ /reference:System.Web.Extensions.dll "/out:$Out" "$Src"
if ($LASTEXITCODE -ne 0) { throw "DragonLabHost build failed ($LASTEXITCODE)" }
Write-Host "Built $Out"
