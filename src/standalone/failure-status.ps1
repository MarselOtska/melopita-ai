function Get-MelopitaFailureStatus([int]$nativeCode, [scriptblock]$job) {
    if (!$nativeCode) { return 1 }
    # LASTEXITCODE can be stale after a failed cmdlet. The last statement
    # captures the status, so inspect the command immediately before it.
    $statements = $job.Ast.EndBlock.Statements
    if ($statements.Count -ge 2) {
        $last = $statements[$statements.Count - 2]
        if ($last -is [System.Management.Automation.Language.PipelineAst]) {
            $tail = $last.PipelineElements[-1]
            if ($tail -is [System.Management.Automation.Language.CommandAst] -and $tail.GetCommandName()) {
                $resolved = $ExecutionContext.InvokeCommand.GetCommand($tail.GetCommandName(), 'All')
                if ($resolved -is [System.Management.Automation.AliasInfo]) { $resolved = $resolved.ResolvedCommand }
                if (!$resolved -or $resolved.CommandType -notin 'Application', 'ExternalScript') { return 1 }
            }
        }
    }
    return $nativeCode
}
