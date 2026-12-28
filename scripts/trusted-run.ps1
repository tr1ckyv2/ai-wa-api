param(
  [Parameter(Mandatory = $true)][string]$Wrapper,
  [int]$TimeoutSeconds = 120
)

$ErrorActionPreference = 'Stop'

$script:startedService = $false
function Stop-StartedTiService {
  if (-not $script:startedService) { return }
  $script:startedService = $false
  try { Stop-Service -Name 'TrustedInstaller' -Force -ErrorAction SilentlyContinue } catch {}
}
function Write-ErrorJson([string]$Message) {
  [ordered]@{ ok = $false; error = [string]$Message } | ConvertTo-Json -Compress
}

if (-not (Test-Path -LiteralPath $Wrapper)) {
  Write-ErrorJson 'Wrapper bulunamadi.'
  exit 2
}

try {
  $svc = Get-Service -Name 'TrustedInstaller' -ErrorAction Stop
  if ($svc.Status -ne 'Running') {
    if ($svc.Status -eq 'StopPending') { $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20)); $svc.Refresh() }
    if ($svc.Status -ne 'Running' -and $svc.Status -ne 'StartPending') {
      Start-Service -Name 'TrustedInstaller' -ErrorAction Stop
      $script:startedService = $true
    }
    $svc.WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
  }
} catch {
  Stop-StartedTiService
  Write-ErrorJson ('TrustedInstaller servisi baslatilamadi: ' + $_.Exception.Message)
  exit 3
}

$tiProc = $null
for ($i = 0; $i -lt 30; $i++) {
  $tiProc = Get-Process -Name 'TrustedInstaller' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($tiProc) { break }
  Start-Sleep -Milliseconds 500
}
if (-not $tiProc) {
  Stop-StartedTiService
  Write-ErrorJson 'TrustedInstaller servis sureci bulunamadi.'
  exit 4
}

