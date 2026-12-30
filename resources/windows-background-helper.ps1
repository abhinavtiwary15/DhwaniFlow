# windows-background-helper.ps1
#
# Executes isolated background desktop actions against a target window using
# UI Automation patterns (InvokePattern, ValuePattern, ScrollPattern) and
# Win32 PostMessage (WM_LBUTTONDOWN/WM_LBUTTONUP, WM_CHAR, WM_MOUSEWHEEL)
# without moving the cursor or stealing foreground focus.

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("click", "type", "scroll", "hotkey", "readback")]
    [string]$Action,
    [string]$ProcessName = "",
    [string]$WindowTitle = "",
    [string]$Hwnd = "",
    [int]$ElementId = 0,
    [string]$ElementName = "",
    [string]$ControlId = "",
    [int]$X = 0,
    [int]$Y = 0,
    [ValidateSet("left", "right", "double")]
    [string]$Button = "left",
    [string]$Text = "",
    [switch]$PressEnter,
    [ValidateSet("up", "down")]
    [string]$Direction = "down",
    [int]$Amount = 3,
    [string]$Keys = ""
)

$ErrorActionPreference = "Stop"
$script:hasDispatched = $false

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class DhwaniFlowBgWin32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, StringBuilder lParam);

    [DllImport("user32.dll", CharSet = CharSet.Auto)]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr ChildWindowFromPointEx(IntPtr hwndParent, POINT pt, uint flags);

    public const uint WM_KEYDOWN = 0x0100;
    public const uint WM_KEYUP = 0x0101;
    public const uint WM_CHAR = 0x0102;
    public const uint WM_GETTEXT = 0x000D;
    public const uint WM_GETTEXTLENGTH = 0x000E;
    public const uint WM_LBUTTONDOWN = 0x0201;
    public const uint WM_LBUTTONUP = 0x0202;
    public const uint WM_LBUTTONDBLCLK = 0x0203;
    public const uint WM_RBUTTONDOWN = 0x0204;
    public const uint WM_RBUTTONUP = 0x0205;
    public const uint WM_MOUSEWHEEL = 0x020A;

    public const int MK_LBUTTON = 0x0001;
    public const int MK_RBUTTON = 0x0002;
    public const int VK_BACK = 0x08;
    public const int VK_TAB = 0x09;
    public const int VK_RETURN = 0x0D;
    public const int VK_CONTROL = 0x11;
    public const int VK_ESCAPE = 0x1B;
    public const uint CWP_SKIPINVISIBLE = 0x0001;

    public static IntPtr MakeLParam(int low, int high) {
        int packed = (high << 16) | (low & 0xFFFF);
        return new IntPtr(packed);
    }

    public static IntPtr MakeWheelWParam(int delta) {
        uint packed = ((uint)delta) << 16;
        return new IntPtr(unchecked((int)packed));
    }

    public static List<IntPtr> GetTopLevelWindows() {
        var list = new List<IntPtr>();
        EnumWindows((hWnd, lParam) => {
            list.Add(hWnd);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    [DllImport("user32.dll")]
    public static extern int GetWindowLong(IntPtr hWnd, int index);

    public static IntPtr FindUniqueChildEditHwnd(IntPtr parent) {
        IntPtr found = IntPtr.Zero;
        int matches = 0;
        EnumChildWindows(parent, (hWnd, lParam) => {
            var cls = new StringBuilder(128);
            GetClassName(hWnd, cls, cls.Capacity);
            string name = cls.ToString();
            if (name.IndexOf("EDIT", StringComparison.OrdinalIgnoreCase) >= 0) {
                matches++;
                found = hWnd;
            }
            return true;
        }, IntPtr.Zero);
        const int GWL_STYLE = -16, ES_PASSWORD = 0x20;
        return matches == 1 && (GetWindowLong(found, GWL_STYLE) & ES_PASSWORD) == 0
            ? found : IntPtr.Zero;
    }

    public static string GetControlText(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return "";
        int len = SendMessage(hWnd, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero).ToInt32();
        if (len <= 0) return "";
        var sb = new StringBuilder(len + 2);
        SendMessage(hWnd, WM_GETTEXT, new IntPtr(sb.Capacity), sb);
        return sb.ToString();
    }
}
"@

function Write-JsonResult {
    param(
        [bool]$Success,
        [string]$Method = "none",
        [string]$HwndValue = "",
        [string]$ErrorMessage = "",
        [string]$TextValue = $null,
        [string]$WindowTitleValue = $null,
        [string]$ProcessNameValue = $null,
        [string]$ControlIdValue = "",
        [bool]$Dispatched = $script:hasDispatched
    )
    $result = @{
        success = $Success
        method = $Method
        hwnd = $HwndValue
        error = $ErrorMessage
        dispatched = $Dispatched
        controlId = $ControlIdValue
    }
    if ($null -ne $TextValue) {
        $result.text = $TextValue
    }
    if ($null -ne $WindowTitleValue) {
        $result.windowTitle = $WindowTitleValue
    }
    if ($null -ne $ProcessNameValue) {
        $result.processName = $ProcessNameValue
    }
    $result | ConvertTo-Json -Compress
    exit 0
}

function Invoke-CheckedPostMessage {
    param(
        [IntPtr]$TargetHwnd,
        [uint32]$Msg,
        [IntPtr]$WParam,
        [IntPtr]$LParam,
        [string]$HwndString = ""
    )
    $ok = [DhwaniFlowBgWin32]::PostMessage($TargetHwnd, $Msg, $WParam, $LParam)
    if (-not $ok) {
        $errCode = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        Write-JsonResult -Success $false -Method "win32:PostMessage" -HwndValue $HwndString -ErrorMessage "PostMessage failed (msg=0x$($Msg.ToString('X')), win32Error=$errCode)"
    }
    $script:hasDispatched = $true
}

function Get-ProcessNameForHwnd {
    param([IntPtr]$WindowHandle)
    $pidOut = [uint32]0
    [void][DhwaniFlowBgWin32]::GetWindowThreadProcessId($WindowHandle, [ref]$pidOut)
    if ($pidOut -eq 0) { return "" }
    try {
        $proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
        if ($proc) { return [string]$proc.ProcessName }
    } catch {}
    return ""
}

function Get-WindowTitleForHwnd {
    param([IntPtr]$WindowHandle)
    $sb = New-Object System.Text.StringBuilder 512
    [void][DhwaniFlowBgWin32]::GetWindowText($WindowHandle, $sb, 512)
    return $sb.ToString()
}

function Resolve-TargetWindow {
    param(
        [string]$TargetHwnd,
        [string]$TargetProcess,
        [string]$TargetTitle
    )

    if (-not [string]::IsNullOrWhiteSpace($TargetHwnd)) {
        try {
            $parsed = [Int64]$TargetHwnd
            if ($parsed -ne 0) {
                $ptr = [IntPtr]$parsed
                if ([DhwaniFlowBgWin32]::IsWindow($ptr)) {
                    if (-not [string]::IsNullOrWhiteSpace($TargetProcess)) {
                        $actualProc = Get-ProcessNameForHwnd -WindowHandle $ptr
                        if ($actualProc -ine $TargetProcess) {
                            return [IntPtr]::Zero
                        }
                    }
                    return $ptr
                }
            }
        } catch {}
        return [IntPtr]::Zero
    }

    $hasProc = -not [string]::IsNullOrWhiteSpace($TargetProcess)
    $hasTitle = -not [string]::IsNullOrWhiteSpace($TargetTitle)
    if (-not $hasProc -and -not $hasTitle) {
        return [IntPtr]::Zero
    }

    $bestMatch = [IntPtr]::Zero
    foreach ($candidate in [DhwaniFlowBgWin32]::GetTopLevelWindows()) {
        if (-not [DhwaniFlowBgWin32]::IsWindowVisible($candidate)) { continue }
        $title = Get-WindowTitleForHwnd -WindowHandle $candidate
        $proc = Get-ProcessNameForHwnd -WindowHandle $candidate

        if ($hasProc -and ($proc -ine $TargetProcess)) { continue }
        if ($hasTitle) {
            if ([string]::IsNullOrEmpty($title)) { continue }
            if ($title -eq $TargetTitle) {
                return $candidate
            }
            if ($title.IndexOf($TargetTitle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                if ($bestMatch -eq [IntPtr]::Zero) { $bestMatch = $candidate }
            }
            continue
        }
        if ($bestMatch -eq [IntPtr]::Zero) {
            $bestMatch = $candidate
        }
    }
    return $bestMatch
}

function Find-UiaElement {
    param(
        [System.Windows.Automation.AutomationElement]$Root,
        [int]$TargetId,
        [string]$TargetName,
        [System.Windows.Automation.ControlType[]]$ControlTypes = @()
    )

    if (-not $Root) { return $null }

    $types = if ($ControlTypes.Count -gt 0) {
        $ControlTypes
    } else {
        @(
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
    }

    $conds = $types | ForEach-Object {
        New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            $_
        )
    }
    $searchCond = if ($conds.Count -eq 1) { $conds[0] } else { New-Object System.Windows.Automation.OrCondition($conds) }
    $found = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $searchCond)

    $idx = 1
    $match = $null
    foreach ($el in $found) {
        try {
            $cur = $el.Current
            if ($cur.IsOffscreen -or -not $cur.IsEnabled) { continue }
            $rect = $cur.BoundingRectangle
            if ([double]::IsInfinity($rect.Width) -or [double]::IsInfinity($rect.Height) -or $rect.Width -le 1 -or $rect.Height -le 1) {
                continue
            }
            $idMatches = $TargetId -le 0 -or $idx -eq $TargetId
            $nameMatches = [string]::IsNullOrWhiteSpace($TargetName) -or ([string]$cur.Name).Trim() -eq $TargetName
            if ($idMatches -and $nameMatches) {
                if ($match) { return $null }
                $match = $el
            }
            $idx++
        } catch {}
    }

    return $match
}

function Resolve-PostTarget {
    param(
        [IntPtr]$WindowHandle,
        [int]$ScreenX,
        [int]$ScreenY
    )

    $pt = New-Object DhwaniFlowBgWin32+POINT
    $pt.X = $ScreenX
    $pt.Y = $ScreenY
    [void][DhwaniFlowBgWin32]::ScreenToClient($WindowHandle, [ref]$pt)

    $target = $WindowHandle
    $child = [DhwaniFlowBgWin32]::ChildWindowFromPointEx($WindowHandle, $pt, [DhwaniFlowBgWin32]::CWP_SKIPINVISIBLE)
    if ($child -ne [IntPtr]::Zero -and $child -ne $WindowHandle) {
        $childPt = New-Object DhwaniFlowBgWin32+POINT
        $childPt.X = $ScreenX
        $childPt.Y = $ScreenY
        [void][DhwaniFlowBgWin32]::ScreenToClient($child, [ref]$childPt)
        $target = $child
        $pt = $childPt
    }

    return @{
        Hwnd = $target
        LParam = [DhwaniFlowBgWin32]::MakeLParam($pt.X, $pt.Y)
    }
}

$targetHwnd = Resolve-TargetWindow -TargetHwnd $Hwnd -TargetProcess $ProcessName -TargetTitle $WindowTitle
if ($targetHwnd -eq [IntPtr]::Zero) {
    Write-JsonResult -Success $false -Method "none" -HwndValue "" -ErrorMessage "Target window not found"
}

$hwndString = "0x{0:X}" -f $targetHwnd.ToInt64()
$resolvedProc = Get-ProcessNameForHwnd -WindowHandle $targetHwnd
$sensitiveProcesses = @("CredentialUIBroker", "LockApp", "consent", "1Password", "Bitwarden", "KeePass", "KeePassXC")
if ($resolvedProc -in $sensitiveProcesses) {
    Write-JsonResult -Success $false -Method "blocked" -HwndValue $hwndString -ErrorMessage "Blocked sensitive target window"
}

$root = $null
try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($targetHwnd)
} catch {}

if ($Action -eq "click") {
    if ($Button -eq "left" -and $root -and ($ElementId -gt 0 -or -not [string]::IsNullOrWhiteSpace($ElementName))) {
        $el = Find-UiaElement -Root $root -TargetId $ElementId -TargetName $ElementName
        if ($el) {
            $invokePat = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invokePat)) {
                $invokePat.Invoke()
                Write-JsonResult -Success $true -Method "uia:InvokePattern" -HwndValue $hwndString
            }
            $togglePat = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$togglePat)) {
                $togglePat.Toggle()
                Write-JsonResult -Success $true -Method "uia:TogglePattern" -HwndValue $hwndString
            }
            $selPat = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selPat)) {
                $selPat.Select()
                Write-JsonResult -Success $true -Method "uia:SelectionItemPattern" -HwndValue $hwndString
            }
        }
    }

    $post = Resolve-PostTarget -WindowHandle $targetHwnd -ScreenX $X -ScreenY $Y
    if ($Button -eq "right") {
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_RBUTTONDOWN) -WParam ([IntPtr][DhwaniFlowBgWin32]::MK_RBUTTON) -LParam $post.LParam -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_RBUTTONUP) -WParam ([IntPtr]::Zero) -LParam $post.LParam -HwndString $hwndString
        Write-JsonResult -Success $true -Method "win32:PostMessage:WM_RBUTTON" -HwndValue $hwndString
    } elseif ($Button -eq "double") {
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_LBUTTONDOWN) -WParam ([IntPtr][DhwaniFlowBgWin32]::MK_LBUTTON) -LParam $post.LParam -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_LBUTTONUP) -WParam ([IntPtr]::Zero) -LParam $post.LParam -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_LBUTTONDBLCLK) -WParam ([IntPtr][DhwaniFlowBgWin32]::MK_LBUTTON) -LParam $post.LParam -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_LBUTTONUP) -WParam ([IntPtr]::Zero) -LParam $post.LParam -HwndString $hwndString
        Write-JsonResult -Success $true -Method "win32:PostMessage:WM_LBUTTONDBLCLK" -HwndValue $hwndString
    } else {
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_LBUTTONDOWN) -WParam ([IntPtr][DhwaniFlowBgWin32]::MK_LBUTTON) -LParam $post.LParam -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $post.Hwnd -Msg ([DhwaniFlowBgWin32]::WM_LBUTTONUP) -WParam ([IntPtr]::Zero) -LParam $post.LParam -HwndString $hwndString
        Write-JsonResult -Success $true -Method "win32:PostMessage:WM_LBUTTON" -HwndValue $hwndString
    }
}

