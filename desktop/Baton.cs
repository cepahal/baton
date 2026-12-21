using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net.Http;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace BatonDesktop {
    sealed class Window : Form {
        readonly string root = AppDomain.CurrentDomain.BaseDirectory;
        readonly WebView2 view = new WebView2();
        readonly Label status = new Label();
        readonly Uri origin;
        readonly bool portable;
        readonly Uri sidebarUrl;
        // The opening animation plays from the built web app while the daemon starts.
        const string LoaderHost = "baton-app.local";
        bool pageReady, daemonReady;
        string failure;

        public Window(Uri sidebar = null) {
            sidebarUrl = sidebar;
            portable = sidebar == null && File.Exists(Path.Combine(root, "Baton.portable"));
            if (sidebar != null) {
                origin = new Uri(sidebar.GetLeftPart(UriPartial.Authority) + "/");
                Text = "Baton Sidebar";
                var area = Screen.PrimaryScreen.WorkingArea;
                int width = Math.Min(420, area.Width);
                StartPosition = FormStartPosition.Manual;
                MinimumSize = new Size(320, 400);
                Bounds = new Rectangle(area.Right - width, area.Top, width, area.Height);
            } else {
                int port;
                if (!int.TryParse(Environment.GetEnvironmentVariable("BATON_PORT"), out port)) port = portable ? 7797 : 7777;
                origin = new Uri("http://127.0.0.1:" + port + "/");
                Text = "Baton";
                ClientSize = new Size(1280, 800);
                MinimumSize = new Size(640, 480);
                StartPosition = FormStartPosition.CenterScreen;
            }
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = Color.FromArgb(23, 21, 22);
            status.Dock = DockStyle.Fill;
            status.ForeColor = Color.Wheat;
            status.TextAlign = ContentAlignment.MiddleCenter;
            status.Text = "Opening Baton…";
            Controls.Add(status);
            Shown += async delegate { await Open(); };
        }

        async Task<bool> Ready(HttpClient client) {
            try {
                string json = await client.GetStringAsync(new Uri(origin, "local/delegation"));
                var state = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(json);
                using (var order = await client.GetAsync(new Uri(origin, "local/delegation-order"))) {
                    if (!order.IsSuccessStatusCode || !order.Headers.Contains("X-Baton-Composer"))
                        throw new InvalidOperationException("The service on port " + origin.Port + " needs an update to support the Delegation switch. Restart the updated Baton daemon.");
                }
                if (!state.ContainsKey("version"))
                    throw new InvalidOperationException("An older Baton service is running. Close it and reopen Baton.");
                return true;
            } catch (HttpRequestException) { return false; }
              catch (TaskCanceledException) { return false; }
        }

        async Task StartDaemon() {
            using (var client = new HttpClient(new HttpClientHandler { UseProxy = false })) {
                client.Timeout = TimeSpan.FromSeconds(2);
                if (await Ready(client)) return;
                var entry = Path.Combine(root, "packages", "daemon", "dist", "index.js");
                var info = new ProcessStartInfo(Path.Combine(root,"runtime","node.exe"),
                    "\"" + entry + "\" start --port " + origin.Port);
                if (portable) {
                    var profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Baton", "Portable");
                    Directory.CreateDirectory(profile);
                    info.Arguments += " --state-file \"" + Path.Combine(profile,"state.json") + "\"";
                    var router = Path.Combine(root,"Santaro","santaro.exe");
                    if (File.Exists(router)) info.EnvironmentVariables["SANTARO_BINARY"] = router;
                }
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                info.WorkingDirectory = Environment.CurrentDirectory;
                using (var process = Process.Start(info)) {
                    var timer = Stopwatch.StartNew();
                    while (!await Ready(client)) {
                        if (timer.Elapsed.TotalSeconds > 35 || process.HasExited)
                            throw new InvalidOperationException("Baton could not start its local service. See the logs in %LOCALAPPDATA%\\baton\\logs.");
                        await Task.Delay(250);
                    }
                }
            }
        }

        void Post(object message) {
            view.CoreWebView2.PostWebMessageAsString(new JavaScriptSerializer().Serialize(message));
        }

        /** Tells the opening page how loading went, once both it and the daemon are ready. */
        void Announce() {
            if (!pageReady) return;
            if (failure != null) Post(new { type = "baton:error", message = failure });
            else if (daemonReady) Post(new { type = "baton:loaded" });
        }

        async Task Open() {
            try {
                var data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Baton","Desktop");
                // No rubber-band overscroll: the window should stay put when a scroll hits an edge.
                var options = new CoreWebView2EnvironmentOptions("--disable-features=ElasticOverscroll");
                var env = await CoreWebView2Environment.CreateAsync(null,data,options);
                view.DefaultBackgroundColor = Color.Black;
                view.Dock = DockStyle.Fill;
                Controls.Add(view);
                await view.EnsureCoreWebView2Async(env);
                var web = Path.Combine(root, "apps", "web", "dist");
                var loader = File.Exists(Path.Combine(web, "opening.html"));
                if (loader)
                    view.CoreWebView2.SetVirtualHostNameToFolderMapping(LoaderHost, web, CoreWebView2HostResourceAccessKind.Allow);
                view.CoreWebView2.NavigationStarting += (sender,e) => {
                    Uri next;
                    if (!Uri.TryCreate(e.Uri,UriKind.Absolute,out next)) { e.Cancel = true; return; }
                    var authority = next.GetLeftPart(UriPartial.Authority);
                    if (authority != origin.GetLeftPart(UriPartial.Authority) && authority != "https://" + LoaderHost) e.Cancel = true;
                };
                view.CoreWebView2.WebMessageReceived += (sender,e) => {
                    try {
                        var raw = e.TryGetWebMessageAsString();
                        if (string.IsNullOrEmpty(raw)) return;
                        var message = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(raw);
                        object field;
                        var type = message.TryGetValue("type", out field) ? field as string : null;
                        // Echoed back so each picker in the page only takes its own answer.
                        var purpose = message.TryGetValue("purpose", out field) ? field as string : null;
                        if (type == "opening-ready") { pageReady = true; Announce(); return; }
                        if (type == "opening-done") { view.Source = origin; return; }
                        if (type == "pick-files") {
                            using (var dlg = new OpenFileDialog { Multiselect = true }) {
                                if (dlg.ShowDialog(this) == DialogResult.OK && dlg.FileNames.Length > 0) {
                                    view.CoreWebView2.PostWebMessageAsString(new JavaScriptSerializer().Serialize(new {
                                        type = "picked", kind = "files", purpose = purpose ?? "attach", paths = dlg.FileNames,
                                    }));
                                }
                            }
                            return;
                        }
                        if (type == "pick-folder") {
                            using (var dlg = new FolderBrowserDialog()) {
                                if (dlg.ShowDialog(this) == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath)) {
                                    view.CoreWebView2.PostWebMessageAsString(new JavaScriptSerializer().Serialize(new {
                                        type = "picked", kind = "folder", purpose = purpose ?? "attach", paths = new[] { dlg.SelectedPath },
                                    }));
                                }
                            }
                            return;
                        }
                        if (type != "open-path" || !message.TryGetValue("path", out field)) return;
                        var target = field as string;
                        if (string.IsNullOrEmpty(target)) return;
                        if (File.Exists(target)) {
                            Process.Start("explorer.exe", "/select,\"" + target + "\"");
                        } else if (Directory.Exists(target)) {
                            Process.Start(new ProcessStartInfo(target) { UseShellExecute = true });
                        }
                    } catch {
                        // Ignore malformed or unopenable path messages.
                    }
                };
                view.BringToFront();
                if (sidebarUrl != null) {
                    await StartDaemon();
                    view.Source = sidebarUrl;
                    return;
                }
                if (!loader) {
                    await StartDaemon();
                    view.Source = new Uri(origin,"?launch");
                    return;
                }
                view.Source = new Uri("https://" + LoaderHost + "/opening.html");
                try { await StartDaemon(); daemonReady = true; }
                catch (Exception e) { failure = e.Message; }
                Announce();
            } catch (Exception e) {
                status.BringToFront();
                status.Text = "Baton could not open.\n\n" + e.Message;
            }
        }

        static Uri ParseSidebarArg(string[] args) {
            if (args == null) return null;
            for (int i = 0; i < args.Length; i++) {
                string raw = null;
                if (args[i] == "--sidebar" && i + 1 < args.Length) {
                    raw = args[i + 1];
                    i++;
                } else if (args[i].StartsWith("--sidebar=")) {
                    raw = args[i].Substring("--sidebar=".Length);
                }
                if (string.IsNullOrEmpty(raw)) continue;
                Uri candidate;
                if (Uri.TryCreate(raw, UriKind.Absolute, out candidate) &&
                    (candidate.Scheme == "http" || candidate.Scheme == "https") &&
                    (candidate.Host == "127.0.0.1" || candidate.Host == "localhost" ||
                     candidate.Host == "::1" || candidate.Host == "[::1]")) {
                    return candidate;
                }
            }
            return null;
        }

        [STAThread] static void Main(string[] args) {
            Uri sidebar = ParseSidebarArg(args);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new Window(sidebar));
        }
    }
}