if (-not ('TiParentLauncher' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public static class TiParentLauncher {
  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFO {
    public int cb; public IntPtr lpReserved; public IntPtr lpDesktop; public IntPtr lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct LUID { public uint LowPart; public int HighPart; }

  [StructLayout(LayoutKind.Sequential)]
  struct LUID_AND_ATTRIBUTES { public LUID Luid; public uint Attributes; }

  [StructLayout(LayoutKind.Sequential)]
  struct TOKEN_PRIVILEGES { public uint PrivilegeCount; public LUID_AND_ATTRIBUTES Privilege; }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr handle, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr CreateJobObject(IntPtr attrs, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcess(string app, StringBuilder cmdLine, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)]
  static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES state, uint len, IntPtr prev, IntPtr retLen);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool LookupPrivilegeValue(string system, string name, out LUID luid);

  const uint PROCESS_CREATE_PROCESS = 0x0080;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint TOKEN_ADJUST_PRIVILEGES = 0x0020;
  const uint TOKEN_QUERY = 0x0008;
  const uint SE_PRIVILEGE_ENABLED = 0x00000002;
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const uint CREATE_SUSPENDED = 0x00000004;
  const uint STARTF_USESHOWWINDOW = 0x00000001;
  const uint WAIT_TIMEOUT = 0x00000102;

  static void EnableDebug() {
    IntPtr token;
    if (!OpenProcessToken(Process.GetCurrentProcess().Handle, TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, out token)) return;
    try {
      LUID luid;
      if (!LookupPrivilegeValue(null, "SeDebugPrivilege", out luid)) return;
      TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
      tp.PrivilegeCount = 1;
      tp.Privilege.Luid = luid;
      tp.Privilege.Attributes = SE_PRIVILEGE_ENABLED;
      AdjustTokenPrivileges(token, false, ref tp, 0, IntPtr.Zero, IntPtr.Zero);
    } finally { CloseHandle(token); }
  }

  public static int RunViaParent(int parentPid, string commandLine, string cwd, uint timeoutMs, out bool timedOut, out int childPid, out string error) {
    timedOut = false;
    childPid = 0;
    error = null;
    EnableDebug();

    IntPtr parent = OpenProcess(PROCESS_CREATE_PROCESS | PROCESS_QUERY_LIMITED_INFORMATION, false, parentPid);
    if (parent == IntPtr.Zero) { error = "TrustedInstaller surecine erisilemedi (hata " + Marshal.GetLastWin32Error() + ")."; return -1; }

    IntPtr attrList = IntPtr.Zero;
    IntPtr parentHandlePtr = IntPtr.Zero;
    IntPtr job = IntPtr.Zero;
    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
    try {
      IntPtr size = IntPtr.Zero;
      InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      if (size == IntPtr.Zero) { error = "Ozellik listesi boyutu alinamadi."; return -1; }
      attrList = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref size)) { error = "Ozellik listesi olusturulamadi (hata " + Marshal.GetLastWin32Error() + ")."; return -1; }
      parentHandlePtr = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(parentHandlePtr, parent);
      if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)0x00020000, parentHandlePtr, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
        error = "Ust surec ozelligi ayarlanamadi (hata " + Marshal.GetLastWin32Error() + ").";
        return -1;
      }

      STARTUPINFOEX si = new STARTUPINFOEX();
      si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      si.lpAttributeList = attrList;

      StringBuilder cmd = new StringBuilder(commandLine, Math.Max(32768, commandLine.Length + 16));
      bool ok = CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, IntPtr.Zero, cwd, ref si, out pi);
      if (!ok) { error = "TrustedInstaller sureci olusturulamadi (hata " + Marshal.GetLastWin32Error() + ")."; return -1; }

      job = CreateJobObject(IntPtr.Zero, null);
      if (job != IntPtr.Zero) AssignProcessToJobObject(job, pi.hProcess);
      ResumeThread(pi.hThread);
      childPid = pi.dwProcessId;

      uint wait = WaitForSingleObject(pi.hProcess, timeoutMs);
      if (wait == WAIT_TIMEOUT) {
        timedOut = true;
        if (job != IntPtr.Zero) TerminateJobObject(job, 1);
        TerminateProcess(pi.hProcess, 1);
        return -1;
      }
      uint code = 0;
      GetExitCodeProcess(pi.hProcess, out code);
      return (int)code;
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (job != IntPtr.Zero) CloseHandle(job);
      if (parentHandlePtr != IntPtr.Zero) Marshal.FreeHGlobal(parentHandlePtr);
      if (attrList != IntPtr.Zero) { DeleteProcThreadAttributeList(attrList); Marshal.FreeHGlobal(attrList); }
      CloseHandle(parent);
    }
  }
}
'@
}

$wrapperFull = (Resolve-Path -LiteralPath $Wrapper).Path
$cmdExe = Join-Path $env:SystemRoot 'System32\cmd.exe'
$commandLine = '"' + $cmdExe + '" /d /s /c ""' + $wrapperFull + '""'
$cwd = Split-Path -Parent $wrapperFull
$ms = [Math]::Max(1000, $TimeoutSeconds * 1000)
$timedOut = $false
$childPid = 0
$errorText = $null
$code = -1
for ($attempt = 0; $attempt -lt 2; $attempt++) {
  $tiProc = Get-Process -Name 'TrustedInstaller' -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $tiProc) {
    Start-Sleep -Milliseconds 500
    continue
  }
  $code = [TiParentLauncher]::RunViaParent($tiProc.Id, $commandLine, $cwd, [uint32]$ms, [ref]$timedOut, [ref]$childPid, [ref]$errorText)
  if (-not $errorText -or $errorText -notmatch 'hata 5\)|hata 87\)|hata 6\)') { break }
  $errorText = $null
  Start-Sleep -Milliseconds 500
}
if ($timedOut -and $childPid -gt 0) {
  & taskkill.exe /PID $childPid /T /F *> $null
}
if ($errorText) {
  Stop-StartedTiService
  Write-ErrorJson ([string]$errorText)
  exit 5
}
Stop-StartedTiService
$result = [ordered]@{
  ok = $true
  exitCode = $code
  timedOut = [bool]$timedOut
  pid = $childPid
}
$result | ConvertTo-Json -Compress