if ($Action -eq "type") {
    if ([string]::IsNullOrEmpty($Text)) {
        Write-JsonResult -Success $false -Method "none" -HwndValue $hwndString -ErrorMessage "Text is required"
    }

    $targetEl = $null
    $nativeEditor = [IntPtr]::Zero
    if ($root) {
        $editTypes = @(
            [System.Windows.Automation.ControlType]::Edit,
            [System.Windows.Automation.ControlType]::Document
        )
        if ($ElementId -gt 0 -or -not [string]::IsNullOrWhiteSpace($ElementName)) {
            $targetEl = Find-UiaElement -Root $root -TargetId $ElementId -TargetName $ElementName -ControlTypes $editTypes
        }
        if (-not $targetEl) {
            if ($ElementId -gt 0 -or $ElementName) {
                Write-JsonResult -Success $false -Method "validation" -HwndValue $hwndString -ErrorMessage "Requested editor unavailable"
            }
            $targetEl = Find-UiaElement -Root $root -TargetId 0 -TargetName "" -ControlTypes $editTypes
        }
        if ($targetEl -and $ControlId -and ($targetEl.GetRuntimeId() -join ":") -ne $ControlId) {
            Write-JsonResult -Success $false -Method "validation" -HwndValue $hwndString -ErrorMessage "Editor identity changed"
        }
        if ($targetEl) {
            if ($targetEl.Current.IsPassword) {
                Write-JsonResult -Success $false -Method "blocked" -HwndValue $hwndString -ErrorMessage "Blocked password field"
            }
            $valuePat = $null
            if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valuePat)) {
                if (-not $valuePat.Current.IsReadOnly) {
                    $valuePat.SetValue($Text)
                    $script:hasDispatched = $true
                    if ($PressEnter) {
                        $nativeHandle = [IntPtr]$targetEl.Current.NativeWindowHandle
                        $enterTarget = if ($nativeHandle -ne [IntPtr]::Zero) { $nativeHandle } else { $targetHwnd }
                        Invoke-CheckedPostMessage -TargetHwnd $enterTarget -Msg ([DhwaniFlowBgWin32]::WM_KEYDOWN) -WParam ([IntPtr][DhwaniFlowBgWin32]::VK_RETURN) -LParam ([IntPtr]1) -HwndString $hwndString
                        Invoke-CheckedPostMessage -TargetHwnd $enterTarget -Msg ([DhwaniFlowBgWin32]::WM_KEYUP) -WParam ([IntPtr][DhwaniFlowBgWin32]::VK_RETURN) -LParam ([IntPtr]1) -HwndString $hwndString
                    }
                    Write-JsonResult -Success $true -Method "uia:ValuePattern" -HwndValue $hwndString
                }
            }
        }
    }

    if (-not $targetEl -and $ElementId -le 0 -and -not $ElementName) {
        $nativeEditor = [DhwaniFlowBgWin32]::FindUniqueChildEditHwnd($targetHwnd)
    }
    if (-not $targetEl -and ($nativeEditor -eq [IntPtr]::Zero -or
            ($ControlId -and ("hwnd:{0:X}" -f $nativeEditor.ToInt64()) -ne $ControlId))) {
        Write-JsonResult -Success $false -Method "validation" -HwndValue $hwndString -ErrorMessage "No unique editor is available"
    }
    $charTarget = $nativeEditor
    if ($targetEl) {
        try {
            $nativeHandle = [IntPtr]$targetEl.Current.NativeWindowHandle
            if ($nativeHandle -ne [IntPtr]::Zero) {
                $charTarget = $nativeHandle
            }
        } catch {}
    }
    if ($charTarget -eq [IntPtr]::Zero) {
        Write-JsonResult -Success $false -Method "validation" -HwndValue $hwndString -ErrorMessage "Editor has no verified native input handle"
    }
    foreach ($ch in $Text.ToCharArray()) {
        Invoke-CheckedPostMessage -TargetHwnd $charTarget -Msg ([DhwaniFlowBgWin32]::WM_CHAR) -WParam ([IntPtr][int]$ch) -LParam ([IntPtr]1) -HwndString $hwndString
    }
    if ($PressEnter) {
        Invoke-CheckedPostMessage -TargetHwnd $charTarget -Msg ([DhwaniFlowBgWin32]::WM_KEYDOWN) -WParam ([IntPtr][DhwaniFlowBgWin32]::VK_RETURN) -LParam ([IntPtr]1) -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $charTarget -Msg ([DhwaniFlowBgWin32]::WM_KEYUP) -WParam ([IntPtr][DhwaniFlowBgWin32]::VK_RETURN) -LParam ([IntPtr]1) -HwndString $hwndString
    }
    Write-JsonResult -Success $true -Method "win32:PostMessage:WM_CHAR" -HwndValue $hwndString
}

