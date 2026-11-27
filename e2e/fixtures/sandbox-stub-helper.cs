using System;
using System.Diagnostics;
using System.Text;

// e2e stub helper：不创建沙箱账号，仅按 helper stdout 协议（OK <exit> <timedOut> <base64>）
// 在当前用户下执行命令。用于 e2e 验证决策层语义（沙箱内免确认/出界弹卡/审计标记）；
// 沙箱本体的 OS 行为（账号/ACL/防火墙）属真机验证（docs/项目沙箱机制引入方案 §五）。
class StubHelper
{
    static int Main(string[] args)
    {
        string cmdB64 = null;
        for (int i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == "--cmd") cmdB64 = args[i + 1];
        }
        if (cmdB64 == null) { Console.WriteLine("ERR missing --cmd"); return 1; }
        try
        {
            // executor 以 UTF-8 base64 传命令文本；powershell -EncodedCommand 需要 UTF-16LE base64
            string command = Encoding.UTF8.GetString(Convert.FromBase64String(cmdB64));
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(command));
            var psi = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -NonInteractive -EncodedCommand " + encoded,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            using (var p = Process.Start(psi))
            {
                string stdout = p.StandardOutput.ReadToEnd();
                string stderr = p.StandardError.ReadToEnd();
                if (!p.WaitForExit(60000)) { Console.WriteLine("ERR stub timeout"); return 1; }
                string output = (stdout + stderr).TrimEnd();
                string line = "OK " + p.ExitCode + " 0 " +
                    Convert.ToBase64String(Encoding.UTF8.GetBytes(output ?? ""));
                Console.WriteLine(line);
                return 0;
            }
        }
        catch (Exception e)
        {
            Console.WriteLine("ERR " + e.Message);
            return 1;
        }
    }
}
