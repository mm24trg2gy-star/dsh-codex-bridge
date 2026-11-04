#requires -Version 5.1
param([ValidateSet('inspect','path','proxy')][string]$Action = 'inspect')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Persistent-Value([string]$Name) {
    $value = [Environment]::GetEnvironmentVariable($Name, 'User')
    if ([string]::IsNullOrEmpty($value)) { $value = [Environment]::GetEnvironmentVariable($Name, 'Machine') }
    return $value
}
function Refresh-TerminalEnvironment {
    $env:Path = [Environment]::ExpandEnvironmentVariables([Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User'))
    foreach ($name in @('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','CODEX_HOME','PATHEXT')) {
        [Environment]::SetEnvironmentVariable($name, (Persistent-Value $name), 'Process')
    }
}
function Notify-Environment {
    try {
        Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class DshBridgeEnvironment { [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, UIntPtr w, string l, uint f, uint t, out UIntPtr r); }'
        $result = [UIntPtr]::Zero
        [void][DshBridgeEnvironment]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 2000, [ref]$result)
    } catch { }
}
function Save-Previous([string]$Name, [string]$Value) {
    $directory = $env:DSH_BRIDGE_ENV_BACKUP
    if (-not [IO.Path]::IsPathRooted($directory)) { throw 'Invalid backup directory' }
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $file = Join-Path $directory ('environment-' + [Guid]::NewGuid().ToString('N') + '.json')
    @{ name=$Name; previous=$Value; at=[DateTime]::UtcNow.ToString('o') } | ConvertTo-Json | Set-Content -LiteralPath $file -Encoding UTF8
}
function Manual-Proxy {
    $settings = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction SilentlyContinue
    if (-not $settings -or $settings.ProxyEnable -ne 1 -or -not $settings.ProxyServer) { return $null }
    $parts = @{}
    foreach ($part in ([string]$settings.ProxyServer -split ';')) {
        if ($part -match '^(http|https|socks)=(.+)$') { $parts[$Matches[1]]=$Matches[2] }
        elseif ($part.Trim()) { $parts['default']=$part.Trim() }
    }
    $address = $parts['https']
    if (-not $address) { $address=$parts['http'] }
    if (-not $address) { $address=$parts['default'] }
    if (-not $address) { return $null }
    if ($address -notmatch '^https?://') { $address='http://' + $address }
    $uri = $null
    if (-not [Uri]::TryCreate($address, [UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -notin @('http','https') -or $uri.UserInfo) { return $null }
    return $uri.AbsoluteUri.TrimEnd('/')
}
function Console-Executable([string]$File) {
    if ($File -match '\\Microsoft\\WindowsApps\\') { return $false }
    if ([IO.Path]::GetExtension($File) -ne '.exe') { return $true }
    $stream = $null
    try {
        $stream=[IO.File]::OpenRead($File); $reader=New-Object IO.BinaryReader($stream)
        if ($reader.ReadUInt16() -ne 0x5a4d) { return $false }
        $stream.Position=60; $offset=$reader.ReadUInt32()
        if ($offset -lt 64 -or $offset -gt 1048576) { return $false }
        $stream.Position=$offset
        if ($reader.ReadUInt32() -ne 0x4550) { return $false }
        $stream.Position=$offset+92
        return $reader.ReadUInt16() -eq 3
    } catch { return $false } finally { if ($stream) { $stream.Dispose() } }
}
function Version-Of([string]$Name, [string]$Pattern) {
    try {
        $command = Get-Command $Name -CommandType Application,ExternalScript -ErrorAction Stop | Select-Object -First 1
        if (-not (Console-Executable $command.Source)) { return $null }
        $global:LASTEXITCODE=0
        if ($Name -eq 'codex') {
            # The trusted audit script uses a process-only policy bypass. Test
            # the user's command in a separate normal PowerShell so that an npm
            # .ps1 blocked by their actual policy is not a false success.
            $previousPolicy=$env:PSExecutionPolicyPreference
            try {
                $env:PSExecutionPolicyPreference=Persistent-Value 'PSExecutionPolicyPreference'
                $output=(& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -Command 'codex --version' 2>$null | Out-String).Trim()
            } finally { $env:PSExecutionPolicyPreference=$previousPolicy }
        } else { $output = (& $command.Source --version 2>$null | Out-String).Trim() }
        if ($LASTEXITCODE -eq 0 -and $output -match $Pattern) { return $Matches[0] }
    } catch { }
    return $null
}
function Writable-Directory([string]$Path) {
    $probe=$null
    try {
        if (-not [IO.Path]::IsPathRooted($Path)) { return $false }
        $parent=$Path
        while (-not (Test-Path -LiteralPath $parent -PathType Container)) {
            $parent=Split-Path -Path $parent -Parent
            if (-not $parent) { return $false }
        }
        $probe=Join-Path $parent ('.dsh-bridge-check-' + [Guid]::NewGuid().ToString('N'))
        $stream=[IO.File]::Open($probe, 'CreateNew', 'Write', 'None'); $stream.WriteByte(0); $stream.Dispose()
        return $true
    } catch { return $false } finally { if ($probe -and (Test-Path -LiteralPath $probe -PathType Leaf)) { Remove-Item -LiteralPath $probe -Force } }
}
function Network-Status([string]$Url, [bool]$UseSystemProxy) {
    $response=$null
    try {
        $request=[Net.HttpWebRequest]::Create($Url); $request.Method='HEAD'; $request.Timeout=4500; $request.ReadWriteTimeout=4500
        $request.AllowAutoRedirect=$false
        if ($UseSystemProxy) { $request.Proxy=[Net.WebRequest]::GetSystemWebProxy() }
        elseif ($env:HTTPS_PROXY -or $env:HTTP_PROXY -or $env:ALL_PROXY) {
            $address=@($env:HTTPS_PROXY,$env:HTTP_PROXY,$env:ALL_PROXY) | Where-Object { $_ } | Select-Object -First 1
            $request.Proxy=New-Object Net.WebProxy($address)
        } else { $request.Proxy=$null }
        $response=$request.GetResponse()
        return [int]$response.StatusCode
    } catch {
        $failure=$_.Exception
        while ($failure) {
            if ($failure -is [Net.WebException] -and $failure.Response) { $response=$failure.Response; return [int]$response.StatusCode }
            $failure=$failure.InnerException
        }
        return 0
    } finally { if ($response) { $response.Dispose() } }
}

if ($Action -eq 'path') {
    $directory=$env:DSH_BRIDGE_CODEX_BIN
    if (-not [IO.Path]::IsPathRooted($directory) -or -not (Test-Path -LiteralPath (Join-Path $directory 'codex.exe') -PathType Leaf) -or $directory.Contains(';')) { throw 'Invalid CLI directory' }
    $previous=[Environment]::GetEnvironmentVariable('Path','User')
    $entries=@($previous -split ';' | Where-Object { $_ -and [Environment]::ExpandEnvironmentVariables($_).Trim('"').TrimEnd('\') -ine $directory.TrimEnd('\') })
    $updated=(@($directory)+$entries) -join ';'
    if ($updated -ne $previous) {
        Save-Previous 'Path' $previous
        [Environment]::SetEnvironmentVariable('Path',$updated,'User')
        Notify-Environment
    }
    @{ changed=($updated -ne $previous) } | ConvertTo-Json -Compress
    exit 0
}
if ($Action -eq 'proxy') {
    $proxy=Manual-Proxy
    if (-not $proxy) { throw 'No supported active system manual proxy' }
    $changed=$false
    if (-not (Persistent-Value 'ALL_PROXY') -and -not (Persistent-Value 'HTTP_PROXY') -and -not (Persistent-Value 'HTTPS_PROXY')) {
        foreach ($name in @('HTTP_PROXY','HTTPS_PROXY')) {
            Save-Previous $name ([Environment]::GetEnvironmentVariable($name,'User'))
            [Environment]::SetEnvironmentVariable($name,$proxy,'User')
        }
        if (-not (Persistent-Value 'NO_PROXY')) {
            Save-Previous 'NO_PROXY' ([Environment]::GetEnvironmentVariable('NO_PROXY','User'))
            [Environment]::SetEnvironmentVariable('NO_PROXY','localhost,127.0.0.1,::1','User')
        }
        $changed=$true; Notify-Environment
    }
    @{ changed=$changed } | ConvertTo-Json -Compress
    exit 0
}

$processHome=if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
Refresh-TerminalEnvironment
$result=@{ powershell=$PSVersionTable.PSVersion.ToString(); arch=[Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString(); os=[Environment]::OSVersion.Version.ToString() }
$result.node=Version-Of 'node.exe' '^v\d+\.\d+\.\d+$'
$result.npm=Version-Of 'npm.cmd' '^\d+\.\d+\.\d+$'
$result.git=Version-Of 'git.exe' '^git version \d+\.\d+\.\d+[^\r\n]*$'
$result.tar=Version-Of 'tar.exe' '^bsdtar \d+\.\d+\.\d+[^\r\n]*'
$result.terminalPowerShell=Version-Of 'codex' '^codex-cli \d+\.\d+\.\d+(?:[+-][\w.-]+)?$'
$terminalCommand = Get-Command codex -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
$result.terminalDirect = [bool]($terminalCommand -and [IO.Path]::GetExtension($terminalCommand.Source) -eq '.exe')
$result.terminalCmd=$null
try {
    $cmdCandidate = & "$env:SystemRoot\System32\where.exe" codex 2>$null | Select-Object -First 1
    if ($cmdCandidate -and (Console-Executable $cmdCandidate)) {
        $output=(& "$env:SystemRoot\System32\cmd.exe" /d /c 'codex --version' 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and $output -match '^codex-cli \d+\.\d+\.\d+(?:[+-][\w.-]+)?$') { $result.terminalCmd=$Matches[0] }
        $result.terminalDirect = $result.terminalDirect -and [IO.Path]::GetExtension($cmdCandidate) -eq '.exe'
    }
} catch { }
$homeDir=if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$result.sameHome=$false
if ([IO.Path]::IsPathRooted($processHome) -and [IO.Path]::IsPathRooted($homeDir)) {
    $result.sameHome=([IO.Path]::GetFullPath($processHome).TrimEnd('\') -ieq [IO.Path]::GetFullPath($homeDir).TrimEnd('\'))
}
$installDir=Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin'
$result.homeWritable=Writable-Directory $homeDir
$result.installWritable=Writable-Directory $installDir
$result.tempWritable=Writable-Directory ([IO.Path]::GetTempPath())
$result.stateWritable=Writable-Directory $env:DSH_BRIDGE_STATE_DIR
$result.freeBytes=$null
try {
    $roots=@([IO.Path]::GetPathRoot($installDir),[IO.Path]::GetPathRoot($homeDir),[IO.Path]::GetPathRoot([IO.Path]::GetTempPath())) | Select-Object -Unique
    $free=@($roots | ForEach-Object { (New-Object IO.DriveInfo($_)).AvailableFreeSpace })
    $result.freeBytes=($free | Measure-Object -Minimum).Minimum
} catch { }
$result.systemProxy=[bool](Manual-Proxy)
$result.terminalProxy=[bool]($env:HTTPS_PROXY -or $env:HTTP_PROXY -or $env:ALL_PROXY)
$result.installNetwork=Network-Status 'https://chatgpt.com/codex/install.ps1' $true
$result.releaseNetwork=Network-Status 'https://releases.openai.com/codex/channels/latest' $true
$result.terminalNetwork=Network-Status 'https://chatgpt.com/' $false
$result.authNetwork=Network-Status 'https://auth.openai.com/' $false
$result | ConvertTo-Json -Compress
