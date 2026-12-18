#Requires -Version 5.1
<#
.SYNOPSIS
    TIA Portal Openness bridge. Performs one action per invocation and prints a
    single JSON object to stdout. All diagnostics go to stderr.
.DESCRIPTION
    Driven by the Node.js MCP server. Never write anything to stdout except the
    final JSON line, otherwise the MCP stdio protocol is corrupted.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Action,
    [string]$ParamsJson = '{}',
    [string]$Version = 'auto',
    [ValidateSet('attach', 'headless', 'visible')][string]$Mode = 'attach'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Windows PowerShell 5.1 默认用系统 ANSI (GBK on zh-CN) 编码 [Console]::Out，
# 而 Node 侧按 UTF-8 读取 stdout。若不统一，所有中文错误信息都会变成不可逆乱码。
# ConvertTo-Json 在 5.1 中不会转义非 ASCII，因此必须在这里强制 UTF-8 输出。
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

# ---------------------------------------------------------------------------
# stdout / stderr discipline
# ---------------------------------------------------------------------------
function Log([string]$msg) { [Console]::Error.WriteLine("[openness-bridge] $msg") }
# SafeGet evaluates a scriptblock and returns $default on any error. Because
# try/catch cannot be used as an inline hashtable value in PowerShell 5.1, this
# helper is used everywhere a property access may throw.
function SafeGet([scriptblock]$sb, $default = $null) {
    try { $v = & $sb; if ($null -ne $v) { return $v } } catch { }
    return $default
}
function Emit([hashtable]$obj) {
    $json = $obj | ConvertTo-Json -Depth 40 -Compress
    [Console]::Out.WriteLine($json)
}
function EmitOk($data) { Emit @{ ok = $true; data = $data; error = $null; action = $Action } }
function EmitFail([string]$message, [string]$kind = 'runtime') {
    Emit @{ ok = $false; data = $null; error = @{ message = $message; kind = $kind }; action = $Action }
}

$script:Params = $null
try {
    # Env var is authoritative (avoids Windows command-line backslash mangling);
    # -ParamsJson remains a fallback for direct/manual invocations.
    $rawParams = $ParamsJson
    if ($env:TIA_PARAMS_JSON -and $env:TIA_PARAMS_JSON.Trim() -ne '') { $rawParams = $env:TIA_PARAMS_JSON }
    if ($rawParams -and $rawParams.Trim() -ne '' -and $rawParams.Trim() -ne '{}') {
        # PS 5.1 has no -AsHashtable; use a PSCustomObject and probe its properties.
        $script:Params = $rawParams | ConvertFrom-Json
    }
} catch {
    EmitFail("ParamsJson is not valid JSON: $($_.Exception.Message)" , 'bad_input')
    exit 1
}

