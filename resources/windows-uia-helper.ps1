# windows-uia-helper.ps1
#
# Extracts foreground window metadata and up to 60 visible interactive controls
# using System.Windows.Automation for hybrid Skydive UI grounding.

param(
    [int]$MaxElements = 60,
    [string]$TargetHwnd = ""
)

$ErrorActionPreference = "Stop"

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class DhwaniFlowWinFocus {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
}
"@

$hwnd = [IntPtr]::Zero
if (-not [string]::IsNullOrWhiteSpace($TargetHwnd)) {
    try {
        $parsed = [Int64]$TargetHwnd
        if ($parsed -ne 0) {
            $candidate = [IntPtr]$parsed
            if ([DhwaniFlowWinFocus]::IsWindow($candidate)) {
                $hwnd = $candidate
            }
        }
    } catch {}
} else {
    $hwnd = [DhwaniFlowWinFocus]::GetForegroundWindow()
}

if ($hwnd -eq [IntPtr]::Zero) {
    @{
        hwnd = ""
        windowTitle = ""
        processName = ""
        sensitiveContext = $true
        uiaUnavailable = $true
        occluded = $false
        windowBounds = $null
        displayBounds = $null
        scaleFactor = 1
        elements = @()
    } | ConvertTo-Json -Compress
    exit 0
}
$hwndString = "0x{0:X}" -f $hwnd.ToInt64()

$rect = New-Object DhwaniFlowWinFocus+RECT
$hasRect = [DhwaniFlowWinFocus]::GetWindowRect($hwnd, [ref]$rect)
$winW = if ($hasRect) { $rect.Right - $rect.Left } else { 0 }
$winH = if ($hasRect) { $rect.Bottom - $rect.Top } else { 0 }
$windowBounds = if ($hasRect) {
    @{ x = [int]$rect.Left; y = [int]$rect.Top; width = [int]$winW; height = [int]$winH }
} else {
    $null
}

$displayBounds = $null
try {
    $scr = [System.Windows.Forms.Screen]::FromHandle($hwnd)
    if ($scr) {
        $b = $scr.Bounds
        $displayBounds = @{ x = [int]$b.X; y = [int]$b.Y; width = [int]$b.Width; height = [int]$b.Height }
    }
} catch {}

$scaleFactor = 1.0
try {
    $dpi = [DhwaniFlowWinFocus]::GetDpiForWindow($hwnd)
    if ($dpi -gt 0) {
        $scaleFactor = [Math]::Round($dpi / 96.0, 4)
    }
} catch {}

$isMinimized = [DhwaniFlowWinFocus]::IsIconic($hwnd)
$isVisible = [DhwaniFlowWinFocus]::IsWindowVisible($hwnd)
$isOccluded = $isMinimized -or (-not $isVisible) -or ($winW -le 0) -or ($winH -le 0)

$pidOut = 0
[void][DhwaniFlowWinFocus]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
$procName = ""
try {
    $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
    if ($proc) { $procName = $proc.ProcessName }
} catch {}

$sb = New-Object System.Text.StringBuilder 256
[void][DhwaniFlowWinFocus]::GetWindowText($hwnd, $sb, 256)
$winTitle = $sb.ToString()

if ([string]::IsNullOrWhiteSpace($procName)) {
    @{
        hwnd = $hwndString
        windowTitle = $winTitle
        processName = ""
        sensitiveContext = $true
        uiaUnavailable = $true
        occluded = $isOccluded
        windowBounds = $windowBounds
        displayBounds = $displayBounds
        scaleFactor = $scaleFactor
        elements = @()
    } | ConvertTo-Json -Depth 4 -Compress
    exit 0
}

$sensitiveProcesses = @("CredentialUIBroker", "LockApp", "consent", "1Password", "Bitwarden", "KeePass", "KeePassXC")
$isSensitive = ($procName -in $sensitiveProcesses)

$elements = New-Object System.Collections.ArrayList
$focusedControlId = ""
if (-not $isSensitive -and $hwnd -eq [DhwaniFlowWinFocus]::GetForegroundWindow()) {
    try {
        $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
        if ($focused -and $focused.Current.ProcessId -eq $pidOut) {
            $isSensitive = [bool]$focused.Current.IsPassword
            if (-not $isSensitive) { $focusedControlId = $focused.GetRuntimeId() -join ":" }
        }
    } catch {}
}

if (-not $isSensitive) {
    try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
        if ($root) {
            $types = @(
                [System.Windows.Automation.ControlType]::Button,
                [System.Windows.Automation.ControlType]::Edit,
                [System.Windows.Automation.ControlType]::Document,
                [System.Windows.Automation.ControlType]::ComboBox,
                [System.Windows.Automation.ControlType]::CheckBox,
                [System.Windows.Automation.ControlType]::RadioButton,
                [System.Windows.Automation.ControlType]::MenuItem,
                [System.Windows.Automation.ControlType]::TabItem,
                [System.Windows.Automation.ControlType]::Hyperlink,
                [System.Windows.Automation.ControlType]::ListItem
            )
            $conds = $types | ForEach-Object {
                New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                    $_
                )
            }
            $orCond = New-Object System.Windows.Automation.OrCondition($conds)
            $found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
            $idx = 1
            foreach ($el in $found) {
                if ($elements.Count -ge $MaxElements) { break }
                try {
                    $cur = $el.Current
                    if ($cur.IsOffscreen -or -not $cur.IsEnabled) { continue }
                    $rect = $cur.BoundingRectangle
                    if ([double]::IsInfinity($rect.Width) -or [double]::IsInfinity($rect.Height) -or $rect.Width -le 1 -or $rect.Height -le 1) {
                        continue
                    }
                    $name = ""
                    if ($cur.Name) {
                        $name = $cur.Name.Trim()
                        if ($name.Length -gt 80) { $name = $name.Substring(0, 80) }
                    }
                    $typeName = $cur.ControlType.ProgrammaticName -replace '^ControlType\.', ''
                    $isPassword = [bool]$cur.IsPassword
                    $x = [int][Math]::Round($rect.X)
                    $y = [int][Math]::Round($rect.Y)
                    $w = [int][Math]::Round($rect.Width)
                    $h = [int][Math]::Round($rect.Height)
                    [void]$elements.Add(@{
                        id = $idx
                        runtimeId = $el.GetRuntimeId() -join ":"
                        type = $typeName
                        name = $(if ($isPassword) { "[PASSWORD]" } else { $name })
                        isPassword = $isPassword
                        x = $x
                        y = $y
                        width = $w
                        height = $h
                        cx = [int]($x + $w / 2)
                        cy = [int]($y + $h / 2)
                    })
                    $idx++
                } catch {}
            }
        }
    } catch {}
}

@{
    hwnd = $hwndString
    windowTitle = $winTitle
    processName = $procName
    processId = $pidOut
    focusedControlId = $focusedControlId
    sensitiveContext = $isSensitive
    uiaUnavailable = $false
    occluded = $isOccluded
    windowBounds = $windowBounds
    displayBounds = $displayBounds
    scaleFactor = $scaleFactor
    elements = @($elements)
} | ConvertTo-Json -Depth 4 -Compress
