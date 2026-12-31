using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using Microsoft.Win32;

namespace XNpcDesktop
{
    [ComVisible(true)]
    public class TerminalScriptBridge
    {
        private readonly Action<string> onInputB64;
        public TerminalScriptBridge(Action<string> onInput) { onInputB64 = onInput; }
        public void SendInput(string b64) { if (onInputB64 != null) onInputB64(b64); }
    }

    /// <summary>
    /// 基于内嵌 xterm.js 的完整远程交互终端窗口（支持 Linux PTY / Windows CMD / PowerShell）
    /// </summary>
    public class RemoteShellForm : Form
    {
        private readonly int targetClientId;
        private readonly string shellType;
        private readonly string sessionId;
        private readonly Action<int, Dictionary<string, object>> sendRemoteFwd;
        private readonly WebBrowser browser;
        private bool termReady = false;

        private readonly string baseTitle;

        public RemoteShellForm(int clientId, string clientName, string shell, Action<int, Dictionary<string, object>> sendFn)
        {
            targetClientId = clientId;
            shellType = shell;
            sessionId = Guid.NewGuid().ToString("N");
            sendRemoteFwd = sendFn;

            baseTitle = string.Format("远程终端 - {0} [{1}]", clientName, shell);
            Text = baseTitle;
            Size = new Size(780, 480);
            StartPosition = FormStartPosition.CenterParent;
            Font = new Font("Microsoft YaHei UI", 9F);

            EnsureIe11Emulation();
            string htmlPath = EnsureTerminalAssets();

            browser = new WebBrowser
            {
                Dock = DockStyle.Fill,
                IsWebBrowserContextMenuEnabled = false,
                ScriptErrorsSuppressed = true,
                ScrollBarsEnabled = false
            };
            browser.ObjectForScripting = new TerminalScriptBridge(OnTerminalInput);
            browser.DocumentCompleted += (s, e) =>
            {
                termReady = true;
                sendRemoteFwd(targetClientId, new Dictionary<string, object>
                {
                    { "kind", "pty_open" },
                    { "sessionId", sessionId },
                    { "shell", shellType },
                    { "cols", 95 },
                    { "rows", 26 }
                });
            };
            Controls.Add(browser);
            browser.Navigate(htmlPath);

            FormClosing += (s, e) =>
            {
                sendRemoteFwd(targetClientId, new Dictionary<string, object>
                {
                    { "kind", "pty_close" },
                    { "sessionId", sessionId }
                });
            };
        }

        private void OnTerminalInput(string b64)
        {
            if (string.IsNullOrEmpty(b64)) return;
            sendRemoteFwd(targetClientId, new Dictionary<string, object>
            {
                { "kind", "pty_in" },
                { "sessionId", sessionId },
                { "b64", b64 }
            });
        }

        public void UpdateTransportMode(string mode)
        {
            if (IsDisposed) return;
            string tag = mode == "local" ? " [本机直连]" : (mode == "p2p" ? " [P2P 直连]" : " [云中转]");
            if (Text != baseTitle + tag) Text = baseTitle + tag;
        }

        public void AppendPtyOutput(string b64)
        {
            if (string.IsNullOrEmpty(b64) || !termReady || IsDisposed) return;
            if (InvokeRequired)
            {
                BeginInvoke(new Action(() => AppendPtyOutput(b64)));
                return;
            }
            try
            {
                if (browser.Document != null)
                {
                    browser.Document.InvokeScript("writePtyBase64", new object[] { b64 });
                }
            }
            catch { }
        }

        private static void EnsureIe11Emulation()
        {
            try
            {
                string exeName = Path.GetFileName(Application.ExecutablePath);
                using (var key = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Internet Explorer\Main\FeatureControl\FEATURE_BROWSER_EMULATION"))
                {
                    if (key != null) key.SetValue(exeName, 11001, RegistryValueKind.DWord);
                }
            }
            catch { }
        }

        private static string EnsureTerminalAssets()
        {
            string dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "xterm");
            Directory.CreateDirectory(dir);
            ExtractResource("xterm.min.js", Path.Combine(dir, "xterm.min.js"));
            ExtractResource("xterm.css", Path.Combine(dir, "xterm.css"));
            string htmlPath = Path.Combine(dir, "terminal.html");
            string html = @"<!DOCTYPE html>
<html>
<head>
<meta charset=""utf-8"">
<meta http-equiv=""X-UA-Compatible"" content=""IE=edge"">
<link rel=""stylesheet"" href=""xterm.css"">
<style>
html,body,#term{margin:0;padding:0;width:100%;height:100%;background:#141414;overflow:hidden;}
.xterm-viewport{scrollbar-face-color:#3a3a3a;scrollbar-track-color:#141414;scrollbar-arrow-color:#666;scrollbar-shadow-color:#141414;scrollbar-darkshadow-color:#141414;scrollbar-highlight-color:#2a2a2a;}
.xterm-viewport::-webkit-scrollbar{width:8px;}
.xterm-viewport::-webkit-scrollbar-track{background:#141414;}
.xterm-viewport::-webkit-scrollbar-thumb{background:#3a3a3a;border-radius:4px;}
</style>
</head>
<body>
<div id=""term""></div>
<script src=""xterm.min.js""></script>
<script>
var term = new Terminal({ cols: 95, rows: 26, cursorBlink: true, fontSize: 13, fontFamily: 'Consolas, monospace', theme: { background: '#141414' } });
term.open(document.getElementById('term'));
function fitTerminal() {
    try {
        var core = term._core;
        var cw = (core && core._renderCoordinator && core._renderCoordinator.dimensions.actualCellWidth) || 7.8;
        var ch = (core && core._renderCoordinator && core._renderCoordinator.dimensions.actualCellHeight) || 17;
        var cols = Math.max(20, Math.floor((window.innerWidth - 18) / cw));
        var rows = Math.max(8, Math.floor(window.innerHeight / ch));
        term.resize(cols, rows);
    } catch(e) {}
}
window.onresize = fitTerminal;
setTimeout(fitTerminal, 100);
term.focus();
function strToBase64(str) {
    var utf8 = unescape(encodeURIComponent(str));
    return btoa(utf8);
}
function base64ToStr(b64) {
    var bin = atob(b64);
    try { return decodeURIComponent(escape(bin)); } catch(e) { return bin; }
}
term.on('data', function(data) {
    if (window.external) window.external.SendInput(strToBase64(data));
});
function writePtyBase64(b64) {
    term.write(base64ToStr(b64));
}
</script>
</body>
</html>";
            File.WriteAllText(htmlPath, html, Encoding.UTF8);
            return htmlPath;
        }

        private static void ExtractResource(string resName, string destPath)
        {
            var asm = Assembly.GetExecutingAssembly();
            using (var s = asm.GetManifestResourceStream(resName))
            {
                if (s == null) return;
                using (var fs = File.Create(destPath))
                {
                    s.CopyTo(fs);
                }
            }
        }
    }
}
