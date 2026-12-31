#requires -Version 5.1
<#
.SYNOPSIS
Installs the adjacent Codex bridge package into DeepSeek Harness Desktop.
.DESCRIPTION
Run as your normal Windows user after fully quitting DeepSeek Harness.
Use the bridge UI to install or repair Codex CLI, then sign in with your own
account. The ChatGPT desktop app alone is not Codex CLI. This script only
installs the Harness plugin; it never installs or signs in to Codex CLI.
.EXAMPLE
.\Install.ps1 -CheckOnly
.EXAMPLE
.\Install.ps1 -HarnessPath 'D:\Apps\DeepSeek Harness'
#>
[CmdletBinding()]
param(
    [string]$HarnessPath,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

function Find-HarnessCli {
    param([string]$Candidate)
    if ([string]::IsNullOrWhiteSpace($Candidate)) { return }
    $Candidate = [Environment]::ExpandEnvironmentVariables($Candidate.Trim().Trim('"'))
    if (-not (Test-Path -LiteralPath $Candidate)) { return }
    $item = Get-Item -LiteralPath $Candidate
    if (-not $item.PSIsContainer) {
        if ($item.FullName -match '\\runtime\\cli\\bin\\dsh\.cmd$') {
            return $item.FullName
        }
        $Candidate = $item.DirectoryName
    } else {
        $Candidate = $item.FullName
    }
    # Search parents as well, for a dsh command already on PATH.
    for ($depth = 0; $depth -lt 5 -and $Candidate; $depth++) {
        foreach ($relative in @('resources\runtime\cli\bin\dsh.cmd', 'runtime\cli\bin\dsh.cmd')) {
            $cli = Join-Path $Candidate $relative
            if (Test-Path -LiteralPath $cli -PathType Leaf) {
                return (Get-Item -LiteralPath $cli).FullName
            }
        }
        $Candidate = Split-Path -Path $Candidate -Parent
    }
}

function Find-InstalledHarnessCli {
    $commands = @(Get-Command dsh -CommandType Application,ExternalScript -ErrorAction SilentlyContinue)
    foreach ($command in $commands) {
        $found = Find-HarnessCli $command.Source
        if ($found) { return $found }
    }
    # Both per-user and system registrations are readable without elevation.
    $uninstallKeys = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKCU:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    $entries = @(Get-ItemProperty -Path $uninstallKeys -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -like '*DeepSeek Harness*' })
    foreach ($entry in $entries) {
        $found = Find-HarnessCli $entry.InstallLocation
        if ($found) { return $found }
        foreach ($value in @($entry.DisplayIcon, $entry.UninstallString)) {
            if ($value -match '^"([^"]+\.exe)"' -or $value -match '^(.+?\.exe)(?:,|\s|$)') {
                $found = Find-HarnessCli $Matches[1]
                if ($found) { return $found }
            }
        }
    }
}

function Read-ModulePath {
    param([string]$Text, [string]$Key)
    # JSON is valid YAML; some migrated profiles use that representation.
    if ($Text.TrimStart().StartsWith('{')) {
        $metadata = $Text | ConvertFrom-Json
        $property = $metadata.PSObject.Properties[$Key]
        if ($property) { return [string]$property.Value }
        return
    }
    $match = [regex]::Match($Text, '(?m)^' + [regex]::Escape($Key) + ':\s*([^\r\n]+)\s*$')
    if (-not $match.Success) { return }
    $value = $match.Groups[1].Value.Trim()
    if ($value.StartsWith('"') -and $value.EndsWith('"')) {
        return [string]($value | ConvertFrom-Json)
    }
    if ($value.StartsWith("'") -and $value.EndsWith("'")) {
        return $value.Substring(1, $value.Length - 2).Replace("''", "'")
    }
    return $value
}

