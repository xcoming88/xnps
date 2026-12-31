using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace XNpcDesktop
{
    static class Program
    {
        private static Mutex instanceMutex;
        private const string MutexName = @"Global\XNPC-Desktop-SingleInstance-V1";
        private const int SW_RESTORE = 9;

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (s, e) => LogCrash("UIThreadException", e.Exception);
            AppDomain.CurrentDomain.UnhandledException += (s, e) => LogCrash("UnhandledException", e.ExceptionObject as Exception);

            // 单实例互斥锁检测（默认以普通用户权限运行，确保开机自启不会被 UAC 拦截）
            bool createdNew;
            instanceMutex = new Mutex(true, MutexName, out createdNew);
            if (!createdNew)
            {
                IntPtr hWnd = FindWindow(null, MainForm.WindowTitle);
                if (hWnd != IntPtr.Zero)
                {
                    ShowWindow(hWnd, SW_RESTORE);
                    SetForegroundWindow(hWnd);
                }
                else
                {
                    MessageBox.Show("X-NPC 客户端已在后台运行（请查看右下角系统托盘图标）。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                return;
            }

            try
            {
                bool startMinimized = Array.Exists(args, a => a == "--minimized" || a == "--background");
                Application.Run(new MainForm(startMinimized));
            }
            finally
            {
                if (instanceMutex != null)
                {
                    try { instanceMutex.ReleaseMutex(); } catch { }
                    instanceMutex.Dispose();
                }
            }
        }

        private static void LogCrash(string kind, Exception ex)
        {
            try
            {
                string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "XNPC-Desktop");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, "crash.log"),
                    string.Format("[{0:yyyy-MM-dd HH:mm:ss}] [{1}] {2}{3}", DateTime.Now, kind, ex != null ? ex.ToString() : "null", Environment.NewLine));
            }
            catch { }
        }

        public static bool IsAdministrator()
        {
            using (var id = WindowsIdentity.GetCurrent())
            {
                var principal = new WindowsPrincipal(id);
                return principal.IsInRole(WindowsBuiltInRole.Administrator);
            }
        }
    }

    public class MainForm : Form
    {
        public const string WindowTitle = "X-NPC 内网穿透客户端 (P2P / 云中转)";
        private const string NodeDownloadUrl = "https://nodejs.org/dist/v22.14.0/node-v22.14.0-win-x64.zip";

        private NotifyIcon trayIcon;
        private ContextMenuStrip trayMenu;
        private ToolStripMenuItem menuAutoStart;

        private Label lblXnpsStatus;
        private Label lblP2pStatus;
        private Label lblNatEndpoint;
        private Label lblRates;
        private Label lblTotals;
        private ProgressBar prgInstall;
        private Label lblInstallStatus;

        private TextBox txtServer;
        private TextBox txtPort;
        private TextBox txtUser;
        private TextBox txtPass;
        private ComboBox cmbClients;
        private TextBox txtVKey;
        private CheckBox chkVisitor;
        private CheckBox chkAutoStart;
        private Button btnToggle;
        private Button btnSave;
        private TextBox txtLog;

        private Process nodeProc;
        private string xnpcDir;
        private string coreDir;
        private string nodeExe;
        private bool isRunning = false;
        private bool allowClose = false;
        private Icon iconRed, iconBlue, iconGreen;
        private Color lastTrayColor = Color.Empty;
        private readonly JavaScriptSerializer json = new JavaScriptSerializer();

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern int RegisterWindowMessage(string lpString);
        private readonly int wmTaskbarCreated = RegisterWindowMessage("TaskbarCreated");

        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AppName = "XNPC-Desktop";

        private DataGridView dgvMappings;
        private DataGridView dgvClients;
        private Button btnLinuxSh;
        private Button btnWinCmd;
        private Button btnWinPs;
        private Button btnWinRd;
        private RemoteShellForm activeShellForm;
        private RemoteDesktopForm activeRdForm;
        private string pendingRdpClientName = "";
        private RdpSettings pendingRdpSettings = new RdpSettings();

        public MainForm(bool startMinimized = false)
        {
            Text = WindowTitle;
            Size = new Size(720, 650);
            MinimumSize = new Size(680, 600);
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9F);

            InitPaths();
            BuildUi();
            BuildTray();
            EnsureEmbeddedScripts();
            LoadConfigToUi();
            AutoStartHelper.EnsureMigratedOnStartup(AppendLog);
            bool autoStartOn = AutoStartHelper.IsAutoStartEnabled();
            if (chkAutoStart != null) chkAutoStart.Checked = autoStartOn;
            if (menuAutoStart != null) menuAutoStart.Checked = autoStartOn;
            if (startMinimized)
            {
                WindowState = FormWindowState.Minimized;
                ShowInTaskbar = false;
                Load += (s, e) => Hide();
            }
            InitializeEnvironmentAndStart();
        }

        private void InitPaths()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            xnpcDir = baseDir;
            if (!File.Exists(Path.Combine(baseDir, "config.json")) && File.Exists(@"D:\myprograms\xnpc\config.json"))
            {
                xnpcDir = @"D:\myprograms\xnpc";
            }
            coreDir = xnpcDir;
            nodeExe = FindNodeExe(baseDir);
        }

        private string FindNodeExe(string baseDir)
        {
            string[] localCandidates = new[]
            {
                Path.Combine(baseDir, "node.exe"),
                Path.Combine(baseDir, @"node\node.exe"),
                Path.Combine(xnpcDir, @"node\node.exe"),
                @"D:\apps\nodejs\node.exe",
                @"C:\Program Files\nodejs\node.exe",
                @"C:\Program Files (x86)\nodejs\node.exe"
            };
            foreach (var p in localCandidates)
            {
                if (File.Exists(p)) return p;
            }

            // 检查 PATH 环境变量
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathEnv.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                try
                {
                    string candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            return null;
        }

        private void EnsureEmbeddedScripts()
        {
            Directory.CreateDirectory(coreDir);
            string[] files = new[] { "xnpc_client.js", "p2p_manager.js", "reliable_udp.js" };
            var asm = Assembly.GetExecutingAssembly();
            foreach (var name in files)
            {
                string targetPath = Path.Combine(coreDir, name);
                using (var s = asm.GetManifestResourceStream(name))
                {
                    if (s != null)
                    {
                        using (var fs = File.Create(targetPath))
                        {
                            s.CopyTo(fs);
                        }
                    }
                }
            }
        }

        private void BuildUi()
        {
            var root = new TableLayoutPanel
            {
                Dock = DockStyle.Fill,
                ColumnCount = 1,
                RowCount = 5,
                Padding = new Padding(12)
            };
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, 112));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, 208));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

            // 1. 状态面板
            var grpStatus = new GroupBox { Text = "运行状态与实时速率" + (Program.IsAdministrator() ? " [管理员模式]" : ""), Dock = DockStyle.Fill, Padding = new Padding(10) };
            var stPanel = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 3 };
            stPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 58));
            stPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 42));

            lblXnpsStatus = new Label { Text = "XNPS 服务端: 初始化中...", AutoSize = true, Margin = new Padding(4) };
            lblP2pStatus = new Label { Text = "P2P 通道: 待机", AutoSize = true, Margin = new Padding(4) };
            lblNatEndpoint = new Label { Text = "公网 NAT: -", AutoSize = true, Margin = new Padding(4) };
            lblRates = new Label { Text = "实时速率: ↑ 0 KB/s  ↓ 0 KB/s", AutoSize = true, Margin = new Padding(4), ForeColor = Color.FromArgb(24, 144, 255) };
            lblTotals = new Label { Text = "累计流量: ↑ 0 B  ↓ 0 B  | 活跃连接: 0", AutoSize = true, Margin = new Padding(4) };

            stPanel.Controls.Add(lblXnpsStatus, 0, 0);
            stPanel.Controls.Add(lblP2pStatus, 1, 0);
            stPanel.Controls.Add(lblNatEndpoint, 0, 1);
            stPanel.Controls.Add(lblRates, 1, 1);
            stPanel.Controls.Add(lblTotals, 0, 2);
            stPanel.SetColumnSpan(lblTotals, 2);
            grpStatus.Controls.Add(stPanel);

            // 2. 环境自动安装进度条（仅缺环境时显示）
            var pnlInstall = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, AutoSize = true, Visible = false };
            lblInstallStatus = new Label { Text = "正在准备 Node.js 运行环境...", AutoSize = true, ForeColor = Color.DarkOrange };
            prgInstall = new ProgressBar { Dock = DockStyle.Fill, Height = 18, Minimum = 0, Maximum = 100 };
            pnlInstall.Controls.Add(lblInstallStatus, 0, 0);
            pnlInstall.Controls.Add(prgInstall, 0, 1);

            // 3. 配置面板
            var grpCfg = new GroupBox { Text = "连接参数配置 (" + xnpcDir + ")", Dock = DockStyle.Fill, Padding = new Padding(10) };
            var cfgPanel = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 4, RowCount = 5 };
            cfgPanel.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            cfgPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            cfgPanel.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            cfgPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 95));
            for (int i = 0; i < 5; i++) cfgPanel.RowStyles.Add(new RowStyle(SizeType.Absolute, 32));

            txtServer = new TextBox { Dock = DockStyle.Fill, Margin = new Padding(4, 4, 8, 4) };
            txtPort = new TextBox { Dock = DockStyle.Fill, Margin = new Padding(4, 4, 4, 4) };
            txtUser = new TextBox { Dock = DockStyle.Fill, Margin = new Padding(4, 4, 4, 4) };
            txtPass = new TextBox { Dock = DockStyle.Fill, UseSystemPasswordChar = true, Margin = new Padding(4, 4, 4, 4) };
            cmbClients = new ComboBox { Dock = DockStyle.Fill, DropDownStyle = ComboBoxStyle.DropDownList, Margin = new Padding(4, 4, 4, 4) };
            cmbClients.SelectedIndexChanged += (s, e) =>
            {
                var item = cmbClients.SelectedItem as ClientItem;
                if (item != null && !string.IsNullOrEmpty(item.Key)) txtVKey.Text = item.Key;
            };
            txtVKey = new TextBox { Dock = DockStyle.Fill, Margin = new Padding(4, 4, 4, 4) };
            chkVisitor = new CheckBox { Text = "启用本地 Visitor P2P 代理", Checked = true, AutoSize = true, Margin = new Padding(4, 6, 12, 2) };
            chkAutoStart = new CheckBox { Text = "开机自动启动", Checked = IsAutoStartEnabled(), AutoSize = true, Margin = new Padding(4, 6, 4, 2) };
            chkAutoStart.CheckedChanged += (s, e) =>
            {
                SetAutoStart(chkAutoStart.Checked);
                if (menuAutoStart != null) menuAutoStart.Checked = chkAutoStart.Checked;
            };

            cfgPanel.Controls.Add(new Label { Text = "服务端地址:", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(2, 6, 4, 4) }, 0, 0);
            cfgPanel.Controls.Add(txtServer, 1, 0);
            cfgPanel.Controls.Add(new Label { Text = "控制端口:", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(4, 6, 4, 4) }, 2, 0);
            cfgPanel.Controls.Add(txtPort, 3, 0);

            var acctFlow = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 4, RowCount = 1, Margin = new Padding(0) };
            acctFlow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 45));
            acctFlow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            acctFlow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 55));
            acctFlow.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 95));
            acctFlow.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            var btnAuth = new Button { Text = "登录获取", Dock = DockStyle.Fill, Margin = new Padding(4, 2, 4, 2) };
            btnAuth.Click += (s, e) => FetchClientsByAccount();
            acctFlow.Controls.Add(txtUser, 0, 0);
            acctFlow.Controls.Add(new Label { Text = "密码:", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(6, 6, 2, 4) }, 1, 0);
            acctFlow.Controls.Add(txtPass, 2, 0);
            acctFlow.Controls.Add(btnAuth, 3, 0);
            cfgPanel.Controls.Add(new Label { Text = "注册账号:", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(2, 6, 4, 4) }, 0, 1);
            cfgPanel.Controls.Add(acctFlow, 1, 1);
            cfgPanel.SetColumnSpan(acctFlow, 3);

            var btnNewClient = new Button { Text = "新建客户端", Dock = DockStyle.Fill, Margin = new Padding(4, 2, 4, 2) };
            btnNewClient.Click += (s, e) => CreateClientByAccount();
            cfgPanel.Controls.Add(new Label { Text = "选择客户端:", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(2, 5, 4, 3) }, 0, 2);
            cfgPanel.Controls.Add(cmbClients, 1, 2);
            cfgPanel.SetColumnSpan(cmbClients, 2);
            cfgPanel.Controls.Add(btnNewClient, 3, 2);

            cfgPanel.Controls.Add(new Label { Text = "连接密钥 (VKey):", AutoSize = true, Anchor = AnchorStyles.Left, Margin = new Padding(2, 5, 4, 3) }, 0, 3);
            cfgPanel.Controls.Add(txtVKey, 1, 3);
            cfgPanel.SetColumnSpan(txtVKey, 3);

            var optFlow = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, Margin = new Padding(0) };
            optFlow.Controls.Add(chkVisitor);
            optFlow.Controls.Add(chkAutoStart);
            cfgPanel.Controls.Add(optFlow, 0, 4);
            cfgPanel.SetColumnSpan(optFlow, 4);
            grpCfg.Controls.Add(cfgPanel);

            // 4. 操作按钮
            var btnFlow = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true };
            btnSave = new Button { Text = "保存配置并重连", Width = 118, Height = 30 };
            btnSave.Click += (s, e) => SaveConfigAndReload();
            btnToggle = new Button { Text = "停止客户端", Width = 92, Height = 30 };
            btnToggle.Click += (s, e) => ToggleClient();
            var btnClear = new Button { Text = "清空日志", Width = 78, Height = 30 };
            btnClear.Click += (s, e) => txtLog.Clear();
            var btnHide = new Button { Text = "最小化到托盘", Width = 98, Height = 30 };
            btnHide.Click += (s, e) => Hide();
            var btnWeb = new Button { Text = "管理后台", Width = 86, Height = 30 };
            btnWeb.Click += (s, e) => OpenUrl(GetWebBaseUrl() + "/");
            var btnHelp = new Button { Text = "使用帮助", Width = 86, Height = 30 };
            btnHelp.Click += (s, e) => OpenUrl(GetWebBaseUrl() + "/html/apps/xnps/help.html");
            btnFlow.Controls.AddRange(new Control[] { btnSave, btnToggle, btnClear, btnHide, btnWeb, btnHelp });

            // 5. 多标签页（日志 / 端口映射 / 客户端远程）
            var tabs = new TabControl { Dock = DockStyle.Fill };
            var tabLog = new TabPage("实时运行日志");
            txtLog = new TextBox
            {
                Dock = DockStyle.Fill,
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = Color.FromArgb(24, 24, 28),
                ForeColor = Color.FromArgb(220, 220, 220),
                Font = new Font("Consolas", 9F)
            };
            tabLog.Controls.Add(txtLog);
            tabs.TabPages.Add(tabLog);

            var tabMaps = new TabPage("端口映射表");
            dgvMappings = new DataGridView { Dock = DockStyle.Fill, ReadOnly = true, AllowUserToAddRows = false, RowHeadersVisible = false, AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill, SelectionMode = DataGridViewSelectionMode.FullRowSelect };
            dgvMappings.Columns.Add("name", "名称");
            dgvMappings.Columns.Add("listen_port", "本地端口");
            dgvMappings.Columns.Add("target", "目标地址");
            dgvMappings.Columns.Add("protocol", "协议");
            dgvMappings.Columns.Add("peer_name", "目标客户端");
            dgvMappings.Columns.Add("peer_online", "状态");
            tabMaps.Controls.Add(dgvMappings);
            tabs.TabPages.Add(tabMaps);

            var tabClients = new TabPage("客户端列表 & 远程");
            var cliTool = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 32, Padding = new Padding(2) };
            var btnRefCli = new Button { Text = "刷新", AutoSize = true, Margin = new Padding(0, 2, 4, 2) };
            btnLinuxSh = new Button { Text = "Linux 终端", AutoSize = true, Enabled = false, Margin = new Padding(0, 2, 4, 2) };
            btnWinCmd = new Button { Text = "Win CMD", AutoSize = true, Enabled = false, Margin = new Padding(0, 2, 4, 2) };
            btnWinPs = new Button { Text = "PowerShell", AutoSize = true, Enabled = false, Margin = new Padding(0, 2, 4, 2) };
            btnWinRd = new Button { Text = "远程桌面", AutoSize = true, Enabled = false, Margin = new Padding(0, 2, 4, 2) };
            btnRefCli.Click += (s, e) => { AppendLog("🔄 正在刷新映射与客户端列表..."); SendNodeIpc("{\"cmd\":\"list_clients\"}"); SendNodeIpc("{\"cmd\":\"list_mappings\"}"); };
            btnLinuxSh.Click += (s, e) => OpenRemoteShell("bash");
            btnWinCmd.Click += (s, e) => OpenRemoteShell("cmd");
            btnWinPs.Click += (s, e) => OpenRemoteShell("powershell");
            btnWinRd.Click += (s, e) => OpenRemoteDesktop();
            cliTool.Controls.AddRange(new Control[] { btnRefCli, btnLinuxSh, btnWinCmd, btnWinPs, btnWinRd });

            dgvClients = new DataGridView { Dock = DockStyle.Fill, ReadOnly = true, AllowUserToAddRows = false, RowHeadersVisible = false, AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill, SelectionMode = DataGridViewSelectionMode.FullRowSelect };
            dgvClients.SelectionChanged += (s, e) => UpdateRemoteButtons();
            dgvClients.Columns.Add("id", "ID");
            dgvClients.Columns.Add("client_name", "客户端名称");
            dgvClients.Columns.Add("os_type", "系统");
            dgvClients.Columns.Add("online", "在线");
            tabClients.Controls.Add(dgvClients);
            tabClients.Controls.Add(cliTool);
            tabs.TabPages.Add(tabClients);

            root.Controls.Add(grpStatus, 0, 0);
            root.Controls.Add(pnlInstall, 0, 1);
            root.Controls.Add(grpCfg, 0, 2);
            root.Controls.Add(btnFlow, 0, 3);
            root.Controls.Add(tabs, 0, 4);
            Controls.Add(root);
        }

        /// <summary>
        /// 处理窗口消息，在 Windows 任务栏重建或开机就绪时自动恢复系统托盘图标
        /// </summary>
        /// <param name="m">Windows 消息结构体</param>
        protected override void WndProc(ref Message m)
        {
            if (m.Msg == wmTaskbarCreated && trayIcon != null)
            {
                trayIcon.Visible = false;
                trayIcon.Visible = true;
            }
            base.WndProc(ref m);
        }

        private void BuildTray()
        {
            trayMenu = new ContextMenuStrip();
            trayMenu.Items.Add("打开主面板", null, (s, e) => ShowMain());
            trayMenu.Items.Add("启停客户端", null, (s, e) => ToggleClient());
            menuAutoStart = new ToolStripMenuItem("开机自动启动") { Checked = IsAutoStartEnabled() };
            menuAutoStart.Click += (s, e) =>
            {
                bool next = !menuAutoStart.Checked;
                SetAutoStart(next);
                chkAutoStart.Checked = next;
                menuAutoStart.Checked = next;
            };
            trayMenu.Items.Add(menuAutoStart);
            trayMenu.Items.Add(new ToolStripSeparator());
            trayMenu.Items.Add("退出", null, (s, e) =>
            {
                allowClose = true;
                StopNodeClient();
                trayIcon.Visible = false;
                Application.Exit();
            });

            trayIcon = new NotifyIcon
            {
                Icon = GetStatusIcon(Color.Crimson),
                Text = "X-NPC: 正在初始化...",
                ContextMenuStrip = trayMenu,
                Visible = true
            };
            lastTrayColor = Color.Crimson;
            trayIcon.DoubleClick += (s, e) => ShowMain();
            Application.ApplicationExit += (s, e) => StopNodeClient();
            AppDomain.CurrentDomain.ProcessExit += (s, e) => StopNodeClient();
        }

        private async void InitializeEnvironmentAndStart()
        {
            await Task.Run(() => CleanupLegacyPm2AndTask());

            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe))
            {
                await DownloadPortableNodeAsync();
            }

            if (!string.IsNullOrEmpty(nodeExe))
            {
                if (string.IsNullOrWhiteSpace(txtVKey.Text))
                {
                    lblXnpsStatus.Text = "XNPS 服务端: 等待登录或填写密钥";
                    AppendLog("ℹ️ 尚未配置 VKey，请填写注册账号密码点击“登录获取”，或直接填写 VKey 后点“保存配置并重连”。");
                }
                else
                {
                    StartNodeClient();
                }
            }
        }

        private void CleanupLegacyPm2AndTask()
        {
            try
            {
                // 1. 仅当旧计划任务 \xnpc-client 存在且未禁用时，按需提权禁用一次（之后不再弹窗）
                string taskOut;
                int qCode;
                RunHiddenCmd("schtasks", "/Query /TN \"xnpc-client\" /FO LIST", out qCode, out taskOut);
                if (qCode == 0 && !string.IsNullOrEmpty(taskOut) && taskOut.IndexOf("Disabled", StringComparison.OrdinalIgnoreCase) < 0 && taskOut.IndexOf("已禁用", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    int dCode;
                    string dummy;
                    RunHiddenCmd("schtasks", "/Change /TN \"xnpc-client\" /DISABLE", out dCode, out dummy);
                    if (dCode != 0 && !Program.IsAdministrator())
                    {
                        try
                        {
                            var elev = new ProcessStartInfo
                            {
                                FileName = "schtasks",
                                Arguments = "/Change /TN \"xnpc-client\" /DISABLE",
                                UseShellExecute = true,
                                Verb = "runas",
                                WindowStyle = ProcessWindowStyle.Hidden
                            };
                            using (var p = Process.Start(elev))
                            {
                                p.WaitForExit(8000);
                                dCode = p.ExitCode;
                            }
                        }
                        catch { }
                    }
                    BeginInvoke(new Action(() => AppendLog(dCode == 0
                        ? "🧹 已自动禁用旧的后台计划任务 \\xnpc-client，改由本程序托管"
                        : "⚠️ 检测到旧计划任务 \\xnpc-client 未禁用（可取消了 UAC 提权）")));
                }

                // 2. 停止旧的 PM2 xnpc_client 进程
                string pm2Home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".pm2");
                if (Directory.Exists(pm2Home))
                {
                    int pCode;
                    string pm2Out;
                    RunHiddenCmd("cmd.exe", "/c set PM2_HOME=" + pm2Home + " && pm2 stop xnpc_client && pm2 delete xnpc_client && pm2 save", out pCode, out pm2Out);
                    if (pCode == 0)
                    {
                        BeginInvoke(new Action(() => AppendLog("🧹 已自动停止并清理后台旧 PM2 进程 (xnpc_client)")));
                    }
                }

                // 3. 检测是否仍有其他残留 node.exe 正在运行 xnpc_client.js
                int psCode;
                string psOut;
                RunHiddenCmd("powershell.exe", "-NoProfile -Command \"Get-CimInstance Win32_Process -Filter \\\"Name='node.exe'\\\" | Where-Object { $_.CommandLine -match 'xnpc_client\\.js' } | Select-Object -ExpandProperty ProcessId\"", out psCode, out psOut);
                if (!string.IsNullOrWhiteSpace(psOut))
                {
                    var pids = new List<string>();
                    foreach (var line in psOut.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        int pid;
                        if (int.TryParse(line.Trim(), out pid) && (nodeProc == null || pid != nodeProc.Id))
                        {
                            pids.Add(pid.ToString());
                        }
                    }
                    if (pids.Count > 0)
                    {
                        BeginInvoke(new Action(() => AppendLog("⚠️ 检测到本机已有其他 xnpc_client 进程 (PID: " + string.Join(",", pids) + ")，若使用相同密钥将导致互相踢下线！")));
                    }
                }
            }
            catch { }
        }

        private void RunHiddenCmd(string file, string args, out int exitCode, out string output)
        {
            exitCode = -1;
            output = "";
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = file,
                    Arguments = args,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (var p = Process.Start(psi))
                {
                    output = p.StandardOutput.ReadToEnd();
                    p.WaitForExit(5000);
                    exitCode = p.ExitCode;
                }
            }
            catch { }
        }

        private async Task DownloadPortableNodeAsync()
        {
            var pnl = prgInstall.Parent;
            pnl.Visible = true;
            lblInstallStatus.Text = "未检测到 Node.js，正在自动下载便携版运行时...";
            AppendLog("⬇ 未检测到 Node.js，正在下载: " + NodeDownloadUrl);

            string targetDir = Path.Combine(xnpcDir, "node");
            string zipPath = Path.Combine(Path.GetTempPath(), "xnpc_node_portable.zip");
            string extractTmp = Path.Combine(Path.GetTempPath(), "xnpc_node_extract");

            try
            {
                ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
                using (var wc = new WebClient())
                {
                    wc.DownloadProgressChanged += (s, e) =>
                    {
                        BeginInvoke(new Action(() =>
                        {
                            prgInstall.Value = Math.Min(90, e.ProgressPercentage);
                            lblInstallStatus.Text = string.Format("正在下载 Node.js 运行环境: {0}% ({1:F1} MB / {2:F1} MB)",
                                e.ProgressPercentage, e.BytesReceived / 1048576.0, e.TotalBytesToReceive / 1048576.0);
                        }));
                    };
                    await wc.DownloadFileTaskAsync(new Uri(NodeDownloadUrl), zipPath);
                }

                lblInstallStatus.Text = "下载完成，正在解压配置 Node.js...";
                prgInstall.Value = 95;
                await Task.Run(() =>
                {
                    if (Directory.Exists(extractTmp)) Directory.Delete(extractTmp, true);
                    ZipFile.ExtractToDirectory(zipPath, extractTmp);
                    Directory.CreateDirectory(targetDir);
                    foreach (var sub in Directory.GetDirectories(extractTmp))
                    {
                        string srcNode = Path.Combine(sub, "node.exe");
                        if (File.Exists(srcNode))
                        {
                            File.Copy(srcNode, Path.Combine(targetDir, "node.exe"), true);
                            break;
                        }
                    }
                    try { File.Delete(zipPath); } catch { }
                    try { Directory.Delete(extractTmp, true); } catch { }
                });

                nodeExe = Path.Combine(targetDir, "node.exe");
                prgInstall.Value = 100;
                lblInstallStatus.Text = "Node.js 环境配置完成！";
                AppendLog("✅ Node.js 自动配置完成: " + nodeExe);
                pnl.Visible = false;
            }
            catch (Exception ex)
            {
                lblInstallStatus.Text = "Node.js 下载失败: " + ex.Message;
                AppendLog("❌ Node.js 自动下载失败: " + ex.Message);
            }
        }

        private void ShowMain()
        {
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!allowClose && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                Hide();
                return;
            }
            StopNodeClient();
            try { if (trayIcon != null) trayIcon.Dispose(); } catch { }
            try { if (iconRed != null) iconRed.Dispose(); } catch { }
            try { if (iconBlue != null) iconBlue.Dispose(); } catch { }
            try { if (iconGreen != null) iconGreen.Dispose(); } catch { }
            base.OnFormClosing(e);
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);

        private Icon GetStatusIcon(Color c)
        {
            if (c == Color.LimeGreen) return iconGreen ?? (iconGreen = CreateStatusIcon(c));
            if (c == Color.DodgerBlue) return iconBlue ?? (iconBlue = CreateStatusIcon(c));
            return iconRed ?? (iconRed = CreateStatusIcon(c));
        }

        private Icon CreateStatusIcon(Color c)
        {
            using (var bmp = new Bitmap(16, 16))
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var br = new SolidBrush(c)) g.FillEllipse(br, 1, 1, 14, 14);
                using (var pen = new Pen(Color.White, 1.5f)) g.DrawEllipse(pen, 1, 1, 13, 13);
                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (var tmp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)tmp.Clone();
                    }
                }
                finally
                {
                    DestroyIcon(hIcon);
                }
            }
        }

        private void LoadConfigToUi()
        {
            string cfgFile = Path.Combine(xnpcDir, "config.json");
            if (!File.Exists(cfgFile))
            {
                var def = new Dictionary<string, object>
                {
                    { "VKey", "" },
                    { "xnps_address", "" },
                    { "npc_port", 6002 },
                    { "visitor_enabled", true }
                };
                File.WriteAllText(cfgFile, json.Serialize(def), new UTF8Encoding(false));
            }
            try
            {
                var cfg = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(cfgFile, Encoding.UTF8));
                txtServer.Text = cfg.ContainsKey("xnps_address") ? Convert.ToString(cfg["xnps_address"]) : "";
                txtPort.Text = cfg.ContainsKey("npc_port") ? Convert.ToString(cfg["npc_port"]) : "6002";
                txtVKey.Text = cfg.ContainsKey("VKey") ? Convert.ToString(cfg["VKey"]) : "";
                chkVisitor.Checked = !cfg.ContainsKey("visitor_enabled") || Convert.ToBoolean(cfg["visitor_enabled"]);
            }
            catch (Exception ex)
            {
                AppendLog("读取 config.json 失败: " + ex.Message);
            }
        }

        private void SaveConfigAndReload()
        {
            int port;
            if (!int.TryParse(txtPort.Text.Trim(), out port) || port <= 0 || port > 65535)
            {
                MessageBox.Show("端口格式无效", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            var cfg = new Dictionary<string, object>
            {
                { "VKey", txtVKey.Text.Trim() },
                { "xnps_address", txtServer.Text.Trim() },
                { "npc_port", port },
                { "visitor_enabled", chkVisitor.Checked }
            };
            File.WriteAllText(Path.Combine(xnpcDir, "config.json"), json.Serialize(cfg), new UTF8Encoding(false));
            AppendLog("已保存 config.json");

            if (isRunning && nodeProc != null && !nodeProc.HasExited)
            {
                nodeProc.StandardInput.WriteLine("{\"cmd\":\"reload\"}");
            }
            else
            {
                StartNodeClient();
            }
        }

        private class ClientItem
        {
            public string Name { get; set; }
            public string Key { get; set; }
            public override string ToString() { return Name; }
        }

        private string SendOneShotTcp(string line)
        {
            int port;
            if (!int.TryParse(txtPort.Text.Trim(), out port)) port = 6002;
            string host = txtServer.Text.Trim();
            IPAddress ipAddr;
            TcpClient client = IPAddress.TryParse(host, out ipAddr)
                ? new TcpClient(ipAddr.AddressFamily)
                : new TcpClient();
            using (client)
            {
                client.ReceiveTimeout = 5000;
                client.SendTimeout = 5000;
                client.Connect(host, port);
                using (var ns = client.GetStream())
                {
                    byte[] data = Encoding.UTF8.GetBytes(line + "\n");
                    ns.Write(data, 0, data.Length);
                    var sb = new StringBuilder();
                    var buf = new byte[4096];
                    int read;
                    while ((read = ns.Read(buf, 0, buf.Length)) > 0)
                    {
                        sb.Append(Encoding.UTF8.GetString(buf, 0, read));
                        if (sb.ToString().Contains("\n")) break;
                    }
                    return sb.ToString().Trim();
                }
            }
        }

        private string GetWebBaseUrl()
        {
            string host = txtServer != null ? txtServer.Text.Trim() : "";
            if (string.IsNullOrEmpty(host))
            {
                return "https://127.0.0.1:6001";
            }
            if (host.Contains(":") && !host.StartsWith("["))
            {
                host = "[" + host + "]";
            }
            return "https://" + host + ":6001";
        }

        private void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法打开浏览器: " + ex.Message, "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void FetchClientsByAccount()
        {
            string u = txtUser.Text.Trim();
            string p = txtPass.Text;
            if (string.IsNullOrEmpty(u) || string.IsNullOrEmpty(p))
            {
                MessageBox.Show("请输入注册的用户名和密码", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            try
            {
                string payload = json.Serialize(new Dictionary<string, object> { { "username", u }, { "password", p } });
                string resp = SendOneShotTcp("AUTH " + payload);
                if (resp.StartsWith("AUTH_OK "))
                {
                    var obj = json.Deserialize<Dictionary<string, object>>(resp.Substring(8));
                    var arr = obj["clients"] as System.Collections.ArrayList;
                    cmbClients.Items.Clear();
                    if (arr != null && arr.Count > 0)
                    {
                        foreach (Dictionary<string, object> c in arr)
                        {
                            cmbClients.Items.Add(new ClientItem
                            {
                                Name = Convert.ToString(c["client_name"]),
                                Key = Convert.ToString(c["client_key"])
                            });
                        }
                        cmbClients.SelectedIndex = 0;
                        AppendLog("✅ 账号 [" + u + "] 登录成功，已拉取 " + arr.Count + " 个客户端");
                    }
                    else
                    {
                        AppendLog("ℹ️ 账号 [" + u + "] 暂无客户端，请点击“新建客户端”");
                        MessageBox.Show("登录成功！当前账号下暂无客户端，请点击右侧“新建客户端”自动创建。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                }
                else
                {
                    string err = resp.StartsWith("AUTH_FAIL ") ? resp.Substring(10) : resp;
                    MessageBox.Show("登录失败: " + err, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("连接服务端失败: " + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void CreateClientByAccount()
        {
            string u = txtUser.Text.Trim();
            string p = txtPass.Text;
            if (string.IsNullOrEmpty(u) || string.IsNullOrEmpty(p))
            {
                MessageBox.Show("请先填写用户名和密码", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }
            try
            {
                string payload = json.Serialize(new Dictionary<string, object>
                {
                    { "username", u },
                    { "password", p },
                    { "clientName", Environment.MachineName }
                });
                string resp = SendOneShotTcp("CREATE_CLIENT " + payload);
                if (resp.StartsWith("CREATE_CLIENT_OK "))
                {
                    var c = json.Deserialize<Dictionary<string, object>>(resp.Substring(17));
                    var item = new ClientItem
                    {
                        Name = Convert.ToString(c["client_name"]),
                        Key = Convert.ToString(c["client_key"])
                    };
                    cmbClients.Items.Insert(0, item);
                    cmbClients.SelectedIndex = 0;
                    txtVKey.Text = item.Key;
                    AppendLog("🆕 已创建客户端 [" + item.Name + "] 并自动填入密钥");
                    SaveConfigAndReload();
                }
                else
                {
                    string err = resp.StartsWith("AUTH_FAIL ") ? resp.Substring(10) : resp;
                    MessageBox.Show("创建失败: " + err, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("创建客户端失败: " + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void ToggleClient()
        {
            if (isRunning) StopNodeClient();
            else StartNodeClient();
        }

        private void StartNodeClient()
        {
            if (string.IsNullOrEmpty(nodeExe))
            {
                AppendLog("❌ 缺少 Node.js 运行时。");
                return;
            }
            string script = Path.Combine(coreDir, "xnpc_client.js");
            if (!File.Exists(script))
            {
                AppendLog("❌ 未找到核心脚本: " + script);
                return;
            }
            StopNodeClient();

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + script + "\" --ipc",
                WorkingDirectory = xnpcDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                RedirectStandardInput = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["XNPC_CONFIG_PATH"] = Path.Combine(xnpcDir, "config.json");
            nodeProc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            nodeProc.OutputDataReceived += (s, e) => { if (!string.IsNullOrEmpty(e.Data)) SafeBeginInvoke(() => HandleIpcLine(e.Data)); };
            nodeProc.ErrorDataReceived += (s, e) => { if (!string.IsNullOrEmpty(e.Data)) SafeBeginInvoke(() => AppendLog("[ERR] " + e.Data)); };
            nodeProc.Exited += (s, e) => SafeBeginInvoke(() =>
            {
                isRunning = false;
                btnToggle.Text = "启动客户端";
                lblXnpsStatus.Text = "XNPS 服务端: 已停止";
                UpdateTrayVisual("disconnected", "idle", 0, 0);
            });

            try
            {
                nodeProc.Start();
                nodeProc.BeginOutputReadLine();
                nodeProc.BeginErrorReadLine();
                isRunning = true;
                btnToggle.Text = "停止客户端";
                AppendLog("▶ 已启动 xnpc_client.js (" + nodeExe + ")");
            }
            catch (Exception ex)
            {
                AppendLog("❌ 启动 Node.js 失败: " + ex.Message);
            }
        }

        private void StopNodeClient()
        {
            var proc = nodeProc;
            nodeProc = null;
            if (proc != null)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        try
                        {
                            proc.StandardInput.WriteLine("{\"cmd\":\"stop\"}");
                            proc.StandardInput.Flush();
                        }
                        catch { }
                        if (!proc.WaitForExit(600))
                        {
                            try { proc.Kill(); } catch { }
                            try
                            {
                                int dummyCode;
                                string dummyOut;
                                RunHiddenCmd("taskkill", "/F /T /PID " + proc.Id, out dummyCode, out dummyOut);
                            }
                            catch { }
                        }
                    }
                }
                catch { }
                try { proc.Dispose(); } catch { }
            }
            isRunning = false;
            if (btnToggle != null && !btnToggle.IsDisposed)
            {
                try { btnToggle.Text = "启动客户端"; } catch { }
            }
        }

        private void HandleIpcLine(string line)
        {
            try
            {
                var obj = json.Deserialize<Dictionary<string, object>>(line);
                if (!obj.ContainsKey("type")) return;
                string type = Convert.ToString(obj["type"]);
                if (type == "log")
                {
                    AppendLog("[" + obj["ts"] + "] " + obj["msg"]);
                }
                else if (type == "status")
                {
                    string xnps = Convert.ToString(obj["xnps"]);
                    string p2p = Convert.ToString(obj["p2p"]);
                    string ep = obj.ContainsKey("p2pEndpoint") ? Convert.ToString(obj["p2pEndpoint"]) : "";
                    string nat = obj.ContainsKey("nat") ? Convert.ToString(obj["nat"]) : "-";
                    int lat = obj.ContainsKey("latencyMs") ? Convert.ToInt32(obj["latencyMs"]) : 0;
                    long upBps = obj.ContainsKey("upBps") ? Convert.ToInt64(obj["upBps"]) : 0;
                    long downBps = obj.ContainsKey("downBps") ? Convert.ToInt64(obj["downBps"]) : 0;
                    long tUp = obj.ContainsKey("totalUp") ? Convert.ToInt64(obj["totalUp"]) : 0;
                    long tDown = obj.ContainsKey("totalDown") ? Convert.ToInt64(obj["totalDown"]) : 0;
                    int conns = obj.ContainsKey("activeConns") ? Convert.ToInt32(obj["activeConns"]) : 0;
                    int maps = obj.ContainsKey("mappingsCount") ? Convert.ToInt32(obj["mappingsCount"]) : 0;

                    lblXnpsStatus.Text = string.Format("XNPS 服务端: {0} ({1} ms)", xnps == "connected" ? "已连接" : xnps, lat);
                    lblP2pStatus.Text = string.Format("P2P 通道: {0} {1}", p2p == "connected" ? "直连成功" : (p2p == "relay" ? "云中转降级" : "待机"), ep);
                    lblNatEndpoint.Text = string.Format("公网 NAT: {0} | 本地代理: {1} 条", string.IsNullOrEmpty(nat) ? "-" : nat, maps);
                    lblRates.Text = string.Format("实时速率: ↑ {0}/s  ↓ {1}/s", FmtBytes(upBps), FmtBytes(downBps));
                    lblTotals.Text = string.Format("累计流量: ↑ {0}  ↓ {1}  | 活跃连接: {2}", FmtBytes(tUp), FmtBytes(tDown), conns);

                    UpdateTrayVisual(xnps, p2p, upBps, downBps);
                }
                else if (type == "mappings" && obj.ContainsKey("data") && dgvMappings != null)
                {
                    var arr = obj["data"] as System.Collections.ArrayList;
                    dgvMappings.Rows.Clear();
                    if (arr != null)
                    {
                        foreach (Dictionary<string, object> m in arr)
                        {
                            dgvMappings.Rows.Add(
                                m.ContainsKey("name") ? m["name"] : "",
                                m.ContainsKey("listen_port") ? m["listen_port"] : "",
                                string.Format("{0}:{1}", m.ContainsKey("target_host") ? m["target_host"] : "", m.ContainsKey("target_port") ? m["target_port"] : ""),
                                m.ContainsKey("protocol") ? m["protocol"] : "",
                                m.ContainsKey("peer_name") ? m["peer_name"] : "",
                                (m.ContainsKey("peer_online") && Convert.ToBoolean(m["peer_online"])) ? "在线" : "离线"
                            );
                        }
                    }
                }
                else if (type == "clients" && obj.ContainsKey("data") && dgvClients != null)
                {
                    var arr = obj["data"] as System.Collections.ArrayList;
                    dgvClients.Rows.Clear();
                    if (arr != null)
                    {
                        foreach (Dictionary<string, object> c in arr)
                        {
                            dgvClients.Rows.Add(
                                c.ContainsKey("id") ? c["id"] : 0,
                                c.ContainsKey("client_name") ? c["client_name"] : "",
                                c.ContainsKey("os_type") ? c["os_type"] : "unknown",
                                (c.ContainsKey("online") && Convert.ToBoolean(c["online"])) ? "在线" : "离线"
                            );
                        }
                    }
                    AppendLog("📋 已刷新客户端列表: " + (arr != null ? arr.Count : 0) + " 个");
                    UpdateRemoteButtons();
                }
                else if (type == "rdp_proxy_ready" && obj.ContainsKey("localPort"))
                {
                    int targetId = obj.ContainsKey("targetId") ? Convert.ToInt32(obj["targetId"]) : 0;
                    int localPort = Convert.ToInt32(obj["localPort"]);
                    activeRdForm = new RemoteDesktopForm(targetId, pendingRdpClientName, localPort, pendingRdpSettings,
                        (p) => SendNodeIpc("{\"cmd\":\"close_rdp_proxy\",\"localPort\":" + p + "}"));
                    activeRdForm.Show();
                }
                else if (type == "remote_mode" && obj.ContainsKey("mode"))
                {
                    string mode = Convert.ToString(obj["mode"]);
                    if (activeShellForm != null && !activeShellForm.IsDisposed) activeShellForm.UpdateTransportMode(mode);
                    if (activeRdForm != null && !activeRdForm.IsDisposed) activeRdForm.UpdateTransportMode(mode);
                }
                else if (type == "remote_fwd" && obj.ContainsKey("payload"))
                {
                    int fromId = obj.ContainsKey("fromId") ? Convert.ToInt32(obj["fromId"]) : 0;
                    string via = obj.ContainsKey("via") ? Convert.ToString(obj["via"]) : "";
                    if (!string.IsNullOrEmpty(via))
                    {
                        if (activeShellForm != null && !activeShellForm.IsDisposed) activeShellForm.UpdateTransportMode(via);
                        if (activeRdForm != null && !activeRdForm.IsDisposed) activeRdForm.UpdateTransportMode(via);
                    }
                    var payload = obj["payload"] as Dictionary<string, object>;
                    if (payload == null || !payload.ContainsKey("kind")) return;
                    string kind = Convert.ToString(payload["kind"]);
                    if (kind == "pty_out" && activeShellForm != null && !activeShellForm.IsDisposed)
                    {
                        activeShellForm.AppendPtyOutput(payload.ContainsKey("b64") ? Convert.ToString(payload["b64"]) : "");
                    }
                }
            }
            catch
            {
                AppendLog(line);
            }
        }

        private void UpdateRemoteButtons()
        {
            if (btnLinuxSh == null) return;
            bool online = false;
            string os = "";
            if (dgvClients != null && dgvClients.SelectedRows.Count > 0)
            {
                var row = dgvClients.SelectedRows[0];
                os = Convert.ToString(row.Cells["os_type"].Value).ToLower();
                online = Convert.ToString(row.Cells["online"].Value) == "在线";
            }
            btnLinuxSh.Enabled = online && os == "linux";
            btnWinCmd.Enabled = online && os == "windows";
            btnWinPs.Enabled = online && os == "windows";
            btnWinRd.Enabled = online && os == "windows";
        }

        private void SafeBeginInvoke(Action action)
        {
            if (IsDisposed || !IsHandleCreated) return;
            try { BeginInvoke(action); } catch { }
        }

        private void UpdateTrayVisual(string xnps, string p2p, long upBps, long downBps)
        {
            Color c = Color.Crimson;
            if (xnps == "connected")
                c = p2p == "connected" ? Color.LimeGreen : Color.DodgerBlue;
            if (c != lastTrayColor)
            {
                trayIcon.Icon = GetStatusIcon(c);
                lastTrayColor = c;
            }
            string tip = string.Format("X-NPC ({0}/{1})\n↑{2}/s ↓{3}/s", xnps, p2p, FmtBytes(upBps), FmtBytes(downBps));
            trayIcon.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        }

        private string FmtBytes(long b)
        {
            if (b >= 1048576) return (b / 1048576.0).ToString("F2") + " MB";
            if (b >= 1024) return (b / 1024.0).ToString("F1") + " KB";
            return b + " B";
        }

        private void AppendLog(string text)
        {
            if (txtLog.TextLength > 30000) txtLog.Clear();
            txtLog.AppendText(text + Environment.NewLine);
            WriteDailyLog(text);
        }

        private void WriteDailyLog(string text)
        {
            try
            {
                string logDir = Path.Combine(xnpcDir, "logs");
                Directory.CreateDirectory(logDir);
                string logFile = Path.Combine(logDir, "desktop-" + DateTime.Now.ToString("yyyy-MM-dd") + ".log");
                File.AppendAllText(logFile, string.Format("[{0:yyyy-MM-dd HH:mm:ss}] {1}{2}", DateTime.Now, text, Environment.NewLine));
                foreach (var f in Directory.GetFiles(logDir, "desktop-*.log"))
                {
                    if (File.GetCreationTime(f) < DateTime.Now.AddDays(-3)) File.Delete(f);
                }
            }
            catch { }
        }

        /// <summary>
        /// 查询当前是否已开启注册表开机自启
        /// </summary>
        /// <returns>已开启返回 true，否则返回 false</returns>
        private bool IsAutoStartEnabled()
        {
            return AutoStartHelper.IsAutoStartEnabled();
        }

        /// <summary>
        /// 开启或关闭注册表开机自启
        /// </summary>
        /// <param name="enable">true 表示开启，false 表示关闭</param>
        private void SetAutoStart(bool enable)
        {
            AutoStartHelper.SetAutoStart(enable);
        }

        private void SendNodeIpc(string jsonLine)
        {
            try
            {
                if (nodeProc != null && !nodeProc.HasExited)
                {
                    nodeProc.StandardInput.WriteLine(jsonLine);
                }
            }
            catch { }
        }

        private void SendRemoteFwd(int targetId, Dictionary<string, object> payload)
        {
            var msg = new Dictionary<string, object>
            {
                { "cmd", "remote_fwd" },
                { "targetId", targetId },
                { "payload", payload }
            };
            SendNodeIpc(json.Serialize(msg));
        }

        private void OpenRemoteShell(string shell)
        {
            if (dgvClients.SelectedRows.Count == 0) return;
            var row = dgvClients.SelectedRows[0];
            int id = Convert.ToInt32(row.Cells["id"].Value);
            string name = Convert.ToString(row.Cells["client_name"].Value);
            activeShellForm = new RemoteShellForm(id, name, shell, SendRemoteFwd);
            activeShellForm.Show();
        }

        private RdpSettings LoadRdpSettings()
        {
            try
            {
                string cfgFile = Path.Combine(xnpcDir, "config.json");
                if (File.Exists(cfgFile))
                {
                    var cfg = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(cfgFile, Encoding.UTF8));
                    return RdpSettings.FromDict(cfg);
                }
            }
            catch { }
            return new RdpSettings();
        }

        private void SaveRdpSettings(RdpSettings s)
        {
            try
            {
                string cfgFile = Path.Combine(xnpcDir, "config.json");
                var cfg = File.Exists(cfgFile)
                    ? json.Deserialize<Dictionary<string, object>>(File.ReadAllText(cfgFile, Encoding.UTF8))
                    : new Dictionary<string, object>();
                if (cfg == null) cfg = new Dictionary<string, object>();
                s.SaveToDict(cfg);
                File.WriteAllText(cfgFile, json.Serialize(cfg), new UTF8Encoding(false));
            }
            catch { }
        }

        private void OpenRemoteDesktop()
        {
            if (dgvClients.SelectedRows.Count == 0) return;
            using (var dlg = new RdpConfigDialog(LoadRdpSettings()))
            {
                if (dlg.ShowDialog(this) != DialogResult.OK) return;
                pendingRdpSettings = dlg.Result;
                SaveRdpSettings(pendingRdpSettings);
            }
            var row = dgvClients.SelectedRows[0];
            int id = Convert.ToInt32(row.Cells["id"].Value);
            pendingRdpClientName = Convert.ToString(row.Cells["client_name"].Value);
            SendNodeIpc(json.Serialize(new Dictionary<string, object> { { "cmd", "open_rdp_proxy" }, { "targetId", id } }));
        }
    }
}
