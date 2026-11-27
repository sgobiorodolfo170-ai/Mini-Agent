// Mini-Agent 命令沙箱执行 helper（阶段 1，方案 docs/项目沙箱机制引入方案-2026-11-28.md）。
// 由安装时的 csc（.NET Framework 4.x，Windows 自带）编译为 sandbox-helper.exe，
// 以应用当前用户运行：
//   1. DPAPI（CurrentUser 作用域）解密沙箱账号密码；
//   2. 用 CreateProcessWithLogonW（与 runas 同族 API，调用方无需任何特权）
//      在沙箱账号下启动 powershell.exe；
//   3. 命令经 UTF-16LE Base64（-EncodedCommand）传入，输出经交换目录文件回传
//      ——不用重定向管道：跨用户的管道句柄存在 ACL 限制，文件交换是确定性方案。
// 协议（stdout，纯 ASCII）：
//   OK <exitCode> <timedOut:0|1> <outputBase64>
//   ERR <message>
// 兼容 csc 5.0（.NET Framework 4.x 自带编译器）：不使用字符串插值等新语法。
using System;
using System.Diagnostics;
using System.IO;
using System.Security;
using System.Security.Cryptography;
using System.Text;

class SandboxHelper
{
    static int Main(string[] args)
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

            // DPAPI（CurrentUser）解密：仅创建该文件的同一 Windows 用户可解。
            byte[] enc = Convert.FromBase64String(File.ReadAllText(pwFile).Trim());
            byte[] dec = ProtectedData.Unprotect(enc, null, DataProtectionScope.CurrentUser);
            SecureString password = new SecureString();
            foreach (char c in Encoding.UTF8.GetString(dec)) password.AppendChar(c);
            password.MakeReadOnly();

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

            // 显式环境块（不会随用户切换自动注入 profile 变量）：
            // profile 相关变量指向沙箱账号自身的目录；其余来自 --env 透传（Node 已做白名单）。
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
                if (args[i] == "--env")
                {
                    string kv = args[i + 1];
                    int eq = kv.IndexOf('=');
                    if (eq > 0) psi.EnvironmentVariables[kv.Substring(0, eq)] = kv.Substring(eq + 1);
                }
            }
            // PATH 兜底：未透传时用系统 PATH（CreateProcessWithLogonW 的 exe 解析发生在
            // 调用方进程，不受此处影响；此 PATH 供沙箱子进程内部解析命令用）。
            if (!psi.EnvironmentVariables.ContainsKey("PATH"))
            {
                string machinePath = Environment.GetEnvironmentVariable("PATH");
                if (machinePath != null) psi.EnvironmentVariables["PATH"] = machinePath;
            }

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

    static string GetArg(string[] args, string name)
    {
        for (int i = 0; i + 1 < args.Length; i++)
        {
            if (args[i] == name) return args[i + 1];
        }
        return null;
    }
}