if ($Action -eq "scroll") {
    if ($root) {
        $scrollPat = $null
        if ($root.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$scrollPat) -and $scrollPat.Current.VerticallyScrollable) {
            $scrollAmt = if ($Direction -eq "up") {
                [System.Windows.Automation.ScrollAmount]::SmallDecrement
            } else {
                [System.Windows.Automation.ScrollAmount]::SmallIncrement
            }
            $steps = [Math]::Max(1, [Math]::Min(10, $Amount))
            for ($i = 0; $i -lt $steps; $i++) {
                $scrollPat.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, $scrollAmt)
            }
            Write-JsonResult -Success $true -Method "uia:ScrollPattern" -HwndValue $hwndString
        }
    }

    $wheelDelta = if ($Direction -eq "up") { 120 * $Amount } else { -120 * $Amount }
    $wParam = [DhwaniFlowBgWin32]::MakeWheelWParam($wheelDelta)
    $lParam = [DhwaniFlowBgWin32]::MakeLParam($X, $Y)
    Invoke-CheckedPostMessage -TargetHwnd $targetHwnd -Msg ([DhwaniFlowBgWin32]::WM_MOUSEWHEEL) -WParam $wParam -LParam $lParam -HwndString $hwndString
    Write-JsonResult -Success $true -Method "win32:PostMessage:WM_MOUSEWHEEL" -HwndValue $hwndString
}

