using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace XNpcDesktop
{
    public class RdpSettings
    {
        public int Width = 1400;
        public int Height = 1050;
        public bool FullScreen = false;
        public bool MultiMon = false;
        public int Bpp = 16;

        public static RdpSettings FromDict(Dictionary<string, object> cfg)
        {
            var s = new RdpSettings();
            if (cfg == null) return s;
            try
            {
                if (cfg.ContainsKey("rdp_width")) s.Width = Convert.ToInt32(cfg["rdp_width"]);
                if (cfg.ContainsKey("rdp_height")) s.Height = Convert.ToInt32(cfg["rdp_height"]);
                if (cfg.ContainsKey("rdp_fullscreen")) s.FullScreen = Convert.ToBoolean(cfg["rdp_fullscreen"]);
                if (cfg.ContainsKey("rdp_multimon")) s.MultiMon = Convert.ToBoolean(cfg["rdp_multimon"]);
                if (cfg.ContainsKey("rdp_bpp")) s.Bpp = Convert.ToInt32(cfg["rdp_bpp"]);
            }
            catch { }
            return s;
        }

        public void SaveToDict(Dictionary<string, object> cfg)
        {
            if (cfg == null) return;
            cfg["rdp_width"] = Width;
            cfg["rdp_height"] = Height;
            cfg["rdp_fullscreen"] = FullScreen;
            cfg["rdp_multimon"] = MultiMon;
            cfg["rdp_bpp"] = Bpp;
        }
    }

    /// <summary>
    /// 远程桌面显示与颜色配置弹窗（高度 <= 500，保存至 config.json）
    /// </summary>
    public class RdpConfigDialog : Form
    {
        private static readonly Size[] Presets = new[]
        {
            new Size(640, 480), new Size(800, 600), new Size(1024, 768),
            new Size(1280, 720), new Size(1280, 1024), new Size(1366, 768),
            new Size(1400, 1050), new Size(1600, 900), new Size(1680, 1050),
            new Size(1920, 1080), new Size(0, 0)
        };
        private static readonly int[] BppValues = new[] { 15, 16, 24, 32 };

        public RdpSettings Result { get; private set; }
        private readonly TrackBar trkRes;
        private readonly Label lblRes;
        private readonly CheckBox chkMulti;
        private readonly ComboBox cmbBpp;

        public RdpConfigDialog(RdpSettings current)
        {
            Result = current ?? new RdpSettings();
            Text = "远程桌面显示配置";
            Size = new Size(440, 310);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterParent;
            Font = new Font("Microsoft YaHei UI", 9F);

            var grpDisp = new GroupBox { Text = "显示配置", Left = 12, Top = 10, Width = 400, Height = 138 };
            var lblTip = new Label { Text = "选择远程桌面的大小。将滑块拖动到最右边来使用全屏(S)。", Left = 12, Top = 22, Width = 376, AutoSize = false, Height = 20 };
            var lblMin = new Label { Text = "小", Left = 14, Top = 52, AutoSize = true };
            var lblMax = new Label { Text = "大", Left = 368, Top = 52, AutoSize = true };
            trkRes = new TrackBar { Left = 40, Top = 46, Width = 320, Minimum = 0, Maximum = Presets.Length - 1, TickFrequency = 1 };
            lblRes = new Label { Left = 12, Top = 90, Width = 376, TextAlign = ContentAlignment.MiddleCenter };
            chkMulti = new CheckBox { Text = "将我的所有监视器用于远程会话(U)", Left = 20, Top = 112, AutoSize = true, Checked = Result.MultiMon };
            grpDisp.Controls.AddRange(new Control[] { lblTip, lblMin, lblMax, trkRes, lblRes, chkMulti });

            var grpColor = new GroupBox { Text = "颜色", Left = 12, Top = 154, Width = 400, Height = 76 };
            var lblColor = new Label { Text = "选择远程会话的颜色深度(C):", Left = 14, Top = 20, AutoSize = true };
            cmbBpp = new ComboBox { Left = 14, Top = 42, Width = 240, DropDownStyle = ComboBoxStyle.DropDownList };
            cmbBpp.Items.AddRange(new object[] { "增强色(15 位)", "增强色(16 位)", "真彩色(24 位)", "最高质量(32 位)" });
            grpColor.Controls.AddRange(new Control[] { lblColor, cmbBpp });

            var btnOk = new Button { Text = "连接", Left = 246, Top = 238, Width = 78, Height = 26, DialogResult = DialogResult.OK };
            var btnCancel = new Button { Text = "取消", Left = 334, Top = 238, Width = 78, Height = 26, DialogResult = DialogResult.Cancel };
            AcceptButton = btnOk;
            CancelButton = btnCancel;

            trkRes.Value = FindPresetIndex(Result);
            UpdateResLabel();
            trkRes.ValueChanged += (s, e) => UpdateResLabel();

            int bIdx = Array.IndexOf(BppValues, Result.Bpp);
            cmbBpp.SelectedIndex = bIdx >= 0 ? bIdx : 1;

            btnOk.Click += (s, e) =>
            {
                Size p = Presets[trkRes.Value];
                Result.FullScreen = (p.Width == 0);
                if (!Result.FullScreen) { Result.Width = p.Width; Result.Height = p.Height; }
                Result.MultiMon = chkMulti.Checked;
                Result.Bpp = BppValues[cmbBpp.SelectedIndex >= 0 ? cmbBpp.SelectedIndex : 1];
            };

            Controls.AddRange(new Control[] { grpDisp, grpColor, btnOk, btnCancel });
        }

        private int FindPresetIndex(RdpSettings s)
        {
            if (s.FullScreen) return Presets.Length - 1;
            for (int i = 0; i < Presets.Length - 1; i++)
            {
                if (Presets[i].Width == s.Width && Presets[i].Height == s.Height) return i;
            }
            return 6; // 1400x1050
        }

        private void UpdateResLabel()
        {
            Size p = Presets[trkRes.Value];
            lblRes.Text = p.Width == 0 ? "全屏" : string.Format("{0} x {1} 像素", p.Width, p.Height);
        }
    }

    /// <summary>
    /// 托管 Windows 系统自带 mstscax.dll RDP ActiveX 控件（无需第三方 DLL）
    /// </summary>
    public class RdpAxHost : AxHost
    {
        public RdpAxHost() : base("A3BC03A0-041D-42E3-AD22-882B7865C9C5") { }

        public void ConnectRdp(int localPort, int width, int height, RdpSettings cfg)
        {
            dynamic ocx = GetOcx();
            int w = Math.Max(640, width);
            int h = Math.Max(480, height);
            ocx.Server = "127.0.0.1";
            ocx.DesktopWidth = w;
            ocx.DesktopHeight = h;
            ocx.ColorDepth = cfg != null ? cfg.Bpp : 16;
            try
            {
                ocx.AdvancedSettings2.RDPPort = localPort;
                ocx.AdvancedSettings7.EnableCredSspSupport = true;
                ocx.AdvancedSettings8.SmartSizing = false;
                if (cfg != null && cfg.MultiMon) ocx.AdvancedSettings8.UseMultimon = true;
            }
            catch { }
            ocx.Connect();
        }

        public void ResizeRdp(int width, int height)
        {
            try
            {
                dynamic ocx = GetOcx();
                if (ocx.Connected == 0) return;
                uint w = (uint)Math.Max(640, width);
                uint h = (uint)Math.Max(480, height);
                try
                {
                    ocx.UpdateSessionDisplaySettings(w, h, w, h, 0u, 100u, 100u);
                }
                catch
                {
                    ocx.Reconnect(w, h);
                }
            }
            catch { }
        }

        public void DisconnectRdp()
        {
            try
            {
                dynamic ocx = GetOcx();
                if (ocx.Connected != 0) ocx.Disconnect();
            }
            catch { }
        }
    }

    /// <summary>
    /// 自研远程桌面窗口（按配置长宽比启动，支持拖拽自适应分辨率）
    /// </summary>
    public class RemoteDesktopForm : Form
    {
        private readonly string baseTitle;
        private readonly int localPort;
        private readonly RdpSettings rdpCfg;
        private readonly Action<int> onCloseProxy;
        private readonly RdpAxHost rdpHost;
        private readonly Timer resizeTimer;
        private bool isConnected = false;

        public RemoteDesktopForm(int clientId, string clientName, int port, RdpSettings cfg, Action<int> closeProxyFn)
        {
            localPort = port;
            rdpCfg = cfg ?? new RdpSettings();
            onCloseProxy = closeProxyFn;

            baseTitle = string.Format("远程桌面 - {0}", clientName);
            Text = baseTitle;
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9F);

            if (rdpCfg.FullScreen)
            {
                WindowState = FormWindowState.Maximized;
                Size = new Size(1024, 500);
            }
            else
            {
                Rectangle wa = Screen.PrimaryScreen.WorkingArea;
                double ratio = (double)rdpCfg.Width / Math.Max(1, rdpCfg.Height);
                int cw = Math.Min(rdpCfg.Width, wa.Width - 40);
                int ch = (int)Math.Round(cw / ratio);
                if (ch > wa.Height - 60)
                {
                    ch = wa.Height - 60;
                    cw = (int)Math.Round(ch * ratio);
                }
                ClientSize = new Size(Math.Max(640, cw), Math.Max(420, ch));
            }

            rdpHost = new RdpAxHost { Dock = DockStyle.Fill };
            Controls.Add(rdpHost);

            resizeTimer = new Timer { Interval = 350 };
            resizeTimer.Tick += (s, e) =>
            {
                resizeTimer.Stop();
                if (isConnected) rdpHost.ResizeRdp(ClientSize.Width, ClientSize.Height);
            };

            Shown += (s, e) =>
            {
                try
                {
                    int initW = rdpCfg.FullScreen ? ClientSize.Width : rdpCfg.Width;
                    int initH = rdpCfg.FullScreen ? ClientSize.Height : rdpCfg.Height;
                    if (!rdpCfg.FullScreen && (ClientSize.Width < rdpCfg.Width || ClientSize.Height < rdpCfg.Height))
                    {
                        initW = ClientSize.Width;
                        initH = ClientSize.Height;
                    }
                    rdpHost.ConnectRdp(localPort, initW, initH, rdpCfg);
                    isConnected = true;
                }
                catch (Exception ex)
                {
                    MessageBox.Show("启动内嵌 RDP 失败: " + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            };

            SizeChanged += (s, e) =>
            {
                if (!isConnected || WindowState == FormWindowState.Minimized) return;
                resizeTimer.Stop();
                resizeTimer.Start();
            };

            FormClosing += (s, e) =>
            {
                resizeTimer.Stop();
                isConnected = false;
                rdpHost.DisconnectRdp();
                if (onCloseProxy != null) onCloseProxy(localPort);
            };
        }

        public void UpdateTransportMode(string mode)
        {
            if (IsDisposed) return;
            string tag = mode == "local" ? " [本机直连]" : (mode == "p2p" ? " [P2P 直连]" : " [云中转]");
            if (Text != baseTitle + tag) Text = baseTitle + tag;
        }
    }
}
