param(
    [switch]$Lite,
    [switch]$Mirror,
    [ValidateSet('Auto', 'CUDA', 'Vulkan', 'CPU')]
    [string]$Backend = 'Auto',
    [switch]$Repair,
    [switch]$DryRun,
    [switch]$NoRegister,
    [string]$LocalAssetsDir = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$AppRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$AssetsPath = Join-Path $PSScriptRoot 'assets.json'
if (-not (Test-Path $AssetsPath)) { throw "Missing asset manifest: $AssetsPath" }
$Assets = Get-Content $AssetsPath -Raw -Encoding UTF8 | ConvertFrom-Json

$ModelsDir = Join-Path $AppRoot 'models'
$BinLlamaDir = Join-Path $AppRoot 'bin\llama'
$TmpDir = Join-Path $AppRoot 'tmp'
$LogsDir = Join-Path $AppRoot 'logs'
$VenvDir = Join-Path $AppRoot '.venv'
$HostDir = Join-Path $AppRoot 'host'
$StateFile = Join-Path $AppRoot 'install-state.json'
$RegKey = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\local.dragon.lab'

function Write-Step([string]$Msg) { Write-Host "`n==> $Msg" -ForegroundColor Cyan }
function Ensure-Dir([string]$Dir) { if (-not (Test-Path $Dir)) { New-Item -ItemType Directory -Path $Dir -Force | Out-Null } }

function Assert-Sha256([string]$FilePath, [string]$ExpectedHash, [string]$Label) {
    if ([string]::IsNullOrWhiteSpace($ExpectedHash) -or $ExpectedHash -notmatch '^[0-9a-fA-F]{64}$') {
        throw "Refusing to proceed: missing or invalid pinned SHA-256 for $Label"
    }
    if (-not (Test-Path $FilePath)) {
        throw "Missing file for SHA-256 verification: $FilePath"
    }
    $actual = (Get-FileHash -Path $FilePath -Algorithm SHA256).Hash.ToLower()
    if ($actual -ne $ExpectedHash.ToLower()) {
        throw "SHA-256 mismatch for $Label`n  expected: $($ExpectedHash.ToLower())`n  actual:   $actual"
    }
}

function Fetch-Asset([string]$Url, [string]$AssetName, [string]$ExpectedHash, [string]$DestPath) {
    if ((Test-Path $DestPath)) {
        try {
            Assert-Sha256 $DestPath $ExpectedHash $AssetName
            Write-Host "  [REUSE] $AssetName verified" -ForegroundColor Green
            return
        } catch {
            Remove-Item $DestPath -Force -ErrorAction SilentlyContinue
        }
    }
    if ($LocalAssetsDir) {
        $localSrc = Join-Path $LocalAssetsDir $AssetName
        if (Test-Path $localSrc) {
            Assert-Sha256 $localSrc $ExpectedHash $AssetName
            Copy-Item $localSrc $DestPath -Force
            Write-Host "  [LOCAL] $AssetName verified" -ForegroundColor Green
            return
        }
    }
    $part = "$DestPath.part"
    if (Test-Path $part) { Remove-Item $part -Force -ErrorAction SilentlyContinue }
    Write-Host "  [DOWN]  $AssetName"
    Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing
    Assert-Sha256 $part $ExpectedHash $AssetName
    Move-Item -Path $part -Destination $DestPath -Force
}

function Detect-Hardware {
    $hasNvidia = $false
    $cudaMajor = 0
    $nvidiaSmi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
    if ($nvidiaSmi) {
        try {
            $smiOut = (& $nvidiaSmi.Source 2>&1 | Out-String)
            if ($LASTEXITCODE -eq 0) {
                $hasNvidia = $true
                if ($smiOut -match 'CUDA Version:\s*(\d+)') { $cudaMajor = [int]$Matches[1] }
            }
        } catch { }
    }
    $hasVulkanGpu = $false
    try {
        $gpus = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue
        foreach ($g in $gpus) {
            if ($g.Name -match 'AMD|Radeon|Intel|Arc|Iris') { $hasVulkanGpu = $true }
        }
    } catch { }
    return @{ HasNvidia = $hasNvidia; CudaMajor = $cudaMajor; HasVulkanGpu = $hasVulkanGpu }
}

function Resolve-Backend([hashtable]$Hw) {
    if ($Backend -ne 'Auto') {
        if ($Backend -eq 'CUDA') {
            if ($Hw.CudaMajor -ge 13) { return @{ Kind = 'cuda13'; Device = 'CUDA0'; AsrDevice = 'cuda'; AsrCompute = 'int8_float32' } }
            return @{ Kind = 'cuda12'; Device = 'CUDA0'; AsrDevice = 'cuda'; AsrCompute = 'int8_float32' }
        }
        if ($Backend -eq 'Vulkan') { return @{ Kind = 'vulkan'; Device = 'Vulkan0'; AsrDevice = 'cpu'; AsrCompute = 'int8' } }
        return @{ Kind = 'cpu'; Device = 'CPU'; AsrDevice = 'cpu'; AsrCompute = 'int8' }
    }
    if ($Hw.HasNvidia) {
        if ($Hw.CudaMajor -ge 13) { return @{ Kind = 'cuda13'; Device = 'CUDA0'; AsrDevice = 'cuda'; AsrCompute = 'int8_float32' } }
        return @{ Kind = 'cuda12'; Device = 'CUDA0'; AsrDevice = 'cuda'; AsrCompute = 'int8_float32' }
    }
    if ($Hw.HasVulkanGpu) { return @{ Kind = 'vulkan'; Device = 'Vulkan0'; AsrDevice = 'cpu'; AsrCompute = 'int8' } }
    return @{ Kind = 'cpu'; Device = 'CPU'; AsrDevice = 'cpu'; AsrCompute = 'int8' }
}

function Find-Python {
    $candidates = @()
    $pyLauncher = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        foreach ($ver in @('-3.12', '-3.11', '-3.13', '-3.10')) {
            try {
                $p = (& $pyLauncher.Source $ver -c 'import sys; print(sys.executable)' 2>$null | Select-Object -First 1)
                if ($p -and (Test-Path $p.Trim())) { $candidates += $p.Trim() }
            } catch { }
        }
    }
    $pyCmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($pyCmd -and $pyCmd.Source -notmatch 'WindowsApps') { $candidates += $pyCmd.Source }
    foreach ($cand in $candidates | Select-Object -Unique) {
        try {
            $ok = (& $cand -c 'import sys; print(1 if (3,10) <= sys.version_info[:2] <= (3,13) else 0)' 2>$null | Select-Object -First 1)
            if ($ok -and $ok.Trim() -eq '1') { return $cand }
        } catch { }
    }
    return $null
}

