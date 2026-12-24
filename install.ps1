# Paperclip Helper installer for Windows (PowerShell 5.1 or 7).
#
#   irm https://raw.githubusercontent.com/DevEnterpriseSoftware/paperclip-helper/main/install.ps1 | iex
#
# Re-run it any time to change settings: it offers your current values and keeps
# your board key and webhook secret. Unattended installs take every answer from
# environment variables (see the README), e.g.:
#
#   $env:PCH_NONINTERACTIVE = '1'; $env:GITHUB_OWNER_LOGIN = 'me'; irm .../install.ps1 | iex
#
# It needs no administrator rights. It writes only to the install directory and,
# for the `pch` command, your PowerShell profile.

function Install-PaperclipHelper {
  # Native commands report problems through exit codes; Windows PowerShell 5.1 would
  # otherwise turn their redirected stderr into terminating errors.
  $ErrorActionPreference = 'Continue'
  $DefaultImage = 'ghcr.io/deventerprisesoftware/paperclip-helper:1'
  $RepoUrl = 'https://github.com/DevEnterpriseSoftware/paperclip-helper'
  $NonInteractive = [bool]$env:PCH_NONINTERACTIVE
  $OnWindows = ($PSVersionTable.PSEdition -ne 'Core') -or $IsWindows

  # ---------------------------------------------------------------- output and input

  # Colour unless NO_COLOR is set (https://no-color.org): red for the sections, green
  # for what went right, yellow for warnings, cyan for the value Enter keeps.
  $UseColor = -not $env:NO_COLOR
  function Paint([string]$Text, [string]$Color, [switch]$NoNewline) {
    if ($UseColor -and $Color) { Write-Host $Text -ForegroundColor $Color -NoNewline:$NoNewline }
    else { Write-Host $Text -NoNewline:$NoNewline }
  }
  function Say([string]$Text) { Write-Host $Text }
  function Note([string]$Text) { Write-Host "  $Text" }
  function Ok([string]$Text) { Paint '  + ' Green -NoNewline; Write-Host $Text }
  function Warn([string]$Text) { Paint "! $Text" Yellow }
  function Die([string]$Text) { Paint "x $Text" Red; $script:PchDied = $true; throw $Text }
  function Step([string]$Text) { Write-Host ''; Paint '== ' Red -NoNewline; Paint $Text White }
  # The question, then the value Enter keeps in [brackets]. A blank line after each
  # answer keeps one question apart from the next.
  function Write-Question([string]$Question, [string]$Default, [string]$End = ':') {
    Paint "$Question " White -NoNewline
    if ($Default) { Paint "[$Default]" Cyan -NoNewline }
    Write-Host "$End " -NoNewline
  }

  function Ask([string]$Question, [string]$Default) {
    if ($NonInteractive) { return $Default }
    Write-Question $Question $Default
    $answer = Read-Host
    Write-Host ''
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return $answer.Trim()
  }

  function Mask([string]$Value) {
    if ($Value.Length -gt 8) { return "$($Value.Substring(0, 4))...($($Value.Length) chars)" }
    return '***'
  }

  # Like Ask, but typing is hidden and the current value is shown masked. Enter keeps it.
  function Ask-Secret([string]$Question, [string]$Current) {
    if ($NonInteractive) { return $Current }
    Write-Question $Question $(if ($Current) { "keep $(Mask $Current)" } else { '' })
    $secure = Read-Host -AsSecureString
    Write-Host ''
    $answer = [System.Net.NetworkCredential]::new('', $secure).Password
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Current }
    return ($answer -replace '\s', '')
  }

  function Confirm([string]$Question, [bool]$Default = $true) {
    if ($NonInteractive) { return $Default }
    Write-Question $Question $(if ($Default) { 'Y/n' } else { 'y/N' }) ''
    $answer = Read-Host
    Write-Host ''
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
    return $answer.Trim().ToLower().StartsWith('y')
  }

  function Truthy([string]$Value) { return $Value -match '^(1|true|yes|on)$' }

  $script:ExistingEnv = @{}
  function Read-ExistingEnv([string]$Path) {
    $script:ExistingEnv = @{}
    if (Test-Path $Path) {
      foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
        if ($line -match '^([A-Z_][A-Z0-9_]*)=(.*)$') { $script:ExistingEnv[$Matches[1]] = $Matches[2].Trim('"', "'") }
      }
    }
  }

  # The first non-empty of: environment variable, existing .env, fallback.
  function Pick([string]$Name, [string]$Fallback = '') {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if (-not $value) { $value = $script:ExistingEnv[$Name] }
    if (-not $value) { $value = $Fallback }
    return $value
  }

  function New-Secret {
    $bytes = New-Object byte[] 32
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
  }

  function Write-Utf8File([string]$Path, [string]$Text) {
    [System.IO.File]::WriteAllText($Path, $Text.Replace("`r`n", "`n"), (New-Object System.Text.UTF8Encoding $false))
  }

  # ---------------------------------------------------------------- docker

  function Invoke-Docker {
    $output = & docker @args 2>&1
    return @{ Code = $LASTEXITCODE; Text = (($output | ForEach-Object { "$_" }) -join "`n") }
  }

  function Get-NetArgs([string]$Mode) {
    if ($Mode -eq 'host') { return @('--network', 'host') }
    if ($Mode -eq 'bridge') { return @('--add-host', 'host.docker.internal:host-gateway') }
    if ($Mode -like 'net:*') { return @('--network', $Mode.Substring(4)) }
    return @()
  }

  function Get-DataMount { return @('--mount', "type=bind,source=$(Join-Path $Dir 'data'),target=/data") }

  function Get-UserArgs {
    if ($OnWindows) { return @() }
    return @('--user', "$($script:Settings.PCH_UID):$($script:Settings.PCH_GID)")
  }

  # docker run arguments for a one-off helper command, on the network the service will use.
  function Get-HelperArgs {
    return @('run', '--rm') + (Get-NetArgs $script:NetMode) + (Get-UserArgs) + (Get-DataMount) + @(
      '-e', "PAPERCLIP_API=$($script:Settings.PAPERCLIP_API)",
      '-e', "PAPERCLIP_PUBLIC_URL=$($script:Settings.PAPERCLIP_PUBLIC_URL)",
      '-e', 'LOG_LEVEL=warn', $Image)
  }

  # Runs a helper command and returns its exit code and output.
  function Invoke-Helper {
    $dockerArgs = (Get-HelperArgs) + $args
    return Invoke-Docker @dockerArgs
  }

  function Invoke-Probe([string]$Url, [string]$Mode) {
    $dockerArgs = @('run', '--rm') + (Get-NetArgs $Mode) + @($Image, 'probe', $Url)
    $result = Invoke-Docker @dockerArgs
    $line = ($result.Text -split "`n" | Where-Object { $_ -like '{*' } | Select-Object -Last 1)
    if (-not $line) { return [pscustomobject]@{ ok = $false; code = 'no answer' } }
    return ($line | ConvertFrom-Json)
  }

  # ---------------------------------------------------------------- finding Paperclip

  function Get-Candidates([string]$CurrentMode) {
    $list = New-Object System.Collections.ArrayList
    if ($script:Settings.PAPERCLIP_API) { [void]$list.Add(@($script:Settings.PAPERCLIP_API, $CurrentMode)) }
    $mode = 'host'; $base = '127.0.0.1'
    if ($script:VmEngine) { $mode = 'bridge'; $base = 'host.docker.internal' }
    [void]$list.Add(@("http://${base}:3100", $mode))
    $ps = Invoke-Docker ps --format '{{.Names}} {{.Image}}'
    foreach ($row in ($ps.Text -split "`n")) {
      $parts = $row.Trim() -split ' '
      if ($parts.Count -lt 2) { continue }
      $name = $parts[0]; $img = $parts[1].ToLower()
      if ($img -notlike '*paperclip*' -or $img -like '*paperclip-helper*') { continue }
      $port = (Invoke-Docker port $name '3100/tcp').Text -split "`n" | Select-Object -First 1
      if ($port -match ':(\d+)\s*$') { [void]$list.Add(@("http://${base}:$($Matches[1])", $mode)) }
      # JSON out, filtered here: Windows PowerShell 5.1 strips quotes inside native arguments.
      $service = $null; $nets = @()
      try { $service = ((Invoke-Docker inspect -f '{{json .Config.Labels}}' $name).Text | ConvertFrom-Json).'com.docker.compose.service' } catch {}
      if (-not $service) { $service = $name }
      try { $nets = @(((Invoke-Docker inspect -f '{{json .NetworkSettings.Networks}}' $name).Text | ConvertFrom-Json).PSObject.Properties.Name) } catch {}
      foreach ($net in $nets) {
        if ($net -and $net -ne 'host' -and $net -ne 'none') { [void]$list.Add(@("http://${service}:3100", "net:$net")) }
      }
    }
    return ,$list
  }

  function Find-Paperclip([string]$CurrentMode) {
    $seen = @{}; $guard = $null
    foreach ($candidate in (Get-Candidates $CurrentMode)) {
      $url = $candidate[0]; $mode = $candidate[1]
      if ($seen.ContainsKey("$url|$mode")) { continue }
      $seen["$url|$mode"] = $true
      $result = Invoke-Probe $url $mode
      if ($result.ok) {
        $script:Settings.PAPERCLIP_API = $url; $script:NetMode = $mode
        Ok "Found Paperclip at $url ($($result.deploymentMode) mode, $($mode -replace '^net:', 'network '))"
        return $true
      }
      if ($result.code -eq 'hostname_guard') {
        Note "$url answers, but Paperclip refuses the hostname `"$($result.hostname)`"."
        # Prefer suggesting a container's own name over host.docker.internal.
        if (-not $guard -or $mode -like 'net:*') { $guard = $result.hostname }
      } else {
        Note "${url}: $($result.code)"
      }
    }
    if ($guard) {
      Say ''
      Warn "Paperclip only accepts hostnames it has been told about. Allow `"$guard`" where Paperclip runs:"
      Say "    npx paperclipai allowed-hostname $guard        # then restart Paperclip"
      Say '  For a Paperclip container, add it to PAPERCLIP_ALLOWED_HOSTNAMES in its environment and recreate it.'
      Say "  (That variable replaces the config file's list: include hostnames you already allowed.)"
    }
    return $false
  }

  # ---------------------------------------------------------------- time zone

  # Codex writes its usage-limit reset times ("try again at 3:45 PM") in local time,
  # without naming the zone. The helper's container runs on UTC, so the installer
  # writes this machine's time zone into .env as WATCHDOG_LIMIT_TIME_ZONE.

  # An IANA time zone name from a TZ value, /etc/timezone or a zoneinfo path; empty otherwise.
  function ConvertTo-IanaZone([string]$Value) {
    if (-not $Value) { return '' }
    $z = $Value.Trim().TrimStart(':')
    $i = $z.LastIndexOf('zoneinfo/')
    if ($i -ge 0) { $z = $z.Substring($i + 9) }
    $z = $z -replace '^(posix|right)/', ''
    if ($z -cmatch '^(UTC|GMT|Etc/[A-Za-z0-9+-]+)$' -or $z -cmatch '^[A-Z][A-Za-z_]+(/[A-Za-z0-9_+-]+)+$') { return $z }
    return ''
  }

  # This machine's time zone, or empty when it can't be told.
  function Get-MachineZone {
    $z = ConvertTo-IanaZone $env:TZ
    if ($z) { return $z }
    $id = [TimeZoneInfo]::Local.Id
    $z = ConvertTo-IanaZone $id # PowerShell 7 on Linux or macOS
    if ($z) { return $z }
    # Windows names its zones its own way ("GMT Standard Time"); .NET 6 and later (PowerShell 7) convert them.
    try {
      $iana = $null
      if ([TimeZoneInfo]::TryConvertWindowsIdToIanaId($id, [ref]$iana)) { $z = ConvertTo-IanaZone $iana }
    } catch {}
    if ($z) { return $z }
    try { $z = ConvertTo-IanaZone ((& node -p 'Intl.DateTimeFormat().resolvedOptions().timeZone' 2>$null) | Select-Object -First 1) } catch {}
    return $z
  }

  # Sets WATCHDOG_LIMIT_TIME_ZONE to this machine's time zone when .env doesn't have one.
  function Set-LimitZone {
    $s = $script:Settings
    if ($s.WATCHDOG_LIMIT_TIME_ZONE) {
      Note "Codex's reset times are read in $($s.WATCHDOG_LIMIT_TIME_ZONE) (WATCHDOG_LIMIT_TIME_ZONE in your settings)."
      return
    }
    $s.WATCHDOG_LIMIT_TIME_ZONE = Get-MachineZone
    if ($s.WATCHDOG_LIMIT_TIME_ZONE) {
      Note "Codex's reset times will be read in $($s.WATCHDOG_LIMIT_TIME_ZONE), this machine's time zone."
    } else {
      Warn "Couldn't tell this machine's time zone. Set WATCHDOG_LIMIT_TIME_ZONE in $envPath (e.g. Europe/London), or Codex agents at a usage limit may be resumed early or late."
    }
  }

  # ---------------------------------------------------------------- files

  $Managed = @('PCH_UID', 'PCH_GID', 'PCH_IMAGE', 'PAPERCLIP_API', 'PAPERCLIP_PUBLIC_URL', 'RELAY', 'GITHUB_WEBHOOK_SECRET',
    'GITHUB_OWNER_LOGIN', 'GITHUB_REPOS', 'ISSUE_PREFIXES', 'RELAY_LINK_PRS', 'RELAY_FIX_CONFLICTS', 'RELAY_MERGE_QUEUE', 'RELAY_REQUEUE_ON_INFRA_DROP', 'RELAY_DONE_WITHOUT_STAGES', 'RELAY_QUIET_NOTES', 'GITHUB_TOKEN', 'GITHUB_TOKEN_FILE', 'GITHUB_TOKEN_HOST_FILE',
    'RELAY_HOST', 'RELAY_PORT', 'RELAY_PATH',
    'WATCHDOG', 'WATCHDOG_INTERVAL_SEC', 'WATCHDOG_STALL_SEC', 'WATCHDOG_MAX_NUDGES', 'WATCHDOG_HEAL_FAILED_FINALIZE',
    'WATCHDOG_RETRY_DEFERRED', 'WATCHDOG_RELEASE_HOLDS', 'WATCHDOG_KEEP_HOLDS_FOR_CI', 'WATCHDOG_BOARD_CANCELLED_HOLDS', 'WATCHDOG_DETACHED_RUNS', 'WATCHDOG_CANCEL_DETACHED_RUNS', 'WATCHDOG_CLEAR_DEAD_LINKS', 'WATCHDOG_ROUTE_QUESTIONS', 'WATCHDOG_PAUSED_ADDRESSEE_CARDS',
    'WATCHDOG_CI_RUNS', 'WATCHDOG_CI_RERUN_JOBS', 'WATCHDOG_CI_RERUN_MAX', 'WATCHDOG_CI_BACKSTOP_MIN', 'WATCHDOG_DELIVER_ANSWERS', 'WATCHDOG_APPROVE_MERGED', 'WATCHDOG_RETURN_ESCALATED_REVIEWS',
    'WATCHDOG_CANCELLED_BLOCKERS', 'WATCHDOG_RESUME_SWEEP', 'WATCHDOG_RESUME_SWEEP_LIMIT', 'WATCHDOG_RESUME_SETTLE_MIN',
    'WATCHDOG_USAGE_LIMIT_PAUSE', 'WATCHDOG_LIMIT_RESUME_GRACE_MIN', 'WATCHDOG_LIMIT_TIME_ZONE', 'WATCHDOG_NOTIFY_ISSUE', 'WATCHDOG_STAGES_WIPE', 'WATCHDOG_REPORT_READY_TO_MERGE', 'WATCHDOG_WORKTREE_LINKS', 'WATCHDOG_SELF_WAKES', 'COST_SYNC', 'COST_SYNC_SINCE')

  # Old names of managed settings: read once (Pick), then dropped from .env.
  $Retired = @('WATCHDOG_LIMIT_PAUSE')

  function Get-EnvText {
    $lines = @(
      "# Paperclip Helper settings, written by install.ps1. Every setting: $RepoUrl/blob/main/.env.example",
      '# Change them by re-running the installer, or edit this file and run: docker compose up -d')
    foreach ($key in $Managed) { $lines += "$key=$($script:Settings[$key])" }
    $extra = @()
    foreach ($key in $script:ExistingEnv.Keys) { if ($Managed -notcontains $key -and $Retired -notcontains $key) { $extra += "$key=$($script:ExistingEnv[$key])" } }
    if ($extra.Count) { $lines += ''; $lines += '# Your other settings'; $lines += $extra }
    return ($lines -join "`n") + "`n"
  }

  function Get-ComposeText {
    $ports = ''
    if (Truthy $script:Settings.RELAY) { $ports = "`n    ports: [`"127.0.0.1:`${RELAY_PORT:-3110}:`${RELAY_PORT:-3110}`"]" }
    if ($script:NetMode -eq 'host') { $network = '    network_mode: host' }
    elseif ($script:NetMode -eq 'bridge') { $network = "    extra_hosts: [`"host.docker.internal:host-gateway`"]$ports" }
    else { $network = "    networks: [paperclip]$ports" }
    # A token file is mounted by its folder, read-only: a renewed file replaces the old one by
    # rename, which a mount of the file itself would never see.
    $tokenMount = ''
    if ((Truthy $script:Settings.RELAY) -and (Truthy $script:Settings.RELAY_FIX_CONFLICTS) -and $script:Settings.GITHUB_TOKEN_HOST_FILE) {
      $tokenMount = "`n      - `"$(Split-Path -Parent $script:Settings.GITHUB_TOKEN_HOST_FILE):/run/github-token:ro`""
    }
    $text = @"
# Paperclip Helper: $RepoUrl
# Written by install.ps1. Upgrade: docker compose pull; docker compose up -d
services:
  helper:
    image: `${PCH_IMAGE:-$DefaultImage}
    container_name: paperclip-helper
    restart: unless-stopped
    stop_grace_period: 30s
    user: "`${PCH_UID:-1000}:`${PCH_GID:-1000}"
$network
    env_file: .env
    volumes:
      - ./data:/data$tokenMount
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
"@
    if ($script:NetMode -like 'net:*') {
      $text += "`nnetworks:`n  paperclip:`n    external: true`n    name: $($script:NetMode.Substring(4))"
    }
    return $text + "`n"
  }

  function Show-File([string]$Label, [string]$Text) {
    Say "---- $Label"
    foreach ($line in ($Text -split "`n")) {
      if ($line -match '^(GITHUB_WEBHOOK_SECRET|GITHUB_TOKEN)=(.{8,})$') { $line = "$($Matches[1])=$(Mask $Matches[2])" }
      if ($line) { Say "  $line" }
    }
  }

  # pch.ps1 comes from the image. `pch update` runs it on the host; every other command
  # goes to the container. An image older than 1.1 doesn't have it.
  function Write-Wrapper {
    $text = @(& docker run --rm --network none $Image wrapper ps1 2>$null)
    if ($LASTEXITCODE -ne 0 -or $text.Count -eq 0) { return $false }
    # With a BOM, like the profile, for Windows PowerShell 5.1.
    [System.IO.File]::WriteAllText($wrapperPath, (($text -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding $true))
    return $true
  }

  function Install-Alias([bool]$Wrapper) {
    $line = if ($Wrapper) { "function pch { & `"$wrapperPath`" @args }" }
    else { "function pch { docker compose -f `"$composePath`" run --rm helper @args }" }
    $profiles = @($PROFILE.CurrentUserCurrentHost)
    if ($OnWindows) {
      $docs = [Environment]::GetFolderPath('MyDocuments')
      foreach ($p in @((Join-Path $docs 'WindowsPowerShell\Microsoft.PowerShell_profile.ps1'), (Join-Path $docs 'PowerShell\Microsoft.PowerShell_profile.ps1'))) {
        if ($profiles -notcontains $p -and (Test-Path $p)) { $profiles += $p }
      }
    }
    foreach ($p in $profiles) {
      $dir = Split-Path $p -Parent
      if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
      $content = if (Test-Path $p) { [System.IO.File]::ReadAllText($p) } else { '' }
      if ($content.Contains($line)) { Note "The pch command is already in $p."; continue }
      $kept = ($content -split "`r?`n" | Where-Object { $_ -notmatch '^function pch \{' }) -join "`r`n"
      $kept = $kept.TrimEnd() + "`r`n`r`n# Paperclip Helper`r`n$line`r`n"
      # With a BOM: Windows PowerShell 5.1 reads a BOM-less profile as ANSI, which garbles non-ASCII paths.
      [System.IO.File]::WriteAllText($p, $kept.TrimStart(), (New-Object System.Text.UTF8Encoding $true))
      Note "Added the pch command to $p (open a new PowerShell window to use it)."
    }
    if ($OnWindows) {
      $policy = Get-ExecutionPolicy
      if ($policy -eq 'Restricted' -or $policy -eq 'AllSigned') {
        Warn "PowerShell's execution policy ($policy) stops profiles from loading, so pch won't be defined."
        Note 'Allow local scripts for your account with: Set-ExecutionPolicy -Scope CurrentUser RemoteSigned'
      }
    }
  }

  # ---------------------------------------------------------------- webhook

  function Test-WebhookUrl([string]$Url) {
    Add-Type -AssemblyName System.Net.Http
    $client = New-Object System.Net.Http.HttpClient
    $client.Timeout = [TimeSpan]::FromSeconds(15)
    try {
      $response = $client.GetAsync($Url).GetAwaiter().GetResult()
      $code = [int]$response.StatusCode
      $body = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    } catch {
      Warn "$Url didn't answer ($($_.Exception.GetBaseException().Message))."
      return
    } finally { $client.Dispose() }
    if ($code -eq 405 -and $body -like '*POST only*') { Ok "$Url reaches the relay."; return }
    if ($body -match 'cloudflareaccess|cf-access|<form|sign in|log in') {
      Warn "$Url shows a login page: an access policy (e.g. Cloudflare Access) is in the way."
      Note 'Add a bypass for exactly this path. GitHub has no identity to log in with; the webhook signature is the lock.'
    } elseif ($code -eq 404 -or $body -match '<html') {
      Warn "$Url reached something other than the relay (HTTP $code)."
      Note "Route this path to the relay (http://localhost:$($script:Settings.RELAY_PORT)) in your tunnel or proxy, above Paperclip's own rule."
    } else {
      Warn "$Url didn't answer as expected (HTTP $code)."
    }
  }

  function New-Webhooks([string]$Url) {
    $s = $script:Settings
    foreach ($repo in ($s.GITHUB_REPOS -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) {
      $common = @('-F', 'active=true', '-f', 'events[]=pull_request', '-f', 'events[]=pull_request_review', '-f', 'events[]=issue_comment',
        '-f', "config[url]=$Url", '-f', 'config[content_type]=json', '-f', "config[secret]=$($s.GITHUB_WEBHOOK_SECRET)")
      $id = $null
      # ForEach-Object unrolls the array: Windows PowerShell 5.1's ConvertFrom-Json emits it as one object.
      try { $id = ((& gh api "repos/$repo/hooks" 2>$null) -join "`n" | ConvertFrom-Json) | ForEach-Object { $_ } | Where-Object { $_.config.url -eq $Url } | Select-Object -First 1 -ExpandProperty id } catch {}
      if ($id) { $out = & gh api -X PATCH "repos/$repo/hooks/$id" @common 2>&1; $verb = 'updated the existing webhook.' }
      else { $out = & gh api "repos/$repo/hooks" -f name=web @common 2>&1; $verb = 'webhook created (GitHub sends a ping now).' }
      if ($LASTEXITCODE -eq 0) { Note "${repo}: $verb"; continue }
      $text = ($out | ForEach-Object { "$_" }) -join "`n"
      Warn "${repo}: $(($text -split "`n")[-1])"
      if ($text -match 'HTTP 404') {
        Note "gh needs the admin:repo_hook scope, and you need admin rights on ${repo}: run"
        Note '  gh auth refresh -h github.com -s admin:repo_hook'
        Note 'then re-run the installer.'
      }
    }
  }

  function Show-ManualWebhook([string]$Url) {
    $s = $script:Settings
    if (-not $Url) { $Url = "https://<your public host>$($s.RELAY_PATH)" }
    Say '  Add the webhook by hand in each repository: Settings -> Webhooks -> Add webhook'
    Say "    Payload URL:   $Url"
    Say '    Content type:  application/json'
    Say "    Secret:        $($s.GITHUB_WEBHOOK_SECRET)"
    Say '    Events:        Pull requests, Pull request reviews, Issue comments'
  }

  # ---------------------------------------------------------------- main

  Write-Host ''
  Paint 'Paperclip Helper ' Red -NoNewline; Paint 'installer' White
  Say "Fixes what a self-hosted Paperclip doesn't recover from by itself: approve agents' work by merging"
  Say 'their PRs, restart stalled work, pause agents at a usage limit, and record what subscription runs cost.'
  Paint 'Enter keeps the value in [brackets]. Re-run the installer any time to change an answer.' DarkGray

  Step 'Checking Docker'
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Die 'Docker is required: install Docker Desktop (https://docs.docker.com/desktop/) or another Docker engine.' }
  if ((Invoke-Docker compose version).Code -ne 0) { Die 'Docker Compose v2 (`docker compose`) is required.' }
  if ((Invoke-Docker info).Code -ne 0) { Die "Docker isn't answering. Start Docker Desktop (or your engine) and re-run." }
  $endpoint = $env:DOCKER_HOST
  if (-not $endpoint) { $endpoint = (Invoke-Docker context inspect --format '{{.Endpoints.docker.Host}}').Text.Trim() }
  if ($endpoint -match '^(ssh|tcp)://') {
    Warn "Docker here talks to a remote engine ($endpoint). The helper must run on the machine Paperclip runs on,"
    Warn 'and .\data would be a path on that machine. Run the installer there instead.'
    if (-not (Confirm 'Continue anyway?' $false)) { return }
  }
  $engineOs = (Invoke-Docker info --format '{{.OperatingSystem}}').Text.Trim()
  $script:VmEngine = $OnWindows -or $IsMacOS -or ($engineOs -match 'docker desktop|rancher|colima|orbstack|lima|podman')
  $vmNote = if ($script:VmEngine) { ' (runs in a VM: bridge networking)' } else { '' }
  Ok "Docker $((Invoke-Docker version --format '{{.Server.Version}}').Text.Trim()) on $engineOs$vmNote"

  Step 'Install directory'
  $defaultDir = if ($env:PCH_DIR) { $env:PCH_DIR } else { Join-Path $HOME 'paperclip-helper' }
  $Dir = Ask 'Install into' $defaultDir
  New-Item -ItemType Directory -Path (Join-Path $Dir 'data') -Force -ErrorAction Stop | Out-Null
  $Dir = (Resolve-Path $Dir).Path
  $envPath = Join-Path $Dir '.env'
  $composePath = Join-Path $Dir 'compose.yml'
  $wrapperPath = Join-Path $Dir 'pch.ps1'
  Read-ExistingEnv $envPath
  if (Test-Path $envPath) { Note 'Found an existing install: its settings are the defaults.' }
  $script:Settings = @{}
  $s = $script:Settings
  if ($OnWindows) { $s.PCH_UID = '1000'; $s.PCH_GID = '1000' }
  else { $s.PCH_UID = (& id -u).Trim(); $s.PCH_GID = (& id -g).Trim(); if ($s.PCH_UID -eq '0') { $s.PCH_UID = '1000'; $s.PCH_GID = '1000' } }

  $s.PCH_IMAGE = Pick 'PCH_IMAGE'
  $Image = if ($s.PCH_IMAGE) { $s.PCH_IMAGE } else { $DefaultImage }
  Step "Pulling $Image"
  $pull = Invoke-Docker pull $Image
  if ($pull.Code -ne 0) {
    if ((Invoke-Docker image inspect $Image).Code -ne 0) { Die "Couldn't pull ${Image}: $(($pull.Text -split "`n")[-1])" }
    Warn "Couldn't pull $Image; using the copy already on this machine."
  }
  Ok "Image $((Invoke-Docker run --rm $Image version).Text.Trim())"

  Step 'Finding Paperclip'
  $s.PAPERCLIP_API = Pick 'PAPERCLIP_API'
  $currentMode = if ($script:VmEngine) { 'bridge' } else { 'host' }
  if (Test-Path $composePath) {
    $compose = [System.IO.File]::ReadAllText($composePath)
    if ($compose -match 'network_mode: host') { $currentMode = 'host' }
    elseif ($compose -match 'external: true' -and $compose -match '(?m)^\s*name:\s*(\S+)\s*$') { $currentMode = "net:$($Matches[1])" }
    else { $currentMode = 'bridge' }
  }
  if ($env:PCH_NETWORK) { $currentMode = $env:PCH_NETWORK }
  $script:NetMode = ''
  while (-not (Find-Paperclip $currentMode)) {
    if ($NonInteractive) { Die "Couldn't reach Paperclip. Set PAPERCLIP_API (and PCH_NETWORK=host|bridge|net:<network>)." }
    Say ''
    $s.PAPERCLIP_API = Ask "Paperclip's URL as the helper container should reach it (Enter to retry)" $s.PAPERCLIP_API
    $currentMode = Ask 'Network: host, bridge, or net:<docker network>' $currentMode
  }
  $defaultPublic = Pick 'PAPERCLIP_PUBLIC_URL'
  if (-not $defaultPublic) { $defaultPublic = $s.PAPERCLIP_API -replace 'host\.docker\.internal', 'localhost' -replace '127\.0\.0\.1', 'localhost' }
  $s.PAPERCLIP_PUBLIC_URL = (Ask 'The address you open Paperclip at in your browser' $defaultPublic).TrimEnd('/')

  Step 'Board API key'
  Say 'The helper acts as you in Paperclip, with a board API key of your own.'
  $tokenPath = Join-Path (Join-Path $Dir 'data') 'paperclip-token'
  if ($env:PCH_TOKEN) { Write-Utf8File $tokenPath "$($env:PCH_TOKEN)`n" }
  $haveKey = $false
  if ((Test-Path $tokenPath) -and (Get-Item $tokenPath).Length -gt 0) {
    $checked = Invoke-Helper check
    if ($checked.Code -eq 0) {
      $checked.Text -split "`n" | ForEach-Object { Note $_ }
      $haveKey = Confirm 'Keep this key?' $true
    }
  }
  if (-not $haveKey) {
    # Not Invoke-Helper: login's approval link must show while it waits.
    $loginArgs = (Get-HelperArgs) + @('login')
    & docker @loginArgs
    if ($LASTEXITCODE -ne 0) { Die 'Login failed. Re-run the installer to try again.' }
    (Invoke-Helper check).Text -split "`n" | ForEach-Object { Note $_ }
  }

  Step 'Relay: merge a PR to approve its issue'
  foreach ($key in @('RELAY', 'GITHUB_OWNER_LOGIN', 'GITHUB_REPOS', 'GITHUB_WEBHOOK_SECRET', 'ISSUE_PREFIXES', 'RELAY_LINK_PRS', 'RELAY_FIX_CONFLICTS',
      'GITHUB_TOKEN', 'GITHUB_TOKEN_FILE', 'GITHUB_TOKEN_HOST_FILE')) { $s[$key] = Pick $key }
  $s.RELAY_MERGE_QUEUE = Pick 'RELAY_MERGE_QUEUE' 'true'
  $s.RELAY_REQUEUE_ON_INFRA_DROP = Pick 'RELAY_REQUEUE_ON_INFRA_DROP' 'false'
  $s.RELAY_DONE_WITHOUT_STAGES = Pick 'RELAY_DONE_WITHOUT_STAGES' 'true'
  $s.RELAY_QUIET_NOTES = Pick 'RELAY_QUIET_NOTES' 'true'
  $s.RELAY_PORT = Pick 'RELAY_PORT' '3110'
  $s.RELAY_PATH = Pick 'RELAY_PATH' '/hooks/github'
  $s.RELAY_HOST = if ($script:NetMode -eq 'host') { '127.0.0.1' } else { '0.0.0.0' }
  $relayDefault = $true
  if ($NonInteractive -and -not $s.GITHUB_OWNER_LOGIN) { $relayDefault = $false }
  if ($s.RELAY -and -not (Truthy $s.RELAY)) { $relayDefault = $false }
  Say "It takes signed GitHub webhooks: merging an agent's PR approves the Paperclip issue waiting on you,"
  Say 'and "Request changes" sends it back to the engineer. It needs a public HTTPS route to one path.'
  if (Confirm 'Set up the relay?' $relayDefault) {
    $s.RELAY = 'true'
    if (-not $s.GITHUB_OWNER_LOGIN -and (Get-Command gh -ErrorAction SilentlyContinue)) {
      $s.GITHUB_OWNER_LOGIN = (& gh api user --jq .login 2>$null)
    }
    $s.GITHUB_OWNER_LOGIN = Ask 'Your GitHub login (only your merges and reviews decide)' $s.GITHUB_OWNER_LOGIN
    $s.GITHUB_REPOS = Ask 'Repositories, comma-separated (owner/repo)' $s.GITHUB_REPOS
    if (-not $s.GITHUB_OWNER_LOGIN -or -not $s.GITHUB_REPOS) { Die 'The relay needs your GitHub login and at least one repository.' }
    $detected = (Invoke-Helper prefixes).Text.Trim()
    if ($detected) { Note "Your companies' issue prefixes: $detected (used when the next answer is empty)." }
    $s.ISSUE_PREFIXES = Ask "Issue prefixes to look for (empty = all of your companies')" $s.ISSUE_PREFIXES
    $linkDefault = -not ($s.RELAY_LINK_PRS -and -not (Truthy $s.RELAY_LINK_PRS))
    $s.RELAY_LINK_PRS = if (Confirm "Post each new PR's URL on its issue, so Paperclip links the PR?" $linkDefault) { 'true' } else { 'false' }
    Say 'Each merge can leave other open PRs conflicting with the base branch. The relay can send those back'
    Say 'to their agents and say so on the PR. For that it needs a GitHub token.'
    if (Confirm 'Send PRs with merge conflicts back to their agents automatically?' (Truthy $s.RELAY_FIX_CONFLICTS)) {
      $s.RELAY_FIX_CONFLICTS = 'true'
      # Where the token comes from: pasted as it is, or a file another program keeps fresh
      # (a GitHub App installation token lasts an hour). paperclip-github-app's file is offered when found.
      $appFile = if ($HOME) { Join-Path $HOME '.cache/paperclip-github-app/token' } else { '' }
      $source = if ($s.GITHUB_TOKEN_HOST_FILE) { '2' } else { '1' }
      if (-not $s.GITHUB_TOKEN_HOST_FILE -and -not $s.GITHUB_TOKEN -and $appFile -and (Test-Path -LiteralPath $appFile)) {
        $source = '2'; $s.GITHUB_TOKEN_HOST_FILE = $appFile
        Note "Found a GitHub App token that is kept fresh: $appFile"
      }
      Say 'Where the relay gets its GitHub token:'
      Say "  1) a token you paste here: a personal access token (yours or a machine account's)"
      Say '  2) a file another program keeps fresh, e.g. a GitHub App installation token'
      $source = Ask 'Token source (1 or 2)' $source
      if ($source -eq '2') {
        $s.GITHUB_TOKEN_HOST_FILE = Ask 'Path of the token file on this machine' $(if ($s.GITHUB_TOKEN_HOST_FILE) { $s.GITHUB_TOKEN_HOST_FILE } else { $appFile })
        if (-not $s.GITHUB_TOKEN_HOST_FILE) { Die 'A token file is needed for option 2.' }
        $s.GITHUB_TOKEN_HOST_FILE = [IO.Path]::GetFullPath($s.GITHUB_TOKEN_HOST_FILE)
        if (-not (Test-Path -LiteralPath $s.GITHUB_TOKEN_HOST_FILE)) {
          Warn "$($s.GITHUB_TOKEN_HOST_FILE) doesn't exist yet: the relay reports that until the program that writes it has run."
        }
        $s.GITHUB_TOKEN_FILE = "/run/github-token/$(Split-Path -Leaf $s.GITHUB_TOKEN_HOST_FILE)"
        $s.GITHUB_TOKEN = ''
        Note "Its folder is mounted read-only; the helper's user ($($s.PCH_UID)) must be able to read the file."
      } else {
        $s.GITHUB_TOKEN_FILE = ''; $s.GITHUB_TOKEN_HOST_FILE = ''
        if (-not $s.GITHUB_TOKEN) {
          Note 'Create a fine-grained token at https://github.com/settings/personal-access-tokens/new'
          Note "  Repository access: Only select repositories -> $($s.GITHUB_REPOS)"
          Note '  Repository permissions: Pull requests -> Read and write; Actions -> Read (for the watchdog''s CI-run check)'
          Note '  With CI_SECOND_GATES in .env (a second workflow that reports through a commit status): Commit statuses -> Read'
          Note "  (A classic token with the `"repo`" scope works too. Steps: $RepoUrl/blob/main/docs/relay.md#the-github-token)"
        }
        $s.GITHUB_TOKEN = Ask-Secret 'GitHub token' $s.GITHUB_TOKEN
        if (-not $s.GITHUB_TOKEN) {
          Warn "No token given: PRs with merge conflicts won't be sent back. Re-run the installer to add one."
          $s.RELAY_FIX_CONFLICTS = 'false'
        }
      }
    } else {
      $s.RELAY_FIX_CONFLICTS = 'false'
    }
    $s.RELAY_PORT = Ask 'Relay port' $s.RELAY_PORT
    $s.RELAY_PATH = Ask 'Webhook path' $s.RELAY_PATH
    if ($s.GITHUB_WEBHOOK_SECRET -and -not (Confirm 'Keep the existing webhook secret?' $true)) { $s.GITHUB_WEBHOOK_SECRET = '' }
    if (-not $s.GITHUB_WEBHOOK_SECRET) { $s.GITHUB_WEBHOOK_SECRET = New-Secret }
  } else {
    $s.RELAY = 'false'
    $s.RELAY_FIX_CONFLICTS = 'false'
  }

  Step 'Watchdog: wake agents whose work stalled'
  $s.WATCHDOG = Pick 'WATCHDOG' 'true'
  $s.WATCHDOG_INTERVAL_SEC = Pick 'WATCHDOG_INTERVAL_SEC' '60'
  $s.WATCHDOG_STALL_SEC = Pick 'WATCHDOG_STALL_SEC' '180'
  $s.WATCHDOG_MAX_NUDGES = Pick 'WATCHDOG_MAX_NUDGES' '2'
  $s.WATCHDOG_HEAL_FAILED_FINALIZE = Pick 'WATCHDOG_HEAL_FAILED_FINALIZE' 'true'
  $s.WATCHDOG_RETRY_DEFERRED = Pick 'WATCHDOG_RETRY_DEFERRED' 'true'
  $s.WATCHDOG_RELEASE_HOLDS = Pick 'WATCHDOG_RELEASE_HOLDS' 'true'
  $s.WATCHDOG_KEEP_HOLDS_FOR_CI = Pick 'WATCHDOG_KEEP_HOLDS_FOR_CI' 'false'
  $s.WATCHDOG_BOARD_CANCELLED_HOLDS = Pick 'WATCHDOG_BOARD_CANCELLED_HOLDS' 'true'
  $s.WATCHDOG_DETACHED_RUNS = Pick 'WATCHDOG_DETACHED_RUNS' 'true'
  $s.WATCHDOG_CANCEL_DETACHED_RUNS = Pick 'WATCHDOG_CANCEL_DETACHED_RUNS' 'false'
  $s.WATCHDOG_CLEAR_DEAD_LINKS = Pick 'WATCHDOG_CLEAR_DEAD_LINKS' 'true'
  $s.WATCHDOG_ROUTE_QUESTIONS = Pick 'WATCHDOG_ROUTE_QUESTIONS' 'true'
  $s.WATCHDOG_PAUSED_ADDRESSEE_CARDS = Pick 'WATCHDOG_PAUSED_ADDRESSEE_CARDS' 'true'
  $s.WATCHDOG_CI_RUNS = Pick 'WATCHDOG_CI_RUNS' 'true'
  $s.WATCHDOG_CI_RERUN_JOBS = Pick 'WATCHDOG_CI_RERUN_JOBS' ''
  $s.WATCHDOG_CI_RERUN_MAX = Pick 'WATCHDOG_CI_RERUN_MAX' '2'
  $s.WATCHDOG_CI_BACKSTOP_MIN = Pick 'WATCHDOG_CI_BACKSTOP_MIN' '360'
  $s.WATCHDOG_DELIVER_ANSWERS = Pick 'WATCHDOG_DELIVER_ANSWERS' 'true'
  $s.WATCHDOG_APPROVE_MERGED = Pick 'WATCHDOG_APPROVE_MERGED' 'true'
  $s.WATCHDOG_RETURN_ESCALATED_REVIEWS = Pick 'WATCHDOG_RETURN_ESCALATED_REVIEWS' 'false'
  $s.WATCHDOG_CANCELLED_BLOCKERS = Pick 'WATCHDOG_CANCELLED_BLOCKERS' 'true'
  $s.WATCHDOG_RESUME_SWEEP = Pick 'WATCHDOG_RESUME_SWEEP' 'true'
  $s.WATCHDOG_RESUME_SWEEP_LIMIT = Pick 'WATCHDOG_RESUME_SWEEP_LIMIT' '0'
  $s.WATCHDOG_RESUME_SETTLE_MIN = Pick 'WATCHDOG_RESUME_SETTLE_MIN' '10'
  # WATCHDOG_LIMIT_PAUSE: the setting's name before 1.12.
  $s.WATCHDOG_USAGE_LIMIT_PAUSE = Pick 'WATCHDOG_USAGE_LIMIT_PAUSE' (Pick 'WATCHDOG_LIMIT_PAUSE' 'true')
  $s.WATCHDOG_LIMIT_RESUME_GRACE_MIN = Pick 'WATCHDOG_LIMIT_RESUME_GRACE_MIN' '5'
  $s.WATCHDOG_LIMIT_TIME_ZONE = Pick 'WATCHDOG_LIMIT_TIME_ZONE' ''
  $s.WATCHDOG_NOTIFY_ISSUE = Pick 'WATCHDOG_NOTIFY_ISSUE' ''
  $s.WATCHDOG_STAGES_WIPE = Pick 'WATCHDOG_STAGES_WIPE' 'true'
  $s.WATCHDOG_REPORT_READY_TO_MERGE = Pick 'WATCHDOG_REPORT_READY_TO_MERGE' 'false'
  $s.WATCHDOG_WORKTREE_LINKS = Pick 'WATCHDOG_WORKTREE_LINKS' 'true'
  $s.WATCHDOG_SELF_WAKES = Pick 'WATCHDOG_SELF_WAKES' 'true'
  Say 'Paperclip loses track of work in a few known ways: a hand-off whose wake is dropped, blockers that'
  Say 'finish without anything picking the issue up, holds nobody can release. Every minute the watchdog'
  Say 'looks for these and wakes the right agent. Below, each check can be turned off on its own.'
  Say ''
  if (Confirm 'Turn the watchdog on?' (Truthy $s.WATCHDOG)) {
    $s.WATCHDOG = 'true'
    if (Confirm 'Adjust its timing?' $false) {
      $s.WATCHDOG_INTERVAL_SEC = Ask 'Check every (seconds)' $s.WATCHDOG_INTERVAL_SEC
      $s.WATCHDOG_STALL_SEC = Ask 'Act after an issue has been quiet for (seconds)' $s.WATCHDOG_STALL_SEC
      $s.WATCHDOG_MAX_NUDGES = Ask 'Nudge comments per stalled issue' $s.WATCHDOG_MAX_NUDGES
    }
    Say 'A done blocker whose workspace clean-up failed keeps its dependants blocked for good.'
    $s.WATCHDOG_HEAL_FAILED_FINALIZE = if (Confirm 'Repair blockers stuck on a failed workspace clean-up?' (Truthy $s.WATCHDOG_HEAL_FAILED_FINALIZE)) { 'true' } else { 'false' }
    Say 'A wake deferred behind a stopped run waits forever. Paperclip''s "send queued messages now" retries it.'
    $s.WATCHDOG_RETRY_DEFERRED = if (Confirm 'Press it for such wakes (never interrupts a running run)?' (Truthy $s.WATCHDOG_RETRY_DEFERRED)) { 'true' } else { 'false' }
    Say 'A run that stopped without a record Paperclip can verify, or that Paperclip cancelled before it started, leaves its issue held for good.'
    $s.WATCHDOG_RELEASE_HOLDS = if (Confirm 'Release such holds (the run has stopped; the agent checks its branch before continuing)?' (Truthy $s.WATCHDOG_RELEASE_HOLDS)) { 'true' } else { 'false' }
    Say 'An issue created from another issue''s work is linked to that issue''s workspace. Once that'
    Say 'workspace is closed, every run on the issue fails at setup until the link is cleared.'
    $s.WATCHDOG_CLEAR_DEAD_LINKS = if (Confirm 'Clear such links (the next run gets a new isolated workspace; live workspaces are never touched)?' (Truthy $s.WATCHDOG_CLEAR_DEAD_LINKS)) { 'true' } else { 'false' }
    Say 'Paperclip never delivers a question card an agent addresses to a teammate who isn''t the issue''s'
    Say 'assignee: the card waits for good. `pch blocked` lists them either way.'
    $s.WATCHDOG_ROUTE_QUESTIONS = if (Confirm 'Give the teammate an issue that asks it to answer the card (closed once it''s answered)?' (Truthy $s.WATCHDOG_ROUTE_QUESTIONS)) { 'true' } else { 'false' }
    if (Truthy $s.WATCHDOG_ROUTE_QUESTIONS) {
      Say 'Paperclip refuses a card addressed to a paused agent, so the asker sends it to you instead'
      Say '("Who can rule while <teammate> is paused?").'
      $s.WATCHDOG_PAUSED_ADDRESSEE_CARDS = if (Confirm 'Once that teammate is running again, answer such a card for you: ask them directly?' (Truthy $s.WATCHDOG_PAUSED_ADDRESSEE_CARDS)) { 'true' } else { 'false' }
    }
    Say 'An agent that waits on a CI run often stops, or its monitor gives up, before the run finishes.'
    Say 'This uses the GitHub token from the merge-conflict question above (it needs "Actions: Read"); without a token it stays off.'
    Say 'If part of your CI reports through a commit status from a second workflow, set CI_SECOND_GATES in .env afterwards'
    Say "(it needs `"Commit statuses: Read`" too; see $RepoUrl/blob/main/docs/watchdog.md#a-second-gate-on-a-run)."
    if (Confirm 'Tell the agent once the CI run it named has finished?' (Truthy $s.WATCHDOG_CI_RUNS)) {
      $s.WATCHDOG_CI_RUNS = 'true'
      Say 'Jobs you know to be flaky can be re-run before the agent is told (needs "Actions: Read and write").'
      $s.WATCHDOG_CI_RERUN_JOBS = Ask 'Flaky job names, as a regular expression (empty: never re-run)' $s.WATCHDOG_CI_RERUN_JOBS
    } else {
      $s.WATCHDOG_CI_RUNS = 'false'
    }
    Say 'When you answer an agent''s card while its issue waits on your review, Paperclip wakes you, not the agent.'
    $s.WATCHDOG_DELIVER_ANSWERS = if (Confirm 'Return such an issue to the agent with your answer (your "changes requested")?' (Truthy $s.WATCHDOG_DELIVER_ANSWERS)) { 'true' } else { 'false' }
    Say 'Your merge approves an issue once. One the merge sent back for the rest of its work, handed back'
    Say 'to your approval stage after the merge, waits on you again. Only merges you made or queued count'
    Say '(the relay remembers them; needs the GitHub token).'
    $s.WATCHDOG_APPROVE_MERGED = if (Confirm 'Approve such an issue as your merge would have (only when its hand-off says nothing is left)?' (Truthy $s.WATCHDOG_APPROVE_MERGED)) { 'true' } else { 'false' }
    Say 'After 3 agent change requests in a row, Paperclip hands a review to you instead of back to the implementer.'
    $s.WATCHDOG_RETURN_ESCALATED_REVIEWS = if (Confirm "Return such reviews to the implementer (at most $($s.WATCHDOG_MAX_NUDGES) times per issue)?" (Truthy $s.WATCHDOG_RETURN_ESCALATED_REVIEWS)) { 'true' } else { 'false' }
    Say 'Paperclip never counts a cancelled blocker as resolved, so its dependants stay blocked.'
    $s.WATCHDOG_CANCELLED_BLOCKERS = if (Confirm 'Tell the dependant''s agent why the blocker was cancelled, so it can remove or replace it?' (Truthy $s.WATCHDOG_CANCELLED_BLOCKERS)) { 'true' } else { 'false' }
    Say 'Pausing an agent with runs queued makes Paperclip block those issues, and resuming it restarts none of them.'
    $s.WATCHDOG_RESUME_SWEEP = if (Confirm 'Restore such issues when the agent is resumed (a few at a time; others are never touched)?' (Truthy $s.WATCHDOG_RESUME_SWEEP)) { 'true' } else { 'false' }
    Say 'When a plan hits its usage limit (Claude or Codex), every agent on it fails its next run, and Paperclip keeps retrying them.'
    $s.WATCHDOG_USAGE_LIMIT_PAUSE = if (Confirm 'Pause the agents on a plan that hits its usage limit (each once idle) and resume them when it resets?' (Truthy $s.WATCHDOG_USAGE_LIMIT_PAUSE)) { 'true' } else { 'false' }
    if (Truthy $s.WATCHDOG_USAGE_LIMIT_PAUSE) { Set-LimitZone }
    Say 'After this machine restarts (WSL shut down, say), Paperclip shows the runs it was executing as still'
    Say 'running until you cancel each, and their agents'' other runs wait behind them.'
    $s.WATCHDOG_CANCEL_DETACHED_RUNS = if (Confirm 'Cancel such runs when the helper can prove this machine restarted under them (the helper must run on Paperclip''s machine)?' (Truthy $s.WATCHDOG_CANCEL_DETACHED_RUNS)) { 'true' } else { 'false' }
    Say 'Once every reviewer has approved, an issue waits at your approval stage, and nothing says its PR can be queued.'
    $s.WATCHDOG_REPORT_READY_TO_MERGE = if (Confirm 'Tell you once such a PR is clean and green (on the issue; needs the GitHub token)?' (Truthy $s.WATCHDOG_REPORT_READY_TO_MERGE)) { 'true' } else { 'false' }
    Say 'Some things only you can settle: a usage-limit pause, wiped review stages, a merge-queue drop.'
    Say 'The helper always logs them; it can also comment on an issue you watch (in the same company).'
    Say 'Pick one assigned to a person or to nobody: a comment wakes an agent assignee.'
    $s.WATCHDOG_NOTIFY_ISSUE = Ask 'Issue for the helper''s notes to you, e.g. ACM-12 (empty: the log only)' $s.WATCHDOG_NOTIFY_ISSUE
  } else {
    $s.WATCHDOG = 'false'
  }

  Step 'Cost sync: what subscription runs would have cost'
  $s.COST_SYNC = Pick 'COST_SYNC' 'true'
  $s.COST_SYNC_SINCE = Pick 'COST_SYNC_SINCE'
  Say 'Paperclip records $0 for runs on a Claude or ChatGPT subscription. Cost sync posts each run''s'
  Say 'API-equivalent cost (Claude Code''s own figure; Codex estimated from tokens at OpenAI list prices).'
  Say 'Runs billed to an API key are never touched. Posted amounts count toward budgets and can''t be deleted.'
  Say 'What it would post now:'
  (Invoke-Helper costs).Text -split "`n" | ForEach-Object { Note $_ }
  if (Confirm 'Turn cost sync on?' (Truthy $s.COST_SYNC)) {
    $s.COST_SYNC = 'true'
    if (-not $s.COST_SYNC_SINCE -and -not (Test-Path (Join-Path (Join-Path $Dir 'data') 'cost-synced.json'))) {
      # Unattended, nobody saw the preview: only runs from now on, unless COST_SYNC_SINCE says otherwise.
      if (-not (Confirm 'Include runs that already finished (the list above)?' (-not $NonInteractive))) {
        $s.COST_SYNC_SINCE = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ', [Globalization.CultureInfo]::InvariantCulture)
      }
    }
  } else {
    $s.COST_SYNC = 'false'
  }

  Step 'Writing files'
  $envText = Get-EnvText
  $composeText = Get-ComposeText
  Show-File $composePath $composeText
  Show-File $envPath $envText
  if (-not (Confirm 'Write these files and start the helper?' $true)) { Die 'Nothing written.' }
  Write-Utf8File $composePath $composeText
  Write-Utf8File $envPath $envText

  Step 'Starting'
  $up = Invoke-Docker compose -f $composePath up -d --remove-orphans
  if ($up.Code -ne 0) { Say $up.Text; Die 'docker compose up failed.' }
  Start-Sleep -Seconds 6
  (Invoke-Docker compose -f $composePath logs --no-log-prefix --tail 20 helper).Text -split "`n" | ForEach-Object { Note $_ }

  if ((Truthy $s.RELAY) -and (Truthy $s.RELAY_FIX_CONFLICTS)) {
    # Prints nothing with an image older than 1.2.
    (Invoke-Docker compose -f $composePath run --rm helper check).Text -split "`n" | Where-Object { $_ -like 'GitHub:*' } | ForEach-Object { Note $_ }
  }

  if (Truthy $s.RELAY) {
    Step 'Webhook'
    $local = "http://127.0.0.1:$($s.RELAY_PORT)$($s.RELAY_PATH)"
    try {
      Add-Type -AssemblyName System.Net.Http
      $client = New-Object System.Net.Http.HttpClient
      $body = $client.GetAsync($local).GetAwaiter().GetResult().Content.ReadAsStringAsync().GetAwaiter().GetResult()
      $client.Dispose()
      if ($body -like '*POST only*') { Note "The relay answers on this machine at $local." } else { throw 'unexpected answer' }
    } catch { Warn "The relay doesn't answer on $local yet: check ``docker compose logs``." }
    Say "GitHub must reach that path over HTTPS: forward exactly $($s.RELAY_PATH) to http://localhost:$($s.RELAY_PORT)"
    Say "with a tunnel or reverse proxy (see $RepoUrl#networking)."
    $webhookUrl = $env:PCH_WEBHOOK_URL
    if (-not $webhookUrl -and $s.PAPERCLIP_PUBLIC_URL -like 'https://*') { $webhookUrl = "$($s.PAPERCLIP_PUBLIC_URL)$($s.RELAY_PATH)" }
    $webhookUrl = Ask 'Public webhook URL (empty to skip)' $webhookUrl
    if ($webhookUrl) {
      Test-WebhookUrl $webhookUrl
      $ghReady = $false
      if (Get-Command gh -ErrorAction SilentlyContinue) { & gh auth status *> $null; $ghReady = ($LASTEXITCODE -eq 0) }
      if ($ghReady -and (Confirm "Create or update the webhook on $($s.GITHUB_REPOS) with gh?" $true)) {
        New-Webhooks $webhookUrl
        Start-Sleep -Seconds 4
        if ((Invoke-Docker compose -f $composePath logs --no-log-prefix --since 30s helper).Text -match '"event":"ping"') { Ok "The relay received GitHub's ping." }
      } else {
        Show-ManualWebhook $webhookUrl
      }
    } else {
      Show-ManualWebhook ''
    }
  }

  Step 'The pch command'
  $hasWrapper = Write-Wrapper
  if (-not $env:PCH_NO_ALIAS) { Install-Alias $hasWrapper }
  # Usable in this window too.
  $pchBody = if ($hasWrapper) { [scriptblock]::Create("& `"$wrapperPath`" @args") }
  else { [scriptblock]::Create("docker compose -f `"$composePath`" run --rm helper @args") }
  Set-Item -Path Function:global:pch -Value $pchBody

  Step 'Done'
  Ok 'Paperclip Helper is running. It runs in the background and restarts with Docker.'
  Say ''
  Say 'Try:'
  Say '  pch status         what it is doing'
  Say '  pch why ISSUE-1    why nobody is working on an issue'
  Say '  pch help           every command'
  if ($hasWrapper) { Say 'Update:    pch update' }
  else { Say "Update:    cd `"$Dir`"; docker compose pull; docker compose up -d" }
  Say "Settings:  re-run this installer, or edit $envPath and run docker compose up -d"
}

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}
try {
  Install-PaperclipHelper
} catch {
  if (-not $script:PchDied) { Write-Host "x $($_.Exception.Message)" -ForegroundColor Red; Write-Host $_.ScriptStackTrace }
  if ($env:PCH_NONINTERACTIVE) { exit 1 }
}