if ($Action -eq "hotkey") {
    $normalizedKeys = $Keys.Trim().ToLowerInvariant()
    if ([string]::IsNullOrWhiteSpace($normalizedKeys)) {
        Write-JsonResult -Success $false -Method "none" -HwndValue $hwndString -ErrorMessage "Keys are required"
    }

    $vkMap = @{
        "enter" = [DhwaniFlowBgWin32]::VK_RETURN
        "return" = [DhwaniFlowBgWin32]::VK_RETURN
        "escape" = [DhwaniFlowBgWin32]::VK_ESCAPE
        "esc" = [DhwaniFlowBgWin32]::VK_ESCAPE
        "tab" = [DhwaniFlowBgWin32]::VK_TAB
        "backspace" = [DhwaniFlowBgWin32]::VK_BACK
    }

    $parts = $normalizedKeys -split '\+' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne "" }
    if ($parts.Count -eq 1 -and $vkMap.ContainsKey($parts[0])) {
        $vk = $vkMap[$parts[0]]
        Invoke-CheckedPostMessage -TargetHwnd $targetHwnd -Msg ([DhwaniFlowBgWin32]::WM_KEYDOWN) -WParam ([IntPtr]$vk) -LParam ([IntPtr]1) -HwndString $hwndString
        Invoke-CheckedPostMessage -TargetHwnd $targetHwnd -Msg ([DhwaniFlowBgWin32]::WM_KEYUP) -WParam ([IntPtr]$vk) -LParam ([IntPtr]1) -HwndString $hwndString
        Write-JsonResult -Success $true -Method "win32:PostMessage:WM_KEY" -HwndValue $hwndString
    }

    Write-JsonResult -Success $false -Method "unsupported" -HwndValue $hwndString -ErrorMessage "Unsupported background hotkey: $Keys"
}