function Expand-PackageVerified([string]$ZipPath, [string]$DestDir, [string[]]$RequiredRelPaths) {
    $stageDir = Join-Path $TmpDir ("extract_" + [guid]::NewGuid().ToString('N').Substring(0, 8))
    Ensure-Dir $stageDir
    Ensure-Dir $DestDir
    try {
        Expand-Archive -Path $ZipPath -DestinationPath $stageDir -Force
        Copy-Item -Path (Join-Path $stageDir '*') -Destination $DestDir -Recurse -Force
    } finally {
        Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    foreach ($rel in $RequiredRelPaths) {
        $full = Join-Path $AppRoot $rel
        if (-not (Test-Path $full)) { throw "Missing expected file after extraction: $rel" }
    }
}

$Profile = if ($Lite) { 'lite' } else { 'full' }
$Hw = Detect-Hardware
$Sel = Resolve-Backend $Hw

Write-Step "LingoPulse Windows installer"
Write-Host "  Root:     $AppRoot"
Write-Host "  Profile:  $Profile"
Write-Host "  Backend:  $($Sel.Kind) (translation=$($Sel.Device), whisper=$($Sel.AsrDevice)/$($Sel.AsrCompute))"
Write-Host "  Mirror:   $Mirror | Repair: $Repair | DryRun: $DryRun | NoRegister: $NoRegister"

if ($DryRun) {
    Write-Host "`n[DRY-RUN] Installation plan:"
    Write-Host ("  1. Python .venv + host/requirements/base.txt" + $(if (-not $Lite) { " + host/requirements/voice.txt" } else { " (skip voice deps)" }))
    if (-not $Lite -and $Sel.AsrDevice -eq 'cuda') { Write-Host "     + onnxruntime-gpu + CUDA wheels" }
    Write-Host "  2. llama.cpp $($Assets.llama.tag) ($($Sel.Kind)) -> bin\llama"
    foreach ($k in @('translation', 'phrases', 'ocrDefault', 'ocrKorean')) {
        $pkg = $Assets.packages.$k
        Write-Host "  3. $($pkg.asset) -> $($pkg.target) (sha256=$($pkg.sha256.Substring(0,12))...)"
    }
    if (-not $Lite) {
        $sv = $Assets.packages.sensevoice
        Write-Host "  4. $($sv.asset) -> $($sv.target) (sha256=$($sv.sha256.Substring(0,12))...)"
        Write-Host "  5. Whisper Turbo CT2 ($($Assets.whisper.repo) @ $($Assets.whisper.revision.Substring(0,10))) -> $($Assets.whisper.target)"
    } else {
        Write-Host "  4. Skip speech models (-Lite)"
    }
    Write-Host ("  6. Generate host\config.defaults.json + host\host.lab.json" + $(if ($NoRegister) { " (skip registry)" } else { " + register HKCU local.dragon.lab" }))
    Write-Host "  7. Run scripts\doctor.py"
    exit 0
}

Ensure-Dir $ModelsDir
Ensure-Dir $BinLlamaDir
Ensure-Dir $TmpDir
Ensure-Dir $LogsDir

# 0. Check host binary
$HostExe = Join-Path $HostDir 'DragonLabHost.exe'
if (-not (Test-Path $HostExe)) {
    Write-Step 'Building native messaging host'
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'build-host.ps1')
    if ($LASTEXITCODE -ne 0) { throw 'Failed to build DragonLabHost.exe' }
}

