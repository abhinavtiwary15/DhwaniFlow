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
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class DhwaniFlowWinFocus {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);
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
        sensitiveContext = $false
        elements = @()
    } | ConvertTo-Json -Compress
    exit 0
}
$hwndString = "0x{0:X}" -f $hwnd.ToInt64()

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

$sensitiveProcesses = @("CredentialUIBroker", "LockApp", "consent", "1Password", "Bitwarden", "KeePass", "KeePassXC")
$isSensitive = ($procName -in $sensitiveProcesses)

$elements = New-Object System.Collections.ArrayList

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
    sensitiveContext = $isSensitive
    elements = @($elements)
} | ConvertTo-Json -Depth 4 -Compress
