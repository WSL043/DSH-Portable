Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:OfficialPublisher = 'Hangzhou DeepSeek Artificial Intelligence Co., Ltd.'
$script:OfficialInstallerPrefix = '/dsh-desk/bin/win-x64/'
$script:PortableProxyMode = 'system'
$script:PortableProxyUrl = ''
$script:ReleaseDownloadPrefix = '^https://github\.com/WSL043/DSH-Portable(?:-Updates)?/releases/download/'

function Set-PortableHttpProxy([string]$Mode = 'system', [string]$Url = '') {
    $m = if ([string]::IsNullOrWhiteSpace($Mode)) { 'system' } else { $Mode.Trim().ToLowerInvariant() }
    if ($m -notin @('system', 'custom', 'direct')) { throw 'Unsupported portable HTTP proxy mode' }
    if ($m -eq 'custom') {
        $u = $null
        $trimmed = if ($null -eq $Url) { '' } else { $Url.Trim() }
        if ([string]::IsNullOrEmpty($trimmed) -or $trimmed -match '\s' -or -not [Uri]::TryCreate($trimmed, [UriKind]::Absolute, [ref]$u) -or $u.Scheme -notin @('http', 'https') -or [string]::IsNullOrEmpty($u.Host) -or $u.Query -or $u.Fragment) {
            throw 'Invalid custom HTTP proxy URL'
        }
        $script:PortableProxyMode = 'custom'
        $script:PortableProxyUrl = $u.AbsoluteUri.TrimEnd('/')
    } else {
        $script:PortableProxyMode = $m
        $script:PortableProxyUrl = ''
    }
}

function Set-RequestProxy($Request) {
    if ($null -eq $Request) { return }
    if ($script:PortableProxyMode -eq 'direct' -or $Request.RequestUri.IsLoopback) {
        $Request.Proxy = $null
    } elseif ($script:PortableProxyMode -eq 'custom' -and -not [string]::IsNullOrEmpty($script:PortableProxyUrl)) {
        $Request.Proxy = [Net.WebProxy]::new($script:PortableProxyUrl, $true)
    }
}

function Resolve-IndexMirrorUrls([string]$IndexUrl, [string]$CustomMirror = '') {
    Assert-FeedUrl $IndexUrl
    $trimmed = if ($null -eq $CustomMirror) { '' } else { $CustomMirror.Trim() }
    if ([string]::IsNullOrEmpty($trimmed) -or $trimmed -match '^(?i)(off|none|0|false)$') { return @($IndexUrl) }
    $first = ($trimmed -split ',')[0].Trim()
    if ([string]::IsNullOrEmpty($first)) { return @($IndexUrl) }
    $normalized = if ($first.EndsWith('/')) { $first } else { $first + '/' }
    try { Assert-FeedUrl $normalized } catch { return @($IndexUrl) }
    $canMirror = ($IndexUrl -match $script:ReleaseDownloadPrefix) -or ($env:DSH_PORTABLE_TEST_ALLOW_LOCAL_FEED -ceq '1' -and ([Uri]$IndexUrl).Scheme -ceq 'http' -and ([Uri]$IndexUrl).Host -ceq '127.0.0.1')
    if (-not $canMirror) { return @($IndexUrl) }
    $mirrored = $normalized + $IndexUrl
    if ($mirrored -ceq $IndexUrl) { return @($IndexUrl) }
    return @($mirrored, $IndexUrl)
}

function Assert-PlainPath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { throw 'Empty path is not allowed' }
    $current = [IO.Path]::GetFullPath($Path)
    while ($current) {
        if (Test-Path -LiteralPath $current) {
            if ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected path is not supported' }
        }
        $current = [IO.Path]::GetDirectoryName($current)
    }
}

function Assert-FeedUrl([string]$Url) {
    $uri = $null
    if ([string]::IsNullOrWhiteSpace($Url) -or $Url -match '\s' -or $Url.Contains('"') -or $Url.Contains("'") -or $Url.Contains('#') -or -not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri) -or $uri.UserInfo) { throw 'Invalid update feed URL' }
    if ($uri.Scheme -ceq 'https' -and $uri.Port -eq 443) { return }
    $localAllowed = $env:DSH_PORTABLE_TEST_ALLOW_LOCAL_FEED -ceq '1' -and $uri.Scheme -ceq 'http' -and $uri.Host -ceq '127.0.0.1' -and $uri.Port -gt 0
    if (-not $localAllowed) { throw 'Update feed must use HTTPS (local loopback requires the explicit test switch)' }
}