# 1. Python environment
Write-Step '1/6 Setting up Python virtual environment'
$VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
if (-not (Test-Path $VenvPy)) {
    $SysPy = Find-Python
    if (-not $SysPy) {
        throw 'Python 3.10-3.13 x64 is required. Install Python 3.12 from https://www.python.org/downloads/windows/ and re-run.'
    }
    Write-Host "  Using Python: $SysPy"
    & $SysPy -m venv $VenvDir
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create .venv' }
}
$PipIdx = if ($Mirror) { @('-i', 'https://pypi.tuna.tsinghua.edu.cn/simple') } else { @() }
& $VenvPy -m pip install --upgrade pip @PipIdx
if ($LASTEXITCODE -ne 0) { throw 'pip upgrade failed' }
& $VenvPy -m pip install -r (Join-Path $HostDir 'requirements\base.txt') @PipIdx
if ($LASTEXITCODE -ne 0) { throw 'Failed to install base requirements' }
if (-not $Lite) {
    & $VenvPy -m pip install -r (Join-Path $HostDir 'requirements\voice.txt') @PipIdx
    if ($LASTEXITCODE -ne 0) { throw 'Failed to install voice requirements' }
    if ($Sel.AsrDevice -eq 'cuda') {
        Write-Host '  Installing NVIDIA GPU runtime for ONNX / Whisper...'
        & $VenvPy -m pip uninstall -y onnxruntime | Out-Null
        & $VenvPy -m pip install 'onnxruntime-gpu==1.32.0' 'nvidia-cublas-cu12==12.9.2.10' 'nvidia-cudnn-cu12==9.29.0.40' 'nvidia-cuda-nvrtc-cu12==12.9.86' @PipIdx
        if ($LASTEXITCODE -ne 0) { throw 'Failed to install CUDA Python runtime packages' }
    }
}

