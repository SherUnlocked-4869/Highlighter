# Build the Highlighter device battery sidecar from the vendored Octans C11 engine.
# Requires Visual Studio 2022 Build Tools with the C++ workload (cl.exe / link.exe).
# The output directory native/device-battery/bin must always be packaged as a whole.
[CmdletBinding()]
param([switch]$Verify, [switch]$KeepStaging)

$ErrorActionPreference = 'Stop'
$here = (Resolve-Path -LiteralPath $PSScriptRoot).ProviderPath
$vendor = Join-Path $here 'vendor/octans'
$hostSource = Join-Path $here 'host'
$staging = Join-Path $here ('.tmp-build-' + [Guid]::NewGuid().ToString('N'))
$bin = Join-Path $here 'bin'

$coreSources = @(
  'core/hid_enum.c', 'core/hid_dev.c', 'core/hid_parse.c', 'core/hotplug.c',
  'core/bluetooth.c', 'core/xinput.c'
)
$engineSources = @(
  'engine/frame.c', 'engine/hidpp.c', 'engine/family_request.c',
  'engine/user_rules.c', 'engine/broad_scan.c', 'engine/merge.c', 'engine/engine.c'
)
$hostSources = @(
  'main.c', 'buffer.c', 'snapshot.c', 'pipe_io.c', 'watch.c', 'smoke.c', 'sha256.c'
)

function Remove-OwnedDirectory([string]$path, [string]$expectedPath) {
  if (-not (Test-Path -LiteralPath $path)) { return }
  $item = Get-Item -LiteralPath $path -Force
  if ($item.FullName -ne $expectedPath -or -not $item.PSIsContainer -or
      $item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
    throw 'Refusing to remove an unexpected output directory.'
  }
  Remove-Item -LiteralPath $item.FullName -Recurse -Force
}

function Find-VcVars64 {
  $candidates = @()
  if ($env:VCVARS64) { $candidates += $env:VCVARS64 }
  $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
  if (Test-Path -LiteralPath $vswhere) {
    $installation = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($LASTEXITCODE -eq 0 -and $installation) {
      $candidates += (Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat')
    }
  }
  foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
    if (-not $root) { continue }
    foreach ($edition in @('Enterprise', 'Professional', 'Community', 'BuildTools')) {
      $candidates += (Join-Path $root "Microsoft Visual Studio\2022\$edition\VC\Auxiliary\Build\vcvars64.bat")
    }
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) { return $candidate }
  }
  throw 'Visual Studio 2022 C++ build tools (vcvars64.bat) not found. Install the "Desktop development with C++" workload or set VCVARS64.'
}

function Quote-Cmd([string]$text) {
  return '"' + $text + '"'
}

function Quote-List([string[]]$items) {
  return ($items | ForEach-Object { Quote-Cmd $_ }) -join ' '
}

function Write-StepScript([string]$name, [string[]]$lines) {
  $path = Join-Path $staging $name
  [IO.File]::WriteAllLines($path, $lines, [Text.UTF8Encoding]::new($false))
  return $path
}

function Invoke-BuildStep([string]$name, [string[]]$lines) {
  $path = Write-StepScript $name $lines
  Write-Host "  running $name"
  & cmd.exe /c $path
  if ($LASTEXITCODE -ne 0) { throw "Build step $name failed with exit code $LASTEXITCODE." }
}

function Read-ProcessOutput([string]$exe, [string[]]$arguments, [string]$workingDirectory) {
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $exe
  $startInfo.WorkingDirectory = $workingDirectory
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
  $startInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
  $startInfo.Arguments = ($arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  $process = [Diagnostics.Process]::Start($startInfo)
  try {
    $stdout = $process.StandardOutput.ReadToEndAsync()
    $stderr = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit(20000)) {
      try { $process.Kill() } catch [InvalidOperationException] { }
      throw "Sidecar check timed out: $exe $($arguments -join ' ')"
    }
    if (-not [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($stdout, $stderr), 5000)) {
      throw "Sidecar check left output streams open: $exe $($arguments -join ' ')"
    }
    return [pscustomobject]@{
      ExitCode = $process.ExitCode
      Stdout = $stdout.GetAwaiter().GetResult()
      Stderr = $stderr.GetAwaiter().GetResult()
    }
  } finally {
    $process.Dispose()
  }
}

function Assert-FastCheck([string]$exe, [string[]]$arguments, [string]$stdoutPattern) {
  $result = Read-ProcessOutput $exe $arguments (Split-Path -Parent $exe)
  if ($result.ExitCode -ne 0) { throw "Sidecar $($arguments -join ' ') failed with exit code $($result.ExitCode): $($result.Stderr.Trim())" }
  if ($result.Stderr.Length -ne 0) { throw "Sidecar $($arguments -join ' ') wrote to stderr: $($result.Stderr.Trim())" }
  if ($result.Stdout -notmatch $stdoutPattern) { throw "Sidecar $($arguments -join ' ') produced unexpected stdout: $($result.Stdout.Trim())" }
}

