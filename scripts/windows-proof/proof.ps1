param([string]$Label, [string]$Exe, [string]$ExeArgs = "")
$ErrorActionPreference = "Stop"
$Repo = (Get-Location).Path; $Out = "$Repo\windows-proof-out\$Label"; $T3Home = "$env:RUNNER_TEMP\t3-$Label"; $Proj = "$env:RUNNER_TEMP\proj-$Label"
New-Item -ItemType Directory -Force $Out, "$T3Home\userdata", $Proj | Out-Null
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class W {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int x, int y, uint d, UIntPtr e);
  public class Win { public IntPtr H; public uint Pid; public string Title; public string Class; public bool Visible; }
  public static List<Win> All() { var r = new List<Win>(); EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h, out p); var t=new StringBuilder(512); GetWindowText(h,t,512); var c=new StringBuilder(256); GetClassName(h,c,256); r.Add(new Win{H=h,Pid=p,Title=t.ToString(),Class=c.ToString(),Visible=IsWindowVisible(h)}); return true; }, IntPtr.Zero); return r; }
  public static string Ask(IntPtr h, uint m, IntPtr l) { IntPtr r; var ok = SendMessageTimeout(h, m, IntPtr.Zero, l, 2, 5000, out r); return ok == IntPtr.Zero ? "timeout" : r.ToString(); }
}
"@
function Log($m) { $l = "[{0:HH:mm:ss.fff}] {1}: {2}" -f (Get-Date), $Label, $m; Write-Host $l; Add-Content "$Out\log.txt" $l }
function Check($name, $ok, $detail = "") { Log ("{0} {1} {2}" -f $(if ($ok) {"PASS"} else {"FAIL"}), $name, $detail); if (-not $ok) { $script:failed++ } }
$script:failed = 0
function Shot($n) { try { $b=[Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; $g=[Drawing.Graphics]::FromImage($i); $g.CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save("$Out\$n.png"); $g.Dispose(); $i.Dispose() } catch { Log "no screenshot $n : $_" } }
function Wins { [W]::All() | Where-Object { $_.Pid -eq $script:Main -and $_.Visible -and $_.Class -like "Chrome_WidgetWin*" -and $_.Title } }
function Dialog { Wins | Where-Object { $_.Title -match "still working" } | Select-Object -First 1 }
function MainWin { Wins | Where-Object { $_.Title -notmatch "still working" } | Select-Object -First 1 }
function WaitFor($sb, $sec = 15) { $e=(Get-Date).AddSeconds($sec); while ((Get-Date) -lt $e) { $r = & $sb; if ($r) { return $r }; Start-Sleep -Milliseconds 100 }; return $null }
function Launch {
  Remove-Item "$T3Home\userdata\server-runtime.json" -ErrorAction SilentlyContinue
  $env:T3CODE_HOME = $T3Home; $env:T3CODE_TELEMETRY_ENABLED = "0"; $env:DO_NOT_TRACK = "1"; Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $p = @{ FilePath = $Exe; PassThru = $true; RedirectStandardOutput = "$Out\app-$((Get-Date).Ticks).log"; WorkingDirectory = "$Repo\apps\desktop" }; if ($ExeArgs) { $p.ArgumentList = $ExeArgs }
  $proc = Start-Process @p; $script:Main = $proc.Id
  $ok = WaitFor { (Test-Path "$T3Home\userdata\server-runtime.json") -and (MainWin) } 90
  if (-not $ok) { Shot "launch-failed"; Get-ChildItem $Out -Filter app-*.log | Sort-Object LastWriteTime | Select-Object -Last 1 | Get-Content -Tail 40 | Write-Host; throw "the app did not start" }
  $script:Server = (Get-Content "$T3Home\userdata\server-runtime.json" | ConvertFrom-Json).pid; Start-Sleep 3
}
function Gone($sec = 15) { [bool](WaitFor { -not (Get-Process -Id $script:Main -ErrorAction SilentlyContinue) -and -not (Get-Process -Id $script:Server -ErrorAction SilentlyContinue) } $sec) }
function T3 { $ErrorActionPreference = "Continue"; $said = & node apps/server/src/bin.ts @args 2>&1 | Select-Object -Last 1; Log ("t3 " + $args[0] + " " + $args[1] + ": " + $said); return "$said" }
function StartAgent($model, $title) { foreach ($try in 1..15) { $said = T3 thread start --base-dir $T3Home --title $title --provider quitproof --model $model $Proj $title; if ($said -match "^mcp:") { break }; Start-Sleep 2 }; Start-Sleep 2 }
function ClickX { $w = MainWin; if (-not $w) { throw "no main window" }; [void][W]::PostMessage($w.H, 0x0112, [IntPtr]0xF060, [IntPtr]::Zero) }
function Focus($h) { if (-not $h) { Log "no window to focus"; return }; [W]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [void][W]::SetForegroundWindow($h); [W]::keybd_event(0x12,0,2,[UIntPtr]::Zero); Start-Sleep -Milliseconds 400 }
function Key($vk, $ctrl = $false) { if ($ctrl) {[W]::keybd_event(0x11,0,0,[UIntPtr]::Zero)}; [W]::keybd_event($vk,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60; [W]::keybd_event($vk,0,2,[UIntPtr]::Zero); if ($ctrl) {[W]::keybd_event(0x11,0,2,[UIntPtr]::Zero)} }
function Element($root, $name, $type = $null) { $c = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::NameProperty, $name); try { $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $c) } catch { $null } }
$Desktop = [Windows.Automation.AutomationElement]::RootElement
function TrayIcon { # the icon's name is its tooltip; it can sit in the overflow flyout
  foreach ($cls in "Shell_TrayWnd","NotifyIconOverflowWindow","TopLevelWindowForOverflowXamlIsland") { foreach ($w in ([W]::All() | Where-Object Class -eq $cls)) { try { $r=[Windows.Automation.AutomationElement]::FromHandle($w.H); $e = $r.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -match "agents? working" } | Select-Object -First 1; if ($e) { return $e } } catch {} } } ; return $null }