# 2. llama.cpp pinned engine
Write-Step "2/6 Installing llama.cpp $($Assets.llama.tag) ($($Sel.Kind))"
$LlamaExe = Join-Path $BinLlamaDir 'llama-server.exe'
if (-not (Test-Path $LlamaExe) -or $Repair) {
    $specList = $Assets.llama.backends.($Sel.Kind)
    foreach ($spec in $specList) {
        $zOut = Join-Path $TmpDir $spec.name
        $u = "$($Assets.llama.baseUrl)/$($spec.name)"
        Fetch-Asset $u $spec.name $spec.sha256 $zOut
        $stageDir = Join-Path $TmpDir ("llama_" + [guid]::NewGuid().ToString('N').Substring(0, 8))
        Ensure-Dir $stageDir
        try {
            Expand-Archive -Path $zOut -DestinationPath $stageDir -Force
            $srv = Get-ChildItem $stageDir -Recurse -Filter 'llama-server.exe' | Select-Object -First 1
            $copyFrom = if ($srv) { $srv.DirectoryName } else { $stageDir }
            Copy-Item -Path (Join-Path $copyFrom '*') -Destination $BinLlamaDir -Recurse -Force
        } finally {
            Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    if (-not (Test-Path $LlamaExe)) { throw 'llama-server.exe missing after extraction' }
} else {
    Write-Host "  [REUSE] $LlamaExe" -ForegroundColor Green
}

# 3. Core model packages
Write-Step '3/6 Installing translation model, phrase dictionary, and OCR models'
foreach ($k in @('translation', 'phrases', 'ocrDefault', 'ocrKorean')) {
    $pkg = $Assets.packages.$k
    $allPresent = $true
    foreach ($rel in $pkg.requiredFiles) {
        if (-not (Test-Path (Join-Path $AppRoot $rel))) { $allPresent = $false }
    }
    if ($allPresent -and -not $Repair) {
        Write-Host "  [REUSE] $($pkg.asset)" -ForegroundColor Green
        continue
    }
    $zOut = Join-Path $TmpDir $pkg.asset
    $u = "$($Assets.releaseBase)/$($pkg.asset)"
    Fetch-Asset $u $pkg.asset $pkg.sha256 $zOut
    Expand-PackageVerified $zOut (Join-Path $AppRoot $pkg.target) $pkg.requiredFiles
}
Assert-Sha256 (Join-Path $ModelsDir 'translation-q4_k_m.gguf') $Assets.packages.translation.modelSha256 'translation-q4_k_m.gguf'

# 4. Speech models (Full only)
if (-not $Lite) {
    Write-Step '4/6 Installing speech recognition models (SenseVoice + Whisper Turbo CT2)'
    $sv = $Assets.packages.sensevoice
    $svPresent = $true
    foreach ($rel in $sv.requiredFiles) {
        if (-not (Test-Path (Join-Path $AppRoot $rel))) { $svPresent = $false }
    }
    if (-not $svPresent -or $Repair) {
        $zOut = Join-Path $TmpDir $sv.asset
        Fetch-Asset "$($Assets.releaseBase)/$($sv.asset)" $sv.asset $sv.sha256 $zOut
        Expand-PackageVerified $zOut (Join-Path $AppRoot $sv.target) $sv.requiredFiles
    } else {
        Write-Host "  [REUSE] $($sv.asset)" -ForegroundColor Green
    }

    $wDir = Join-Path $AppRoot $Assets.whisper.target
    $wBin = Join-Path $wDir 'model.bin'
    $wOk = $false
    if (Test-Path $wBin) {
        try {
            Assert-Sha256 $wBin $Assets.whisper.modelSha256 'whisper model.bin'
            $wOk = $true
            Write-Host '  [REUSE] whisper-turbo-ct2 verified' -ForegroundColor Green
        } catch { }
    }
    if (-not $wOk) {
        Ensure-Dir $wDir
        $hfBase = if ($Mirror) { 'https://hf-mirror.com' } else { 'https://huggingface.co' }
        $wBase = "$hfBase/$($Assets.whisper.repo)/resolve/$($Assets.whisper.revision)"
        foreach ($fn in $Assets.whisper.files) {
            $dst = Join-Path $wDir $fn
            if ($LocalAssetsDir -and (Test-Path (Join-Path $LocalAssetsDir "whisper-turbo-ct2\$fn"))) {
                Copy-Item (Join-Path $LocalAssetsDir "whisper-turbo-ct2\$fn") $dst -Force
                continue
            }
            if ((Test-Path $dst) -and $fn -ne 'model.bin') { continue }
            $part = "$dst.part"
            Write-Host "  [DOWN]  whisper-turbo-ct2/$fn"
            Invoke-WebRequest -Uri "$wBase/$fn" -OutFile $part -UseBasicParsing
            if ($fn -eq 'model.bin') { Assert-Sha256 $part $Assets.whisper.modelSha256 'whisper model.bin' }
            Move-Item $part $dst -Force
        }
        Assert-Sha256 $wBin $Assets.whisper.modelSha256 'whisper model.bin'
    }
} else {
    Write-Step '4/6 Skipping speech recognition models (-Lite)'
}

# 5. Generate portable config.defaults.json & host.lab.json + Chrome registration
Write-Step '5/6 Writing host configuration'
$cfgTpl = Get-Content (Join-Path $HostDir 'config.defaults.template.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$cfgTpl.switches.fastDevice = $Sel.Device
$cfgTpl.switches.asrDevice = $Sel.AsrDevice
$cfgTpl.switches.asrComputeType = $Sel.AsrCompute
$cfgTpl.switches.proPackEnabled = $false
$cfgTpl.switches.proPackShadowMode = $false
$cfgTpl.switches.corpusPackEnabled = $false
$Utf8NoBom = New-Object System.Text.UTF8Encoding $false
$cfgOut = Join-Path $HostDir 'config.defaults.json'
[System.IO.File]::WriteAllText($cfgOut, ($cfgTpl | ConvertTo-Json -Depth 10), $Utf8NoBom)

$hostTpl = Get-Content (Join-Path $HostDir 'host.lab.template.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$hostTpl.path = $HostExe
$hostTpl.allowed_origins = @("chrome-extension://$($Assets.extensionId)/")
$hostJsonOut = Join-Path $HostDir 'host.lab.json'
[System.IO.File]::WriteAllText($hostJsonOut, ($hostTpl | ConvertTo-Json -Depth 5), $Utf8NoBom)

if (-not $NoRegister) {
    if (Test-Path $RegKey) {
        $existing = (Get-ItemProperty -Path $RegKey -ErrorAction SilentlyContinue).'(default)'
        if ($existing -and ($existing -ne $hostJsonOut)) {
            $ans = Read-Host "Native host local.dragon.lab currently points to:`n  $existing`nSwitch it to $hostJsonOut? [y/N]"
            if ($ans -notin @('y', 'Y', 'yes', 'YES')) {
                Write-Warning 'Skipped registry update at user request.'
            } else {
                Set-ItemProperty -Path $RegKey -Name '(default)' -Value $hostJsonOut
            }
        }
    } else {
        New-Item -Path $RegKey -Force | Out-Null
        Set-ItemProperty -Path $RegKey -Name '(default)' -Value $hostJsonOut
    }
} else {
    Write-Host '  [SKIP] Registry update skipped (-NoRegister)'
}

$state = @{
    profile = $Profile
    backend = $Sel.Kind
    fastDevice = $Sel.Device
    asrDevice = $Sel.AsrDevice
    asrComputeType = $Sel.AsrCompute
    releaseTag = $Assets.releaseTag
    extensionId = $Assets.extensionId
    hostJson = $hostJsonOut
    registered = (-not $NoRegister)
    installedAt = (Get-Date).ToUniversalTime().ToString('o')
}
[System.IO.File]::WriteAllText($StateFile, ($state | ConvertTo-Json -Depth 5), $Utf8NoBom)

# 6. Health check
Write-Step '6/6 Running installation check'
$docArgs = @((Join-Path $PSScriptRoot 'doctor.py'))
if ($Lite) { $docArgs += '--lite' }
if ($NoRegister) { $docArgs += '--no-register' }
& $VenvPy @docArgs
if ($LASTEXITCODE -ne 0) { throw "doctor.py reported failure (exit $LASTEXITCODE)" }