function Normalize-WinPath($v) {
    # Windows command-line / MSYS argument conversion can turn D:\a\b.xml into
    # D://a//b.xml. V16 Openness rejects that with "path cannot be a specific
    # path". Normalize to canonical single-backslash Windows paths.
    if ($v -is [string]) {
        $s = $v.Replace('/', '\')
        if ($s.StartsWith('\\')) { $s = '\\' + ($s.Substring(2) -replace '\\{2,}', '\') }
        else { $s = $s -replace '\\{2,}', '\' }
        return $s
    }
    if ($v -is [array]) { return @($v | ForEach-Object { Normalize-WinPath $_ }) }
    return $v
}
$script:PathParams = @('projectPath', 'templateFile', 'outputDir', 'folder', 'sourceFiles')
function P([string]$name, $default = $null) {
    if ($null -ne $script:Params -and $script:Params.PSObject.Properties.Name -contains $name) {
        $v = $script:Params.$name
        if ($null -ne $v) {
            if ($script:PathParams -contains $name) { return Normalize-WinPath $v }
            return $v
        }
    }
    return $default
}

# ---------------------------------------------------------------------------
# Environment discovery (no assembly load required)
# ---------------------------------------------------------------------------
function Get-PortalInstallations {
    $roots = @(
        "${env:ProgramFiles}\Siemens\Automation",
        "${env:ProgramFiles(x86)}\Siemens\Automation"
    ) | Where-Object { $_ -and (Test-Path $_) }

    $result = @()
    foreach ($root in $roots) {
        Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^Portal\s+V(\d+)$' } |
            ForEach-Object {
                $verNum = [int]([regex]::Match($_.Name, '\d+').Value)
                $apiRoot = Join-Path $_.FullName 'PublicAPI'
                $apis = @()
                if (Test-Path $apiRoot) {
                    Get-ChildItem -LiteralPath $apiRoot -Directory -ErrorAction SilentlyContinue | ForEach-Object {
                        $apiDir = $_.FullName
                        $net48 = Join-Path $apiDir 'net48'
                        if (Test-Path $net48) { $apiDir = $net48 }
                        $mainDll = Join-Path $apiDir 'Siemens.Engineering.dll'
                        $baseDll = Join-Path $apiDir 'Siemens.Engineering.Base.dll'
                        if ((Test-Path $mainDll) -or (Test-Path $baseDll)) {
                            $apis += [ordered]@{
                                apiVersion = $_.Name
                                apiDir    = $apiDir
                                modular   = (Test-Path $baseDll)
                            }
                        }
                    }
                }
                # Skip Portal dirs that carry no Openness PublicAPI (e.g. stray
                # multi-user or helper installs under Program Files (x86)).
                if ($apis.Count -eq 0) { return }
                $exe = Join-Path $_.FullName 'Bin\Siemens.Automation.Portal.exe'
                if (-not (Test-Path $exe)) { $exe = Join-Path $_.FullName 'Siemens.Automation.Portal.exe' }
                $fileVer = $null
                if (Test-Path $exe) { $fileVer = (Get-Item $exe).VersionInfo.FileVersion }
                $result += [ordered]@{
                    version     = "V$verNum"
                    versionNum  = $verNum
                    installDir  = $_.FullName
                    executable  = $exe
                    fileVersion = $fileVer
                    apiVersions = $apis
                }
            }
    }
    # Dedupe by version number, keeping the one with the most APIs; then sort.
    $dedup = @{}
    foreach ($r in $result) {
        if (-not $dedup.ContainsKey($r.version) -or @($r.apiVersions).Count -gt @($dedup[$r.version].apiVersions).Count) {
            $dedup[$r.version] = $r
        }
    }
    return @($dedup.Values | Sort-Object versionNum -Descending)
}

function Get-RunningPortalProcesses {
    $procs = Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessName -match 'Siemens\.Automation\.Portal' } |
        Select-Object Id, ProcessName, Path, StartTime
    return @($procs)
}

function Get-OpennessGroupStatus {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $tokenSids = @($identity.Groups | ForEach-Object { $_.Value })
    # Group names changed across Portal generations; probe every known alias and
    # report the canonical one actually present in SAM / the current token.
    # V21 installs "Siemens TIA Engineer", older docs call it "TIA Engineer".
    $aliases = @(
        @{ canonical = 'Siemens TIA Openness'; names = @('Siemens TIA Openness', 'TIA Openness') },
        @{ canonical = 'Siemens TIA Engineer'; names = @('Siemens TIA Engineer', 'TIA Engineer') }
    )
    $rows = @()
    foreach ($entry in $aliases) {
        $inSam = $false; $sid = $null; $matched = $null
        foreach ($n in $entry.names) {
            try {
                $g = Get-LocalGroup -Name $n -ErrorAction Stop
                $inSam = $true; $sid = $g.SID.Value; $matched = $n
                break
            } catch { }
        }
        $inToken = ($sid -and ($tokenSids -contains $sid))
        $rows += [ordered]@{
            group = $entry.canonical
            actualName = $matched
            existsInSam = $inSam
            presentInToken = [bool]$inToken
        }
    }
    return @($rows)
}

# ---------------------------------------------------------------------------
# Assembly loading
# ---------------------------------------------------------------------------
$script:LoadedVersion = $null
$script:LoadedPortal = $null
$script:AssemblyResolveDirs = @()

# Siemens Openness resolves several dependency assemblies lazily (ClientAdapter
# marshaller hooks, ObjectModel implementation, Contract). The Openness client
# runs inside powershell.exe, so the default .NET probing path does not include
# the Portal install tree. Register a resolver that maps unresolved names onto
# every known dependency directory. Without this, some monolithic versions
# (notably V17) start the Portal process but fail to handshake with
# "Connection to TiaPortal failed."
function Register-AssemblyResolver([string[]]$dirs) {
    $script:AssemblyResolveDirs = @($dirs | Where-Object { $_ -and (Test-Path $_) })
    if ($script:AssemblyResolverInstalled) { return }
    try {
        $handler = [System.ResolveEventHandler] {
            param($sender, $e)
            try {
                $short = ([System.Reflection.AssemblyName]::new($e.Name)).Name
                foreach ($a in [AppDomain]::CurrentDomain.GetAssemblies()) {
                    if ($a.GetName().Name -eq $short) { return $a }
                }
                foreach ($d in $script:AssemblyResolveDirs) {
                    $f = Join-Path $d ($short + '.dll')
                    if (Test-Path -LiteralPath $f) { return [Reflection.Assembly]::LoadFrom($f) }
                }
            } catch { Log "AssemblyResolve failed: $($_.Exception.Message)" }
            return $null
        }
        [AppDomain]::CurrentDomain.add_AssemblyResolve($handler)
        $script:AssemblyResolverInstalled = $true
        Log "AssemblyResolve handler installed for: $($script:AssemblyResolveDirs -join '; ')"
    } catch { Log "AssemblyResolve handler not installed: $($_.Exception.Message)" }
}

function Resolve-Portal([string]$wantVersion) {
    $installs = @(Get-PortalInstallations)
    if ($wantVersion -and $wantVersion -ne 'auto') {
        $w = $wantVersion.Trim().ToUpperInvariant()
        if (-not $w.StartsWith('V')) { $w = "V$w" }
        $hit = $installs | Where-Object { $_.version -eq $w } | Select-Object -First 1
        if (-not $hit) {
            $have = ($installs | ForEach-Object { $_.version }) -join ', '
            throw "未找到 TIA Portal $w 安装。已检测到: $have" 
        }
        return $hit
    }
    if ($installs.Count -eq 0) { throw '未检测到任何 TIA Portal 安装（C:\Program Files\Siemens\Automation\Portal Vxx）。' }
    return $installs[0]
}

function Resolve-ApiDir($portal, [string]$wantApi) {
    $apis = @($portal.apiVersions)
    if ($apis.Count -eq 0) { throw "TIA Portal $($portal.version) 下未找到 PublicAPI 程序集目录。" }
    if ($wantApi -and $wantApi -ne 'auto') {
        $hit = $apis | Where-Object { $_.apiVersion -eq $wantApi } | Select-Object -First 1
        if (-not $hit) {
            $have = ($apis | ForEach-Object { $_.apiVersion }) -join ', '
            throw "PublicAPI $wantApi 不存在。可用: $have"
        }
        return $hit
    }
    # Prefer the API whose version matches the Portal version, else highest.
    $hit = $apis | Where-Object { $_.apiVersion -eq $portal.version } | Select-Object -First 1
    if (-not $hit) { $hit = @($apis | Sort-Object { [int]([regex]::Match($_.apiVersion, '\d+').Value) } -Descending)[0] }
    return $hit
}

function Import-OpennessAssemblies {
    $portal = Resolve-Portal $Version
    $api = Resolve-ApiDir $portal (P 'apiVersion' 'auto')
    $apiDir = $api.apiDir
    $binApi = Join-Path $portal.installDir 'Bin\PublicAPI'
    # Client/Server subfolders hold the marshaller-hook assemblies that the
    # Openness client resolves lazily at handshake time.
    $depDirs = @($apiDir, $binApi, (Join-Path $binApi $api.apiVersion),
                 (Join-Path $binApi 'Client'), (Join-Path $binApi 'Server'), (Join-Path $binApi 'AddIn'))
    # Only monolithic builds need the resolver. Modular (V21) assemblies pull a
    # large graph through Siemens' own loader; an AssemblyResolve handler there
    # recurses and crashes the process with STATUS_STACK_OVERFLOW (0xC00000FD).
    if (-not $api.modular) { Register-AssemblyResolver $depDirs }
    Log "loading Openness from $apiDir (modular=$($api.modular))"

    # Preload small dependency DLLs (Contract / ClientAdapter.Interfaces etc.).
    # Modular (V21) builds need Add-Type preloading; monolithic builds must NOT
    # use Add-Type on the main dll (it throws ReflectionTypeLoadException and
    # leaves a partially-loaded assembly in the AppDomain, which later makes
    # PlcBlockComposition.Import reject an otherwise valid FileInfo).
    if ($api.modular) {
        $preloadDirs = @($apiDir, (Join-Path $portal.installDir 'Bin\PublicAPI'))
        foreach ($d in $preloadDirs) {
            if (-not (Test-Path $d)) { continue }
            Get-ChildItem -LiteralPath $d -Filter 'Siemens.Engineering*.dll' -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Length -lt 30MB } |
                ForEach-Object {
                    try { Add-Type -Path $_.FullName -ErrorAction SilentlyContinue } catch { }
                }
        }
    }

    if ($api.modular) {
        foreach ($n in @('Siemens.Engineering.Base.dll', 'Siemens.Engineering.Step7.dll', 'Siemens.Engineering.Hmi.dll')) {
            $f = Join-Path $apiDir $n
            if (Test-Path $f) { try { Add-Type -Path $f -ErrorAction Stop } catch { Log "skip $n : $($_.Exception.Message)" } }
        }
    } else {
        # Monolithic (V16/V17/V20) builds reference Siemens.Engineering.Contract
        # and the ObjectModel implementation from Bin\PublicAPI[\<apiVersion>].
        # Add-Type -Path silently fails on those dependency assemblies, so use
        # Assembly.LoadFrom to get them into the AppDomain BEFORE the main dll.
        foreach ($d in $depDirs) {
            if (-not (Test-Path $d)) { continue }
            Get-ChildItem -LiteralPath $d -Filter '*.dll' -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Length -lt 30MB } |
                ForEach-Object { try { [Reflection.Assembly]::LoadFrom($_.FullName) | Out-Null } catch { Log "skip dependency $($_.Name)" } }
        }
        $main = Join-Path $apiDir 'Siemens.Engineering.dll'
        if (-not (Test-Path $main)) { throw "主程序集缺失: $main" }
        try { Add-Type -Path $main -ErrorAction Stop } catch {
            $msg = $_.Exception.Message
            if ($msg -match 'ReflectionTypeLoadException|Could not load file or assembly') {
                try { Add-Type -Path $main -ErrorAction Stop } catch { throw "加载 Openness 程序集失败: $($_.Exception.Message)" }
            } else { throw "加载 Openness 程序集失败: $msg" }
        }
    }

    $script:LoadedVersion = $portal.version
    $script:LoadedPortal = $portal
    return $portal
}

# ---------------------------------------------------------------------------
# Generic helpers: type lookup + reflection invocation (version tolerant)
# ---------------------------------------------------------------------------
function Get-LoadedType([string]$fullName) {
    foreach ($a in [AppDomain]::CurrentDomain.GetAssemblies()) {
        try { $t = $a.GetType($fullName, $false); if ($t) { return $t } } catch { }
    }
    return $null
}

# Resolve the first available type from a list of candidate full names. Openness
# moved several types between V17 (monolithic) and V21 (modular) assemblies, so
# callers pass all known names and we pick whichever is present in this version.
function Get-LoadedTypeAny([string[]]$names) {
    foreach ($n in $names) {
        $t = Get-LoadedType $n
        if ($t) { return $t }
    }
    return $null
}

function Get-ServiceObject($target, $serviceFullName) {
    if ($null -eq $target) { return $null }
    # $serviceFullName may be a single string, a string[] of candidate names, or
    # an already-resolved [Type].
    $t = $null
    foreach ($n in @($serviceFullName)) {
        if ($n -is [Type]) { $t = $n; break }
        $t = Get-LoadedType ([string]$n)
        if ($t) { break }
    }
    if (-not $t) { Log "service type not found: $serviceFullName"; return $null }
    $mi = $null
    foreach ($m in $target.GetType().GetMethods()) {
        if ($m.Name -eq 'GetService' -and $m.IsGenericMethodDefinition -and $m.GetGenericArguments().Count -eq 1) { $mi = $m; break }
    }
    if (-not $mi) { Log "GetService<T> not found on $($target.GetType().FullName)"; return $null }
    try { return $mi.MakeGenericMethod($t).Invoke($target, @()) } catch { Log "GetService invoke failed: $($_.Exception.Message)"; return $null }
}

# Export(SimaticML) requires the block to be compiled in the CURRENT process.
# Each MCP tool call is a separate PowerShell process and Save() does NOT
# persist the "compiled" flag, so read_block_source / export_block must
# recompile in-process before calling Export. Otherwise Export throws
# "The export cannot be made ..." (surfaced by Invoke-Method as a missing
# overload). Best-effort: never fail the whole call if compilation itself
# reports errors — Export will surface a precise error if the block is invalid.
function Ensure-Compiled($plc) {
    try {
        $ic = Get-ServiceObject $plc 'Siemens.Engineering.Compiler.ICompilable'
        if (-not $ic) { $ic = Get-ServiceObject $plc 'Siemens.Engineering.Compiler.ICompileProvider' }
        if (-not $ic) { Log 'Ensure-Compiled: no ICompilable service'; return }
        $null = $ic.Compile()
        Log 'Ensure-Compiled: compile done'
    } catch {
        Log "Ensure-Compiled: compile failed (continuing): $($_.Exception.Message)"
    }
}

function Invoke-Method($target, [string]$name, [object[]]$margs) {
    # Try to find a compatible overload; convert args to parameter types when possible.
    # NOTE: never name this parameter $args -- that is a PowerShell automatic variable
    # (all unbound positional args) and cannot be used as a normal bound parameter.
    if ($null -eq $margs) { $margs = @() }
    $methods = @($target.GetType().GetMethods() | Where-Object { $_.Name -eq $name })
    foreach ($m in $methods) {
        $ps = $m.GetParameters()
        if ($ps.Count -ne $margs.Count) { continue }
        try {
            $conv = [object[]]::new($ps.Count)
            for ($i = 0; $i -lt $ps.Count; $i++) {
                $pt = $ps[$i].ParameterType
                $av = $margs[$i]
                if ($null -eq $av) { $conv[$i] = $null; continue }
                if ($pt.IsInstanceOfType($av)) { $conv[$i] = $av; continue }
                if ($pt.IsEnum) { $conv[$i] = [Enum]::Parse($pt, [string]$av, $true); continue }
                if ($pt -eq [System.IO.FileInfo]) { $conv[$i] = [System.IO.FileInfo]::new([string]$av); continue }
                if ($pt -eq [System.IO.DirectoryInfo]) { $conv[$i] = [System.IO.DirectoryInfo]::new([string]$av); continue }
                # 目标是不可转换的委托类型（如 V21 的 UmacDelegate 可选回调）：回退为 $null
                if ($pt.IsSubclassOf([Delegate]) -or $pt -eq [Delegate] -or $pt -eq [System.MulticastDelegate]) {
                    $conv[$i] = $null; continue
                }
                try { $conv[$i] = [System.Convert]::ChangeType($av, $pt) }
                catch {
                    # 若实参是枚举而目标无法转换，尝试把该实参位置留空（可选参数常见）
                    if ($av -is [Enum]) { $conv[$i] = $null } else { throw }
                }
            }
            return $m.Invoke($target, $conv)
        } catch { Log "  overload $($m.ToString()) failed: $($_.Exception.Message)"; continue }
    }
    throw "未找到可调用的方法重载: $name($($margs.Count) 个参数)"
}

# ---------------------------------------------------------------------------
# Object model navigation
# ---------------------------------------------------------------------------
function Connect-Tia {
    Import-OpennessAssemblies | Out-Null
    $tiaType = Get-LoadedType 'Siemens.Engineering.TiaPortal'
    if (-not $tiaType) { throw 'TiaPortal 类型未找到，程序集可能未正确加载。' }

    if ($Mode -eq 'attach') {
        $gm = $tiaType.GetMethod('GetProcesses', [Reflection.BindingFlags]'Public,Static')
        if (-not $gm) { throw '当前 Openness 版本没有 GetProcesses() 静态方法。' }
        $procs = @($gm.Invoke($null, @()))
        if ($procs.Count -eq 0) {
            throw '当前没有运行中的 TIA Portal 实例可供附着。请先打开 TIA Portal，或将 mode 设为 headless/visible 由 Openness 自行启动。'
        }
        $want = P 'processId' $null
        $proc = $null
        if ($null -ne $want) { $proc = $procs | Where-Object { $_.Id -eq [int]$want } | Select-Object -First 1 }
        if (-not $proc) { $proc = $procs[0] }
        Log "attaching to TIA process $($proc.Id)"
        $script:OwnsTia = $false
        return $proc.Attach()
    }

    $modeEnum = Get-LoadedType 'Siemens.Engineering.TiaPortalMode'
    if ($Mode -eq 'visible') { $val = [Enum]::Parse($modeEnum, 'WithUserInterface') }
    else { $val = [Enum]::Parse($modeEnum, 'WithoutUserInterface') }
    Log "starting TIA Portal in $Mode mode"
    $script:OwnsTia = $true
    try { return [Activator]::CreateInstance($tiaType, @($val)) }
    catch {
        # The outermost message ("Connection to TiaPortal failed.") hides the
        # real cause (assembly resolution, Openness group, elevation, first-use
        # authorization). Surface the inner chain so version-specific failures
        # can be diagnosed from the MCP error text alone.
        $ex = $_.Exception; $chain = @()
        while ($ex) {
            $chain += "$($ex.GetType().Name): $($ex.Message)"
            if ($ex -is [Reflection.ReflectionTypeLoadException]) {
                foreach ($le in $ex.LoaderExceptions) { $chain += "  LoaderException: $($le.Message)" }
            }
            $ex = $ex.InnerException
        }
        Log "TiaPortal CreateInstance failed: $($chain -join ' <- ')"
        throw "无法启动 TIA Portal ($Mode, $($script:LoadedVersion))：$(($chain | Select-Object -First 3) -join ' <- ')"
    }
}

function Get-Project($tia, [string]$projectPath) {
    $projects = @($tia.Projects)
    if (-not $projectPath) {
        if ($projects.Count -eq 0) { throw '当前 TIA 实例中没有打开的工程。请提供 projectPath（headless/visible 模式下会自动打开）。' }
        return $projects[0]
    }
    $full = [System.IO.Path]::GetFullPath($projectPath)
    $name = [System.IO.Path]::GetFileNameWithoutExtension($full)
    $hit = $projects | Where-Object {
        try {
            $p = $_.Path.ToString()
            ($p -eq $full) -or ([System.IO.Path]::GetFileNameWithoutExtension($p) -eq $name)
        } catch { $false }
    } | Select-Object -First 1
    if ($hit) { return $hit }

    if ($Mode -ne 'attach') {
        Log "opening project $full"
        $fi = [System.IO.FileInfo]::new($full)
        # 优先普通 Open(FileInfo)：版本匹配时不会触发升级对话框。
        # 仅当失败时才尝试 OpenWithUpgrade（旧版本工程升级，可能需要人工确认）。
        try { return Invoke-Method $tia.Projects 'Open' @($fi) } catch { Log "  Open(FileInfo) failed: $($_.Exception.Message)" }
        return Invoke-Method $tia.Projects 'OpenWithUpgrade' @($fi)
    }
    throw "工程 '$projectPath' 未在当前 TIA 实例中打开。请先调用 tia_open_project，或改用 headless/visible 模式。"
}

function Get-AllPlcSoftware($project) {
    # V21 modular assemblies expose SoftwareContainer under HW.Features; older
    # monolithic builds used SW.SoftwareContainer. Try both.
    $scType = @(
        'Siemens.Engineering.HW.Features.SoftwareContainer',
        'Siemens.Engineering.SW.SoftwareContainer'
    )
    $plcs = @()
    foreach ($dev in $project.Devices) {
        $items = @()
        $stack = New-Object System.Collections.Stack
        $stack.Push($dev)
        # Device itself can carry SoftwareContainer on some CPU types
        $items += $dev
        while ($stack.Count -gt 0) {
            $cur = $stack.Pop()
            foreach ($di in @($cur.DeviceItems)) { $items += $di; $stack.Push($di) }
        }
        foreach ($it in $items) {
            $sc = Get-ServiceObject $it $scType
            if ($null -eq $sc) { continue }
            $sw = $sc.Software
            if ($null -eq $sw) { continue }
            if ($sw.GetType().Name -eq 'PlcSoftware') { $plcs += [pscustomobject]@{ Plc = $sw; Device = $dev; Item = $it } }
        }
    }
    return @($plcs)
}

function Find-Plc($project, [string]$plcName) {
    $all = @(Get-AllPlcSoftware $project)
    if ($plcName) {
        $hit = $all | Where-Object { $_.Plc.Name -eq $plcName -or $_.Device.Name -eq $plcName } | Select-Object -First 1
        if (-not $hit) {
            $names = ($all | ForEach-Object { $_.Plc.Name }) -join ', '
            throw "未找到 PLC '$plcName'。可用 PLC: $names"
        }
        return $hit
    }
    if ($all.Count -eq 0) { throw '工程中未找到任何 PLC 软件容器（PlcSoftware）。' }
    return $all[0]
}

function Get-BlockGroup($plc) { return $plc.BlockGroup }

function Get-AllBlocks($plc) {
    $bg = Get-BlockGroup $plc
    $blocks = @()
    $stack = New-Object System.Collections.Stack
    $stack.Push($bg)
    while ($stack.Count -gt 0) {
        $g = $stack.Pop()
        foreach ($b in @($g.Blocks)) {
            $blocks += [ordered]@{
                name = $b.Name
                type = $b.GetType().Name
                number = (Get-BlockNumber $b)
            }
        }
        foreach ($sub in @($g.Groups)) { $stack.Push($sub) }
    }
    return @($blocks)
}

function Get-BlockNumber($block) {
    try {
        $p = $block.GetType().GetProperty('Number')
        if ($p) { return [int]$p.GetValue($block) }
    } catch { }
    return $null
}

function Find-Block($plc, [string]$name) {
    $bg = Get-BlockGroup $plc
    $stack = New-Object System.Collections.Stack
    $stack.Push($bg)
    while ($stack.Count -gt 0) {
        $g = $stack.Pop()
        foreach ($b in @($g.Blocks)) { if ($b.Name -eq $name) { return $b } }
        foreach ($sub in @($g.Groups)) { $stack.Push($sub) }
    }
    return $null
}

# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------
function Do-Probe {
    $installs = @(Get-PortalInstallations)
    $procs = @(Get-RunningPortalProcesses | ForEach-Object { [ordered]@{ pid = $_.Id; name = $_.ProcessName; path = $_.Path; started = $_.StartTime.ToString('o') } })
    $groups = @(Get-OpennessGroupStatus)
    $is64 = [IntPtr]::Size -eq 8
    $dotnet = [System.Environment]::Version.ToString()
    $psver = $PSVersionTable.PSVersion.ToString()
    $tokenOk = @($groups | Where-Object { $_.presentInToken }).Count -gt 0
    EmitOk ([ordered]@{
        platform        = 'win32'
        is64BitProcess  = $is64
        powershell      = $psver
        dotnetFramework = $dotnet
        installations   = $installs
        runningProcesses= $procs
        opennessGroups  = $groups
        tokenHasOpennessGroup = $tokenOk
        hints           = @(
            '调用任何需要连接工程的工具前，请确认当前用户属于 Siemens TIA Openness 组并已注销重新登录。',
            'V17 及以上版本还需 Siemens TIA Engineer 组；V21 等新版本启动 Portal 时可能要求管理员提权（完整令牌）。',
            '若命令以 32 位进程运行，会出现程序集加载失败，请使用 64 位宿主。',
            'version=V16 时无 HardwareCatalog，tia_list_device_types 不支持；请直接用 typeIdentifier 调 tia_add_device。'
        )
    })
}

function Do-ListInstances {
    Import-OpennessAssemblies | Out-Null
    $tiaType = Get-LoadedType 'Siemens.Engineering.TiaPortal'
    $gm = $tiaType.GetMethod('GetProcesses', [Reflection.BindingFlags]'Public,Static')
    $procs = @($gm.Invoke($null, @()))
    $rows = @()
    foreach ($p in $procs) {
        $rows += [ordered]@{
            pid         = $p.Id
            projectPath = SafeGet { $p.ProjectPath }
            isValid     = SafeGet { $p.IsValid } $true
        }
    }
    EmitOk ([ordered]@{ instances = $rows; opennessVersion = $script:LoadedVersion })
}

function Do-ListProjects {
    $folder = P 'folder' $null
    $rows = @()
    if ($folder) {
        if (-not (Test-Path $folder)) { throw "目录不存在: $folder" }
        Get-ChildItem -LiteralPath $folder -File -Recurse:(P 'recursive' $false) -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -match '^\.ap\d{2}$' } |
            ForEach-Object { $rows += [ordered]@{ path = $_.FullName; name = $_.BaseName; version = $_.Extension; size = $_.Length; modified = $_.LastWriteTime.ToString('o') } }
    }
    $opened = @()
    try {
        $tia = Connect-Tia
        foreach ($p in $tia.Projects) {
            $pPath = SafeGet { $p.Path.ToString() }
            $opened += [ordered]@{ name = $p.Name; path = $pPath }
        }
    } catch { Log "list open projects skipped: $($_.Exception.Message)" }
    EmitOk ([ordered]@{ projectsOnDisk = $rows; openProjects = $opened; opennessVersion = $script:LoadedVersion })
}

