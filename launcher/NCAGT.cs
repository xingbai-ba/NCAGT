using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Reflection;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("NCAGT")]
[assembly: AssemblyProduct("NCAGT")]
[assembly: AssemblyDescription("NCAGT 工作流启动器")]
[assembly: AssemblyVersion("0.1.0.0")]

internal static class Launcher
{
    static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;

    static int Port()
    {
        string value = Environment.GetEnvironmentVariable("PORT");
        string env = Path.Combine(Root, ".env");
        if (String.IsNullOrWhiteSpace(value) && File.Exists(env))
        {
            foreach (string line in File.ReadLines(env))
            {
                var match = Regex.Match(line, @"^\s*(?:export\s+)?PORT\s*=\s*['""]?(\d+)['""]?\s*(?:#.*)?$");
                if (match.Success) value = match.Groups[1].Value;
            }
        }
        if (String.IsNullOrWhiteSpace(value)) return 4317;
        int port;
        if (!Int32.TryParse(value, out port) || port < 1 || port > 65535)
            throw new ArgumentException("请检查 PORT 设置。");
        return port;
    }

    static bool MayBeListening(int port)
    {
        // Windows may take several seconds to reject a connection to a closed port.
        // Recheck on every startup poll, including wildcard listeners.
        try
        {
            foreach (var endpoint in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                if (endpoint.Port == port && (endpoint.Address.Equals(IPAddress.Loopback) ||
                    endpoint.Address.Equals(IPAddress.Any) || endpoint.Address.Equals(IPAddress.IPv6Any)))
                    return true;
            return false;
        }
        catch (NetworkInformationException) { return true; }
    }

    static bool Ready(string url, int port)
    {
        if (!MayBeListening(port)) return false;
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Proxy = null;
        request.AllowAutoRedirect = false;
        request.Timeout = 5000;
        request.ReadWriteTimeout = 5000;
        try
        {
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var head = new char[4096];
                var html = new string(head, 0, reader.ReadBlock(head, 0, head.Length));
                if (response.StatusCode == HttpStatusCode.OK && html.Contains("<title>NCAGT")) return true;
            }
        }
        catch (WebException ex)
        {
            if (ex.Status == WebExceptionStatus.ConnectFailure) return false;
            if (ex.Response != null) ex.Response.Dispose();
            if (ex.Status == WebExceptionStatus.Timeout)
                throw new InvalidOperationException(url + " 响应超时。请稍后重试，或查看已有服务的启动窗口。");
            if (ex.Status != WebExceptionStatus.ProtocolError)
                throw new InvalidOperationException("无法访问 " + url + "。原因为 " + ex.Message);
        }
        throw new InvalidOperationException("无法确认 " + url + " 的服务是 NCAGT。请检查端口是否被占用。");
    }

    [STAThread]
    static int Main(string[] args)
    {
        bool check = Array.IndexOf(args, "--check") >= 0;
        try
        {
            int port = Port();
            string url = "http://127.0.0.1:" + port + "/";
            using (var gate = new Mutex(false, @"Local\NCAGT_Start_" + port))
            {
                try { if (!gate.WaitOne(0)) return 0; } catch (AbandonedMutexException) {}
                try
                {
                    if (!Ready(url, port))
                    {
                        if (check) return 2;
                        string script = Path.Combine(Root, "启动 NCAGT.cmd");
                        if (!File.Exists(script)) throw new FileNotFoundException("启动脚本缺失。请将 NCAGT.exe 保留在项目目录中。");
                        var options = new ProcessStartInfo(script) { WorkingDirectory = Root, UseShellExecute = true };
                        using (var server = Process.Start(options))
                        {
                            var watch = Stopwatch.StartNew();
                            while (!Ready(url, port))
                            {
                                if (watch.Elapsed.TotalSeconds > 120 || (server != null && server.HasExited))
                                    throw new InvalidOperationException("NCAGT 尚未就绪，请查看启动窗口中的提示。");
                                Thread.Sleep(400);
                            }
                        }
                    }
                    if (!check) Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                }
                finally { gate.ReleaseMutex(); }
            }
            return 0;
        }
        catch (Exception ex)
        {
            if (!check) MessageBox.Show(ex.Message, "NCAGT", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
