param(
  [Parameter(Mandatory = $true)][string]$Action,
  [int]$X1 = 0,
  [int]$Y1 = 0,
  [int]$X2 = 0,
  [int]$Y2 = 0,
  [int]$TargetPid = 0,
  [string]$Text = ''
)

# Minimal GUI driver for scripts/probe-selection-host-runtime.js. The probe runs
# on a real desktop session: it needs a foreground window with selectable text
# and a real mouse drag, which is exactly what the selection hook consumes.

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class GuiDriver {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, IntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT point);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder name, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }
}
"@

$LEFTDOWN = 0x0002
$LEFTUP = 0x0004
$MOVE = 0x0001
# MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_MOVE
$MOVE_ABS = 0x8001

function Get-TargetWindow([int]$processId) {
  $process = Get-Process -Id $processId -ErrorAction Stop
  $handle = $process.MainWindowHandle
  if ($handle -eq 0) { throw "process $processId has no main window" }
  return [IntPtr]$handle
}

switch ($Action) {
  'rect' {
    $handle = Get-TargetWindow $TargetPid
    $rect = New-Object GuiDriver+RECT
    [void][GuiDriver]::GetWindowRect($handle, [ref]$rect)
    [pscustomobject]@{
      left = $rect.Left; top = $rect.Top; right = $rect.Right; bottom = $rect.Bottom
      width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top
    } | ConvertTo-Json -Compress
  }
  'focus' {
    $handle = Get-TargetWindow $TargetPid
    [void][GuiDriver]::SetForegroundWindow($handle)
    Start-Sleep -Milliseconds 120
    'ok'
  }
  'type' {
    Set-Clipboard -Value $Text
    Start-Sleep -Milliseconds 80
    # Ctrl+V
    [GuiDriver]::keybd_event(0x11, 0, 0, [IntPtr]::Zero)
    [GuiDriver]::keybd_event(0x56, 0, 0, [IntPtr]::Zero)
    [GuiDriver]::keybd_event(0x56, 0, 2, [IntPtr]::Zero)
    [GuiDriver]::keybd_event(0x11, 0, 2, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 150
    'ok'
  }
  'drag' {
    [void][GuiDriver]::SetCursorPos($X1, $Y1)
    Start-Sleep -Milliseconds 40
    [GuiDriver]::mouse_event($LEFTDOWN, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    # Move with mouse_event rather than SetCursorPos: only the former is an
    # input event, so only the former reaches WH_MOUSE_LL (the hook uses those
    # moves to warm UIA during the drag). Absolute normalized coordinates are
    # used because relative moves are subject to pointer acceleration.
    $steps = 12
    $screenWidth = [GuiDriver]::GetSystemMetrics(0)
    $screenHeight = [GuiDriver]::GetSystemMetrics(1)
    for ($i = 1; $i -le $steps; $i++) {
      $x = [int]($X1 + (($X2 - $X1) * $i / $steps))
      $y = [int]($Y1 + (($Y2 - $Y1) * $i / $steps))
      $absoluteX = [int]($x * 65535 / $screenWidth)
      $absoluteY = [int]($y * 65535 / $screenHeight)
      [GuiDriver]::mouse_event($MOVE_ABS, $absoluteX, $absoluteY, 0, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 26
    }
    [GuiDriver]::mouse_event($LEFTUP, 0, 0, 0, [IntPtr]::Zero)
    'ok'
  }
  'click' {
    [void][GuiDriver]::SetCursorPos($X1, $Y1)
    Start-Sleep -Milliseconds 60
    [GuiDriver]::mouse_event($LEFTDOWN, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [GuiDriver]::mouse_event($LEFTUP, 0, 0, 0, [IntPtr]::Zero)
    'ok'
  }
  'key' {
    $vk = [byte]$X1
    [GuiDriver]::keybd_event($vk, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 30
    [GuiDriver]::keybd_event($vk, 0, 2, [IntPtr]::Zero)
    'ok'
  }
  # Comma-separated virtual-key codes, e.g. 0x11,0x41 for Ctrl+A. Used to verify
  # that the probe's typing/selection actually reached the target window.
  # Which window is under a physical screen point (diagnostics for the probe).
  'hit' {
    $point = New-Object GuiDriver+POINT
    $point.x = $X1
    $point.y = $Y1
    $hwnd = [GuiDriver]::WindowFromPoint($point)
    $name = New-Object System.Text.StringBuilder 256
    [void][GuiDriver]::GetClassName($hwnd, $name, 256)
    $pidOut = 0
    [void][GuiDriver]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
    [pscustomobject]@{ hwnd = $hwnd.ToInt64(); class = $name.ToString(); pid = $pidOut } | ConvertTo-Json -Compress
  }
  'keyseq' {
    $codes = $Text.Split(',') | ForEach-Object { [byte]([Convert]::ToInt32($_.Trim(), 16)) }
    foreach ($vk in $codes) {
      [GuiDriver]::keybd_event($vk, 0, 0, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 20
    }
    [array]::Reverse($codes)
    foreach ($vk in $codes) {
      [GuiDriver]::keybd_event($vk, 0, 2, [IntPtr]::Zero)
      Start-Sleep -Milliseconds 20
    }
    'ok'
  }
  default { throw "unknown action $Action" }
}