function OpenOverflow { foreach ($w in ([W]::All() | Where-Object Class -eq "Shell_TrayWnd")) { try { $r=[Windows.Automation.AutomationElement]::FromHandle($w.H); $e=$r.FindAll([Windows.Automation.TreeScope]::Descendants,[Windows.Automation.Condition]::TrueCondition) | Where-Object { $_.Current.Name -match "Show Hidden Icons|Notification Chevron" } | Select-Object -First 1; if ($e) { ClickEl $e; Start-Sleep 1 } } catch {} } }
function ClickEl($e, $right = $false) { $r = $e.Current.BoundingRectangle; [Windows.Forms.Cursor]::Position = New-Object Drawing.Point ([int]($r.X+$r.Width/2)),([int]($r.Y+$r.Height/2)); Start-Sleep -Milliseconds 200; if ($right) {[W]::mouse_event(8,0,0,0,[UIntPtr]::Zero);[W]::mouse_event(16,0,0,0,[UIntPtr]::Zero)} else {[W]::mouse_event(2,0,0,0,[UIntPtr]::Zero);[W]::mouse_event(4,0,0,0,[UIntPtr]::Zero)} }
function TrayMenu($downs, $shot) { $t = TrayIcon; if (-not $t) { OpenOverflow; $t = WaitFor { TrayIcon } 5 }; if (-not $t) { Shot "$shot-no-icon"; return $false }; ClickEl $t $true; Start-Sleep 1; foreach ($i in 1..$downs) { Key 0x28; Start-Sleep -Milliseconds 150 }; Shot $shot; Key 0x0D; return $true }