function Read-BoundedHttpText([string]$Url) {
    # The production index lives in a GitHub Release, whose download URL answers with a redirect to GitHub's asset hosts.
    # Follow at most three redirects, each one HTTPS on a GitHub host (or the loopback test feed), and cap the body at 1 MiB.
    $initialUri = $null
    $null = [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$initialUri)
    $current = $Url
    for ($hop = 0; $hop -le 3; $hop++) {
        Assert-FeedUrl $current
        $uri = [Uri]$current
        $sameHttpsMirrorHost = $null -ne $initialUri -and $initialUri.Scheme -ceq 'https' -and $uri.Host -ceq $initialUri.Host
        if ($hop -gt 0 -and $uri.Scheme -ceq 'https' -and -not $sameHttpsMirrorHost -and $uri.Host -cne 'github.com' -and -not $uri.Host.EndsWith('.githubusercontent.com', [StringComparison]::Ordinal)) { throw 'Index redirect left the allowed GitHub hosts' }
        $request = [Net.HttpWebRequest]::Create($current); Set-RequestProxy $request; $request.AllowAutoRedirect = $false; $request.Timeout = 15000; $request.ReadWriteTimeout = 15000
        try { $response = $request.GetResponse() } catch [Net.WebException] { if ($null -eq $_.Exception.Response) { throw }; $response = $_.Exception.Response }
        try {
            $status = [int]$response.StatusCode
            if ($status -in 301, 302, 303, 307, 308) {
                $location = [string]$response.Headers['Location']
                if ([string]::IsNullOrWhiteSpace($location)) { throw 'Index redirect has no location' }
                $next = $null
                if (-not [Uri]::TryCreate($uri, $location, [ref]$next)) { throw 'Index redirect location is invalid' }
                $current = $next.AbsoluteUri
                continue
            }
            if ($status -ne 200 -or $response.ContentLength -gt 1048576) { throw 'Index response is invalid or too large' }
            $reader = New-Object IO.StreamReader($response.GetResponseStream(), [Text.Encoding]::UTF8)
            try {
                $text = New-Object Text.StringBuilder
                $buffer = New-Object char[] 4096
                while (($count = $reader.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($text.Length + $count -gt 1048576) { throw 'Index response is too large' }
                    $null = $text.Append($buffer, 0, $count)
                }
                return $text.ToString()
            } finally { $reader.Dispose() }
        } finally { $response.Dispose() }
    }
    throw 'Index redirected too many times'
}

function Assert-Candidate($Candidate) {
    if ($Candidate.version -notmatch '^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?$') { throw 'Unsupported official version' }
    $rawUrl = [string]$Candidate.installerUrl
    $uri = $null
    if ($rawUrl.IndexOf('?') -ge 0 -or $rawUrl.IndexOf('#') -ge 0 -or $rawUrl -match '^[a-z][a-z0-9+.-]*://[^/]*@' -or -not [Uri]::TryCreate($rawUrl, [UriKind]::Absolute, [ref]$uri) -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or -not $uri.AbsolutePath.StartsWith($script:OfficialInstallerPrefix, [StringComparison]::Ordinal)) { throw 'Untrusted installer URL' }
    $officialUrl = $uri.Scheme -ceq 'https' -and $uri.Host -ceq 'download.deepseek.com' -and $uri.Port -eq 443
    $testLocalUrl = $env:DSH_PORTABLE_TEST_ALLOW_LOCAL_INSTALLER -ceq '1' -and $uri.Scheme -ceq 'http' -and $uri.Host -ceq '127.0.0.1' -and $uri.Port -gt 0
    if (-not $officialUrl -and -not $testLocalUrl) { throw 'Untrusted installer URL' }
    if ([Convert]::FromBase64String([string]$Candidate.sha512).Length -ne 64 -or [long]$Candidate.size -lt 1000000 -or [long]$Candidate.size -gt 2147483648) { throw 'Invalid official package identity' }
}

function Compare-OfficialVersion([string]$Left, [string]$Right) {
    $a = $Left.Split('-', 2)
    $b = $Right.Split('-', 2)
    $aBase = $a[0].Split('.')
    $bBase = $b[0].Split('.')
    for ($i = 0; $i -lt 3; $i++) {
        $base = ([Numerics.BigInteger]::Parse($aBase[$i])).CompareTo([Numerics.BigInteger]::Parse($bBase[$i]))
        if ($base -ne 0) { return $base }
    }
    if ($a.Count -eq 1 -or $b.Count -eq 1) { return $b.Count.CompareTo($a.Count) }

    $aPre = $a[1].Split('.')
    $bPre = $b[1].Split('.')
    for ($i = 0; $i -lt [Math]::Min($aPre.Count, $bPre.Count); $i++) {
        $x = $aPre[$i]; $y = $bPre[$i]
        if ($x -ceq $y) { continue }
        $xNumeric = $x -match '^[0-9]+$'; $yNumeric = $y -match '^[0-9]+$'
        if ($xNumeric -and $yNumeric) {
            return ([Numerics.BigInteger]::Parse($x)).CompareTo([Numerics.BigInteger]::Parse($y))
        } elseif ($xNumeric -ne $yNumeric) {
            if ($xNumeric) { return -1 }
            return 1
        }
        return [string]::CompareOrdinal($x, $y)
    }
    return $aPre.Count.CompareTo($bPre.Count)
}

function Get-AcceptedIndexCandidate($Index, [string]$RequestedVersion) {
    if ($null -eq $Index.versions -or $Index.versions.Count -gt 100) { throw 'Accepted index has an invalid versions list' }
    $seen = @{}; $found = $null
    foreach ($entry in $Index.versions) {
        Assert-Candidate $entry
        $candidateVersion = [string]$entry.version
        if ($seen.ContainsKey($candidateVersion)) { throw 'Accepted index contains duplicate versions' }
        $seen[$candidateVersion] = $true
        if ($candidateVersion -ceq $RequestedVersion) { $found = $entry }
    }
    if ($null -eq $found) { throw 'Requested version is absent from the accepted index' }
    return $found
}

function Get-LatestAcceptedIndexCandidate($Index, [string]$Channel = '') {
    if ($null -eq $Index.versions -or $Index.versions.Count -lt 1 -or $Index.versions.Count -gt 100) { throw 'Accepted index has an invalid versions list' }
    $seen = @{}
    $best = $null
    foreach ($entry in $Index.versions) {
        Assert-Candidate $entry
        $version = [string]$entry.version
        if ($seen.ContainsKey($version)) { throw 'Accepted index contains duplicate versions' }
        $seen[$version] = $entry
        if ($null -eq $best -or (Compare-OfficialVersion $version ([string]$best.version)) -gt 0) {
            $best = $entry
        }
    }
    if ($Channel -in @('stable', 'nightly')) {
        $pointerProp = $Channel + 'Version'
        $pointerVal = if ($Index -is [System.Collections.IDictionary]) {
            if ($Index.Contains($pointerProp)) { [string]$Index[$pointerProp] } else { '' }
        } elseif ($null -ne $Index.PSObject -and $null -ne $Index.PSObject.Properties[$pointerProp]) {
            [string]$Index.$pointerProp
        } else { '' }
        if (-not [string]::IsNullOrWhiteSpace($pointerVal)) {
            if (-not $seen.ContainsKey($pointerVal)) { throw "Accepted index $Channel version is missing from versions" }
            return $seen[$pointerVal]
        }
    }
    return $best
}

# Preserve Get-FileHash -LiteralPath semantics while coalescing large-file reads.
function Get-PortableFileDigest([string]$Path, [ValidateSet('SHA256', 'SHA512')][string]$Algorithm) {
    $file = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    $stream = $null; $hash = $null
    try {
        $info = [IO.FileInfo]::new($file)
        $length = $info.Length
        if ($info.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected digest file is not supported' }
        $bufferSize = if ($length -ge 1048576) { 1048576 } else { 4096 }
        $stream = [IO.FileStream]::new($file, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read, $bufferSize, [IO.FileOptions]::SequentialScan)
        $hash = if ($Algorithm -eq 'SHA256') { [Security.Cryptography.SHA256]::Create() } else { [Security.Cryptography.SHA512]::Create() }
        return [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '')
    } finally {
        if ($hash) { $hash.Dispose() }
        if ($stream) { $stream.Dispose() }
    }
}

function Assert-Publisher([string]$File) {
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) -cne $script:OfficialPublisher) { throw 'Official signature validation failed' }
}