function Do-GetProjectInfo {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $plcs = @(Get-AllPlcSoftware $proj)
    $pPath = SafeGet { $proj.Path.ToString() }
    $devs = @($proj.Devices | ForEach-Object { $d = $_; [ordered]@{ name = $d.Name; type = SafeGet { $d.TypeIdentifier } } })
    EmitOk ([ordered]@{
        name    = $proj.Name
        path    = $pPath
        devices = $devs
        plcs    = @($plcs | ForEach-Object { $_.Plc.Name })
        opennessVersion = $script:LoadedVersion
    })
}

function Do-ListDevices {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $rows = @()
    foreach ($dev in $proj.Devices) {
        $di = @()
        foreach ($item in @($dev.DeviceItems)) {
            $it = $item
            $di += [ordered]@{ name = $it.Name; type = SafeGet { $it.TypeIdentifier } }
        }
        $dName = $dev.Name
        $rows += [ordered]@{ name = $dName; type = SafeGet { $dev.TypeIdentifier }; deviceItems = $di }
    }
    EmitOk ([ordered]@{ devices = $rows; opennessVersion = $script:LoadedVersion })
}

function Do-ListBlocks {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    EmitOk ([ordered]@{ plc = $hit.Plc.Name; blocks = @(Get-AllBlocks $hit.Plc); opennessVersion = $script:LoadedVersion })
}