$node = (Get-Command node).Source
@{ providerInstances = @{ quitproof = @{ driver="acpRegistry"; displayName="Quit proof"; enabled=$true; config=@{ source="local"; commandPath=$node; commandArgs=@("$Repo\scripts\windows-proof\agent.mjs") } } } } | ConvertTo-Json -Depth 8 | Set-Content "$T3Home\userdata\settings.json"
Push-Location $Proj; git init -q; "hi" | Set-Content a.txt; git add -A; git -c user.name=t -c user.email=t@t commit -qm init; Pop-Location
Log "session $((Get-Process -Id $PID).SessionId), explorer: $([bool](Get-Process explorer -ErrorAction SilentlyContinue)), OS $([Environment]::OSVersion.Version)"
try {
  Launch; [void](T3 project add --base-dir $T3Home $Proj); Shot "0-main"
  $t = Get-Date; ClickX; $gone = Gone; Check "idle close quits with no dialog" $gone ("{0:n0} ms" -f ((Get-Date)-$t).TotalMilliseconds)

  Launch; StartAgent "work-600" "Refactor the parser"
  $n = @(Wins).Count; $answers = [W]::All() | Where-Object { $_.Pid -eq $script:Main } | ForEach-Object { [W]::Ask($_.H, 0x0011, [IntPtr]0x80000000L) }
  Start-Sleep 1; Check "sign-out query while working is allowed, no dialog" (($answers | Where-Object { $_ -ne "1" } | Measure-Object).Count -eq 0 -and -not (Dialog)) "answers: $($answers -join ',')"

  ClickX; $d = WaitFor { Dialog }; Start-Sleep -Milliseconds 700; Shot "1-dialog"; Check "close while working asks" ([bool]$d) $d.Title
  Focus $d.H; Key 0x1B; $ok = [bool](WaitFor { -not (Dialog) } 5); Check "Escape cancels, app stays" ($ok -and [bool](MainWin))

  ClickX; Start-Sleep -Milliseconds 40; ClickX; $d = WaitFor { Dialog }; Start-Sleep 1; Check "double close still only asks" ([bool](Dialog) -and [bool](Get-Process -Id $script:Main -ErrorAction SilentlyContinue))
  Focus $d.H; Key 0x0D; $hidden = [bool](WaitFor { -not (MainWin) -and -not (Dialog) } 8); Start-Sleep 1; Shot "2-hidden"; Check "Finish in background hides the windows, app stays" ($hidden -and [bool](Get-Process -Id $script:Main -ErrorAction SilentlyContinue))
  $icon = TrayIcon; if (-not $icon) { OpenOverflow; $icon = WaitFor { TrayIcon } 5 }; Shot "3-tray"; Check "tray icon shown" ([bool]$icon) $(if ($icon) { $icon.Current.Name })
  $answers = [W]::All() | Where-Object { $_.Pid -eq $script:Main } | ForEach-Object { [W]::Ask($_.H, 0x0011, [IntPtr]0x80000000L) }; Check "sign-out query while hidden is allowed" (($answers | Where-Object { $_ -ne "1" } | Measure-Object).Count -eq 0) "answers: $($answers -join ',')"
  $clicked = TrayMenu 1 "4-menu"; $back = [bool](WaitFor { MainWin } 8); Start-Sleep 1; Check "tray Open brings the window back" ($clicked -and $back); Check "tray icon removed after Open" (-not (TrayIcon))

  ClickX; $d = WaitFor { Dialog }; Start-Sleep -Milliseconds 700; Focus $d.H; Key 0x0D; [void](WaitFor { -not (MainWin) } 8); Start-Sleep 1
  $clicked = TrayMenu 2 "5-stop"; Check "tray Stop and quit ends app and server" ($clicked -and (Gone)); Start-Sleep 1; Check "no dead tray icon" (-not (TrayIcon))

  Launch; Start-Sleep 3; ClickX; $d = WaitFor { Dialog }; Start-Sleep -Milliseconds 700; if ($d) { Focus $d.H; Key 0x51 $true }; Check "Ctrl+Q in the dialog stops everything" ([bool]$d -and (Gone))
  Launch; Start-Sleep 3; ClickX; $d = WaitFor { Dialog }; Start-Sleep -Milliseconds 700; if ($d) { Focus $d.H; Key 0x09; Key 0x0D }; Check "Stop and quit button" ([bool]$d -and (Gone))

  Remove-Item "$T3Home\userdata\statev2.sqlite*"; Launch; [void](T3 project add --base-dir $T3Home $Proj); StartAgent "work-15" "Short task"
  ClickX; $d = WaitFor { Dialog }; Start-Sleep -Milliseconds 700; Focus $d.H; Key 0x0D; [void](WaitFor { -not (MainWin) } 8); $t = Get-Date; $gone = Gone 60; Shot "6-notification"; Check "quits by itself when the agent is done" $gone ("{0:n0} s" -f ((Get-Date)-$t).TotalSeconds)
} catch { Shot "error"; Log "ERROR $_ $($_.ScriptStackTrace)"; $script:failed++ } finally { Get-Process -Id $script:Main -ErrorAction SilentlyContinue | Stop-Process -Force }
Log "$script:failed failed"; exit [Math]::Min($script:failed, 1)
