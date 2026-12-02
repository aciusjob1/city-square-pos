using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Drawing;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

// City Square POS launcher.
//
// Usage:
//   CitySquarePOS.exe staff            start services, open the staff login
//   CitySquarePOS.exe waiter           start services, open the waiter PIN login
//   CitySquarePOS.exe staff --no-browser
//   CitySquarePOS.exe stop             stop the app server and database
//   CitySquarePOS.exe uninstall        remove shortcuts, registry entry and files
//
// The two apps installed on the desktop are shortcuts to this same launcher
// with the "staff" and "waiter" arguments.
static class Program
{
    private static readonly string Root =
        AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);

    private static string appPort = "3000";
    private static string dbPort = "55432";
    private static string dbUser = "citysquare";
    private static string dbPassword = "citysquare";
    private static string dbName = "citysquare";
    private static string jwtSecret = "";
    private static bool quiet = false;
    // Empty when this PC is the main server. Set on terminal installs; the
    // launcher then uses the server over LAN/Wi-Fi instead of starting a
    // local database and backend.
    private static string serverUrl = "";
    // The main server serves HTTPS with a self-signed certificate stored in
    // data\tls. Terminals keep the server's public certificate next to it.
    private static bool tlsEnabled = false;
    private static string tlsPfxPath = "";
    private static string tlsPfxPassword = "";
    private static string tlsCertPublic = "";
    private static string redirectPort = "";
    private static string trustedThumbprint = "";
    // Terminals find the server by UDP broadcast when its address changes.
    private static int DiscoveryPort = 3099;
    private static readonly string DiscoveryRequest = "CITYSQUARE_POS_DISCOVER_V1";
    private static volatile bool acceptAnyCertificate = false;
    // A first cold start can take minutes: Windows Defender scans the bundled
    // runtime before node.exe runs, and the backend stays silent until its last
    // module is loaded. The launcher used to give up after 45 s and report a
    // failure on a server that was still coming up.
    private static readonly int ServerStartupWaitMs = 180000;
    private static readonly Regex AnsiPattern =
        new Regex("\u001b\\[[0-9;]*m", RegexOptions.Compiled);

    private static string DataDir { get { return Path.Combine(Root, "data", "pgdata"); } }
    private static string LogsDir { get { return Path.Combine(Root, "logs"); } }
    private static string BackendDir { get { return Path.Combine(Root, "app", "backend"); } }
    private static string FrontendDir { get { return Path.Combine(Root, "app", "frontend", "dist"); } }
    private static string NodeExe { get { return Path.Combine(Root, "runtime", "node", "node.exe"); } }
    private static string PgCtl { get { return Path.Combine(Root, "runtime", "pgsql", "bin", "pg_ctl.exe"); } }

    private static string DbUrl
    {
        get
        {
            return "postgresql://" + dbUser + ":" + dbPassword + "@127.0.0.1:" + dbPort + "/" + dbName;
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        LoadConfig();
        InstallCertificatePolicy();
        string mode = args.Length > 0 ? args[0].ToLowerInvariant() : "staff";

        try
        {
            if (mode == "supervise")
            {
                // Started by the boot task. Keeps the database and backend
                // alive; never opens a browser.
                quiet = true;
                Supervise();
                return 0;
            }
            if (mode == "uninstall")
            {
                if (!IsElevated())
                {
                    RelaunchElevated("uninstall");
                    return 0;
                }
                ForgetCertificate();
                Uninstall();
                return 0;
            }
            if (mode == "stop")
            {
                StopSupervisor();
                if (serverUrl.Length == 0)
                {
                    StopBackend();
                    StopPostgres();
                }
                return 0;
            }

            foreach (string arg in args)
            {
                if (arg.StartsWith("--server=", StringComparison.OrdinalIgnoreCase))
                {
                    serverUrl = arg.Substring("--server=".Length).Trim().TrimEnd('/');
                }
            }

            UpgradeLegacyServerUrl();

            bool openBrowser = Array.IndexOf(args, "--no-browser") < 0;
            quiet = !openBrowser;
            string path = mode == "waiter" ? "/w/login" : "/login";
            bool secure = tlsEnabled ||
                serverUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase);
            string scheme = secure ? "https" : "http";
            string baseUrl = serverUrl.Length > 0
                ? serverUrl
                : scheme + "://127.0.0.1:" + appPort;

            if (serverUrl.Length == 0)
            {
                EnsureServerCertificate();
                // Re-trust on every launch: a renewal done by the boot-time
                // supervisor happened in another account's store.
                if (tlsEnabled && tlsCertPublic.Length > 0 && File.Exists(tlsCertPublic))
                {
                    TrustCertificate(tlsCertPublic);
                }
                if (!PortOpen(ParseInt(dbPort, 55432)))
                {
                    StartPostgres();
                }
                if (!HttpOk(baseUrl + "/api/health", 1500))
                {
                    StartBackend();
                }
            }
            else
            {
                // A terminal is started at sign-in, possibly before the server
                // PC, the switch or the Wi-Fi has finished powering up. Keep
                // looking for the server instead of failing, and rediscover a
                // changed DHCP address on every round.
                if (!HttpOk(baseUrl + "/api/health", 1500))
                {
                    RecoverTerminalConnection();
                    baseUrl = serverUrl;
                }
                if (!HttpOk(baseUrl + "/api/health", 2000))
                {
                    string connected = WaitForTerminalServer(quiet);
                    if (connected == null)
                    {
                        LogLaunch("gave up waiting for the main server at " + serverUrl);
                        return 1;
                    }
                    baseUrl = connected;
                }
                RefreshServerCertificate();
            }
            bool healthy = HttpOk(baseUrl + "/api/health", 1500);
            if (!healthy)
            {
                healthy = serverUrl.Length > 0
                    ? WaitHttp(baseUrl + "/api/health", 20000)
                    : WaitServerStartup(baseUrl);
            }
            if (!healthy)
            {
                if (serverUrl.Length > 0)
                {
                    Fail("Cannot reach the main server at " + serverUrl + ".\n\n" +
                        "Check that the main PC is switched on and on the same network, " +
                        "that the app is allowed through Windows Firewall on the main PC, " +
                        "and that the address is correct.\n\n" +
                        "If the browser reaches the server but this app does not, run " +
                        "Setup again on this PC so the server's HTTPS certificate is " +
                        "trusted.\n\n" +
                        "The address is stored in config.ini (server_url).");
                }
                else
                {
                    FailServerStartup();
                }
                return 1;
            }
            if (openBrowser)
            {
                LogLaunch("open " + baseUrl + path);
                OpenAppWindow(baseUrl + path);
            }
            else
            {
                LogLaunch("ready " + baseUrl + path + " (browser not opened)");
            }
            return 0;
        }
        catch (Exception ex)
        {
            Fail(ex.Message);
            return 1;
        }
    }

    private static void LoadConfig()
    {
        string file = Path.Combine(Root, "config.ini");
        if (File.Exists(file))
        {
            foreach (string raw in File.ReadAllLines(file))
            {
                string line = raw.Trim();
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string key = line.Substring(0, eq).Trim().ToLowerInvariant();
                string value = line.Substring(eq + 1).Trim();
                switch (key)
                {
                    case "app_port": appPort = value; break;
                    case "db_port": dbPort = value; break;
                    case "db_user": dbUser = value; break;
                    case "db_password": dbPassword = value; break;
                    case "db_name": dbName = value; break;
                    case "jwt_secret": jwtSecret = value; break;
                    case "server_url": serverUrl = value.TrimEnd('/'); break;
                    case "tls_enabled": tlsEnabled = value == "1" ||
                        value.Equals("true", StringComparison.OrdinalIgnoreCase); break;
                    case "tls_pfx": tlsPfxPath = value; break;
                    case "tls_pfx_password": tlsPfxPassword = value; break;
                    case "tls_cert_public": tlsCertPublic = value; break;
                    case "redirect_port": redirectPort = value; break;
                }
            }
        }

        if (tlsCertPublic.Length == 0)
        {
            string fallback = Path.Combine(Root, "data", "tls", "server.cer");
            if (File.Exists(fallback)) tlsCertPublic = fallback;
        }
        if (tlsCertPublic.Length > 0 && File.Exists(tlsCertPublic))
        {
            try
            {
                using (X509Certificate2 certificate = new X509Certificate2(tlsCertPublic))
                {
                    trustedThumbprint = certificate.Thumbprint;
                }
            }
            catch
            {
                trustedThumbprint = "";
            }
        }
    }

    private static void InstallCertificatePolicy()
    {
        ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
        ServicePointManager.ServerCertificateValidationCallback = ValidateServerCertificate;
    }

    private static bool ValidateServerCertificate(object sender, X509Certificate certificate,
        X509Chain chain, SslPolicyErrors errors)
    {
        if (errors == SslPolicyErrors.None) return true;
        if (certificate == null) return false;
        if (acceptAnyCertificate) return true;
        if (trustedThumbprint.Length > 0)
        {
            return string.Equals(certificate.GetCertHashString(),
                trustedThumbprint, StringComparison.OrdinalIgnoreCase);
        }
        // No stored certificate yet (a terminal installed while the server
        // was unreachable). Accept the self-signed certificate for this
        // health probe on a local address; the browser still enforces trust
        // when it opens the app.
        try
        {
            Uri uri = new Uri(serverUrl.Length > 0
                ? serverUrl
                : "http://127.0.0.1:" + appPort);
            IPAddress address;
            if (IPAddress.TryParse(uri.Host, out address))
            {
                return IPAddress.IsLoopback(address) || IsPrivate(address);
            }
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static bool IsPrivate(IPAddress address)
    {
        byte[] bytes = address.GetAddressBytes();
        if (bytes.Length != 4) return address.IsIPv6LinkLocal;
        return bytes[0] == 10 ||
            (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
            (bytes[0] == 192 && bytes[1] == 168);
    }

    /** Terminals installed before HTTPS keep http:// in config.ini. */
    private static void UpgradeLegacyServerUrl()
    {
        if (serverUrl.Length == 0) return;
        if (!serverUrl.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) return;
        string candidate = "https://" + serverUrl.Substring("http://".Length);
        if (WaitHttp(candidate + "/api/health", 8000))
        {
            LogLaunch("server upgraded to HTTPS: " + candidate);
            serverUrl = candidate;
            return;
        }
        LogLaunch("server did not answer over HTTPS; keeping " + serverUrl);
    }

    /**
     * A terminal's saved address goes stale when the server PC gets a new
     * DHCP lease after a power cut. Broadcast on the LAN and save the reply.
     */
    private static void RecoverTerminalConnection()
    {
        LogLaunch("server unreachable at " + serverUrl + "; searching the local network");
        string discovered = DiscoverServer();
        if (discovered == null)
        {
            LogLaunch("discovery found no server");
            return;
        }
        if (discovered == serverUrl) return;
        serverUrl = discovered;
        SaveServerUrl();
        LogLaunch("server rediscovered at " + serverUrl);
        RefreshServerCertificate();
    }

    private static string DiscoverServer()
    {
        try
        {
            byte[] request = Encoding.ASCII.GetBytes(DiscoveryRequest);
            using (UdpClient client = new UdpClient())
            {
                client.EnableBroadcast = true;
                foreach (IPAddress target in BroadcastAddresses())
                {
                    try
                    {
                        client.Send(request, request.Length, new IPEndPoint(target, DiscoveryPort));
                    }
                    catch
                    {
                        // Some adapters refuse broadcasts; try the next one.
                    }
                }

                DateTime deadline = DateTime.UtcNow.AddMilliseconds(2500);
                while (DateTime.UtcNow < deadline)
                {
                    if (client.Available > 0)
                    {
                        IPEndPoint remote = new IPEndPoint(IPAddress.Any, 0);
                        byte[] reply = client.Receive(ref remote);
                        string text = Encoding.UTF8.GetString(reply);
                        string[] parts = text.Split('|');
                        // CITYSQUARE_POS_V1|hostname|port|tls|hostname
                        if (parts.Length >= 3)
                        {
                            int port = ParseInt(parts[2].Trim(), 3000);
                            bool tls = parts.Length > 3 && parts[3].Trim() == "1";
                            string scheme = tls ? "https" : "http";
                            return scheme + "://" + remote.Address + ":" + port;
                        }
                    }
                    Thread.Sleep(100);
                }
            }
        }
        catch (Exception ex)
        {
            LogLaunch("discovery failed: " + ex.Message);
        }
        return null;
    }

    private static List<IPAddress> BroadcastAddresses()
    {
        List<IPAddress> result = new List<IPAddress>();
        try
        {
            foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                foreach (UnicastIPAddressInformation info in nic.GetIPProperties().UnicastAddresses)
                {
                    if (info.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                    IPAddress mask = info.IPv4Mask;
                    if (mask == null) continue;
                    byte[] ip = info.Address.GetAddressBytes();
                    byte[] bytes = mask.GetAddressBytes();
                    if (ip.Length != 4 || bytes.Length != 4) continue;
                    byte[] broadcast = new byte[4];
                    for (int i = 0; i < 4; i++)
                    {
                        broadcast[i] = (byte)(ip[i] | (bytes[i] ^ 255));
                    }
                    IPAddress address = new IPAddress(broadcast);
                    if (!result.Contains(address)) result.Add(address);
                }
            }
        }
        catch
        {
            // Fall back to the global broadcast address below.
        }
        if (result.Count == 0) result.Add(IPAddress.Broadcast);
        return result;
    }

    private static void SaveServerUrl()
    {
        try
        {
            string file = Path.Combine(Root, "config.ini");
            List<string> lines = new List<string>();
            bool replaced = false;
            if (File.Exists(file))
            {
                foreach (string raw in File.ReadAllLines(file))
                {
                    if (raw.TrimStart().StartsWith("server_url=",
                        StringComparison.OrdinalIgnoreCase))
                    {
                        lines.Add("server_url=" + serverUrl);
                        replaced = true;
                    }
                    else
                    {
                        lines.Add(raw);
                    }
                }
            }
            if (!replaced) lines.Add("server_url=" + serverUrl);
            File.WriteAllLines(file, lines.ToArray());
        }
        catch (Exception ex)
        {
            LogLaunch("could not save server_url: " + ex.Message);
        }
    }

    /**
     * Terminals retry until the server answers — after a power cut the PCs and
     * the network come back in any order. Interactive launches show a small
     * status window that opens the app by itself; quiet launches retry in the
     * background for ten minutes and then give up.
     */
    private static string WaitForTerminalServer(bool silent)
    {
        LogLaunch("waiting for the main server at " + serverUrl);
        if (!silent)
        {
            using (TerminalWaitForm form = new TerminalWaitForm())
            {
                Application.Run(form);
                return form.ConnectedUrl;
            }
        }

        DateTime deadline = DateTime.UtcNow.AddMinutes(10);
        int attempt = 0;
        while (DateTime.UtcNow < deadline)
        {
            string found = RetryServerOnce(++attempt, true);
            if (found != null) return found;
            Thread.Sleep(2000);
        }
        return null;
    }

    /**
     * Server PC: wait for the local backend after StartBackend(). The first
     * start can take minutes while Windows scans the bundled runtime, so show
     * what is happening instead of failing after a short quiet wait. Quiet
     * launches (supervise) wait the same time without a window.
     */
    private static bool WaitServerStartup(string baseUrl)
    {
        LogLaunch("waiting for the backend to answer at " + baseUrl);
        bool ok = false;
        if (quiet)
        {
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(ServerStartupWaitMs);
            while (DateTime.UtcNow < deadline)
            {
                if (HttpOk(baseUrl + "/api/health", 1500))
                {
                    ok = true;
                    break;
                }
                Thread.Sleep(600);
            }
        }
        else
        {
            using (ServerStartupForm form = new ServerStartupForm(baseUrl))
            {
                Application.Run(form);
                ok = form.Ready;
            }
        }
        LogLaunch(ok
            ? "backend answered at " + baseUrl
            : "backend did not answer at " + baseUrl + " within "
                + (ServerStartupWaitMs / 1000) + " s");
        return ok;
    }

    /** Backend failed to come up: report it with the tail of backend.log. */
    private static void FailServerStartup()
    {
        string logPath = Path.Combine(LogsDir, "backend.log");
        string tail = TailBackendLog(12);
        string message = "The server did not start within "
            + (ServerStartupWaitMs / 1000) + " seconds.\n\nLog: " + logPath;
        if (tail.Length > 0) message += "\n\n" + tail;
        LogLaunch("backend start failed" + (tail.Length > 0
            ? "; log tail: " + tail.Replace("\r\n", " | ").Replace("\n", " | ")
            : ""));
        if (quiet) return;
        DialogResult answer = MessageBox.Show(message + "\n\nOpen the log folder?",
            "City Square POS", MessageBoxButtons.YesNo, MessageBoxIcon.Error);
        if (answer == DialogResult.Yes)
        {
            try { Process.Start("explorer.exe", "\"" + LogsDir + "\""); } catch { }
        }
    }

    /** Last lines of backend.log with ANSI colour codes stripped. */
    private static string TailBackendLog(int maxLines)
    {
        try
        {
            string path = Path.Combine(LogsDir, "backend.log");
            if (!File.Exists(path)) return "";
            string text;
            using (FileStream stream = new FileStream(path, FileMode.Open,
                FileAccess.Read, FileShare.ReadWrite))
            {
                int take = (int)Math.Min(stream.Length, 16384);
                stream.Seek(-take, SeekOrigin.End);
                byte[] buffer = new byte[take];
                int read = stream.Read(buffer, 0, take);
                text = Encoding.UTF8.GetString(buffer, 0, read);
            }
            string[] lines = text.Replace("\r", "").Split('\n');
            StringBuilder tail = new StringBuilder();
            for (int i = Math.Max(0, lines.Length - maxLines); i < lines.Length; i++)
            {
                string line = AnsiPattern.Replace(lines[i], "").TrimEnd();
                if (line.Length > 0) tail.AppendLine(line);
            }
            return tail.ToString().Trim();
        }
        catch
        {
            return "";
        }
    }

    /**
     * One retry round: health check, then UDP discovery and certificate
     * refresh when the saved address stopped answering. Returns the reachable
     * URL, or null.
     */
    private static string RetryServerOnce(int attempt, bool log)
    {
        if (HttpOk(serverUrl + "/api/health", 2000)) return serverUrl;

        string found = DiscoverServer();
        if (found != null)
        {
            if (!string.Equals(found, serverUrl, StringComparison.OrdinalIgnoreCase))
            {
                serverUrl = found;
                SaveServerUrl();
                if (log) LogLaunch("attempt " + attempt + ": server rediscovered at " + found);
            }
            // A renewed certificate (new DHCP address) makes health checks
            // fail until this copies and trusts the new one.
            RefreshServerCertificate();
            if (HttpOk(serverUrl + "/api/health", 2000)) return serverUrl;
        }
        if (log && (attempt <= 3 || attempt % 30 == 0))
        {
            LogLaunch("attempt " + attempt + ": server still unreachable at " + serverUrl);
        }
        return null;
    }

    /** "Looking for the main server" window shown while a terminal waits. */
    private sealed class TerminalWaitForm : Form
    {
        private readonly Label detailLabel;
        private readonly Button retryButton;
        private readonly System.Windows.Forms.Timer timer;
        private readonly DateTime startedAt = DateTime.UtcNow;
        private readonly object attemptLock = new object();
        private bool attemptRunning;
        private bool closed;
        private int attempts;
        private DateTime lastCheck = DateTime.MinValue;
        public string ConnectedUrl { get; private set; }

        public TerminalWaitForm()
        {
            Text = "City Square POS";
            ClientSize = new Size(520, 250);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9.5F);

            Label title = new Label();
            title.Text = "Looking for the main server…";
            title.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            title.AutoSize = false;
            title.Location = new Point(22, 18);
            title.Size = new Size(476, 30);
            Controls.Add(title);

            detailLabel = new Label();
            detailLabel.AutoSize = false;
            detailLabel.Location = new Point(24, 56);
            detailLabel.Size = new Size(472, 46);
            detailLabel.ForeColor = Color.FromArgb(31, 41, 55);
            Controls.Add(detailLabel);

            Label hint = new Label();
            hint.Text = "Power the main PC on and keep this PC on the same Wi-Fi or " +
                "network. This window opens the app automatically as soon as the " +
                "server answers — no need to click anything.";
            hint.AutoSize = false;
            hint.Location = new Point(24, 108);
            hint.Size = new Size(472, 58);
            hint.ForeColor = Color.FromArgb(107, 114, 128);
            Controls.Add(hint);

            retryButton = new Button();
            retryButton.Text = "Try again now";
            retryButton.Size = new Size(140, 34);
            retryButton.Location = new Point(356, 196);
            retryButton.Click += delegate { CheckNow(); };
            Controls.Add(retryButton);

            Button close = new Button();
            close.Text = "Close";
            close.Size = new Size(100, 34);
            close.Location = new Point(244, 196);
            close.Click += delegate { Close(); };
            Controls.Add(close);

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 1000;
            timer.Tick += delegate { OnTick(); };
            Shown += delegate
            {
                timer.Start();
                CheckNow();
            };
            FormClosed += delegate
            {
                closed = true;
                timer.Stop();
            };
        }

        private void OnTick()
        {
            int seconds = (int)(DateTime.UtcNow - startedAt).TotalSeconds;
            detailLabel.Text = "Connecting to " + serverUrl + "\r\n" +
                "Attempt " + attempts + " · last check " + LastCheckText() +
                " · waiting " + (seconds / 60) + ":" + (seconds % 60).ToString("00");
            if (!attemptRunning) CheckNow();
        }

        private string LastCheckText()
        {
            return lastCheck == DateTime.MinValue
                ? "starting"
                : lastCheck.ToLocalTime().ToString("HH:mm:ss");
        }

        private void CheckNow()
        {
            if (closed) return;
            lock (attemptLock)
            {
                if (attemptRunning) return;
                attemptRunning = true;
            }
            attempts++;
            retryButton.Enabled = false;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string found = null;
                try
                {
                    found = RetryServerOnce(attempts, false);
                }
                catch
                {
                    // A network stack hiccup must not end the wait.
                }
                lock (attemptLock) attemptRunning = false;
                if (closed) return;
                try
                {
                    BeginInvoke(new Action(delegate
                    {
                        if (closed) return;
                        retryButton.Enabled = true;
                        lastCheck = DateTime.UtcNow;
                        if (found != null)
                        {
                            ConnectedUrl = found;
                            timer.Stop();
                            Close();
                        }
                        else
                        {
                            detailLabel.Text = "Connecting to " + serverUrl + "\r\n" +
                                "Attempt " + attempts + " — not found yet · last check " +
                                LastCheckText();
                        }
                    }));
                }
                catch
                {
                    // The window was closed while the check was running.
                }
            });
        }
    }

    /**
     * "Starting City Square POS" window shown on the server PC while the
     * backend boots. Closes by itself when /api/health answers.
     */
    private sealed class ServerStartupForm : Form
    {
        private readonly string url;
        private readonly Label statusLabel;
        private readonly System.Windows.Forms.Timer timer;
        private readonly DateTime startedAt = DateTime.UtcNow;
        private volatile bool done;
        private volatile bool ready;
        public bool Ready { get { return ready; } }

        public ServerStartupForm(string baseUrl)
        {
            url = baseUrl;
            Text = "City Square POS";
            ClientSize = new Size(520, 236);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ControlBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.White;
            Font = new Font("Segoe UI", 9.5F);

            Label title = new Label();
            title.Text = "Starting City Square POS…";
            title.Font = new Font("Segoe UI", 14F, FontStyle.Bold);
            title.AutoSize = false;
            title.Location = new Point(22, 18);
            title.Size = new Size(476, 30);
            Controls.Add(title);

            statusLabel = new Label();
            statusLabel.AutoSize = false;
            statusLabel.Location = new Point(24, 56);
            statusLabel.Size = new Size(472, 46);
            statusLabel.ForeColor = Color.FromArgb(31, 41, 55);
            Controls.Add(statusLabel);

            ProgressBar bar = new ProgressBar();
            bar.Style = ProgressBarStyle.Marquee;
            bar.MarqueeAnimationSpeed = 30;
            bar.Location = new Point(24, 104);
            bar.Size = new Size(472, 10);
            Controls.Add(bar);

            Label hint = new Label();
            hint.Text = "The first start after an installation or a Windows update " +
                "can take a couple of minutes while Windows scans the app. This " +
                "window opens the sign-in page by itself — no need to click anything.";
            hint.AutoSize = false;
            hint.Location = new Point(24, 126);
            hint.Size = new Size(472, 60);
            hint.ForeColor = Color.FromArgb(107, 114, 128);
            Controls.Add(hint);

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 1000;
            timer.Tick += delegate { OnTick(); };
            Shown += delegate
            {
                timer.Start();
                OnTick();
                ThreadPool.QueueUserWorkItem(delegate { Probe(); });
            };
            FormClosed += delegate
            {
                done = true;
                timer.Stop();
            };
        }

        private void Probe()
        {
            DateTime deadline = DateTime.UtcNow.AddMilliseconds(ServerStartupWaitMs);
            while (!done && DateTime.UtcNow < deadline)
            {
                if (HttpOk(url + "/api/health", 1500))
                {
                    ready = true;
                    break;
                }
                Thread.Sleep(600);
            }
            try
            {
                BeginInvoke(new Action(delegate
                {
                    done = true;
                    Close();
                }));
            }
            catch
            {
                // The window is already gone.
            }
        }

        private void OnTick()
        {
            int seconds = (int)(DateTime.UtcNow - startedAt).TotalSeconds;
            string phase = PortOpen(ParseInt(appPort, 3000))
                ? "port " + appPort + " is open, finishing startup"
                : "database is up, loading the app server";
            statusLabel.Text = "Waiting for the server to answer…\r\n"
                + phase + " · elapsed " + (seconds / 60) + ":"
                + (seconds % 60).ToString("00");
        }
    }

    /** Terminals: pull the server's certificate and trust it when it changed. */
    private static void RefreshServerCertificate()
    {
        if (!serverUrl.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return;
        string cer = tlsCertPublic.Length > 0
            ? tlsCertPublic
            : Path.Combine(Root, "data", "tls", "server.cer");
        string temp = cer + ".download";
        try
        {
            string directory = Path.GetDirectoryName(cer);
            if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);

            acceptAnyCertificate = true;
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(
                serverUrl + "/api/tls/certificate");
            request.Timeout = 8000;
            request.ReadWriteTimeout = 8000;
            request.Proxy = null;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            {
                using (Stream stream = response.GetResponseStream())
                {
                    using (FileStream file = new FileStream(temp, FileMode.Create,
                        FileAccess.Write))
                    {
                        stream.CopyTo(file);
                    }
                }
            }
            acceptAnyCertificate = false;

            string thumbprint;
            using (X509Certificate2 certificate = new X509Certificate2(temp))
            {
                thumbprint = certificate.Thumbprint;
            }
            if (string.Equals(thumbprint, trustedThumbprint,
                StringComparison.OrdinalIgnoreCase))
            {
                File.Delete(temp);
                return;
            }

            if (File.Exists(cer)) File.Delete(cer);
            File.Move(temp, cer);
            tlsCertPublic = cer;
            trustedThumbprint = thumbprint;
            TrustCertificate(cer);
            LogLaunch("server certificate refreshed (" + thumbprint + ")");
        }
        catch (Exception ex)
        {
            acceptAnyCertificate = false;
            try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            LogLaunch("certificate refresh failed: " + ex.Message);
        }
    }

    /**
     * The server's certificate lists the LAN addresses it had at install
     * time. After a DHCP change, terminals would get a hostname warning, so
     * the certificate is renewed with the current addresses.
     * Returns true when a new certificate was issued.
     */
    private static bool EnsureServerCertificate()
    {
        if (!tlsEnabled) return false;
        if (serverUrl.Length > 0) return false; // terminals never mint certificates

        List<string> addresses = LanAddresses();
        if (addresses.Count == 0)
        {
            // At boot the adapters may still be waiting for DHCP. The
            // supervisor retries every two minutes.
            LogLaunch("certificate check skipped: no LAN address yet");
            return false;
        }
        if (CertificateCovers(tlsCertPublic, addresses)) return false;

        LogLaunch("certificate does not cover " + string.Join(", ", addresses.ToArray()) +
            "; renewing");
        if (!RegenerateCertificate(tlsPfxPath, tlsPfxPassword, addresses)) return false;

        try
        {
            using (X509Certificate2 certificate = new X509Certificate2(tlsCertPublic))
            {
                trustedThumbprint = certificate.Thumbprint;
            }
        }
        catch
        {
            trustedThumbprint = "";
        }
        TrustCertificate(tlsCertPublic);
        return true;
    }

    private static bool CertificateCovers(string cerPath, List<string> addresses)
    {
        if (string.IsNullOrEmpty(cerPath) || !File.Exists(cerPath)) return false;
        try
        {
            using (X509Certificate2 certificate = new X509Certificate2(cerPath))
            {
                string text = "";
                foreach (X509Extension extension in certificate.Extensions)
                {
                    if (extension.Oid != null && extension.Oid.Value == "2.5.29.17")
                    {
                        text = new AsnEncodedData(extension.Oid, extension.RawData).Format(false);
                        break;
                    }
                }
                if (text.Length == 0) return false;
                foreach (string address in addresses)
                {
                    if (text.IndexOf("IP Address=" + address,
                        StringComparison.OrdinalIgnoreCase) < 0)
                    {
                        return false;
                    }
                }
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    private static bool RegenerateCertificate(string pfxPath, string password,
        List<string> addresses)
    {
        if (string.IsNullOrEmpty(pfxPath) || string.IsNullOrEmpty(password)) return false;
        try
        {
            string directory = Path.GetDirectoryName(pfxPath);
            if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
            string cerPath = Path.ChangeExtension(pfxPath, ".cer");

            List<string> names = new List<string>();
            names.Add("DNS=localhost");
            if (Environment.MachineName.Length > 0) names.Add("DNS=" + Environment.MachineName);
            names.Add("IPAddress=127.0.0.1");
            foreach (string address in addresses) names.Add("IPAddress=" + address);
            string san = string.Join("&", names.ToArray());

            StringBuilder script = new StringBuilder();
            script.AppendLine("$ErrorActionPreference = 'Stop'");
            script.AppendLine("$cert = New-SelfSignedCertificate -Type Custom -Subject " +
                PsQuote("CN=City Square POS") +
                " -CertStoreLocation 'Cert:\\CurrentUser\\My' -KeyAlgorithm RSA -KeyLength 2048" +
                " -HashAlgorithm SHA256 -KeyExportPolicy Exportable" +
                " -KeyUsage DigitalSignature,KeyEncipherment" +
                " -TextExtension @('2.5.29.17={text}" + san +
                "','2.5.29.37={text}1.3.6.1.5.5.7.3.1')" +
                " -NotAfter (Get-Date).AddYears(10)");
            script.AppendLine("$password = ConvertTo-SecureString -String " + PsQuote(password) +
                " -Force -AsPlainText");
            script.AppendLine("Export-PfxCertificate -Cert $cert -FilePath " + PsQuote(pfxPath) +
                " -Password $password | Out-Null");
            script.AppendLine("Export-Certificate -Cert $cert -FilePath " + PsQuote(cerPath) +
                " -Type CERT | Out-Null");
            script.AppendLine("Remove-Item -Path ('Cert:\\CurrentUser\\My\\' + $cert.Thumbprint)" +
                " -Force -ErrorAction SilentlyContinue");

            string scriptPath = Path.Combine(Path.GetTempPath(), "city-square-pos-renew-cert.ps1");
            File.WriteAllText(scriptPath, script.ToString(), new UTF8Encoding(false));
            string output;
            int code = Run(PowerShellPath(),
                "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + scriptPath + "\"",
                null, 120000, out output);
            try { File.Delete(scriptPath); } catch { }
            LogLaunch("certificate renewal exit=" + code + " " + output.Trim());
            if (code != 0 || !File.Exists(pfxPath) || !File.Exists(cerPath))
            {
                LogLaunch("certificate renewal failed: " + output.Trim());
                return false;
            }
            return true;
        }
        catch (Exception ex)
        {
            LogLaunch("certificate renewal failed: " + ex.Message);
            return false;
        }
    }

    private static string PsQuote(string value)
    {
        return "'" + value.Replace("'", "''") + "'";
    }

    private static string PowerShellPath()
    {
        string path = Path.Combine(Environment.SystemDirectory,
            "WindowsPowerShell", "v1.0", "powershell.exe");
        return File.Exists(path) ? path : "powershell.exe";
    }

    /** Browsers on this PC accept the certificate once it is in their root store. */
    private static void TrustCertificate(string cerPath)
    {
        try
        {
            string output;
            int code = Run(Path.Combine(Environment.SystemDirectory, "certutil.exe"),
                "-user -f -addstore Root \"" + cerPath + "\"", null, 60000, out output);
            LogLaunch("certificate trust exit=" + code + " " + output.Trim());
        }
        catch (Exception ex)
        {
            LogLaunch("certificate trust failed: " + ex.Message);
        }
    }

    private static List<string> LanAddresses()
    {
        List<string> result = new List<string>();
        try
        {
            foreach (NetworkInterface nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                foreach (UnicastIPAddressInformation info in nic.GetIPProperties().UnicastAddresses)
                {
                    if (info.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                    string text = info.Address.ToString();
                    if (text.StartsWith("169.254.")) continue;
                    if (!result.Contains(text)) result.Add(text);
                }
            }
        }
        catch
        {
            // Without an address the caller falls back to retrying later.
        }
        return result;
    }

    private static void ForgetCertificate()
    {
        string cer = tlsCertPublic.Length > 0
            ? tlsCertPublic
            : Path.Combine(Root, "data", "tls", "server.cer");
        if (!File.Exists(cer)) return;
        try
        {
            string thumbprint = trustedThumbprint;
            if (thumbprint.Length == 0)
            {
                using (X509Certificate2 certificate = new X509Certificate2(cer))
                {
                    thumbprint = certificate.Thumbprint;
                }
            }
            if (thumbprint.Length == 0) return;
            string output;
            Run(Path.Combine(Environment.SystemDirectory, "certutil.exe"),
                "-user -delstore Root " + thumbprint, null, 30000, out output);
            LogLaunch("certificate trust removed");
        }
        catch
        {
            // The certificate is public; leaving it behind is harmless.
        }
    }

    private static void StartPostgres()
    {
        if (!File.Exists(Path.Combine(DataDir, "PG_VERSION")))
        {
            throw new Exception("The database has not been initialised. Please run the installer again.");
        }
        Directory.CreateDirectory(LogsDir);
        string log = Path.Combine(LogsDir, "postgres.log");
        string args = "-D \"" + DataDir + "\" -l \"" + log + "\" -o \"-p " + dbPort + "\" -w start";
        string output;
        int code = Run(PgCtl, args, Root, 60000, out output);
        if (code != 0)
        {
            throw new Exception("Could not start the database.\n\n" + output);
        }
        WaitPort(ParseInt(dbPort, 55432), 15000);
    }

    private static void StopPostgres()
    {
        if (!File.Exists(Path.Combine(DataDir, "PG_VERSION"))) return;
        string output;
        Run(PgCtl, "-D \"" + DataDir + "\" -m fast -w stop", Root, 30000, out output);
    }

    private static void StartBackend()
    {
        if (!File.Exists(NodeExe))
        {
            throw new Exception("The bundled runtime is missing. Please run the installer again.");
        }
        if (!File.Exists(Path.Combine(BackendDir, "dist", "main.js")))
        {
            throw new Exception("The application files are missing. Please run the installer again.");
        }

        Directory.CreateDirectory(LogsDir);
        string logPath = Path.Combine(LogsDir, "backend.log");
        RotateLog(logPath);

        string mainJs = Path.Combine(BackendDir, "dist", "main.js");
        ProcessStartInfo psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"));
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.WorkingDirectory = BackendDir;
        psi.Arguments = "/c \"\"" + NodeExe + "\" \"" + mainJs + "\" >> \"" + logPath + "\" 2>&1\"";
        psi.EnvironmentVariables["PORT"] = appPort;
        psi.EnvironmentVariables["DATABASE_URL"] = DbUrl;
        psi.EnvironmentVariables["NODE_ENV"] = "production";
        psi.EnvironmentVariables["FRONTEND_DIR"] = FrontendDir;
        psi.EnvironmentVariables["BACKUP_DIR"] = Path.Combine(Root, "data", "backups");
        psi.EnvironmentVariables["PG_BIN"] = Path.Combine(Root, "runtime", "pgsql", "bin");
        string corsScheme = tlsEnabled ? "https" : "http";
        psi.EnvironmentVariables["CORS_ORIGINS"] =
            corsScheme + "://127.0.0.1:" + appPort + "," +
            corsScheme + "://localhost:" + appPort;
        if (tlsEnabled)
        {
            psi.EnvironmentVariables["TLS_PFX_PATH"] = tlsPfxPath;
            psi.EnvironmentVariables["TLS_PFX_PASSPHRASE"] = tlsPfxPassword;
            psi.EnvironmentVariables["TLS_CERT_PUBLIC_PATH"] = tlsCertPublic;
            if (redirectPort.Length > 0)
            {
                psi.EnvironmentVariables["HTTP_REDIRECT_PORT"] = redirectPort;
            }
        }
        if (jwtSecret.Length > 0)
        {
            psi.EnvironmentVariables["JWT_SECRET"] = jwtSecret;
            psi.EnvironmentVariables["PIN_PEPPER"] = jwtSecret;
        }
        Process.Start(psi);
    }

    private static void StopBackend()
    {
        try
        {
            string marker = Path.Combine(Root, "app", "backend").ToLowerInvariant();
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'"))
            {
                foreach (ManagementObject process in searcher.Get())
                {
                    object commandLine = process["CommandLine"];
                    string text = commandLine == null ? "" : commandLine.ToString().ToLowerInvariant();
                    if (text.IndexOf(marker) < 0) continue;
                    try
                    {
                        Process.GetProcessById(Convert.ToInt32(process["ProcessId"])).Kill();
                    }
                    catch
                    {
                        // Already exited.
                    }
                }
            }
        }
        catch
        {
            // WMI unavailable — nothing else we can safely kill.
        }
    }

    private static void RotateLog(string path)
    {
        try
        {
            FileInfo info = new FileInfo(path);
            if (info.Exists && info.Length > 5 * 1024 * 1024)
            {
                string old = path + ".old";
                if (File.Exists(old)) File.Delete(old);
                File.Move(path, old);
            }
        }
        catch
        {
            // Log rotation is best effort.
        }
    }

    private static void OpenAppWindow(string url)
    {
        string[] candidates = new string[]
        {
            CombineProgramFiles(true, "Microsoft\\Edge\\Application\\msedge.exe"),
            CombineProgramFiles(false, "Microsoft\\Edge\\Application\\msedge.exe"),
            CombineProgramFiles(true, "Google\\Chrome\\Application\\chrome.exe"),
            CombineProgramFiles(false, "Google\\Chrome\\Application\\chrome.exe"),
        };

        foreach (string browser in candidates)
        {
            if (browser == null || !File.Exists(browser)) continue;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(browser);
                psi.UseShellExecute = false;
                psi.Arguments = "--app=" + url + " --window-size=1400,900";
                Process.Start(psi);
                return;
            }
            catch
            {
                // Try the next browser.
            }
        }

        Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
    }

    private static string CombineProgramFiles(bool x86, string relative)
    {
        string baseDir = Environment.GetFolderPath(
            x86 ? Environment.SpecialFolder.ProgramFilesX86 : Environment.SpecialFolder.ProgramFiles);
        if (string.IsNullOrEmpty(baseDir)) return null;
        return Path.Combine(baseDir, relative);
    }

    private static bool SupervisorRunning()
    {
        try
        {
            using (Mutex mutex = Mutex.OpenExisting("Global\\CitySquarePOS-Supervisor"))
            {
                return true;
            }
        }
        catch (UnauthorizedAccessException)
        {
            return true; // It exists; this account may not open it.
        }
        catch
        {
            return false;
        }
    }

    /**
     * Boot-time keeper started by the scheduled task. Keeps PostgreSQL and
     * the backend alive and renews the certificate when the LAN address
     * changes. A backend that just started gets 60 seconds to bind before it
     * is declared dead, so a slow boot never starts two.
     */
    private static void Supervise()
    {
        bool createdNew;
        using (Mutex mutex = new Mutex(true, "Global\\CitySquarePOS-Supervisor", out createdNew))
        {
            if (!createdNew)
            {
                LogLaunch("supervisor already running");
                return;
            }
            LogLaunch("supervisor started");

            string scheme = tlsEnabled ? "https" : "http";
            string baseUrl = scheme + "://127.0.0.1:" + appPort;
            DateTime lastStartAt = DateTime.MinValue;
            DateTime certCheckedAt = DateTime.MinValue;

            while (true)
            {
                try
                {
                    if (!PortOpen(ParseInt(dbPort, 55432)))
                    {
                        LogLaunch("supervisor: database stopped, starting it");
                        StartPostgres();
                    }

                    if (!HttpOk(baseUrl + "/api/health", 2000))
                    {
                        double sinceStart = lastStartAt == DateTime.MinValue
                            ? double.MaxValue
                            : (DateTime.UtcNow - lastStartAt).TotalSeconds;
                        // A backend that was just started gets 60 seconds to
                        // bind; a backend that died later is restarted at once.
                        if (sinceStart >= 60)
                        {
                            LogLaunch(lastStartAt == DateTime.MinValue
                                ? "supervisor: backend not answering, starting it"
                                : "supervisor: backend not answering (" + (int)sinceStart + "s)");
                            StartBackend();
                            lastStartAt = DateTime.UtcNow;
                        }
                    }

                    if ((DateTime.UtcNow - certCheckedAt).TotalSeconds >= 120)
                    {
                        certCheckedAt = DateTime.UtcNow;
                        if (EnsureServerCertificate() && HttpOk(baseUrl + "/api/health", 2000))
                        {
                            // The backend loaded the old certificate at startup.
                            StopBackend();
                            StartBackend();
                            lastStartAt = DateTime.UtcNow;
                            LogLaunch("supervisor: backend restarted with the renewed certificate");
                        }
                    }
                }
                catch (Exception ex)
                {
                    LogLaunch("supervisor: " + ex.Message);
                }
                Thread.Sleep(10000);
            }
        }
    }

    private static void StopSupervisor()
    {
        try
        {
            using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'CitySquarePOS.exe'"))
            {
                int self = Process.GetCurrentProcess().Id;
                foreach (ManagementObject process in searcher.Get())
                {
                    object commandLine = process["CommandLine"];
                    string text = commandLine == null ? "" : commandLine.ToString().ToLowerInvariant();
                    if (text.IndexOf(" supervise") < 0) continue;
                    int id = Convert.ToInt32(process["ProcessId"]);
                    if (id == self) continue;
                    try
                    {
                        Process.GetProcessById(id).Kill();
                        LogLaunch("supervisor stopped");
                    }
                    catch
                    {
                        // Protected process; the task will not restart it after uninstall.
                    }
                }
            }
        }
        catch (Exception ex)
        {
            LogLaunch("could not stop supervisor: " + ex.Message);
        }
    }

    private static bool IsElevated()
    {
        try
        {
            WindowsPrincipal principal = new WindowsPrincipal(WindowsIdentity.GetCurrent());
            return principal.IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch
        {
            return false;
        }
    }

    private static void RelaunchElevated(string mode)
    {
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(
                Process.GetCurrentProcess().MainModule.FileName, mode);
            psi.UseShellExecute = true;
            psi.Verb = "runas";
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            Fail("Administrator rights are needed to remove City Square POS.\r\n\r\n" +
                ex.Message);
        }
    }

    private static void Uninstall()
    {
        StopSupervisor();
        StopBackend();
        StopPostgres();

        try
        {
            string output;
            Run(Path.Combine(Environment.SystemDirectory, "schtasks.exe"),
                "/Delete /TN \"CitySquarePOS Server\" /F", null, 30000, out output);
        }
        catch
        {
            // Task may not exist.
        }
        try
        {
            using (RegistryKey run = Registry.CurrentUser.OpenSubKey(
                "Software\\Microsoft\\Windows\\CurrentVersion\\Run", true))
            {
                if (run != null) run.DeleteValue("CitySquarePOS", false);
            }
        }
        catch
        {
            // Best effort.
        }

        DeleteShortcut(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
            "City Square POS (Staff)");
        DeleteShortcut(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
            "City Square POS (Waiter)");

        string startMenu = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.Programs), "City Square POS");
        try
        {
            if (Directory.Exists(startMenu)) Directory.Delete(startMenu, true);
        }
        catch
        {
            // Best effort.
        }

        try
        {
            Registry.CurrentUser.DeleteSubKeyTree(
                "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\CitySquarePOS", false);
        }
        catch
        {
            // Best effort.
        }

        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(
                Path.Combine(Environment.SystemDirectory, "cmd.exe"));
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.Arguments = "/c ping 127.0.0.1 -n 4 > nul & rmdir /s /q \"" + Root + "\"";
            Process.Start(psi);
        }
        catch
        {
            // If the folder cannot be removed the user can delete it manually.
        }

        MessageBox.Show("City Square POS has been removed.", "City Square POS",
            MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private static void DeleteShortcut(string folder, string name)
    {
        try
        {
            string path = Path.Combine(folder, name + ".lnk");
            if (File.Exists(path)) File.Delete(path);
        }
        catch
        {
            // Best effort.
        }
    }

    private static bool PortOpen(int port)
    {
        try
        {
            using (TcpClient client = new TcpClient())
            {
                IAsyncResult result = client.BeginConnect("127.0.0.1", port, null, null);
                if (!result.AsyncWaitHandle.WaitOne(500)) return false;
                client.EndConnect(result);
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    private static bool WaitPort(int port, int timeoutMs)
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (PortOpen(port)) return true;
            Thread.Sleep(300);
        }
        return false;
    }

    private static bool HttpOk(string url, int timeoutMs)
    {
        try
        {
            HttpWebRequest request = (HttpWebRequest)WebRequest.Create(url);
            request.Timeout = timeoutMs;
            request.Proxy = null;
            using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
            {
                return (int)response.StatusCode >= 200 && (int)response.StatusCode < 300;
            }
        }
        catch
        {
            return false;
        }
    }

    private static bool WaitHttp(string url, int timeoutMs)
    {
        DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (DateTime.UtcNow < deadline)
        {
            if (HttpOk(url, 1500)) return true;
            Thread.Sleep(500);
        }
        return false;
    }

    private static int Run(string exe, string args, string workingDir, int timeoutMs, out string output)
    {
        ProcessStartInfo psi = new ProcessStartInfo(exe, args);
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        if (workingDir != null) psi.WorkingDirectory = workingDir;

        using (Process process = Process.Start(psi))
        {
            StringBuilder text = new StringBuilder();
            DataReceivedEventHandler sink = delegate(object sender, DataReceivedEventArgs e)
            {
                if (e.Data != null)
                {
                    lock (text) text.AppendLine(e.Data);
                }
            };
            process.OutputDataReceived += sink;
            process.ErrorDataReceived += sink;
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();

            if (!process.WaitForExit(timeoutMs))
            {
                try { process.Kill(); } catch { }
                output = "Timed out.";
                return -1;
            }
            output = text.ToString();
            return process.ExitCode;
        }
    }

    private static int ParseInt(string value, int fallback)
    {
        int parsed;
        return int.TryParse(value, out parsed) ? parsed : fallback;
    }

    private static void LogLaunch(string message)
    {
        try
        {
            Directory.CreateDirectory(LogsDir);
            File.AppendAllText(Path.Combine(LogsDir, "launcher.log"),
                DateTime.Now.ToString() + " " + message + "\r\n");
        }
        catch
        {
            // Diagnostics must never block the launch.
        }
    }

    private static void Fail(string message)
    {
        if (quiet)
        {
            try
            {
                Directory.CreateDirectory(LogsDir);
                File.AppendAllText(Path.Combine(LogsDir, "launcher.log"),
                    DateTime.Now.ToString() + " " + message.Replace("\n", " ") + "\r\n");
            }
            catch
            {
                // Nothing else we can do.
            }
            return;
        }
        MessageBox.Show(message, "City Square POS", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
