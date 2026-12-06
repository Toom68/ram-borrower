<#
.SYNOPSIS
  Is someone using this (lender) PC right now? Run by ram-borrower from the borrowing PC
  through an Orca terminal, before it puts agents here.

.DESCRIPTION
  Takes two screenshots -Interval seconds apart and reports how much of the screen changed,
  how long since the last keyboard/mouse input, what window is in front and whether it is
  full screen, and whether the PC is locked. Small JPEG thumbnails of both screenshots are
  included so the borrowing agent can look at them.

  Output is one text block, wrapped in markers and broken into short lines so it survives
  terminal capture:  RB_PROBE_BEGIN <base64(json)>~<base64(jpeg1)>~<base64(jpeg2)> RB_PROBE_END
  The markers are built at run time, so the echoed command line never contains them.
#>
param(
  [int]$Interval = 10,
  [int]$Height = 360,  # thumbnail height; width follows the (multi-monitor) aspect ratio
  [int]$Quality = 50
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing, System.Windows.Forms
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class RbProbe {
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static long IdleMs() {
    var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i);
    if (!GetLastInputInfo(ref i)) return -1;
    return (long)unchecked((uint)Environment.TickCount - i.dwTime);
  }
}
'@
[void][RbProbe]::SetProcessDPIAware()

function Capture {
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try { $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size) } finally { $g.Dispose() }
  $bmp
}
function Resize($bmp, [int]$w, [int]$h) {
  $t = New-Object System.Drawing.Bitmap $w, $h
  $g = [System.Drawing.Graphics]::FromImage($t)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear
  $g.DrawImage($bmp, 0, 0, $w, $h); $g.Dispose(); $t
}
function JpegBase64($bmp) {
  $h = [math]::Min($Height, $bmp.Height)
  $t = Resize $bmp ([int][math]::Max(1, $bmp.Width * $h / $bmp.Height)) $h
  $enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $p = New-Object System.Drawing.Imaging.EncoderParameters 1
  $p.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$Quality)
  $ms = New-Object System.IO.MemoryStream
  $t.Save($ms, $enc, $p); $t.Dispose()
  [Convert]::ToBase64String($ms.ToArray())
}
# 64x36 grayscale grid used for the change measurement.
function Grid($bmp) {
  $s = Resize $bmp 64 36
  $v = New-Object int[] (64 * 36)
  for ($y = 0; $y -lt 36; $y++) { for ($x = 0; $x -lt 64; $x++) {
    $c = $s.GetPixel($x, $y); $v[$y * 64 + $x] = [int](0.3 * $c.R + 0.59 * $c.G + 0.11 * $c.B)
  } }
  $s.Dispose(); , $v
}
function Foreground {
  $h = [RbProbe]::GetForegroundWindow()
  if ($h -eq [IntPtr]::Zero) { return @{ process = $null; title = $null; fullscreen = $false } }
  $procId = [uint32]0; [void][RbProbe]::GetWindowThreadProcessId($h, [ref]$procId)
  $name = try { (Get-Process -Id $procId).ProcessName } catch { $null }
  $sb = New-Object System.Text.StringBuilder 256; [void][RbProbe]::GetWindowText($h, $sb, 256)
  $r = New-Object RbProbe+RECT; [void][RbProbe]::GetWindowRect($h, [ref]$r)
  $mon = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
  $full = ($r.Left -le $mon.Left) -and ($r.Top -le $mon.Top) -and ($r.Right -ge $mon.Right) -and ($r.Bottom -ge $mon.Bottom) -and
          -not ($name -eq 'explorer' -and $sb.ToString() -eq '')
  @{ process = $name; title = $sb.ToString(); fullscreen = [bool]$full }
}

$result = [ordered]@{ ok = $true; computer = $env:COMPUTERNAME; intervalSec = $Interval; takenAt = (Get-Date).ToString('o') }
$result.locked = [bool](Get-Process -Name LogonUI -ErrorAction SilentlyContinue)
$images = @('', '')
try {
  $a = Capture; $fg1 = Foreground; $g1 = Grid $a; $images[0] = JpegBase64 $a; $a.Dispose()
  Start-Sleep -Seconds $Interval
  $b = Capture; $fg2 = Foreground; $g2 = Grid $b; $images[1] = JpegBase64 $b; $b.Dispose()
  $changed = 0; $sum = 0
  for ($i = 0; $i -lt $g1.Length; $i++) { if ([math]::Abs($g1[$i] - $g2[$i]) -gt 12) { $changed++ }; $sum += $g2[$i] }
  $result.changedPct = [math]::Round(100 * $changed / $g1.Length, 1)
  $result.meanBrightness = [math]::Round($sum / $g2.Length, 1)
  # A black frame usually means exclusive-fullscreen (DirectX) or a locked/secure desktop that GDI cannot see.
  $result.blackFrame = $result.meanBrightness -lt 4
  $result.foreground = $fg2
  $result.foregroundChanged = ($fg1.process -ne $fg2.process) -or ($fg1.title -ne $fg2.title)
} catch {
  $result.ok = $false
  $result.captureError = $_.Exception.Message
}
$result.idleSec = [math]::Round([RbProbe]::IdleMs() / 1000, 1)

$json = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($result | ConvertTo-Json -Compress -Depth 4)))
$payload = ('RB_PROBE' + '_BEGIN') + $json + '~' + $images[0] + '~' + $images[1] + ('RB_PROBE' + '_END')
for ($i = 0; $i -lt $payload.Length; $i += 200) { [Console]::Out.WriteLine($payload.Substring($i, [math]::Min(200, $payload.Length - $i))) }
