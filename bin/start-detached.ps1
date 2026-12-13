<#
  start-detached.ps1 —— 以内核级文件句柄重定向拉起常驻进程后立刻退出 pwsh，不再让 pwsh 常驻吃内存。

  要点：
  - 日志文件以 FILE_APPEND_DATA + FILE_SHARE_READ|WRITE|DELETE 打开：内核保证并发追加不覆盖、不锁死日志轮转与写状态行。
  - 用 STARTUPINFOEX + PROC_THREAD_ATTRIBUTE_HANDLE_LIST 仅继承 NUL(stdin) 与日志文件(stdout/stderr)，避免继承父 shell 管道挂死调用方。
  - 默认 CREATE_NO_WINDOW：子进程拥有隐藏无窗控制台（避免 uv/node 拉孙进程时弹出 WezTerm）；
    纯叶子守护进程（如 llama-server / auto-router）可传 -NoConsole 用 DETACHED_PROCESS，连 conhost.exe 也不留。
#>
param(
  [Parameter(Mandatory)][string]$FilePath,
  [string]$Arguments = "",
  [Parameter(Mandatory)][string]$LogPath,
  [string]$WorkingDirectory = "",
  [switch]$NoConsole,
  [string]$Header = ""
)

$ErrorActionPreference = "Stop"

$logDir = Split-Path -Parent $LogPath
if ($logDir -and -not (Test-Path $logDir)) {
  $null = New-Item -ItemType Directory -Force -Path $logDir
}

if (-not ("Dsh.DetachedLauncher" -as [type])) {
  Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

namespace Dsh {
  public static class DetachedLauncher {
    const uint GENERIC_READ = 0x80000000;
    const uint FILE_APPEND_DATA = 0x00000004;
    const uint FILE_SHARE_ALL = 0x00000007; // READ | WRITE | DELETE
    const uint OPEN_EXISTING = 3;
    const uint OPEN_ALWAYS = 4;
    const uint FILE_ATTRIBUTE_NORMAL = 0x80;
    const int STARTF_USESTDHANDLES = 0x00000100;
    const uint DETACHED_PROCESS = 0x00000008;
    const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    const uint CREATE_NO_WINDOW = 0x08000000;
    static readonly IntPtr PROC_THREAD_ATTRIBUTE_HANDLE_LIST = (IntPtr)0x00020002;
    static readonly IntPtr INVALID_HANDLE_VALUE = (IntPtr)(-1);

    [StructLayout(LayoutKind.Sequential)]
    struct SECURITY_ATTRIBUTES {
      public int nLength;
      public IntPtr lpSecurityDescriptor;
      [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
      public int cb;
      public string lpReserved;
      public string lpDesktop;
      public string lpTitle;
      public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
      public short wShowWindow, cbReserved2;
      public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFOEX {
      public STARTUPINFO StartupInfo;
      public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
      public IntPtr hProcess, hThread;
      public uint dwProcessId, dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string name, uint access, uint share, ref SECURITY_ATTRIBUTES sa, uint disp, uint flags, IntPtr tmpl);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool WriteFile(IntPtr hFile, byte[] buf, uint toWrite, out uint written, IntPtr ov);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr h);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPrev, IntPtr lpRet);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);

    public static void AppendLine(string logPath, string line) {
      var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf<SECURITY_ATTRIBUTES>(), bInheritHandle = false };
      IntPtr h = CreateFileW(logPath, FILE_APPEND_DATA, FILE_SHARE_ALL, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
      if (h == INVALID_HANDLE_VALUE) throw new Win32Exception(Marshal.GetLastWin32Error());
      try {
        byte[] data = Encoding.UTF8.GetBytes(line + Environment.NewLine);
        WriteFile(h, data, (uint)data.Length, out _, IntPtr.Zero);
      } finally { CloseHandle(h); }
    }

    public static int Start(string filePath, string arguments, string logPath, string workingDir, bool noConsole, string header) {
      var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf<SECURITY_ATTRIBUTES>(), bInheritHandle = true };
      IntPtr hNul = INVALID_HANDLE_VALUE, hLog = INVALID_HANDLE_VALUE;
      IntPtr attrList = IntPtr.Zero, handleBuf = IntPtr.Zero;
      bool attrInited = false;
      try {
        hNul = CreateFileW("NUL", GENERIC_READ, FILE_SHARE_ALL, ref sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hNul == INVALID_HANDLE_VALUE) { int e = Marshal.GetLastWin32Error(); throw new Win32Exception(e, "CreateFileW(NUL) err=" + e); }
        hLog = CreateFileW(logPath, FILE_APPEND_DATA, FILE_SHARE_ALL, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
        if (hLog == INVALID_HANDLE_VALUE) { int e = Marshal.GetLastWin32Error(); throw new Win32Exception(e, "CreateFileW(log) err=" + e); }

        if (!string.IsNullOrEmpty(header)) {
          byte[] data = Encoding.UTF8.GetBytes(header + Environment.NewLine);
          WriteFile(hLog, data, (uint)data.Length, out _, IntPtr.Zero);
        }

        IntPtr listSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
        attrList = Marshal.AllocHGlobal(listSize);
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref listSize))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "InitializeProcThreadAttributeList");
        attrInited = true;

        IntPtr[] handles = new IntPtr[] { hNul, hLog };
        int handleBytes = handles.Length * IntPtr.Size;
        handleBuf = Marshal.AllocHGlobal(handleBytes);
        Marshal.Copy(handles, 0, handleBuf, handles.Length);
        if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handleBuf, (IntPtr)handleBytes, IntPtr.Zero, IntPtr.Zero))
          throw new Win32Exception(Marshal.GetLastWin32Error(), "UpdateProcThreadAttribute");

        var si = new STARTUPINFOEX();
        si.StartupInfo.cb = Marshal.SizeOf<STARTUPINFOEX>();
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = hNul;
        si.StartupInfo.hStdOutput = hLog;
        si.StartupInfo.hStdError = hLog;
        si.lpAttributeList = attrList;

        string cmdStr = string.IsNullOrEmpty(arguments) ? ("\"" + filePath + "\"") : ("\"" + filePath + "\" " + arguments);
        var cmd = new StringBuilder(cmdStr);
        uint flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_NEW_PROCESS_GROUP | (noConsole ? DETACHED_PROCESS : CREATE_NO_WINDOW);
        string cwd = string.IsNullOrEmpty(workingDir) ? null : workingDir;

        if (!CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, cwd, ref si, out PROCESS_INFORMATION pi)) { int e = Marshal.GetLastWin32Error(); throw new Win32Exception(e, "CreateProcessW err=" + e); }

        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return (int)pi.dwProcessId;
      } finally {
        if (attrInited) DeleteProcThreadAttributeList(attrList);
        if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
        if (handleBuf != IntPtr.Zero) Marshal.FreeHGlobal(handleBuf);
        if (hLog != INVALID_HANDLE_VALUE) CloseHandle(hLog);
        if (hNul != INVALID_HANDLE_VALUE) CloseHandle(hNul);
      }
    }
  }
}
"@
}

[Dsh.DetachedLauncher]::Start($FilePath, $Arguments, $LogPath, $WorkingDirectory, $NoConsole.IsPresent, $Header)