function Do-ReadBlockSource {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $name = P 'blockName' $null
    if (-not $name) { throw 'blockName 为必填参数。' }
    $block = Find-Block $hit.Plc $name
    if (-not $block) { throw "未找到块 '$name'。" }
    # Export needs the block compiled in this process (Save() does not persist it).
    Ensure-Compiled $hit.Plc
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("tia-exp-" + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    try {
        $eo = Get-LoadedTypeAny @('Siemens.Engineering.ExportOptions', 'Siemens.Engineering.SW.Blocks.ExportOptions')
        # Export(FileInfo targetFile, ExportOptions): target must be the output
        # FILE path (not a directory). Pre-compiled/consistent blocks export fine.
        $targetFile = Join-Path $tmp ($name + '.xml')
        $args = @([System.IO.FileInfo]::new($targetFile))
        if ($eo) { $args += @([Enum]::Parse($eo, 'None')) }
        try { Invoke-Method $block 'Export' $args | Out-Null }
        catch {
            throw "导出块失败（该块可能需要先编译）: $($_.Exception.Message)"
        }
        $files = @(Get-ChildItem -LiteralPath $tmp -File)
        if ($files.Count -eq 0) { throw '块导出成功但未生成文件。' }
        $content = [System.IO.File]::ReadAllText($files[0].FullName)
        EmitOk ([ordered]@{
            plc = $hit.Plc.Name; block = $name; exportedFile = $files[0].Name
            format = $files[0].Extension; contentLength = $content.Length; content = $content
            opennessVersion = $script:LoadedVersion
        })
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Do-CreateProject {
    $tia = Connect-Tia
    $path = P 'projectPath' $null
    $name = P 'projectName' $null
    if (-not $path -or -not $name) { throw 'projectPath 与 projectName 均为必填参数。' }
    $dir = [System.IO.Path]::GetFullPath($path)
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $di = [System.IO.DirectoryInfo]::new($dir)
    $proj = Invoke-Method $tia.Projects 'Create' @($di, $name)
    if (P 'save' $false) { $proj.Save() }
    $pPath = SafeGet { $proj.Path.ToString() }
    EmitOk ([ordered]@{ name = $proj.Name; path = $pPath; opennessVersion = $script:LoadedVersion })
}

function Do-OpenProject {
    $tia = Connect-Tia
    $path = P 'projectPath' $null
    if (-not $path) { throw 'projectPath 为必填参数。' }
    $proj = Get-Project $tia $path
    $plcs = @(Get-AllPlcSoftware $proj | ForEach-Object { $_.Plc.Name })
    $pPath = SafeGet { $proj.Path.ToString() }
    EmitOk ([ordered]@{ name = $proj.Name; path = $pPath; plcs = $plcs; opennessVersion = $script:LoadedVersion })
}

function Do-SaveProject {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $proj.Save()
    EmitOk ([ordered]@{ name = $proj.Name; saved = $true; opennessVersion = $script:LoadedVersion })
}

function Do-CloseProject {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $nm = $proj.Name
    $proj.Close()
    EmitOk ([ordered]@{ name = $nm; closed = $true; opennessVersion = $script:LoadedVersion })
}

function Do-ImportScl {
    # External source -> generate blocks. This is the only officially supported
    # way to author PLC code programmatically (V17+ removed ExternalSource.Create;
    # use CreateFromFile on the ExternalSources collection).
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $sources = @(P 'sourceFiles' @())
    if ($sources.Count -eq 0) { throw 'sourceFiles 为必填参数（.scl 文件路径数组）。' }

    $plc = $hit.Plc
    if (-not $plc.ExternalSourceGroup) { throw '无法获取 ExternalSourceGroup。请确认工程为 S7-1200/1500 且 Openness 版本匹配。' }

    # V17+/V21: CreateFromFile(string name, string path) -> PlcExternalSource.
    # IMPORTANT: the ExternalSources composition property must be dereferenced
    # inline off the live ExternalSourceGroup each time. Capturing it into a
    # variable first makes PowerShell return a null PSObject wrapper on V21.
    # Then call GenerateBlocksFromSource() ON EACH source object (void overload).
    $created = @()
    foreach ($s in $sources) {
        if (-not (Test-Path $s)) { throw "源文件不存在: $s" }
        $srcName = [System.IO.Path]::GetFileNameWithoutExtension($s)
        Log "creating external source '$srcName' from $s"
        $src = $null
        try { $src = $plc.ExternalSourceGroup.ExternalSources.CreateFromFile($srcName, $s) }
        catch {
            Log "CreateFromFile(string,string) failed: $($_.Exception.Message)"
            try { $src = $plc.ExternalSourceGroup.ExternalSources.CreateFromFile($srcName, [System.IO.FileInfo]::new($s)) }
            catch { throw "CreateFromFile 失败: $($_.Exception.Message)" }
        }
        if ($src) { $created += $src }
    }

    $gb = Get-LoadedTypeAny @(
        'Siemens.Engineering.SW.ExternalSources.GenerateBlockOption',
        'Siemens.Engineering.SW.ExternalSources.GenerateBlockOptions'
    )
    $generated = @()
    foreach ($src in $created) {
        $ga = @()
        if ($gb) { $ga = @([Enum]::Parse($gb, 'KeepOnError')) }
        try { $r = Invoke-Method $src 'GenerateBlocksFromSource' $ga }
        catch { Log "GenerateBlocksFromSource(option) failed, retry no-arg: $($_.Exception.Message)"; $r = Invoke-Method $src 'GenerateBlocksFromSource' @() }
        if ($r) { $generated += @($r) }
    }

    $msgs = @()
    foreach ($o in $generated) {
        $msgs += [ordered]@{ type = 'Generated'; text = (SafeGet { $o.Name } "$o") }
    }
    # Each MCP tool call is a separate process; persist generated blocks in the
    # same session when requested, otherwise changes are lost on process exit.
    $didSave = [bool](P 'save' $false)
    if ($didSave) { $proj.Save() }
    EmitOk ([ordered]@{
        plc = $plc.Name; imported = $sources; generatedCount = $generated.Count
        generationMessageCount = $msgs.Count; messages = $msgs; saved = $didSave
        opennessVersion = $script:LoadedVersion
    })
}

function Do-CreateBlock {
    # Create a block by importing a TIA-exported XML template (SimaticML).
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $tpl = P 'templateFile' $null
    $name = P 'blockName' $null
    if (-not $tpl -or -not (Test-Path $tpl)) { throw "模板 XML 不存在: $tpl" }
    if (-not $name) { throw 'blockName 为必填参数。' }
    $bg = Get-BlockGroup $hit.Plc
    $io = Get-LoadedTypeAny @('Siemens.Engineering.ImportOptions', 'Siemens.Engineering.SW.Blocks.ImportOptions')
    # Import(FileInfo path, ImportOptions): imports the SimaticML XML template.
    # The block name comes from the XML; if a distinct blockName is requested,
    # set it via the Name property (V21 PlcBlock.Name is writable before compile).
    $importArgs = @([System.IO.FileInfo]::new($tpl))
    if ($io) { $importArgs += @([Enum]::Parse($io, 'Override')) }
    Log "CreateBlock: tpl=$tpl exists=$(Test-Path $tpl) target=$($bg.Blocks.GetType().FullName) asm=$($bg.Blocks.GetType().Assembly.FullName) argTypes=$(($importArgs | ForEach-Object { if ($null -eq $_) { 'null' } else { $_.GetType().FullName } }) -join ',')"
    $imported = $null
    try { $imported = Invoke-Method $bg.Blocks 'Import' $importArgs }
    catch {
        # Some monolithic builds (V16) reject a FileInfo created via reflection
        # argument binding with "path cannot be a specific path". A direct native
        # call with a fresh FileInfo works on those versions.
        Log "Import via reflection failed; retrying native call: $($_.Exception.Message)"
        try {
            $fi = [System.IO.FileInfo]::new($tpl)
            if ($io) { $imported = $bg.Blocks.Import($fi, [Enum]::Parse($io, 'Override')) }
            else { $imported = $bg.Blocks.Import($fi) }
        } catch { throw "模板导入失败: $($_.Exception.Message)" }
    }
    $created = @()
    if ($imported) { $created += @($imported) }
    $target = $null
    if ($created.Count -gt 0) { $target = $created[0] }
    if ($target) {
        try { $target.Name = $name } catch { Log "block rename not supported: $($_.Exception.Message)" }
    } else {
        throw '模板导入未返回任何块。'
    }
    $bName = SafeGet { $target.Name } $name
    # Persist in this same process when requested — changes are lost on exit otherwise.
    $didSave = [bool](P 'save' $false)
    if ($didSave) { $proj.Save() }
    EmitOk ([ordered]@{ plc = $hit.Plc.Name; block = $bName; saved = $didSave; opennessVersion = $script:LoadedVersion })
}

function Do-DeleteBlock {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $name = P 'blockName' $null
    if (-not $name) { throw 'blockName 为必填参数。' }
    $block = Find-Block $hit.Plc $name
    if (-not $block) { throw "未找到块 '$name'。" }
    $ex = $tia.ExclusiveAccess("Deleting block $name")
    try { $block.Delete() } finally { if ($ex) { $ex.Dispose() } }
    $didSave = [bool](P 'save' $false)
    if ($didSave) { $proj.Save() }
    EmitOk ([ordered]@{ plc = $hit.Plc.Name; deleted = $name; saved = $didSave; opennessVersion = $script:LoadedVersion })
}

function Do-Compile {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $ic = Get-ServiceObject $hit.Plc 'Siemens.Engineering.Compiler.ICompilable'
    if (-not $ic) { $ic = Get-ServiceObject $hit.Item 'Siemens.Engineering.Compiler.ICompilable' }
    if (-not $ic) { throw '未找到 ICompilable 编译服务（不要使用 CompileProvider，它是 internal 实现）。' }
    $res = $ic.Compile()
    $errs = @(); $warns = @()
    foreach ($m in @($res.Messages)) {
        if ($null -eq $m) { continue }
        $row = [ordered]@{ text = SafeGet { $m.Text } "$m" }
        $mtype = SafeGet { $m.Type.ToString() }
        if ($mtype -eq 'Error') { $errs += $row }
        elseif ($mtype -eq 'Warning') { $warns += $row }
    }
    $state = SafeGet { $res.State.ToString() }
    EmitOk ([ordered]@{
        plc = $hit.Plc.Name; state = $state
        errorCount = $errs.Count; warningCount = $warns.Count
        errors = $errs; warnings = $warns; opennessVersion = $script:LoadedVersion
    })
}

function Do-Download {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $dp = Get-ServiceObject $hit.Item 'Siemens.Engineering.Download.DownloadProvider'
    if (-not $dp) { $dp = Get-ServiceObject $hit.Device 'Siemens.Engineering.Download.DownloadProvider' }
    if (-not $dp) { throw '未找到 DownloadProvider 服务，或该 CPU 未配置可下载接口。' }
    $ex = $tia.ExclusiveAccess('Downloading to PLC')
    try { $res = Invoke-Method $dp 'Download' @() } finally { if ($ex) { $ex.Dispose() } }
    $state = SafeGet { $res.State.ToString() }
    $detail = SafeGet { $res.ToString() }
    EmitOk ([ordered]@{
        plc = $hit.Plc.Name; state = $state
        detail = $detail; opennessVersion = $script:LoadedVersion
    })
}

function Do-ExportBlock {
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $hit = Find-Plc $proj (P 'plcName' $null)
    $name = P 'blockName' $null
    $out = P 'outputDir' $null
    if (-not $name -or -not $out) { throw 'blockName 与 outputDir 均为必填参数。' }
    $block = Find-Block $hit.Plc $name
    if (-not $block) { throw "未找到块 '$name'。" }
    # Export needs the block compiled in this process (Save() does not persist it).
    Ensure-Compiled $hit.Plc
    if (-not (Test-Path $out)) { New-Item -ItemType Directory -Path $out -Force | Out-Null }
    # A stale target file makes Export throw "file already exists"; remove first.
    $targetFile = Join-Path $out ($name + '.xml')
    if (Test-Path $targetFile) { Remove-Item -LiteralPath $targetFile -Force -ErrorAction SilentlyContinue }
    $eo = Get-LoadedTypeAny @('Siemens.Engineering.ExportOptions', 'Siemens.Engineering.SW.Blocks.ExportOptions')
    $args = @([System.IO.FileInfo]::new($targetFile))
    if ($eo) { $args += @([Enum]::Parse($eo, 'None')) }
    try { Invoke-Method $block 'Export' $args | Out-Null }
    catch { throw "导出块失败（该块可能需要先编译）: $($_.Exception.Message)" }
    $files = @(Get-ChildItem -LiteralPath $out -File | Where-Object { $_.LastWriteTime -gt (Get-Date).AddMinutes(-2) } | ForEach-Object { $_.FullName })
    if ($files.Count -eq 0 -and (Test-Path $targetFile)) { $files = @($targetFile) }
    EmitOk ([ordered]@{ plc = $hit.Plc.Name; block = $name; outputDir = $out; files = $files; opennessVersion = $script:LoadedVersion })
}

function Do-ListDeviceTypes {
    # Search the hardware catalog for device/CPU type identifiers usable by
    # add_device. E.g. filter "CPU 1511" -> OrderNumber:6ES7 511-1AK02-0AB0/V2.8
    Import-OpennessAssemblies | Out-Null
    $tiaType = Get-LoadedType 'Siemens.Engineering.TiaPortal'
    $modeEnum = Get-LoadedType 'Siemens.Engineering.TiaPortalMode'
    $tia = [Activator]::CreateInstance($tiaType, @([Enum]::Parse($modeEnum, 'WithoutUserInterface')))
    try {
        $catalog = $tia.HardwareCatalog
        # HardwareCatalog was added in later Openness versions; V16 has no such
        # property, so fail fast with a clear message instead of hanging on a
        # null .Find() call / Dispose.
        if (-not $catalog) {
            throw "当前 Openness 版本 ($($script:LoadedVersion)) 不提供 HardwareCatalog，无法搜索设备类型。请直接用 typeIdentifier 调用 tia_add_device（例如 S7-1500 CPU 的 OrderNumber:6ES7 ...）。"
        }
        $filter = P 'filter' 'S7-1500'
        $limit = [int](P 'limit' 40)
        $items = @($catalog.Find($filter))
        $rows = @()
        foreach ($it in ($items | Select-Object -First $limit)) {
            $rows += [ordered]@{
                typeIdentifier = SafeGet { $it.TypeIdentifier }
                articleNumber  = SafeGet { $it.ArticleNumber }
                typeName       = SafeGet { $it.TypeName }
                version        = SafeGet { $it.Version }
                description    = SafeGet { $it.Description }
                catalogPath    = SafeGet { $it.CatalogPath }
            }
        }
        EmitOk ([ordered]@{ filter = $filter; total = $items.Count; types = $rows; opennessVersion = $script:LoadedVersion })
    } finally {
        try { $tia.Dispose() } catch { }
    }
}

function Do-AddDevice {
    # Create a hardware device (typically a CPU) in the project so that a PLC
    # software container exists and block/SCL operations become usable.
    $tia = Connect-Tia
    $proj = Get-Project $tia (P 'projectPath' $null)
    $tid = P 'typeIdentifier' $null
    $name = P 'name' $null
    if (-not $tid) {
        # Default to a widely available S7-1500 CPU (1511-1 PN). Users can search
        # other identifiers with list_device_types.
        $tid = 'OrderNumber:6ES7 511-1AK02-0AB0/V2.8'
        Log "typeIdentifier not provided, using default S7-1500 CPU: $tid"
    }
    if (-not $name) { $name = 'PLC_1' }
    $dev = Invoke-Method $proj.Devices 'CreateWithItem' @($tid, $name, $name)
    if (P 'save' $false) { $proj.Save() }
    $plcs = @(Get-AllPlcSoftware $proj | ForEach-Object { $_.Plc.Name })
    $dName = SafeGet { $dev.Name } $name
    $dType = SafeGet { $dev.GetType().Name }
    EmitOk ([ordered]@{ device = $dName; deviceType = $dType; typeIdentifier = $tid; plcs = $plcs; saved = [bool](P 'save' $false); opennessVersion = $script:LoadedVersion })
}

function Do-InspectTypes {
    Import-OpennessAssemblies | Out-Null
    $pc = Get-LoadedType 'Siemens.Engineering.ProjectCollection'
    $tp = Get-LoadedType 'Siemens.Engineering.TiaPortal'
    # Find the runtime type of TiaPortal.Projects property (name varies by version)
    $pc = $null
    if ($tp) {
        $pp = $tp.GetProperty('Projects')
        if ($pp) { $pc = $pp.PropertyType; Log "Projects runtime type: $($pc.FullName)" }
    }
    $out = [ordered]@{ opennessVersion = $script:LoadedVersion; projectCollectionFound = [bool]$pc; projectsTypeName = $(if ($pc) { $pc.FullName } else { $null }); tiaPortalFound = [bool]$tp }
    if ($pc) {
        $creates = @($pc.GetMethods() | Where-Object { $_.Name -eq 'Create' } | ForEach-Object { $_.ToString() })
        $opens = @($pc.GetMethods() | Where-Object { $_.Name -like 'Open*' } | ForEach-Object { $_.ToString() })
        $out.create = $creates
        $out.open = $opens
    }
    if ($tp) {
        $out.ctors = @($tp.GetConstructors() | ForEach-Object { $_.ToString() })
    }
    EmitOk ($out)
}

function Do-CompatReport {
    # Read-only capability matrix for one Portal version. Loads the Openness
    # assemblies (no Portal instance is started) and reports which types /
    # method overloads exist, so V16..V21 differences can be diagnosed without
    # running the whole end-to-end workflow.
    Import-OpennessAssemblies | Out-Null
    $portal = $script:LoadedPortal

    $typeNames = @(
        'Siemens.Engineering.TiaPortal',
        'Siemens.Engineering.TiaPortalMode',
        'Siemens.Engineering.HW.Features.SoftwareContainer',
        'Siemens.Engineering.SW.SoftwareContainer',
        'Siemens.Engineering.Compiler.ICompilable',
        'Siemens.Engineering.Compiler.ICompileProvider',
        'Siemens.Engineering.Download.DownloadProvider',
        'Siemens.Engineering.ExportOptions',
        'Siemens.Engineering.ImportOptions',
        'Siemens.Engineering.SW.Blocks.ExportOptions',
        'Siemens.Engineering.SW.Blocks.ImportOptions',
        'Siemens.Engineering.SW.ExternalSources.GenerateBlockOption',
        'Siemens.Engineering.SW.ExternalSources.GenerateBlockOptions',
        'Siemens.Engineering.SW.Blocks.PlcBlockComposition',
        'Siemens.Engineering.SW.ExternalSources.PlcExternalSourceComposition',
        'Siemens.Engineering.HW.DeviceCollection',
        'Siemens.Engineering.ProjectCollection'
    )
    $types = [ordered]@{}
    foreach ($n in $typeNames) { $types[$n] = [bool](Get-LoadedType $n) }

    $tp = Get-LoadedType 'Siemens.Engineering.TiaPortal'
    $tpProps = @()
    $tpCtors = @()
    $modeValues = @()
    if ($tp) {
        $tpProps = @($tp.GetProperties() | ForEach-Object { $_.Name } | Sort-Object -Unique)
        $tpCtors = @($tp.GetConstructors() | ForEach-Object { $_.ToString() })
    }
    $modeEnum = Get-LoadedType 'Siemens.Engineering.TiaPortalMode'
    if ($modeEnum) { $modeValues = @([Enum]::GetNames($modeEnum)) }

    # Signature matrix of the object-model entry points used by the bridge.
    # Collection type names differ between monolithic and modular assemblies
    # (e.g. ProjectCollection lives under Siemens.Engineering.ProjectBase in
    # some versions), so resolve them from the live TiaPortal/Project types.
    $pcType = $null; $dcType = $null
    if ($tp) {
        $pp = $tp.GetProperty('Projects'); if ($pp) { $pcType = $pp.PropertyType }
    }
    foreach ($a in [AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -like 'Siemens.Engineering*' }) {
        try {
            foreach ($t in $a.GetTypes()) {
                if ($t.GetProperty('Devices') -and $t.Name -match '^Project') { $dcType = $t; break }
            }
        } catch { }
        if ($dcType) { break }
    }
    $sigs = [ordered]@{}
    $sigSpecs = [ordered]@{
        'Projects.Create'      = @($pcType, 'Create')
        'Projects.Open'        = @($pcType, 'Open')
        'Devices.CreateWithItem' = @((if ($dcType) { $dcType.GetProperty('Devices').PropertyType } else { $null }), 'CreateWithItem')
        'Blocks.Import'        = @('Siemens.Engineering.SW.Blocks.PlcBlockComposition', 'Import')
        'ExternalSources.CreateFromFile' = @('Siemens.Engineering.SW.ExternalSources.PlcExternalSourceComposition', 'CreateFromFile')
        'PlcExternalSource.GenerateBlocksFromSource' = @('Siemens.Engineering.SW.ExternalSources.PlcExternalSource', 'GenerateBlocksFromSource')
    }
    foreach ($k in $sigSpecs.Keys) {
        $tt = $sigSpecs[$k][0]; $mn = $sigSpecs[$k][1]
        $t = if ($tt -is [Type]) { $tt } else { Get-LoadedType ([string]$tt) }
        if (-not $t) { $sigs[$k] = @(); continue }
        $sigs[$k] = @($t.GetMethods() | Where-Object { $_.Name -eq $mn } | ForEach-Object { $_.ToString() })
    }
    $sigs['_resolvedTypes'] = @("ProjectCollection=$($pcType.FullName)", "Project=$($dcType.FullName)")
    # Block.Export signatures vary by version; probe any PlcBlock-ish type.
    $exportSigs = @()
    foreach ($a in [AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -like 'Siemens.Engineering*' }) {
        try {
            foreach ($t in $a.GetTypes()) {
                if ($t.Name -match '^(PlcBlock|FB|FC|OB|GlobalDB|InstanceDB)$' -and @($t.GetMethods() | Where-Object { $_.Name -eq 'Export' }).Count -gt 0) {
                    $exportSigs += "$($t.FullName): " + (($t.GetMethods() | Where-Object { $_.Name -eq 'Export' } | ForEach-Object { $_.ToString() }) -join ' | ')
                }
            }
        } catch { }
    }

    EmitOk ([ordered]@{
        portalVersion = $script:LoadedVersion
        installDir   = $portal.installDir
        fileVersion  = $portal.fileVersion
        apiVersions = @($portal.apiVersions | ForEach-Object { $_.apiVersion })
        selectedApi = (Resolve-ApiDir $portal (P 'apiVersion' 'auto')).apiVersion
        modular      = (Resolve-ApiDir $portal (P 'apiVersion' 'auto')).modular
        assemblies  = @([AppDomain]::CurrentDomain.GetAssemblies() |
            Where-Object { $_.FullName -match 'Siemens.Engineering' } |
            ForEach-Object { $_.GetName().Name + ' ' + $_.GetName().Version.ToString() } | Sort-Object -Unique)
        types        = $types
        tiaPortalProperties = $tpProps
        tiaPortalConstructors = $tpCtors
        tiaPortalModeValues = $modeValues
        methodSignatures = $sigs
        exportSignatures = @($exportSigs | Select-Object -First 12)
        hasHardwareCatalog = ($tpProps -contains 'HardwareCatalog')
        opennessGroups = @(Get-OpennessGroupStatus)
    })
}

# ---------------------------------------------------------------------------
# Dispatch
# ---------------------------------------------------------------------------
$script:OwnsTia = $false
try {
    switch ($Action) {
        'probe_environment' { Do-Probe }
        'list_instances'    { Do-ListInstances }
        'list_projects'     { Do-ListProjects }
        'get_project_info'  { Do-GetProjectInfo }
        'list_devices'      { Do-ListDevices }
        'list_blocks'       { Do-ListBlocks }
        'read_block_source' { Do-ReadBlockSource }
        'create_project'    { Do-CreateProject }
        'open_project'      { Do-OpenProject }
        'save_project'      { Do-SaveProject }
        'close_project'     { Do-CloseProject }
        'import_scl'        { Do-ImportScl }
        'create_block'      { Do-CreateBlock }
        'delete_block'      { Do-DeleteBlock }
        'compile'           { Do-Compile }
        'download'          { Do-Download }
        'export_block'      { Do-ExportBlock }
        'list_device_types' { Do-ListDeviceTypes }
        'add_device'        { Do-AddDevice }
        'inspect_types'     { Do-InspectTypes }
        'compat_report'     { Do-CompatReport }
        default             { throw "未知 Action: $Action" }
    }
} catch {
    EmitFail $_.Exception.Message
    exit 1
}
