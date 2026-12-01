# Windows PowerShell 5.1 / PowerShell 7. Offline presence check only.
[CmdletBinding()]
param()
$names = @(
    'WORDSTAT_API_KEY', 'WORDSTAT_FOLDER_ID',
    'SEARCH_API_KEY', 'SEARCH_FOLDER_ID',
    'WEBMASTER_OAUTH_TOKEN', 'WEBMASTER_HOST_ID'
)
foreach ($name in $names) {
    $saved = [Environment]::GetEnvironmentVariable($name, 'User')
    $current = [Environment]::GetEnvironmentVariable($name, 'Process')
    [PSCustomObject]@{
        Variable = $name
        Configured = -not [string]::IsNullOrWhiteSpace($saved)
        InProcess = -not [string]::IsNullOrWhiteSpace($current)
        MatchesSaved = (
            -not [string]::IsNullOrWhiteSpace($saved) -and
            [string]::Equals($saved, $current, [StringComparison]::Ordinal)
        )
    }
}
Remove-Variable saved, current -ErrorAction SilentlyContinue
