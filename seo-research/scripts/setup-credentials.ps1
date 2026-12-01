# Windows PowerShell 5.1 / PowerShell 7. Interactive and offline.
[CmdletBinding()]
param(
    [ValidateSet('All', 'Cloud', 'Webmaster')]
    [string]$Component = 'All'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Save-UserVariable([string]$Name, [string]$Value) {
    if ([string]::IsNullOrWhiteSpace($Value)) { throw 'Empty value.' }
    [Environment]::SetEnvironmentVariable($Name, $Value, 'User')
    [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
}

function Read-Secret([string]$Prompt) {
    $secret = Read-Host $Prompt -AsSecureString
    try {
        $plain = [System.Net.NetworkCredential]::new('', $secret).Password
        if ([string]::IsNullOrWhiteSpace($plain)) { throw 'Empty secret.' }
        return $plain.Trim()
    } finally {
        if ($null -ne $secret) { $secret.Dispose() }
    }
}

try {
    if ($Component -in @('All', 'Cloud')) {
        Write-Host 'One common Cloud key and folder will replace both Wordstat and Search settings.'
        $key = Read-Secret 'Yandex Cloud API key'
        $folder = (Read-Host 'Yandex Cloud Folder ID').Trim()
        if ($folder -notmatch '^[A-Za-z0-9_-]+$') { throw 'Invalid Folder ID.' }
        foreach ($name in @('WORDSTAT_API_KEY', 'SEARCH_API_KEY')) {
            Save-UserVariable $name $key
        }
        foreach ($name in @('WORDSTAT_FOLDER_ID', 'SEARCH_FOLDER_ID')) {
            Save-UserVariable $name $folder
        }
        Remove-Variable key -ErrorAction SilentlyContinue
        Write-Host 'Cloud credentials saved.'
    }
    if ($Component -in @('All', 'Webmaster')) {
        Write-Host 'Webmaster setup replaces the token and configured site.'
        $token = Read-Secret 'Webmaster OAuth token'
        $hostId = (Read-Host 'Verified host_id from Webmaster API').Trim()
        if ($hostId -notmatch '^https?:[^/\s:]+:[0-9]{1,5}$' -and
            $hostId -notmatch '^https?:\[[0-9a-fA-F:]+\]:[0-9]{1,5}$') {
            throw 'Invalid host_id format. Copy the exact value from the API.'
        }
        Save-UserVariable 'WEBMASTER_OAUTH_TOKEN' $token
        Save-UserVariable 'WEBMASTER_HOST_ID' $hostId
        Remove-Variable token -ErrorAction SilentlyContinue
        Write-Host 'Webmaster credentials saved.'
    }
    Write-Host 'Saved for the Windows user and current process.'
    Write-Host 'Restart OpenCode and its parent terminal; run check-credentials.ps1.'
    Write-Host 'Paid request flags are unchanged. Keep both gates disabled until approved.'
} catch {
    throw "Setup failed or was interrupted: $($_.Exception.Message) Earlier writes may remain; check the variables and retry the affected component."
} finally {
    Remove-Variable key, token, folder, hostId -ErrorAction SilentlyContinue
}
