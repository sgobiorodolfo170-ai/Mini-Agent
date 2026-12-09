// Mini-Agent 命令沙箱执行 helper（阶段 1/3 + E4，方案 docs/项目沙箱机制引入方案-2026-11-28.md）。
// 由安装时的 csc（.NET Framework 4.x，Windows 自带）编译为 sandbox-helper.exe，
// 以应用当前用户运行：
//   1. DPAPI（CurrentUser 作用域）解密沙箱账号密码；
//   2. 用 CreateProcessWithLogonW（与 runas 同族 API，调用方无需任何特权）
//      在沙箱账号下启动目标进程；
//   3. 两种模式：
//      - 默认：powershell 执行命令，输出经交换目录文件回传
//        ——不用重定向管道：跨用户的管道句柄存在 ACL 限制，文件交换是确定性方案。
//      - --stdio：把 helper 自己的 stdin/stdout 直接接到子进程，供 MCP 这类
//        长连接 JSON-RPC 服务使用；子进程放进 Job Object，helper 退出即一起回收。
// 协议（默认模式，stdout，纯 ASCII）：
//   OK <exitCode> <timedOut:0|1> <outputBase64>
//   ERR <message>
// 兼容 csc 5.0（.NET Framework 4.x 自带编译器）：不使用字符串插值等新语法。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