if ($Action -eq "readback") {
    $winTitle = Get-WindowTitleForHwnd -WindowHandle $targetHwnd
    $readbackText = ""
    $readbackControlId = ""
    if ($root) {
        $editTypes = @(
            [System.Windows.Automation.ControlType]::Edit,
            [System.Windows.Automation.ControlType]::Document
        )
        $targetEl = $null
        if ($ElementId -gt 0 -or -not [string]::IsNullOrWhiteSpace($ElementName)) {
            $targetEl = Find-UiaElement -Root $root -TargetId $ElementId -TargetName $ElementName -ControlTypes $editTypes
        }
        if (-not $targetEl) {
            if ($ElementId -gt 0 -or $ElementName) {
                Write-JsonResult -Success $false -Method "validation" -HwndValue $hwndString -ErrorMessage "Requested readback control unavailable"
            }
            $targetEl = Find-UiaElement -Root $root -TargetId 0 -TargetName "" -ControlTypes $editTypes
        }
        if ($targetEl) {
            if ($targetEl.Current.IsPassword) {
                $readbackText = "[PASSWORD]"
            } else {
                $readbackControlId = $targetEl.GetRuntimeId() -join ":"
                $valuePat = $null
                $textPat = $null
                if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valuePat)) {
                    $readbackText = [string]$valuePat.Current.Value
                } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$textPat)) {
                    $readbackText = [string]$textPat.DocumentRange.GetText(-1)
                }
            }
        }
    }
    if (-not $readbackControlId -and -not $targetEl -and $ElementId -le 0 -and -not $ElementName) {
        $nativeEditor = [DhwaniFlowBgWin32]::FindUniqueChildEditHwnd($targetHwnd)
        if ($nativeEditor -ne [IntPtr]::Zero) {
            $readbackControlId = "hwnd:{0:X}" -f $nativeEditor.ToInt64()
            $readbackText = [DhwaniFlowBgWin32]::GetControlText($nativeEditor)
        }
    }
    Write-JsonResult -Success $true -Method "uia:Readback" -HwndValue $hwndString -TextValue $readbackText -WindowTitleValue $winTitle -ProcessNameValue $resolvedProc -ControlIdValue $readbackControlId
}

Write-JsonResult -Success $false -Method "none" -HwndValue $hwndString -ErrorMessage "Unsupported action"
