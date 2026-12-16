param([switch]$ForVsix)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root 'target'
$triple = 'x86_64-pc-windows-msvc'
$compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
if (!(Test-Path -LiteralPath $compiler)) {
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
}

& cargo build --locked --release --bin melopita --target $triple --target-dir $target --manifest-path (Join-Path $root 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { throw 'CLI build failed.' }
$exe = Join-Path $target "$triple/release/melopita.exe"
$version = (& $exe --version) -replace '^melopita ', ''
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Cannot determine CLI version.' }
if ($ForVsix) {
    # The VSIX already ships melopita.exe. Pin that exact payload in the setup helper.
    $installer = Join-Path $target "$triple/release/melopita-setup.exe"
    $hash = "$exe.sha256"
    [IO.File]::WriteAllText($hash, (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash)
    $resource = "$hash,melopita.sha256"
} else {
    $installer = Join-Path $target "MELOPITA-Setup-$version-windows-x64.exe"
    $resource = "$exe,melopita.exe"
}
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll "/resource:$resource" "/out:$installer" (Join-Path $PSScriptRoot 'WindowsSetup.cs')
if ($LASTEXITCODE -ne 0) { throw 'Installer build failed.' }
Write-Output $installer
