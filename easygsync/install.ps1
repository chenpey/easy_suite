# gsync installer for Windows (mirrors install.sh).
#
#   irm https://github.com/chenpey/easy_suite/releases/latest/download/install.ps1 | iex
#
# It installs the binary and every bit of gsync state into one hidden directory
# (default "%USERPROFILE%\.gsync") and adds that directory to the current user's
# PATH, so `gsync` works from any new terminal.
#
# Knobs (environment variables):
#   GSYNC_HOME        install directory (default "%USERPROFILE%\.gsync")
#   GSYNC_VERSION     release tag to install (default: the latest release)
#   GSYNC_NO_PROFILE  set to 1 to skip the user PATH / environment edit
#
# Re-running the script upgrades the binary and keeps config.toml, credentials
# and state.db untouched.
#
# The script is pure ASCII so Windows PowerShell 5.1 reads it correctly, and it
# reports failures with `throw` instead of `exit`: with `| iex` an `exit` would
# close the caller's shell. Everything runs inside one child scope so no helper
# or variable leaks into the caller's interactive session.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    $repo = 'chenpey/easy_suite'
    $userRoot = $env:USERPROFILE
    if (-not $userRoot) { $userRoot = $HOME }
    if ($env:GSYNC_HOME) { $homeDir = $env:GSYNC_HOME } else { $homeDir = Join-Path $userRoot '.gsync' }
    $binDir = Join-Path $homeDir 'bin'
    $binPath = Join-Path $binDir 'gsync.exe'
    $configFile = Join-Path $homeDir 'config.toml'
    $credFile = Join-Path $homeDir 'credentials.json'
    $version = $env:GSYNC_VERSION

    function Write-Log([string]$Message) { Write-Host "gsync-install: $Message" }
    function Fail([string]$Message) { throw "gsync-install: $Message" }

    # --- platform ---------------------------------------------------------

    # A 32-bit PowerShell on 64-bit Windows reports x86 here; the real CPU is
    # in PROCESSOR_ARCHITEW6432.
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    switch ($arch) {
        'AMD64' { $asset = 'gsync-windows-amd64.exe' }
        'ARM64' { Fail 'Windows ARM64 is not supported; only the amd64 build is released.' }
        default { Fail "unsupported Windows architecture: $arch" }
    }

    # Windows PowerShell 5.1 may still default to TLS 1.0 on older builds.
    if ($PSVersionTable.PSVersion.Major -lt 6) {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }

    if ($version) {
        $base = "https://github.com/$repo/releases/download/$version"
    } else {
        $base = "https://github.com/$repo/releases/latest/download"
    }

    # --- reinstall guard --------------------------------------------------

    if (Test-Path -LiteralPath $binPath) {
        Write-Log "upgrading the existing installation at $binPath"
    }

    # --- download + verify ------------------------------------------------

    function Invoke-Download([string]$Uri, [string]$OutFile) {
        $attempt = 0
        while ($true) {
            $attempt++
            try {
                Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing
                return
            } catch {
                if ($attempt -ge 3) { Fail "download failed: $Uri ($($_.Exception.Message))" }
                Start-Sleep -Seconds 2
            }
        }
    }

    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('gsync-install-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null

    try {
        $assetFile = Join-Path $tmp $asset
        $sumsFile = Join-Path $tmp 'SHA256SUMS.txt'
        Write-Log "downloading $asset"
        Invoke-Download "$base/$asset" $assetFile
        Invoke-Download "$base/SHA256SUMS.txt" $sumsFile

        $expected = $null
        foreach ($line in Get-Content -LiteralPath $sumsFile) {
            $parts = $line.Trim() -split '\s+'
            if ($parts.Count -ge 2 -and $parts[1] -eq $asset) { $expected = $parts[0]; break }
        }
        if (-not $expected) { Fail "SHA256SUMS.txt has no entry for $asset" }
        $actual = (Get-FileHash -LiteralPath $assetFile -Algorithm SHA256).Hash
        if ($expected.ToLowerInvariant() -ne $actual.ToLowerInvariant()) {
            Fail "checksum mismatch for $asset (expected $expected, got $actual)"
        }
        Write-Log 'checksum ok'

        # --- install ------------------------------------------------------

        New-Item -ItemType Directory -Path $binDir -Force | Out-Null
        # A running gsync.exe locks the target and makes this fail loudly
        # instead of leaving a half-written binary behind.
        Copy-Item -LiteralPath $assetFile -Destination $binPath -Force
        Write-Log "installed $binPath"
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }

    # One hidden directory holds the binary and everything gsync persists, so
    # the config never depends on the OS default location.
    if (Test-Path -LiteralPath $configFile) {
        Write-Log "kept the existing $configFile"
    } else {
        $oldConfig = $env:GSYNC_CONFIG_DIR
        $oldData = $env:GSYNC_DATA_DIR
        $env:GSYNC_CONFIG_DIR = $homeDir
        $env:GSYNC_DATA_DIR = $homeDir
        try {
            '' | & $binPath init *> $null
            if ($LASTEXITCODE -ne 0) {
                Write-Log "warning: '$binPath init' failed; run it manually to create $configFile"
            }
        } catch {
            Write-Log "warning: '$binPath init' failed; run it manually to create $configFile"
        } finally {
            $env:GSYNC_CONFIG_DIR = $oldConfig
            $env:GSYNC_DATA_DIR = $oldData
        }
    }

    # --- PATH + configuration directory -----------------------------------

    if ($env:GSYNC_NO_PROFILE -eq '1') {
        Write-Log 'skipped the user PATH / environment edit (GSYNC_NO_PROFILE=1)'
    } else {
        $binDirKey = $binDir.TrimEnd('\').ToLowerInvariant()

        # Windows has no shell profile to append to; the per-user environment
        # block (HKCU\Environment) is the equivalent and is what new terminals
        # inherit. Write PATH straight to the registry so an existing
        # REG_EXPAND_SZ value such as %USERPROFILE%\AppData\... keeps its kind
        # (Environment.SetEnvironmentVariable would freeze it to REG_SZ).
        $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        if (-not $envKey) { Fail 'cannot open HKCU\Environment for writing' }
        try {
            $rawUserPath = $envKey.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $userPathKind = [Microsoft.Win32.RegistryValueKind]::ExpandString
            if ($null -ne $rawUserPath) { $userPathKind = $envKey.GetValueKind('Path') }
            $entries = @()
            if ($rawUserPath) { $entries = @(([string]$rawUserPath) -split ';' | Where-Object { $_ -ne '' }) }

            $onUserPath = $false
            foreach ($entry in $entries) {
                if ($entry.Trim().TrimEnd('\').ToLowerInvariant() -eq $binDirKey) { $onUserPath = $true; break }
            }
            if ($onUserPath) {
                Write-Log "PATH already contains $binDir"
            } else {
                $envKey.SetValue('Path', (@($entries) + $binDir) -join ';', $userPathKind)
                Write-Log "added $binDir to the user PATH"
            }
        } finally {
            $envKey.Close()
        }

        # These plain paths are safe for SetEnvironmentVariable, and its call
        # also broadcasts WM_SETTINGCHANGE so new terminals pick up the change.
        [Environment]::SetEnvironmentVariable('GSYNC_CONFIG_DIR', $homeDir, 'User')
        [Environment]::SetEnvironmentVariable('GSYNC_DATA_DIR', $homeDir, 'User')
        Write-Log "set GSYNC_CONFIG_DIR and GSYNC_DATA_DIR to $homeDir (user environment)"

        # Make gsync and its directory overrides usable in the current session too.
        $env:GSYNC_CONFIG_DIR = $homeDir
        $env:GSYNC_DATA_DIR = $homeDir
        $onProcessPath = $false
        foreach ($entry in ($env:Path -split ';')) {
            if ($entry.Trim().TrimEnd('\').ToLowerInvariant() -eq $binDirKey) { $onProcessPath = $true; break }
        }
        if (-not $onProcessPath) { $env:Path = "$binDir;$env:Path" }
    }

    # --- summary ----------------------------------------------------------

    Write-Host ''
    Write-Host 'gsync installed.'
    Write-Host ''
    Write-Host "  binary   : $binPath"
    Write-Host "  config   : $configFile"
    Write-Host "  oauth    : embedded in the binary, or override with $credFile"
    Write-Host "  state    : state.db, token.enc, sync.lock, tmp/ under $homeDir"
    Write-Host "  logs     : $homeDir\logs\gsync.log"
    Write-Host ''
    Write-Host 'Open a new terminal, then:'
    Write-Host ''
    Write-Host '  gsync status                 # version + directories + job counters'
    Write-Host '  gsync login                  # browser consent, token goes to the OS keychain'
    Write-Host '  gsync run --dry-run          # rehearsal: plan only, zero cloud writes'
    Write-Host '  gsync run                    # real backup'
    Write-Host ''
    Write-Host 'Autostart at logon (gsync service install refuses to register a'
    Write-Host 'LocalSystem service on Windows and prints this same command):'
    Write-Host "  schtasks /Create /TN ""gsync"" /TR ""\""$binPath\"" daemon"" /SC ONLOGON /RL LIMITED"

    if (-not (Test-Path -LiteralPath $credFile)) {
        Write-Log "note: if this build has no embedded OAuth client, put the Google Cloud"
        Write-Log "      Desktop app JSON at $credFile"
        Write-Log "next: run 'gsync init' (interactive) or edit $configFile (local_dir / remote_dir)"
    }

    $existing = Get-Command gsync -ErrorAction SilentlyContinue
    if ($existing -and $existing.Source -and ($existing.Source -ne $binPath)) {
        Write-Log "warning: 'gsync' currently resolves to $($existing.Source); a new terminal picks up $binPath"
    }
}