function Start-PipeWatch([string]$exe) {
  $startInfo = [Diagnostics.ProcessStartInfo]::new($exe, '--smoke-pipe')
  $startInfo.WorkingDirectory = Split-Path -Parent $exe
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  $startInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
  $startInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
  return [Diagnostics.Process]::Start($startInfo)
}

function Read-Snapshot([Diagnostics.Process]$process, [int]$timeoutMs = 5000) {
  $line = $process.StandardOutput.ReadLineAsync()
  if (-not $line.Wait($timeoutMs) -or $null -eq $line.Result) { throw 'Missing synthetic snapshot.' }
  return ($line.Result | ConvertFrom-Json)
}

function Assert-Snapshot($snapshot, [string]$status, $percent, [int]$refreshId = 0, [string]$refreshStatus = '') {
  if ($snapshot.schemaVersion -ne 1 -or $snapshot.status -cne $status) {
    throw "Unexpected snapshot status for $status."
  }
  if ($null -ne $percent -or $null -ne $snapshot.system.percent) {
    if ($snapshot.system.percent -ne $percent) { throw "Unexpected system percent for $status." }
  }
  if ($refreshId -gt 0) {
    if ($snapshot.refresh.id -ne $refreshId -or $snapshot.refresh.status -cne $refreshStatus) {
      throw "Unexpected refresh receipt $refreshId/$refreshStatus."
    }
  } elseif ($snapshot.PSObject.Properties['refresh']) {
    throw 'An ordinary snapshot carried a refresh receipt.'
  }
}

function Test-PipeWatch([string]$exe, [string]$mode) {
  $process = Start-PipeWatch $exe
  try {
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if ($mode -eq 'early-eof') {
      $process.StandardInput.Close()
      if (-not $process.WaitForExit(5000)) { throw 'Synthetic early EOF timed out.' }
      if ($process.ExitCode -ne 0) { throw "Synthetic early EOF failed with exit code $($process.ExitCode)." }
    } elseif ($mode -eq 'eof') {
      Assert-Snapshot (Read-Snapshot $process) 'loading' $null
      Assert-Snapshot (Read-Snapshot $process) 'ready' 72
      $process.StandardInput.Close()
      if (-not $process.WaitForExit(5000)) { throw 'Synthetic active EOF timed out.' }
      if ($process.ExitCode -ne 0) { throw "Synthetic active EOF failed with exit code $($process.ExitCode)." }
    } else {
      Assert-Snapshot (Read-Snapshot $process) 'loading' $null
      Assert-Snapshot (Read-Snapshot $process) 'ready' 72
      $process.StandardInput.WriteLine('refresh 1')
      $process.StandardInput.Flush()
      Assert-Snapshot (Read-Snapshot $process) 'ready' 73 1 'complete'
      $process.StandardInput.WriteLine('refresh 2')
      $process.StandardInput.Flush()
      Assert-Snapshot (Read-Snapshot $process) 'ready' 73 2 'partial'
      $process.StandardInput.WriteLine('refresh 3')
      $process.StandardInput.Flush()
      Assert-Snapshot (Read-Snapshot $process) 'ready' 74 3 'complete'
      Assert-Snapshot (Read-Snapshot $process) 'ready' 74 0
      $process.StandardInput.WriteLine('stop')
      $process.StandardInput.Flush()
      if (-not $process.WaitForExit(5000)) { throw 'Synthetic stop timed out.' }
      if ($process.ExitCode -ne 0) { throw "Synthetic stop failed with exit code $($process.ExitCode)." }
    }
    if (-not $stderrTask.Wait(5000)) { throw "Synthetic $mode left stderr open." }
    if ($stderrTask.Result.Length -ne 0) { throw "Synthetic $mode wrote to stderr: $($stderrTask.Result.Trim())" }
    $remaining = $process.StandardOutput.ReadToEnd()
    if ($mode -eq 'stop' -and $remaining.Length -ne 0) { throw 'Synthetic stop left trailing stdout.' }
    return
  } finally {
    if (-not $process.HasExited) {
      try { $process.Kill() } catch [InvalidOperationException] { }
    }
    $process.Dispose()
  }
}

New-Item -ItemType Directory -Force -Path $staging | Out-Null
$vendorObjectDir = Join-Path $staging 'obj-vendor'
$hostObjectDir = Join-Path $staging 'obj-host'
$testObjectDir = Join-Path $staging 'obj-test'
New-Item -ItemType Directory -Force -Path $vendorObjectDir, $hostObjectDir, $testObjectDir | Out-Null

$vcvars = Find-VcVars64
$cFlags = '/nologo /c /std:c11 /utf-8 /O2 /W3 /D_CRT_SECURE_NO_WARNINGS /D_CRT_NONSTDC_NO_DEPRECATE'
$includeFlag = '/I' + (Quote-Cmd (Join-Path $vendor 'include'))

$vendorSourcePaths = @($coreSources + $engineSources | ForEach-Object { Join-Path $vendor $_ })
$hostSourcePaths = @($hostSources | ForEach-Object { Join-Path $hostSource $_ })
$vendorObjects = @($coreSources + $engineSources | ForEach-Object {
    Join-Path $vendorObjectDir ([IO.Path]::GetFileNameWithoutExtension($_) + '.obj')
  })