function Assert-Installer([string]$File, $Candidate) {
    Assert-Candidate $Candidate
    Assert-PlainPath $File
    if ((Get-Item -LiteralPath $File).Length -ne [long]$Candidate.size) { throw 'Installer size mismatch' }
    $actual = (Get-PortableFileDigest $File 'SHA512')
    $expected = [BitConverter]::ToString([Convert]::FromBase64String([string]$Candidate.sha512)).Replace('-', '')
    if ($actual -cne $expected) { throw 'Installer digest mismatch' }
    Assert-Publisher $File
}

function Receive-OfficialInstallerBytes([string]$Destination, $Candidate, [scriptblock]$Progress, [string]$CancelFile) {
    Assert-Candidate $Candidate
    Assert-PlainPath $Destination
    if (Test-Path -LiteralPath $Destination) { throw 'Download destination already exists' }
    $partial = $Destination + '.part'
    Assert-PlainPath $partial
    if (Test-Path -LiteralPath $partial) {
        if ((Get-Item -LiteralPath $partial).Length -gt [long]$Candidate.size) { Remove-Item -LiteralPath $partial -Force }
    }
    if ((Test-Path -LiteralPath $partial) -and (Get-Item -LiteralPath $partial).Length -eq [long]$Candidate.size) {
        if ($Progress) { & $Progress ([long]$Candidate.size) ([long]$Candidate.size) }
        $actual = (Get-PortableFileDigest $partial 'SHA512')
        $expected = [BitConverter]::ToString([Convert]::FromBase64String([string]$Candidate.sha512)).Replace('-', '')
        if ($actual -cne $expected) { Remove-Item -LiteralPath $partial -Force; throw 'Installer digest mismatch; partial download discarded' }
        return $partial
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $restarted = $false
    while ($true) {
        if ($CancelFile -and (Test-Path -LiteralPath $CancelFile)) { throw 'Installation cancelled' }
        $offset = if (Test-Path -LiteralPath $partial) { [long](Get-Item -LiteralPath $partial).Length } else { 0L }
        $request = [Net.HttpWebRequest]::Create([string]$Candidate.installerUrl)
        Set-RequestProxy $request
        $request.AllowAutoRedirect = $false; $request.Timeout = 15000; $request.ReadWriteTimeout = 15000
        if ($offset -gt 0) { $request.AddRange($offset) }
        $responseFailure = $null
        try { $response = $request.GetResponse() } catch [Net.WebException] { if ($null -eq $_.Exception.Response) { throw }; $responseFailure = $_.Exception; $response = $_.Exception.Response }
        try {
            $code = [int]$response.StatusCode
            if ($code -in @(408, 429, 500, 502, 503, 504)) {
                $temporaryFailure = [Net.WebException]::new("Temporary installer response (HTTP $code).", $responseFailure, [Net.WebExceptionStatus]::ProtocolError, $response)
                # .NET Framework clears Response.StatusCode when finally disposes it.
                $temporaryFailure.Data['DshPortableInstallerHttpStatus'] = $code
                throw $temporaryFailure
            }
            if ($offset -gt 0 -and ($code -eq 200 -or $code -eq 416)) {
                if ($restarted) { throw 'Installer server did not honor a clean restart' }
                Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
                $restarted = $true
                continue
            }
            if (($offset -eq 0 -and $code -ne 200) -or ($offset -gt 0 -and $code -ne 206)) { throw 'Unexpected installer response; redirects require review' }
            if ($code -eq 206) {
                $range = [Regex]::Match([string]$response.Headers['Content-Range'], '^bytes (\d+)-(\d+)/(\d+)$')
                if (-not $range.Success -or [long]$range.Groups[1].Value -ne $offset -or [long]$range.Groups[3].Value -ne [long]$Candidate.size) { throw 'Installer server returned an invalid byte range' }
            }
            $inputStream = $response.GetResponseStream()
            $mode = if ($offset -gt 0) { [IO.FileMode]::Append } else { [IO.FileMode]::CreateNew }
            $outputStream = [IO.File]::Open($partial, $mode, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try {
                [byte[]]$buffer = New-Object byte[] 131072; [long]$total = $offset; $deadline = [DateTime]::UtcNow.AddMinutes(15); $lastProgress = [DateTime]::MinValue
                while (($length = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                    if ($CancelFile -and (Test-Path -LiteralPath $CancelFile)) { throw 'Installation cancelled' }
                    $total += $length
                    if ($total -gt [long]$Candidate.size -or [DateTime]::UtcNow -gt $deadline) { throw 'Download exceeded bounds' }
                    $outputStream.Write($buffer, 0, $length)
                    if ($Progress -and ([DateTime]::UtcNow - $lastProgress).TotalMilliseconds -ge 300) { & $Progress $total ([long]$Candidate.size); $lastProgress = [DateTime]::UtcNow }
                }
                $outputStream.Flush($true)
            } finally { $outputStream.Dispose(); $inputStream.Dispose() }
        } finally { $response.Dispose() }
        break
    }
    if ($CancelFile -and (Test-Path -LiteralPath $CancelFile)) { throw 'Installation cancelled' }
    $actualSize = (Get-Item -LiteralPath $partial).Length
    if ($actualSize -ne [long]$Candidate.size) { throw 'Download is incomplete; retry will resume the partial file' }
    if ($Progress) { & $Progress $actualSize ([long]$Candidate.size) }
    $actual = (Get-PortableFileDigest $partial 'SHA512')
    $expected = [BitConverter]::ToString([Convert]::FromBase64String([string]$Candidate.sha512)).Replace('-', '')
    if ($actual -cne $expected) { Remove-Item -LiteralPath $partial -Force; throw 'Installer digest mismatch; partial download discarded' }
    if ($Progress) { & $Progress ([long]$Candidate.size) ([long]$Candidate.size) }
    return $partial
}

function Get-OfficialInstaller([string]$Destination, $Candidate, [scriptblock]$Progress, [string]$CancelFile) {
    Assert-Candidate $Candidate
    Assert-PlainPath $Destination
    if (Test-Path -LiteralPath $Destination) {
        try { Assert-Installer $Destination $Candidate; if ($Progress) { & $Progress ([long]$Candidate.size) ([long]$Candidate.size) }; return $Destination }
        catch { Remove-Item -LiteralPath $Destination -Force }
    }
    $partial = Receive-OfficialInstallerBytes $Destination $Candidate $Progress $CancelFile
    try {
        Assert-Publisher $partial
        [IO.File]::Move($partial, $Destination)
        return $Destination
    } catch {
        if (Test-Path -LiteralPath $partial) { Remove-Item -LiteralPath $partial -Force }
        throw
    }
}

function Assert-Archive([string]$Archive, [string]$SevenZip) {
    $listing = @(& $SevenZip l -slt $Archive)
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect official archive' }
    $started = $false
    foreach ($line in $listing) {
        if ($line -match '^-{5,}$') { $started = $true; continue }
        if (-not $started) { continue }
        if ($line -match '^(Symbolic Link|Hard Link) = .+' -or $line -match '^Attributes = .*\bl') { throw 'Linked archive entry' }
        if ($line -match '^Path = (.+)$') {
            $entry = $Matches[1]
            Assert-ArchiveEntryPath $entry
        }
    }
}

function Assert-ArchiveEntryPath([string]$Entry) {
    if ([string]::IsNullOrWhiteSpace($Entry) -or [IO.Path]::IsPathRooted($Entry) -or $Entry -match '^[A-Za-z]:' -or $Entry.Contains(':') -or $Entry -match '(^|[\\/])\.\.([\\/]|$)' -or $Entry -match '[. ]([\\/]|$)' -or $Entry -match '[. ]$') { throw 'Unsafe official archive entry' }
}

function Get-VersionRetentionPlan([string[]]$VersionNames, [string]$Current, [string]$Previous) {
    $keep = @($Current, $Previous) | Where-Object { $_ }
    return @($VersionNames | Where-Object { $_ -match '^\d+\.\d+\.\d+(?:-[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*)?$' -and $_ -notin $keep })
}

# Bind ownership to the complete installed tree, including empty directories. A version-like
# directory name or an old receipt alone does not authorize deleting user-added/changed files.
# Official Desktop 0.3.0-rc.3+ enables Computer Use by default, whose shared Windows helper
# (NativeExceptionLog.cs) appends dsh-cua-windows.log beside dsh-cua-windows.exe under
# resources/app.asar.unpacked. Ignore only that exact regular-file path after reparse checks.
function Test-IgnoredOfficialRuntimePayloadFile([string]$RelativePath) {
    return $RelativePath -match '^resources/app\.asar\.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-(?:x64|arm64)/dsh-cua-windows\.log$'
}

function Get-PortablePayloadTreeHash([string]$Path) {
    Assert-PlainPath $Path
    $root = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    if (-not [IO.Directory]::Exists($root)) { throw 'Payload directory is missing' }
    $prefix = $root + '\'
    $prefixLen = $prefix.Length
    $pending = New-Object 'System.Collections.Generic.Stack[IO.DirectoryInfo]'
    $records = New-Object 'System.Collections.Generic.List[string]'
    $pending.Push([IO.DirectoryInfo]::new($root))
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        while ($pending.Count -gt 0) {
            $dirInfo = $pending.Pop()
            foreach ($entry in $dirInfo.EnumerateFileSystemInfos()) {
                $attrs = $entry.Attributes
                if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'Payload inventory encountered a reparse point' }
                $fullName = $entry.FullName
                if (-not $fullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Payload inventory escaped its directory' }
                $relative = $fullName.Substring($prefixLen).Replace('\', '/')
                if ($attrs -band [IO.FileAttributes]::Directory) {
                    $records.Add('d|' + $relative)
                    $pending.Push([IO.DirectoryInfo]$entry)
                } else {
                    if (Test-IgnoredOfficialRuntimePayloadFile $relative) { continue }
                    $fileInfo = [IO.FileInfo]$entry
                    $bufSize = if ($fileInfo.Length -ge 1048576) { 1048576 } else { 4096 }
                    $stream = [IO.FileStream]::new($fullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read, $bufSize, [IO.FileOptions]::SequentialScan)
                    try {
                        $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
                    } finally { $stream.Dispose() }
                    $records.Add('f|' + $relative + '|' + $digest)
                }
            }
        }
        $lines = $records.ToArray()
        [Array]::Sort($lines, [StringComparer]::Ordinal)
        return [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes([String]::Join("`n", $lines)))).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Dispose() }
}

function Remove-OwnedOlderPayloads([string]$AppRoot, [string]$ReceiptRoot, [string]$Current, [string]$Previous) {
    Assert-PlainPath $AppRoot; Assert-PlainPath $ReceiptRoot
    $result = @{ removed=@(); preserved=@(); deferred=@() }
    $names = @((Get-ChildItem -LiteralPath $AppRoot -Directory -Force -ErrorAction Stop).Name)
    foreach ($name in Get-VersionRetentionPlan $names $Current $Previous) {
        $directory = Join-Path $AppRoot $name
        $receiptPath = Join-Path $ReceiptRoot ($name + '.json')
        try {
            Assert-PlainPath $receiptPath
            if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { $result.preserved += $name; continue }
            $receipt = Get-Content -LiteralPath $receiptPath -Raw -ErrorAction Stop | ConvertFrom-Json
            if ($receipt.version -cne $name -or $null -eq $receipt.PSObject.Properties['payloadTreeSha256'] -or [string]$receipt.payloadTreeSha256 -cnotmatch '^[0-9a-f]{64}$') { $result.preserved += $name; continue }
            if ((Get-PortablePayloadTreeHash $directory) -cne [string]$receipt.payloadTreeSha256) { $result.preserved += $name; continue }
            # A reader may allow hashing but forbid deletion. Detect existing sharing locks
            # before removing any file, otherwise a partial tree can no longer match its receipt.
            # This is a quiescence preflight, not protection against concurrent local mutation.
            $probes = New-Object 'System.Collections.Generic.List[System.IDisposable]'
            try {
                foreach ($file in Get-ChildItem -LiteralPath $directory -Recurse -File -Force -ErrorAction Stop) {
                    Assert-PlainPath $file.FullName
                    $probes.Add([IO.File]::Open($file.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None))
                }
            } finally { foreach ($probe in $probes) { $probe.Dispose() } }
            Remove-PortableScratch $directory $AppRoot
            Remove-Item -LiteralPath $receiptPath -Force -ErrorAction Stop
            $result.removed += $name
        } catch { $result.deferred += $name }
    }
    return $result
}

function Assert-PlainTree([string]$Path) {
    Assert-PlainPath $Path
    foreach ($entry in Get-ChildItem -LiteralPath $Path -Recurse -Force) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected extracted reparse point' }
        if (-not $entry.FullName.StartsWith([IO.Path]::GetFullPath($Path).TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Extracted path escaped destination' }
    }
}

function Get-AsarVersion([string]$File) {
    $stream = [IO.File]::OpenRead($File); $reader = New-Object IO.BinaryReader($stream)
    try {
        if ($reader.ReadUInt32() -ne 4) { throw 'Unsupported ASAR header' }
        $headerSize = $reader.ReadUInt32(); $null = $reader.ReadUInt32(); $jsonSize = $reader.ReadUInt32()
        if ($headerSize -gt 20971520 -or $jsonSize -gt $headerSize -or $jsonSize -lt 2) { throw 'Invalid ASAR index' }
        $header = [Text.Encoding]::UTF8.GetString($reader.ReadBytes($jsonSize)) | ConvertFrom-Json
        $entry = $header.files.'package.json'
        if ($entry.size -gt 1048576 -or $entry.size -lt 2 -or [long]$entry.offset -lt 0) { throw 'Invalid ASAR package metadata' }
        $null = $stream.Seek(8 + [long]$headerSize + [long]$entry.offset, [IO.SeekOrigin]::Begin)
        $manifest = [Text.Encoding]::UTF8.GetString($reader.ReadBytes($entry.size)) | ConvertFrom-Json
        return [string]$manifest.version
    } finally { $reader.Dispose(); $stream.Dispose() }
}

function Rewrite-AppUpdateYml([string]$Source, [string]$FeedUrl, [string]$CacheDirName) {
    Assert-FeedUrl $FeedUrl
    if (-not $FeedUrl.EndsWith('/')) { throw 'Generic update feed URL must end with a slash' }
    if ($CacheDirName -notmatch '^[A-Za-z0-9._@-]{1,100}$' -or $CacheDirName -in @('.', '..')) { throw 'Invalid updater cache directory name' }
    $cacheScalar = $CacheDirName
    if ($CacheDirName.StartsWith('@')) { $cacheScalar = '"' + $CacheDirName + '"' }
    $lines = $Source -replace "`r`n?", "`n" -split "`n"; $keys = @{}
    for ($i = 0; $i -lt $lines.Length; $i++) { if ($lines[$i] -match '^([A-Za-z][A-Za-z0-9_-]*):(?:\s.*)?$') { $key = $Matches[1]; if ($keys.ContainsKey($key)) { throw 'Duplicate update configuration key' }; $keys[$key] = $i } }
    foreach ($required in @('provider', 'url', 'channel')) { if (-not $keys.ContainsKey($required)) { throw 'Official app-update.yml contract changed' } }
    if ($lines[$keys.provider] -notmatch '^provider:\s*generic\s*$') { throw 'Official update provider is not generic' }
    $output = New-Object 'System.Collections.Generic.List[string]'
    for ($i = 0; $i -lt $lines.Length; $i++) {
        if ($lines[$i] -match '^publisherName:') { while ($i + 1 -lt $lines.Length -and $lines[$i + 1] -match '^\s+') { $i++ }; continue }
        if ($lines[$i] -match '^url:') { $output.Add('url: ' + $FeedUrl) }
        elseif ($lines[$i] -match '^updaterCacheDirName:') { $output.Add('updaterCacheDirName: ' + $cacheScalar) }
        else { $output.Add($lines[$i]) }
    }
    if (-not $keys.ContainsKey('updaterCacheDirName')) { $output.Add('updaterCacheDirName: ' + $cacheScalar) }
    $result = (($output -join "`n").TrimEnd("`n") + "`n")
    if ($result -notmatch '(?m)^provider: generic$' -or $result -notmatch ('(?m)^url: ' + [Regex]::Escape($FeedUrl) + '$') -or $result -match '(?m)^publisherName:') { throw 'Could not rewrite app-update.yml safely' }
    return $result
}

function Expand-OfficialPayload([string]$Installer, $Candidate, [string]$Output, [string]$SevenZip, [string]$FeedUrl, [string]$CacheDirName) {
    Assert-Installer $Installer $Candidate; Assert-PlainPath $Output
    if (Test-Path -LiteralPath $Output) { throw 'Use a fresh payload destination' }
    if (-not (Test-Path -LiteralPath $SevenZip -PathType Leaf)) { throw '7-Zip is required to extract the official NSIS package' }
    $outer = $Output + '.outer'; $inner = Join-Path $outer '$PLUGINSDIR/app-64.7z'; $verify = $Output + '.verify'
    if (Test-Path $outer) { throw 'Outer extraction staging already exists' }
    try {
        Assert-Archive $Installer $SevenZip
        & $SevenZip x $Installer "-o$outer" '-y' '$PLUGINSDIR/app-64.7z' | Out-Null
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $inner)) { throw 'Official NSIS payload layout changed' }
        Assert-Archive $inner $SevenZip
        & $SevenZip x $inner "-o$Output" '-y' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Official application extraction failed' }
        Assert-PlainTree $Output
        $exe = Join-Path $Output 'DeepSeek Harness.exe'; $asar = Join-Path $Output 'resources/app.asar'; $yml = Join-Path $Output 'resources/app-update.yml'
        foreach ($required in @($exe, $asar, $yml)) { if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw 'Official application payload is incomplete' } }
        Assert-Publisher $exe
        if ((Get-AsarVersion $asar) -cne [string]$Candidate.version) { throw 'Official desktop version does not match the index' }
        $asarHash = (Get-PortableFileDigest $asar 'SHA256').ToLowerInvariant()
        New-Item -ItemType Directory -Path $verify | Out-Null
        & $SevenZip x $inner "-o$verify" '-y' 'resources/app.asar' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not independently verify the packaged ASAR' }
        $verifiedAsar = Join-Path $verify 'resources/app.asar'
        Assert-PlainPath $verifiedAsar
        if (-not (Test-Path $verifiedAsar) -or (Get-PortableFileDigest $verifiedAsar 'SHA256').ToLowerInvariant() -cne $asarHash) { throw 'Extracted ASAR differs from official installer contents' }
        $originalConfig = [IO.File]::ReadAllText($yml, [Text.Encoding]::UTF8)
        $originalConfigHash = (Get-PortableFileDigest $yml 'SHA256').ToLowerInvariant()
        $rewritten = Rewrite-AppUpdateYml $originalConfig $FeedUrl $CacheDirName
        [IO.File]::WriteAllText($yml, $rewritten, (New-Object Text.UTF8Encoding($false)))
        $rewrittenHash = (Get-PortableFileDigest $yml 'SHA256').ToLowerInvariant()
        return [pscustomobject]@{ version=[string]$Candidate.version; installerSha512=[string]$Candidate.sha512; installerSize=[long]$Candidate.size; appAsarSha256=$asarHash; officialExeSha256=(Get-PortableFileDigest $exe 'SHA256').ToLowerInvariant(); appUpdateYmlOriginalSha256=$originalConfigHash; appUpdateYmlPortableSha256=$rewrittenHash; allowedModifiedFiles=@('resources/app-update.yml'); payloadTreeSha256=(Get-PortablePayloadTreeHash $Output) }
    } finally {
        $scratchBoundary = Split-Path -Parent $Output
        foreach ($scratch in @($outer, $verify)) { if (Test-Path -LiteralPath $scratch) { Remove-PortableScratch $scratch $scratchBoundary } }
    }
}

