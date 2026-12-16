# Install only in the terminal created by this extension, after VS Code shell
# integration has installed its own prompt. Keep the user's prompt and history.
if (Test-Path variable:global:__melopitaOriginalPrompt) { return }
$global:__melopitaOriginalPrompt = $function:prompt

if ($env:MELOPITA_JOB_DIRECTORY) {
    try {
        $global:__melopitaJobs = [IO.FileSystemWatcher]::new($env:MELOPITA_JOB_DIRECTORY, 'check-*')
        $null = Microsoft.PowerShell.Utility\Register-ObjectEvent $global:__melopitaJobs Created -SupportEvent -Action {
            try {
                foreach ($job in (Microsoft.PowerShell.Core\Get-Job -ErrorAction Stop)) {
                    if ($job.State -notin 'Completed', 'Failed', 'Stopped') { return }
                }
                $name = $EventArgs.Name
                if ($name -match '^check-[0-9a-f-]{36}$') {
                    [IO.File]::Move($EventArgs.FullPath, [IO.Path]::Combine($Sender.Path, 'idle-' + $name.Substring(6)))
                }
            } catch { }
        }
        $global:__melopitaJobs.EnableRaisingEvents = $true
    } catch { }
    Remove-Item Env:MELOPITA_JOB_DIRECTORY
}

function global:prompt {
    $succeeded = $global:?
    Set-StrictMode -Off
    $nativeCode = $global:LASTEXITCODE
    # The original prompt also reads $?. Restore it immediately before calling it.
    if (-not $succeeded) { Microsoft.PowerShell.Utility\Write-Error 'failure' -ErrorAction Ignore }
    $rendered = & $global:__melopitaOriginalPrompt
    if ($succeeded -or !$nativeCode) { return $rendered }

    $entry = Microsoft.PowerShell.Core\Get-History -Count 1
    if (!$entry) { return $rendered }
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseInput($entry.CommandLine, [ref]$tokens, [ref]$errors)
    $last = $ast.EndBlock.Statements | Select-Object -Last 1
    $tail = if ($last -is [System.Management.Automation.Language.PipelineAst]) { $last.PipelineElements[-1] }
    $name = $null
    # A failed cmdlet must not inherit LASTEXITCODE from a previous native command.
    if ($tail -is [System.Management.Automation.Language.CommandAst]) {
        $name = $tail.GetCommandName()
        if ($name) {
            $resolved = $ExecutionContext.InvokeCommand.GetCommand($name, [System.Management.Automation.CommandTypes]::All)
            if ($resolved -is [System.Management.Automation.AliasInfo]) { $resolved = $resolved.ResolvedCommand }
            if (!$resolved -or $resolved.CommandType -notin 'Application', 'ExternalScript') { return $rendered }
        }
    }
    $failure = $global:Error | Select-Object -First 1
    if ((!$tail -or !$name) -and $failure -and $failure.InvocationInfo.HistoryId -eq $entry.Id -and
        $failure.FullyQualifiedErrorId -notlike 'ProgramExitedWithNonZeroCode*') { return $rendered }

    # Change just the documented OSC 633 command-finished record. Shell output,
    # the prompt text and command display do not carry a private status marker.
    return ($rendered -replace '(\x1b\]633;D;)1(?=\x07|\x1b\\)', ('${1}' + $nativeCode))
}