class SandboxHelper
{
    // profile 变量必须由 helper 指向沙箱账号自己的目录；调用方透传的一律丢弃。
    static readonly HashSet<string> PROFILE_VARS = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
        "HOMEDRIVE", "HOMEPATH", "PSMODULEPATH"
    };

    static int Main(string[] args)
    {
        bool stdio = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--stdio") stdio = true;
        }
        return stdio ? RunStdio(args) : RunCommand(args);
    }

    // ---------- 默认模式：执行一条命令，输出回传交换目录 ----------
    static int RunCommand(string[] args)
    {
        try
        {
            string account = GetArg(args, "--account");
            string pwFile = GetArg(args, "--pwfile");
            string cwd = GetArg(args, "--cwd");
            string outPath = GetArg(args, "--out");
            string cmdB64 = GetArg(args, "--cmd");
            string timeoutRaw = GetArg(args, "--timeout");
            int timeoutMs;
            if (!int.TryParse(timeoutRaw, out timeoutMs) || timeoutMs <= 0) timeoutMs = 60000;
            if (account == null || pwFile == null || outPath == null || cmdB64 == null)
            {
                Console.WriteLine("ERR missing --account/--pwfile/--out/--cmd");
                return 2;
            }
            string command = Encoding.UTF8.GetString(Convert.FromBase64String(cmdB64));

            SecureString password = ReadPassword(pwFile);

            // 包裹脚本：合并输出流写入交换文件，退出码透传 $LASTEXITCODE。
            // 整段脚本以 UTF-16LE Base64 传入，规避全部命令行引号问题。
            string script =
                "if (-not (Test-Path $env:TEMP)) { New-Item -ItemType Directory -Force $env:TEMP | Out-Null }; "
                + "& { " + command + " } 2>&1 | Out-File -FilePath '" + outPath + "' -Encoding utf8; exit $LASTEXITCODE";
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(script));

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = "powershell.exe";
            psi.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + encoded;
            psi.UserName = account;
            psi.Domain = Environment.MachineName;
            psi.Password = password;
            psi.LoadUserProfile = true;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            if (cwd != null && Directory.Exists(cwd)) psi.WorkingDirectory = cwd;
            ApplyEnvironment(psi, account, args);

            Process p = Process.Start(psi);
            bool exited = p.WaitForExit(timeoutMs);
            bool timedOut = false;
            if (!exited)
            {
                timedOut = true;
                try { p.Kill(); } catch { }
                try { p.WaitForExit(5000); } catch { }
            }
            int code = timedOut ? -1 : p.ExitCode;

            byte[] outBytes = File.Exists(outPath) ? File.ReadAllBytes(outPath) : new byte[0];
            try { File.Delete(outPath); } catch { }
            // PowerShell 5 的 utf8 输出带 BOM，剥掉后回传。
            if (outBytes.Length >= 3 && outBytes[0] == 0xEF && outBytes[1] == 0xBB && outBytes[2] == 0xBF)
            {
                byte[] stripped = new byte[outBytes.Length - 3];
                Buffer.BlockCopy(outBytes, 3, stripped, 0, stripped.Length);
                outBytes = stripped;
            }
            Console.WriteLine("OK " + code + " " + (timedOut ? "1" : "0") + " " + Convert.ToBase64String(outBytes));
            return 0;
        }
        catch (Exception ex)
        {
            string msg = ex.Message == null ? ex.GetType().Name : ex.Message;
            Console.WriteLine("ERR " + msg.Replace('\n', ' ').Replace('\r', ' '));
            return 1;
        }
    }

    // ---------- --stdio 模式：helper 的 stdin/stdout 就是子进程的 stdio ----------
    static int RunStdio(string[] args)
    {
        Process p = null;
        IntPtr job = IntPtr.Zero;
        try
        {
            string account = GetArg(args, "--account");
            string pwFile = GetArg(args, "--pwfile");
            string cwd = GetArg(args, "--cwd");
            string exeB64 = GetArg(args, "--exe-b64");
            if (account == null || pwFile == null || exeB64 == null)
            {
                Console.Error.WriteLine("ERR missing --account/--pwfile/--exe-b64");
                return 2;
            }
            string exe = Encoding.UTF8.GetString(Convert.FromBase64String(exeB64));
            if (!IsDirectExecutable(exe))
            {
                Console.Error.WriteLine("ERR 沙箱 MCP 只支持 .exe/无扩展名命令，拒绝 .cmd/.bat 或含 shell 元字符的命令");
                return 2;
            }
            List<string> childArgs = new List<string>();
            for (int i = 0; i + 1 < args.Length; i++)
            {
                if (args[i] == "--arg-b64")
                {
                    childArgs.Add(Encoding.UTF8.GetString(Convert.FromBase64String(args[i + 1])));
                }
            }
            SecureString password = ReadPassword(pwFile);

            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.Arguments = JoinArgs(childArgs);
            psi.UserName = account;
            psi.Domain = Environment.MachineName;
            psi.Password = password;
            psi.LoadUserProfile = true;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardInput = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            if (cwd != null && Directory.Exists(cwd)) psi.WorkingDirectory = cwd;
            ApplyEnvironment(psi, account, args);

            p = new Process();
            p.StartInfo = psi;
            p.Start();
            job = TryCreateKillOnCloseJob(p);

            Thread tin = new Thread(delegate() { PumpInput(p); });
            tin.IsBackground = true;
            tin.Start();
            Thread tout = new Thread(delegate() { Pump(p.StandardOutput.BaseStream, Console.OpenStandardOutput()); });
            tout.IsBackground = true;
            tout.Start();
            Thread terr = new Thread(delegate() { Pump(p.StandardError.BaseStream, Console.OpenStandardError()); });
            terr.IsBackground = true;
            terr.Start();

            p.WaitForExit();
            // 子进程退出后把残留输出排空；输入线程可能还卡在读 helper stdin，给一小段时间即可。
            tout.Join(3000);
            terr.Join(3000);
            tin.Join(500);
            int code = p.ExitCode;
            return code;
        }
        catch (Exception ex)
        {
            // stdio 模式下 stdout 已被 MCP 协议占用，诊断只能走 stderr（客户端会带进退出错误）。
            string msg = ex.Message == null ? ex.GetType().Name : ex.Message;
            Console.Error.WriteLine("ERR " + msg.Replace('\n', ' ').Replace('\r', ' '));
            return 1;
        }
        finally
        {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (p != null)
            {
                try { p.Dispose(); } catch { }
            }
        }
    }

    static SecureString ReadPassword(string pwFile)
    {
        byte[] enc = Convert.FromBase64String(File.ReadAllText(pwFile).Trim());
        byte[] dec = ProtectedData.Unprotect(enc, null, DataProtectionScope.CurrentUser);
        SecureString password = new SecureString();
        foreach (char c in Encoding.UTF8.GetString(dec)) password.AppendChar(c);
        password.MakeReadOnly();
        return password;
    }

    // 显式环境块（不会随用户切换自动注入 profile 变量）：
    // profile 相关变量指向沙箱账号自身的目录；其余来自 --env 透传（Node 已做白名单）。
    static void ApplyEnvironment(ProcessStartInfo psi, string account, string[] args)
    {
        psi.EnvironmentVariables.Clear();
        string sysRoot = Environment.GetEnvironmentVariable("SystemRoot");
        if (sysRoot == null) sysRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        string windir = sysRoot;
        string profileRoot = Path.Combine(Path.GetPathRoot(sysRoot), "Users", account);
        string appDataRoaming = Path.Combine(profileRoot, "AppData", "Roaming");
        string appDataLocal = Path.Combine(profileRoot, "AppData", "Local");
        string tempDir = Path.Combine(appDataLocal, "Temp");
        psi.EnvironmentVariables["USERPROFILE"] = profileRoot;
        psi.EnvironmentVariables["HOMEDRIVE"] = Path.GetPathRoot(sysRoot);
        psi.EnvironmentVariables["HOMEPATH"] = "\\Users\\" + account;
        psi.EnvironmentVariables["APPDATA"] = appDataRoaming;
        psi.EnvironmentVariables["LOCALAPPDATA"] = appDataLocal;
        psi.EnvironmentVariables["TEMP"] = tempDir;
        psi.EnvironmentVariables["TMP"] = tempDir;
        psi.EnvironmentVariables["SystemRoot"] = sysRoot;
        psi.EnvironmentVariables["windir"] = windir;
        psi.EnvironmentVariables["COMSPEC"] = Path.Combine(windir, "System32", "cmd.exe");
        psi.EnvironmentVariables["PATHEXT"] = ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WS;.MSC";
        // PSModulePath 强制系统模块目录：真实用户的 Documents 模块路径沙箱账号不可读。
        psi.EnvironmentVariables["PSModulePath"] = Path.Combine(windir, "System32", "WindowsPowerShell", "v1.0", "Modules");

        for (int i = 0; i + 1 < args.Length; i++)
        {
            if (args[i] != "--env") continue;
            string kv = args[i + 1];
            int eq = kv.IndexOf('=');
            if (eq <= 0) continue;
            string name = kv.Substring(0, eq);
            if (PROFILE_VARS.Contains(name)) continue;
            psi.EnvironmentVariables[name] = kv.Substring(eq + 1);
        }
        // PATH 兜底：未透传时用系统 PATH（CreateProcessWithLogonW 的 exe 解析发生在
        // 调用方进程，不受此处影响；此 PATH 供沙箱子进程内部解析命令用）。
        if (!psi.EnvironmentVariables.ContainsKey("PATH"))
        {
            string machinePath = Environment.GetEnvironmentVariable("PATH");
            if (machinePath != null) psi.EnvironmentVariables["PATH"] = machinePath;
        }
    }

    static bool IsDirectExecutable(string exe)
    {
        string lower = (exe == null ? "" : exe).ToLowerInvariant();
        if (lower.EndsWith(".cmd") || lower.EndsWith(".bat")) return false;
        if (exe.IndexOfAny(new char[] { '&', '|', '<', '>', '^', '%' }) >= 0) return false;
        return true;
    }

    static string JoinArgs(List<string> args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Count; i++)
        {
            if (i > 0) sb.Append(' ');
            sb.Append(QuoteArg(args[i]));
        }
        return sb.ToString();
    }

    // Windows 命令行参数引用规则（CommandLineToArgvW 兼容）。
    static string QuoteArg(string value)
    {
        if (value == null) return "\"\"";
        bool needQuote = value.Length == 0 || value.IndexOfAny(new char[] { ' ', '\t', '\n', '\v', '"' }) >= 0;
        if (!needQuote) return value;
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    static void PumpInput(Process p)
    {
        try
        {
            Stream input = Console.OpenStandardInput();
            Stream child = p.StandardInput.BaseStream;
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.Read(buffer, 0, buffer.Length)) > 0)
            {
                child.Write(buffer, 0, read);
                child.Flush();
            }
        }
        catch
        {
            // 父进程关闭管道属于正常收尾
        }
        finally
        {
            try { p.StandardInput.Close(); } catch { }
        }
    }

    static void Pump(Stream from, Stream to)
    {
        try
        {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = from.Read(buffer, 0, buffer.Length)) > 0)
            {
                to.Write(buffer, 0, read);
                to.Flush();
            }
        }
        catch
        {
            // 子进程被终止时管道会断，按正常收尾处理
        }
    }

    // ---------- Job Object：helper 被强杀时子进程一起回收 ----------
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);

    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);

    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static IntPtr TryCreateKillOnCloseJob(Process p)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;
        IntPtr info = IntPtr.Zero;
        try
        {
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int size = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            info = Marshal.AllocHGlobal(size);
            Marshal.StructureToPtr(limits, info, false);
            if (!SetInformationJobObject(job, 9, info, (uint)size))
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
            if (!AssignProcessToJobObject(job, p.Handle))
            {
                CloseHandle(job);
                return IntPtr.Zero;
            }
            return job;
        }
        catch
        {
            CloseHandle(job);
            return IntPtr.Zero;
        }
        finally
        {
            if (info != IntPtr.Zero) Marshal.FreeHGlobal(info);
        }
    }

    static string GetArg(string[] args, string name)
    {
        for (int i = 0; i + 1 < args.Length; i++)
        {
            if (args[i] == name) return args[i + 1];
        }
        return null;
    }
}
