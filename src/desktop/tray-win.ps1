# Windows system tray helper for Course Pilot.
# Runs directly under signed Windows PowerShell 5.1 (STA) using built-in .NET
# Framework WinForms; never compiles C# or drops executables/DLLs at runtime.
param(
    [string]$LightIcon = "",
    [string]$DarkIcon = ""
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

$script:utf8 = New-Object System.Text.UTF8Encoding($false)
$script:inputReader = New-Object System.IO.StreamReader([System.Console]::OpenStandardInput(), $script:utf8)
$script:outputWriter = New-Object System.IO.StreamWriter([System.Console]::OpenStandardOutput(), $script:utf8)
$script:outputWriter.AutoFlush = $true

function Send-Json {
    param([hashtable]$Payload)
    try {
        $script:outputWriter.WriteLine((ConvertTo-Json -InputObject $Payload -Compress))
    } catch {}
}

function Send-Action {
    param([string]$Action)
    try {
        $script:outputWriter.WriteLine('{"type":"action","action":"' + $Action + '"}')
    } catch {}
}

function Test-LightTaskbar {
    try {
        $val = [Microsoft.Win32.Registry]::GetValue(
            "HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            "SystemUsesLightTheme",
            0
        )
        return ($null -ne $val -and [int]$val -ne 0)
    } catch {
        return $false
    }
}

function Read-IconFromFile {
    param([string]$Path)
    if ([string]::IsNullOrEmpty($Path) -or -not (Test-Path -LiteralPath $Path)) {
        return $null
    }
    try {
        $bytes = [System.IO.File]::ReadAllBytes($Path)
        $stream = New-Object System.IO.MemoryStream(,$bytes)
        try {
            $iconSize = [System.Windows.Forms.SystemInformation]::SmallIconSize
            $loaded = New-Object System.Drawing.Icon($stream, $iconSize)
            try {
                return [System.Drawing.Icon]$loaded.Clone()
            } finally {
                $loaded.Dispose()
            }
        } finally {
            $stream.Dispose()
        }
    } catch {
        return $null
    }
}

function Format-Tooltip {
    param([string]$Text)
    if ([string]::IsNullOrEmpty($Text)) { return "Course Pilot" }
    if ($Text.Length -le 63) { return $Text }
    return $Text.Substring(0, 62) + $script:labels.ellipsis
}

try {
    # Keep script pure ASCII so Windows PowerShell 5.1 reads labels identically on every locale.
    $script:labels = ConvertFrom-Json '{"ready":"Course Pilot \u00b7 \u5c31\u7eea","open":"\u6253\u5f00\u5de5\u4f5c\u53f0","data":"\u6253\u5f00\u6570\u636e\u76ee\u5f55","logs":"\u6253\u5f00\u65e5\u5fd7\u76ee\u5f55","exit":"\u9000\u51fa","ellipsis":"\u2026"}'

    $script:lightIconObj = Read-IconFromFile -Path $LightIcon
    $script:darkIconObj = Read-IconFromFile -Path $DarkIcon
    $script:fallbackIconObj = [System.Drawing.Icon][System.Drawing.SystemIcons]::Application.Clone()

    function Get-ActiveIcon {
        param([bool]$Light)
        if ($Light -and $null -ne $script:lightIconObj) { return $script:lightIconObj }
        if (-not $Light -and $null -ne $script:darkIconObj) { return $script:darkIconObj }
        if ($null -ne $script:lightIconObj) { return $script:lightIconObj }
        if ($null -ne $script:darkIconObj) { return $script:darkIconObj }
        return $script:fallbackIconObj
    }

    $script:closing = $false
    $script:isLight = Test-LightTaskbar
    $script:themeTicks = 0
    $script:context = New-Object System.Windows.Forms.ApplicationContext

    $script:menu = New-Object System.Windows.Forms.ContextMenuStrip
    $script:statusItem = New-Object System.Windows.Forms.ToolStripMenuItem($script:labels.ready)
    $script:statusItem.Enabled = $false

    $script:openItem = New-Object System.Windows.Forms.ToolStripMenuItem($script:labels.open)
    $script:openFont = New-Object System.Drawing.Font($script:openItem.Font, [System.Drawing.FontStyle]::Bold)
    $script:openItem.Font = $script:openFont

    $script:dataItem = New-Object System.Windows.Forms.ToolStripMenuItem($script:labels.data)
    $script:logsItem = New-Object System.Windows.Forms.ToolStripMenuItem($script:labels.logs)
    $script:exitItem = New-Object System.Windows.Forms.ToolStripMenuItem($script:labels.exit)

    $script:openItem.add_Click({ Send-Action "open" })
    $script:dataItem.add_Click({ Send-Action "open-data" })
    $script:logsItem.add_Click({ Send-Action "open-logs" })
    $script:exitItem.add_Click({ Send-Action "exit" })

    [void]$script:menu.Items.Add($script:statusItem)
    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$script:menu.Items.Add($script:openItem)
    [void]$script:menu.Items.Add($script:dataItem)
    [void]$script:menu.Items.Add($script:logsItem)
    [void]$script:menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
    [void]$script:menu.Items.Add($script:exitItem)

    $script:tray = New-Object System.Windows.Forms.NotifyIcon
    $script:tray.Icon = Get-ActiveIcon -Light $script:isLight
    $script:tray.Text = Format-Tooltip -Text $script:labels.ready
    $script:tray.ContextMenuStrip = $script:menu
    $script:tray.Visible = $true
    $script:tray.add_MouseClick({
        param($sender, $e)
        if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            Send-Action "open"
        }
    })

    $script:timer = New-Object System.Windows.Forms.Timer
    $script:timer.Interval = 80

    $script:shutdown = {
        if ($script:closing) { return }
        $script:closing = $true
        try { $script:timer.Stop() } catch {}
        try { $script:timer.Dispose() } catch {}
        try { $script:tray.Visible = $false } catch {}
        try { $script:tray.Dispose() } catch {}
        try { if ($null -ne $script:lightIconObj) { $script:lightIconObj.Dispose() } } catch {}
        try { if ($null -ne $script:darkIconObj) { $script:darkIconObj.Dispose() } } catch {}
        try { if ($null -ne $script:fallbackIconObj) { $script:fallbackIconObj.Dispose() } } catch {}
        try { $script:openFont.Dispose() } catch {}
        try { $script:menu.Dispose() } catch {}
        try { $script:context.ExitThread() } catch {}
    }

    $script:readTask = $script:inputReader.ReadLineAsync()

    $script:timer.add_Tick({
        if ($script:closing) { return }

        while ($null -ne $script:readTask -and $script:readTask.IsCompleted) {
            if ($script:readTask.IsFaulted -or $script:readTask.IsCanceled) {
                & $script:shutdown
                return
            }
            $line = $script:readTask.Result
            if ($null -eq $line) {
                & $script:shutdown
                return
            }
            $script:readTask = $script:inputReader.ReadLineAsync()
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            $cmd = $null
            try {
                $cmd = ConvertFrom-Json -InputObject $line
            } catch {
                continue
            }
            if ($null -eq $cmd) { continue }
            if ($cmd.type -eq "quit") {
                & $script:shutdown
                return
            }
            if ($cmd.type -eq "status") {
                if (-not [string]::IsNullOrEmpty($cmd.text)) {
                    $script:statusItem.Text = [string]$cmd.text
                }
                if (-not [string]::IsNullOrEmpty($cmd.tooltip)) {
                    $script:tray.Text = Format-Tooltip -Text ([string]$cmd.tooltip)
                }
            }
            if ($cmd.type -eq "open-dir" -and -not [string]::IsNullOrEmpty($cmd.path)) {
                try {
                    $psi = New-Object System.Diagnostics.ProcessStartInfo
                    $psi.FileName = [string]$cmd.path
                    $psi.UseShellExecute = $true
                    [void][System.Diagnostics.Process]::Start($psi)
                } catch {}
            }
        }

        $script:themeTicks++
        if ($script:themeTicks -ge 25) {
            $script:themeTicks = 0
            $nextLight = Test-LightTaskbar
            if ($nextLight -ne $script:isLight) {
                $script:isLight = $nextLight
                $script:tray.Icon = Get-ActiveIcon -Light $script:isLight
            }
        }
    })

    $script:timer.Start()
    Send-Json @{ type = "ready" }

    try {
        [System.Windows.Forms.Application]::Run($script:context)
    } finally {
        & $script:shutdown
    }
} catch {
    Send-Json @{ type = "error"; message = $_.Exception.Message }
    exit 1
}
