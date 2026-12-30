using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// LingoPulse Portable Native Messaging Launcher & stdio <-> loopback TCP bridge.
// Security invariants:
// 1. Dynamically loads exact Chrome extension origins from sibling host.lab.json
//    (or env LINGOPULSE_ALLOWED_ORIGIN); never allows wildcards or malformed IDs.
// 2. Connects ALL Native Messaging ports (voice/liveModel/readImage/offline) to
//    ONE shared host/lab_daemon.py --serve process so GPU models load EXACTLY ONCE.
// 3. Strictly validates 4-byte little-endian frame lengths (rejects 0, 1, overflow, >maxFrame).
// 4. Cleanly notifies daemon on EOF/disconnect without killing other active connections.
class DragonLabHost {
    const int MaxFrameBytes = 10 * 1024 * 1024;

    static readonly string HostDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    static readonly string AppRoot = ResolveAppRoot();
    static readonly string MutexName = ComputeMutexName(AppRoot);
    static readonly string EndpointFile = Path.Combine(AppRoot, "tmp", "lab-daemon-endpoint.json");
    static readonly string DaemonScript = Path.Combine(HostDir, "lab_daemon.py");
    static readonly string HostJsonFile = Path.Combine(HostDir, "host.lab.json");
    static readonly string ConfigJsonFile = Path.Combine(HostDir, "config.defaults.json");
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxFrameBytes };

    static string ResolveAppRoot() {
        string envHome = Environment.GetEnvironmentVariable("LINGOPULSE_HOME");
        if (!String.IsNullOrWhiteSpace(envHome)) {
            return Path.GetFullPath(envHome.Trim());
        }
        return Path.GetFullPath(Path.Combine(HostDir, ".."));
    }

    static string ComputeMutexName(string appRoot) {
        using (var sha = SHA256.Create()) {
            byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(appRoot.ToLowerInvariant()));
            return @"Local\LingoPulseDaemonStart_" + BitConverter.ToString(hash, 0, 8).Replace("-", "");
        }
    }

    static bool IsValidExtensionOrigin(string origin) {
        if (String.IsNullOrEmpty(origin)) return false;
        const string prefix = "chrome-extension://";
        if (!origin.StartsWith(prefix, StringComparison.Ordinal) || !origin.EndsWith("/", StringComparison.Ordinal) || origin.Contains("*")) {
            return false;
        }
        string id = origin.Substring(prefix.Length, origin.Length - prefix.Length - 1);
        if (id.Length != 32) return false;
        foreach (char c in id) {
            if (c < 'a' || c > 'p') return false;
        }
        return true;
    }

    static HashSet<string> LoadAllowedOrigins() {
        var allowed = new HashSet<string>(StringComparer.Ordinal);
        if (File.Exists(HostJsonFile)) {
            try {
                string txt = File.ReadAllText(HostJsonFile, Encoding.UTF8);
                var d = Json.Deserialize<Dictionary<string, object>>(txt);
                if (d != null && d.ContainsKey("allowed_origins")) {
                    var list = d["allowed_origins"] as System.Collections.ArrayList;
                    if (list != null) {
                        foreach (object item in list) {
                            string s = (Convert.ToString(item) ?? "").Trim();
                            if (IsValidExtensionOrigin(s)) allowed.Add(s);
                        }
                    }
                }
            } catch { }
        }
        string envOrig = Environment.GetEnvironmentVariable("LINGOPULSE_ALLOWED_ORIGIN");
        if (!String.IsNullOrWhiteSpace(envOrig)) {
            foreach (string raw in envOrig.Split(',')) {
                string s = raw.Trim();
                if (IsValidExtensionOrigin(s)) allowed.Add(s);
            }
        }
        return allowed;
    }

    static string ResolveVenvPython() {
        if (File.Exists(ConfigJsonFile)) {
            try {
                string txt = File.ReadAllText(ConfigJsonFile, Encoding.UTF8);
                var d = Json.Deserialize<Dictionary<string, object>>(txt);
                if (d != null && d.ContainsKey("paths")) {
                    var paths = d["paths"] as Dictionary<string, object>;
                    if (paths != null && paths.ContainsKey("venvPython")) {
                        string raw = (Convert.ToString(paths["venvPython"]) ?? "").Trim();
                        if (!String.IsNullOrEmpty(raw)) {
                            string cand = Path.IsPathRooted(raw) ? raw : Path.GetFullPath(Path.Combine(AppRoot, raw));
                            if (File.Exists(cand)) return cand;
                        }
                    }
                }
            } catch { }
        }
        string defaultVenv = Path.Combine(AppRoot, ".venv", "Scripts", "python.exe");
        if (File.Exists(defaultVenv)) return defaultVenv;
        return "python";
    }

    static void WriteFrame(Stream s, byte[] payload) {
        byte[] len = BitConverter.GetBytes(payload.Length);
        s.Write(len, 0, 4);
        s.Write(payload, 0, payload.Length);
        s.Flush();
    }

    static byte[] ReadExact(Stream s, int count) {
        byte[] buf = new byte[count];
        int off = 0;
        while (off < count) {
            int n = s.Read(buf, off, count - off);
            if (n <= 0) return null;
            off += n;
        }
        return buf;
    }

    static void WriteJsonStdout(object obj) {
        byte[] b = Encoding.UTF8.GetBytes(Json.Serialize(obj));
        Stream stdout = Console.OpenStandardOutput();
        lock (stdout) {
            WriteFrame(stdout, b);
        }
    }

    static Dictionary<string, object> TryReadEndpoint() {
        if (!File.Exists(EndpointFile)) return null;
        try {
            string txt = File.ReadAllText(EndpointFile, Encoding.UTF8);
            var d = Json.Deserialize<Dictionary<string, object>>(txt);
            if (d == null || !d.ContainsKey("port") || !d.ContainsKey("token")) return null;
            return d;
        } catch {
            return null;
        }
    }

    static TcpClient TryConnect(Dictionary<string, object> ep) {
        if (ep == null) return null;
        int port = Convert.ToInt32(ep["port"]);
        if (port <= 0 || port > 65535) return null;
        var cli = new TcpClient();
        try {
            var ar = cli.BeginConnect("127.0.0.1", port, null, null);
            if (!ar.AsyncWaitHandle.WaitOne(TimeSpan.FromMilliseconds(500))) {
                cli.Close();
                return null;
            }
            cli.EndConnect(ar);
            cli.NoDelay = true;
            return cli;
        } catch {
            cli.Close();
            return null;
        }
    }

    static void StartSharedDaemon() {
        bool mockMode = Environment.GetEnvironmentVariable("DRAGON_LAB_MOCK_MODELS") == "1";
        string pythonExe = ResolveVenvPython();
        string args = "-u \"" + DaemonScript + "\" --serve" + (mockMode ? " --mock-models" : "");
        string tempDir = Path.Combine(AppRoot, "tmp");
        Directory.CreateDirectory(tempDir);

        var psi = new ProcessStartInfo(pythonExe, args) {
            WorkingDirectory = AppRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = false,
            RedirectStandardOutput = false,
            RedirectStandardError = false
        };
        psi.EnvironmentVariables["LINGOPULSE_HOME"] = AppRoot;
        psi.EnvironmentVariables["TEMP"] = tempDir;
        psi.EnvironmentVariables["TMP"] = tempDir;
        psi.EnvironmentVariables["PYTHONUTF8"] = "1";
        Process.Start(psi);
    }

    static TcpClient EnsureDaemonConnected(out string token) {
        token = null;
        var ep = TryReadEndpoint();
        var cli = TryConnect(ep);
        if (cli != null) {
            token = Convert.ToString(ep["token"]);
            return cli;
        }

        using (var mtx = new Mutex(false, MutexName)) {
            bool acquired = false;
            try {
                acquired = mtx.WaitOne(TimeSpan.FromSeconds(15));
            } catch (AbandonedMutexException) {
                acquired = true;
            }
            if (!acquired) throw new Exception("daemon_start_mutex_timeout");
            try {
                ep = TryReadEndpoint();
                cli = TryConnect(ep);
                if (cli != null) {
                    token = Convert.ToString(ep["token"]);
                    return cli;
                }
                StartSharedDaemon();
                DateTime deadline = DateTime.UtcNow.AddSeconds(20);
                while (DateTime.UtcNow < deadline) {
                    Thread.Sleep(100);
                    ep = TryReadEndpoint();
                    cli = TryConnect(ep);
                    if (cli != null) {
                        token = Convert.ToString(ep["token"]);
                        return cli;
                    }
                }
                throw new Exception("daemon_connect_timeout");
            } finally {
                mtx.ReleaseMutex();
            }
        }
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length >= 1 && String.Equals(args[0], "--self-test", StringComparison.Ordinal)) {
            var origins = LoadAllowedOrigins();
            Console.WriteLine(Json.Serialize(new {
                ok = true,
                host = "DragonLabHost",
                appRoot = AppRoot,
                python = ResolveVenvPython(),
                allowedOriginsCount = origins.Count
            }));
            return 0;
        }

        var allowlist = LoadAllowedOrigins();
        if (args.Length < 1 || !IsValidExtensionOrigin(args[0]) || !allowlist.Contains(args[0])) {
            Console.Error.WriteLine("REJECTED_ORIGIN");
            return 2;
        }

        string token = null;
        TcpClient client = null;
        try {
            client = EnsureDaemonConnected(out token);
            NetworkStream net = client.GetStream();
            Stream stdin = Console.OpenStandardInput();
            Stream stdout = Console.OpenStandardOutput();

            byte[] auth = Encoding.UTF8.GetBytes(Json.Serialize(new {
                op = "auth",
                token = token,
                origin = args[0],
                clientType = "browser",
                protocolVersion = 3,
                bridgePid = Process.GetCurrentProcess().Id
            }));
            WriteFrame(net, auth);

            byte[] ackLenBuf = ReadExact(net, 4);
            if (ackLenBuf == null) return 3;
            int ackLen = BitConverter.ToInt32(ackLenBuf, 0);
            if (ackLen < 2 || ackLen > 65536) return 3;
            byte[] ackBody = ReadExact(net, ackLen);
            if (ackBody == null) return 3;

            var ackObj = Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(ackBody));
            if (ackObj == null || !ackObj.ContainsKey("authOk") || !Convert.ToBoolean(ackObj["authOk"])) {
                WriteJsonStdout(new { error = "daemon_auth_failed" });
                return 4;
            }

            var cts = new CancellationTokenSource();

            var up = Task.Run(() => {
                try {
                    while (!cts.IsCancellationRequested) {
                        byte[] head = ReadExact(stdin, 4);
                        if (head == null) break;
                        uint ulen = BitConverter.ToUInt32(head, 0);
                        if (ulen < 2 || ulen > MaxFrameBytes) {
                            WriteJsonStdout(new { error = "invalid_frame_length", length = ulen });
                            break;
                        }
                        byte[] body = ReadExact(stdin, (int)ulen);
                        if (body == null) {
                            WriteJsonStdout(new { error = "truncated_frame", expected = ulen });
                            break;
                        }
                        lock (net) {
                            WriteFrame(net, body);
                        }
                    }
                } catch {
                } finally {
                    cts.Cancel();
                    try { client.Close(); } catch { }
                }
            });

            var down = Task.Run(() => {
                try {
                    while (!cts.IsCancellationRequested) {
                        byte[] head = ReadExact(net, 4);
                        if (head == null) break;
                        uint ulen = BitConverter.ToUInt32(head, 0);
                        if (ulen < 2 || ulen > MaxFrameBytes) break;
                        byte[] body = ReadExact(net, (int)ulen);
                        if (body == null) break;
                        lock (stdout) {
                            WriteFrame(stdout, body);
                        }
                    }
                } catch {
                } finally {
                    cts.Cancel();
                }
            });

            Task.WaitAny(up, down);
            cts.Cancel();
            try { client.Close(); } catch { }
            Task.WaitAll(new[] { up, down }, 1000);
            return 0;
        } catch (Exception ex) {
            try { WriteJsonStdout(new { error = "lab_host_error", detail = ex.Message }); } catch { }
            return 1;
        } finally {
            try { if (client != null) client.Close(); } catch { }
        }
    }
}
