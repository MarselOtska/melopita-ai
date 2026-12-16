$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$melopitaJob = Join-Path $env:MELOPITA_SESSION_DIR 'job.ps1'
function Write-MelopitaEnd([int]$code) {
    [Console]::Write(([string][char]30 + $env:MELOPITA_FRAME_ID + ':' + $code + [char]31))
    [Console]::Out.Flush()
}
$melopitaHostProcess = [Diagnostics.Process]::GetProcessById([int]$env:MELOPITA_HOST_PID)
$melopitaGo = [System.Threading.EventWaitHandle]::OpenExisting('Local\melopita-' + $env:MELOPITA_FRAME_ID)
$melopitaExited = [System.Threading.ManualResetEvent]::new($false)
$melopitaExited.SafeWaitHandle = [Microsoft.Win32.SafeHandles.SafeWaitHandle]::new($melopitaHostProcess.Handle, $false)
# Keep the array typed so WaitAny can reuse it without converting Object[].
[System.Threading.WaitHandle[]]$melopitaWaitHandles = @($melopitaGo, $melopitaExited)
if ($env:MELOPITA_EXTRA_TAB) {
    try {
        $melopitaProbe = [System.Threading.EventWaitHandle]::OpenExisting('Local\melopita-' + $env:MELOPITA_FRAME_ID + '-probe')
        $melopitaWaitHandles = @($melopitaGo, $melopitaExited, $melopitaProbe)
    } catch { }
}
Write-MelopitaEnd 0
$melopitaNativeCode = 0
while ($true) {
    $melopitaSignal = [System.Threading.WaitHandle]::WaitAny($melopitaWaitHandles)
    if ($melopitaSignal -ne 0) {
        if ($melopitaSignal -eq 1) { return }
        & {
            try {
                $token = [IO.File]::ReadAllText([IO.Path]::Combine($env:MELOPITA_SESSION_DIR, 'probe'))
                foreach ($job in (Microsoft.PowerShell.Core\Get-Job -ErrorAction Stop)) {
                    if ($job.State -notin 'Completed', 'Failed', 'Stopped') { return }
                }
                $ack = [System.Threading.EventWaitHandle]::OpenExisting('Local\melopita-' + $token)
                try { [void]$ack.Set() } finally { $ack.Dispose() }
            } catch { }
        }
        continue
    }
    $global:melopitaJobStatus = $null
    $global:LASTEXITCODE = $melopitaNativeCode
    try {
        . $melopitaJob | Out-Default
        if ($null -eq $global:melopitaJobStatus) { $global:melopitaJobStatus = $LASTEXITCODE }
    } catch {
        [Console]::Error.WriteLine($_)
        $global:melopitaJobStatus = 1
    }
    $melopitaNativeCode = $global:LASTEXITCODE
    Write-MelopitaEnd $global:melopitaJobStatus
}