$hostObjects = @($hostSources | ForEach-Object {
    Join-Path $hostObjectDir ([IO.Path]::GetFileNameWithoutExtension($_) + '.obj')
  })
$testEngineObject = Join-Path $testObjectDir 'test_engine.obj'
$libraryFlags = 'hid.lib setupapi.lib cfgmgr32.lib advapi32.lib ole32.lib uuid.lib shell32.lib'
$callVcvars = 'call ' + (Quote-Cmd $vcvars) + ' >nul 2>&1'

try {
  Write-Host 'Building device battery sidecar (vendored Octans C11 engine)...'

  $compileVendorLine = 'cl ' + $cFlags + ' ' + $includeFlag + ' ' + (Quote-List $vendorSourcePaths)
  Invoke-BuildStep 'compile-vendor.cmd' @(
    '@echo off'
    $callVcvars
    'if errorlevel 1 exit /b 1'
    'cd /d ' + (Quote-Cmd $vendorObjectDir)
    $compileVendorLine
    'if errorlevel 1 exit /b 1'
    'exit /b 0'
  )

  $compileHostLine = 'cl ' + $cFlags + ' ' + $includeFlag + ' /I' + (Quote-Cmd $hostSource) + ' ' + (Quote-List $hostSourcePaths)
  Invoke-BuildStep 'compile-host.cmd' @(
    '@echo off'
    $callVcvars
    'if errorlevel 1 exit /b 1'
    'cd /d ' + (Quote-Cmd $hostObjectDir)
    $compileHostLine
    'if errorlevel 1 exit /b 1'
    'exit /b 0'
  )

  $executable = Join-Path $staging 'HighlighterDeviceBattery.exe'
  $linkObjects = Quote-List @($vendorObjects + $hostObjects)
  Invoke-BuildStep 'link-sidecar.cmd' @(
    '@echo off'
    $callVcvars
    'if errorlevel 1 exit /b 1'
    'link /nologo /OUT:' + (Quote-Cmd $executable) + ' /SUBSYSTEM:CONSOLE ' + $linkObjects + ' ' + $libraryFlags
    'if errorlevel 1 exit /b 1'
    'exit /b 0'
  )

  if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
    throw 'Link step reported success but produced no sidecar executable.'
  }

  if ($Verify) {
    Write-Host 'Verifying device battery sidecar...'
    $compileTestsLine = 'cl ' + $cFlags + ' ' + $includeFlag + ' /I' + (Quote-Cmd $vendor) + ' ' + (Quote-Cmd (Join-Path $vendor 'tests/test_engine.c'))
    Invoke-BuildStep 'compile-tests.cmd' @(
      '@echo off'
      $callVcvars
      'if errorlevel 1 exit /b 1'
      'cd /d ' + (Quote-Cmd $testObjectDir)
      $compileTestsLine
      'if errorlevel 1 exit /b 1'
      'exit /b 0'
    )

    $testExecutable = Join-Path $staging 'octans-engine-tests.exe'
    $testLinkObjects = Quote-List @($vendorObjects + $testEngineObject)
    Invoke-BuildStep 'link-tests.cmd' @(
      '@echo off'
      $callVcvars
      'if errorlevel 1 exit /b 1'
      'link /nologo /OUT:' + (Quote-Cmd $testExecutable) + ' /SUBSYSTEM:CONSOLE ' + $testLinkObjects + ' ' + $libraryFlags
      'if errorlevel 1 exit /b 1'
      'exit /b 0'
    )

    $testResult = Read-ProcessOutput $testExecutable @() $staging
    if ($testResult.ExitCode -ne 0 -or $testResult.Stdout -notmatch '1796/1796 assertions passed') {
      throw "Vendored Octans engine tests failed: $($testResult.Stdout.Trim()) $($testResult.Stderr.Trim())"
    }
    Write-Host '  vendored Octans engine tests: 1796/1796'

    Assert-FastCheck $executable @('--version') '^HighlighterDeviceBattery 1(\r?\n)?$'
    Assert-FastCheck $executable @('--smoke') '^HighlighterDeviceBattery smoke OK \(\d+ checks\)(\r?\n)?$'
    foreach ($mode in @('early-eof', 'eof', 'stop')) { Test-PipeWatch $executable $mode }
    Write-Host '  synthetic watch: early EOF, active EOF, refresh receipts and stop passed'
  }

  Remove-OwnedDirectory $bin (Join-Path $here 'bin')
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  Copy-Item -LiteralPath $executable -Destination (Join-Path $bin 'HighlighterDeviceBattery.exe')
  $built = Get-Item -LiteralPath (Join-Path $bin 'HighlighterDeviceBattery.exe')
  Write-Output ('Published native/device-battery/bin/HighlighterDeviceBattery.exe ({0:N1} KiB, win-x64 C11).' -f ($built.Length / 1KB))
} finally {
  Set-Location -LiteralPath $here
  if (-not $KeepStaging) {
    Remove-OwnedDirectory $staging (Join-Path $here (Split-Path -Leaf $staging)) | Out-Null
  } else {
    Write-Host "Kept staging directory: $staging"
  }
}
