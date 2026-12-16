$windows = @(Get-Process -Name ChatGPT,Codex,Claude -ErrorAction SilentlyContinue |
    Where-Object MainWindowHandle -ne 0)
foreach ($name in 'OpenAI.Codex','Claude') {
    $pkg = Get-AppxPackage -Name $name -ErrorAction SilentlyContinue | Select-Object -First 1
    $open = $windows | Where-Object {
        ($pkg -and $_.Path -and $_.Path.StartsWith($pkg.InstallLocation + '\', [StringComparison]::OrdinalIgnoreCase)) -or
        ($name -eq 'Claude' -and $_.ProcessName -eq 'Claude') -or
        ($name -eq 'OpenAI.Codex' -and $_.ProcessName -eq 'Codex')
    }
    if ($open) { "$name Desktop open" } elseif ($pkg) { "$name Desktop installed" }
}

if (Get-Process -Name Antigravity -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0) {
    'Antigravity Desktop open'
} elseif (Test-Path -LiteralPath "$env:LOCALAPPDATA\Programs\antigravity\Antigravity.exe") {
    'Antigravity Desktop installed'
}

# Background app servers and the desktop apps' bundled CLI workers have no interactive prompt.
$agents = Get-CimInstance Win32_Process -Filter "Name = 'codex.exe' OR Name = 'claude.exe'" -ErrorAction SilentlyContinue
foreach ($agent in $agents) {
    $parent = Get-Process -Id $agent.ParentProcessId -ErrorAction SilentlyContinue
    if ($parent.ProcessName -notin 'cmd','powershell','pwsh','bash','zsh','WindowsTerminal','node') { continue }
    if ($agent.CommandLine -match '(?:^|\s)(?:app-server|exec-server|exec|--print|-p|--output-format|--version|--help)(?:\s|$)') { continue }
    if ($agent.Name -eq 'claude.exe') { 'Claude CLI open' } else { 'OpenAI.Codex CLI open' }
}