function Remove-PortableScratch([string]$Path, [string]$Boundary) {
    $resolved = [IO.Path]::GetFullPath($Path); $parent = [IO.Path]::GetFullPath($Boundary).TrimEnd('\') + '\'
    if (-not $resolved.StartsWith($parent, [StringComparison]::OrdinalIgnoreCase)) { throw 'Cleanup escaped managed directory' }
    Assert-PlainPath $resolved
    if (-not (Test-Path -LiteralPath $resolved)) { return }
    foreach ($entry in Get-ChildItem -LiteralPath $resolved -Recurse -Force) { if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Cleanup encountered a reparse point' } }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}


# The offline source is the existing accepted-index format. It supplies package identity,
# never publication/security qualification, and has no network fallback.
function Read-LocalAcceptedIndex([string]$Path) {
    Assert-PlainPath $Path
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'Local accepted index is missing' }
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $snapshot = New-Object IO.MemoryStream
    try {
        if ($stream.Length -gt 1048576) { throw 'Local accepted index is too large' }
        $buffer = New-Object byte[] 4096
        while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            if ($snapshot.Length + $count -gt 1048576) { throw 'Local accepted index is too large' }
            $snapshot.Write($buffer, 0, $count)
        }
        $text = [Text.UTF8Encoding]::new($false, $true).GetString($snapshot.ToArray()).TrimStart([char]0xfeff)
        return ($text | ConvertFrom-Json)
    } finally { $snapshot.Dispose(); $stream.Dispose() }
}

function Assert-ReceiptedPayload([string]$Path, $Receipt, [string]$Version) {
    Assert-PlainPath $Path
    if ($null -eq $Receipt -or $Receipt.version -cne $Version -or $null -eq $Receipt.PSObject.Properties['payloadTreeSha256'] -or [string]$Receipt.payloadTreeSha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Payload ownership receipt is missing or invalid' }
    foreach ($required in @('DeepSeek Harness.exe', 'resources/app.asar')) {
        if (-not (Test-Path -LiteralPath (Join-Path $Path $required) -PathType Leaf)) { throw 'Receipted payload is incomplete' }
    }
    if ((Get-PortablePayloadTreeHash $Path) -cne [string]$Receipt.payloadTreeSha256) { throw 'Payload tree does not match its ownership receipt' }
}


function Get-AcceptedInstallerCandidate($Index, [string]$Installer) {
    Assert-PlainPath $Installer
    if (-not (Test-Path -LiteralPath $Installer -PathType Leaf)) { throw 'Local official installer is missing' }
    if ($null -eq $Index.versions -or $Index.versions.Count -lt 1 -or $Index.versions.Count -gt 100) { throw 'Accepted index has an invalid versions list' }
    $size = (Get-Item -LiteralPath $Installer).Length
    $digest = (Get-PortableFileDigest $Installer 'SHA512')
    $matched = $null
    foreach ($entry in $Index.versions) {
        Assert-Candidate $entry
        if ([long]$entry.size -eq $size -and [BitConverter]::ToString([Convert]::FromBase64String([string]$entry.sha512)).Replace('-', '') -ceq $digest) {
            if ($null -ne $matched) { throw 'Local installer identity is ambiguous in the accepted index' }
            $matched = $entry
        }
    }
    if ($null -eq $matched) { throw 'Local installer identity does not match the accepted index' }
    # This also rejects duplicate versions anywhere in the supplied snapshot.
    return Get-AcceptedIndexCandidate $Index ([string]$matched.version)
}

Export-ModuleMember -Function Set-PortableHttpProxy,Resolve-IndexMirrorUrls,Compare-OfficialVersion,Get-AcceptedInstallerCandidate,Read-LocalAcceptedIndex,Assert-ReceiptedPayload,Assert-PlainPath,Assert-FeedUrl,Read-BoundedHttpText,Assert-Candidate,Get-AcceptedIndexCandidate,Get-LatestAcceptedIndexCandidate,Assert-Installer,Receive-OfficialInstallerBytes,Get-OfficialInstaller,Assert-Archive,Assert-ArchiveEntryPath,Get-VersionRetentionPlan,Get-PortablePayloadTreeHash,Remove-OwnedOlderPayloads,Get-AsarVersion,Rewrite-AppUpdateYml,Expand-OfficialPayload,Remove-PortableScratch