try {
    if ($env:OS -ne 'Windows_NT') {
        throw 'This installer is for Windows. On macOS/Linux, use the official dsh CLI manually.'
    }
    $problems = New-Object 'System.Collections.Generic.List[string]'
    $packageName = 'dsh-codex-bridge-0.7.1.tgz'
    $package = Join-Path $PSScriptRoot $packageName
    if (-not (Test-Path -LiteralPath $package -PathType Leaf)) {
        $problems.Add("Keep $packageName in the same folder as Install.ps1.")
    }

    if ($HarnessPath) {
        $cli = Find-HarnessCli $HarnessPath
    } else {
        $cli = Find-InstalledHarnessCli
    }
    if (-not $cli) {
        $problems.Add('Harness runtime CLI not found. Use -HarnessPath with its install folder or executable.')
    } else {
        Write-Host "Harness CLI: $cli"
    }

    $running = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
    if ($running.Count -gt 0) {
        $problems.Add('DeepSeek Harness is running. Fully quit it, including the system tray, then retry. No process was stopped.')
    }

    $userProfile = [Environment]::GetFolderPath('UserProfile')
    $dshRoot = $env:DSH_HOME
    if ([string]::IsNullOrWhiteSpace($dshRoot)) {
        $dshRoot = Join-Path $userProfile '.dsh'
    } elseif ($dshRoot -eq '~') {
        $dshRoot = $userProfile
    } elseif ($dshRoot.StartsWith('~\') -or $dshRoot.StartsWith('~/')) {
        $dshRoot = Join-Path $userProfile $dshRoot.Substring(2)
    }
    $dshRoot = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dshRoot)
    $profileDir = Join-Path $dshRoot 'profiles\desktop'
    Write-Host "Desktop profile: $profileDir"
    if (-not (Test-Path -LiteralPath (Join-Path $profileDir 'package.json') -PathType Leaf)) {
        $problems.Add('Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it.')
    }

    $storeDir = $null
    $modulesDir = Join-Path $profileDir 'node_modules'
    $metadataPath = Join-Path $modulesDir '.modules.yaml'
    if (Test-Path -LiteralPath $metadataPath -PathType Leaf) {
        try {
            $metadataText = Get-Content -LiteralPath $metadataPath -Raw
            $storeDir = Read-ModulePath $metadataText 'storeDir'
            if ([string]::IsNullOrWhiteSpace($storeDir) -or
                -not [IO.Path]::IsPathRooted($storeDir) -or
                -not (Test-Path -LiteralPath $storeDir -PathType Container)) {
                throw 'The recorded storeDir is missing, relative, or unavailable.'
            }
            $virtualStore = Read-ModulePath $metadataText 'virtualStoreDir'
            if ($virtualStore -and [IO.Path]::IsPathRooted($virtualStore) -and
                -not (Test-Path -LiteralPath $virtualStore -PathType Container)) {
                throw 'The recorded virtualStoreDir is unavailable.'
            }
            Write-Host "Existing pnpm store: $storeDir"
        } catch {
            $problems.Add("Existing plugin metadata needs manual attention: $($_.Exception.Message) No metadata will be repaired by this script.")
        }
    } elseif (Test-Path -LiteralPath $modulesDir -PathType Container) {
        $problems.Add('Existing node_modules has no .modules.yaml. Resolve this profile manually before installing.')
    }

    $codex = Get-Command codex -CommandType Application,ExternalScript -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($codex) {
        Write-Host "Codex CLI found: $($codex.Source)"
    } else {
        Write-Warning 'Codex CLI was not found on PATH. After installing the bridge, use its Codex CLI setup action.'
    }
    Write-Host 'Codex CLI requires your own sign-in. The ChatGPT desktop app alone is not Codex CLI.'
    Write-Host 'This script does not install Codex CLI, sign in, copy credentials, or change global policies.'
    foreach ($problem in $problems) { Write-Warning $problem }

    if ($CheckOnly) {
        Write-Host 'Read-only check complete. No installer command was run; sign-in was not checked.'
        if ($problems.Count -gt 0) { exit 1 }
        exit 0
    }
    if ($problems.Count -gt 0) {
        throw 'Installation was not started. Resolve the warnings above and run this script again.'
    }

    $pluginArgs = @('plugin', '--profile', 'desktop', 'add', $package,
        '--ignore-scripts', '--config.strict-dep-builds=false', '--config.confirm-modules-purge=true')
    if ($storeDir) { $pluginArgs += @('--store-dir', $storeDir) }
    Write-Host 'Installing through the official Harness CLI. Network access may be required.'
    Write-Host 'Build scripts are skipped for this command only; no build approval is granted.'
    Write-Host 'If pnpm requests rebuilding or removing existing modules, cancel and inspect the profile manually.'
    & $cli @pluginArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Harness plugin command failed with exit code $LASTEXITCODE. Review its diagnostics before retrying."
    }
    Write-Host 'Installation complete. Start DeepSeek Harness and open a conversation to use the Codex bridge.'
    exit 0
} catch {
    Write-Error -Message $_.Exception.Message -ErrorAction Continue
    exit 1
}
