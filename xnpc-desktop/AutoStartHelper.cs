using System;
using System.Diagnostics;
using System.Windows.Forms;
using Microsoft.Win32;

namespace XNpcDesktop
{
    /// <summary>
    /// 管理 Windows 注册表开机自启（以普通用户权限静默启动）及清理旧版计划任务
    /// </summary>
    public static class AutoStartHelper
    {
        public const string TaskName = "XNPC-Desktop-AutoStart";
        private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string AppStateKeyPath = @"Software\XNPC-Desktop";
        private const string AutoStartInitValueName = "AutoStartInitialized";
        private const string AppName = "XNPC-Desktop";

        /// <summary>
        /// 获取当前程序的开机自启命令行字符串（带 --minimized 参数）
        /// </summary>
        /// <returns>带引号的完整可执行文件路径与启动参数</returns>
        private static string GetRunCommand()
        {
            return string.Format("\"{0}\" --minimized", Application.ExecutablePath);
        }

        /// <summary>
        /// 检查当前用户注册表 Run 项中是否已启用开机自启
        /// </summary>
        /// <returns>已配置开机自启返回 true，否则返回 false</returns>
        public static bool IsAutoStartEnabled()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(AppName);
                    return val != null && !string.IsNullOrWhiteSpace(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>
        /// 通过当前用户注册表 Run 项开启或关闭开机自启（无需管理员权限）
        /// </summary>
        /// <param name="enable">true 表示写入开机自启，false 表示删除开机自启</param>
        /// <returns>操作成功返回 true，失败返回 false</returns>
        public static bool SetAutoStart(bool enable)
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true)
                    ?? Registry.CurrentUser.CreateSubKey(RunKeyPath))
                {
                    if (key == null) return false;
                    if (enable)
                    {
                        key.SetValue(AppName, GetRunCommand(), RegistryValueKind.String);
                    }
                    else
                    {
                        key.DeleteValue(AppName, false);
                    }
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>
        /// 检查旧版开机自启计划任务是否存在
        /// </summary>
        /// <returns>存在返回 true，不存在或查询失败返回 false</returns>
        public static bool IsLegacyTaskPresent()
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "schtasks.exe",
                    Arguments = string.Format("/Query /TN \"{0}\"", TaskName),
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (var p = Process.Start(psi))
                {
                    p.WaitForExit(3000);
                    return p.ExitCode == 0;
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>
        /// 清理旧版 Windows 计划任务（若普通权限删除失败，则按需请求一次 UAC 提权删除）
        /// </summary>
        /// <param name="log">用于输出处理结果的日志回调，可为 null</param>
        /// <returns>若原本存在计划任务且已成功删除返回 true，否则返回 false</returns>
        public static bool CleanupLegacyAutoStartTask(Action<string> log = null)
        {
            if (!IsLegacyTaskPresent()) return false;

            string args = string.Format("/Delete /TN \"{0}\" /F", TaskName);
            int code = RunSchtasks(args, false);
            if (code != 0 && !Program.IsAdministrator())
            {
                code = RunSchtasks(args, true);
            }

            if (log != null)
            {
                log(code == 0
                    ? "🧹 已清理旧版开机自启计划任务 (" + TaskName + ")"
                    : "⚠️ 检测到旧版计划任务 (" + TaskName + ") 清理失败（可能取消了 UAC 授权，可手动在任务计划程序中删除）");
            }
            return code == 0;
        }

        /// <summary>
        /// 程序启动时自动检查：清理旧版计划任务，并确保首次运行或迁移时写入注册表开机自启项
        /// </summary>
        /// <param name="log">用于输出迁移状态日志的回调，可为 null</param>
        public static void EnsureMigratedOnStartup(Action<string> log)
        {
            bool hadLegacyTask = CleanupLegacyAutoStartTask(log);
            bool initialized = IsAutoStartInitialized();

            if (hadLegacyTask || !initialized)
            {
                bool ok = SetAutoStart(true);
                MarkAutoStartInitialized();
                if (log != null)
                {
                    log(ok
                        ? "✅ 已配置注册表普通权限开机自启 (" + AppName + ")"
                        : "⚠️ 写入注册表开机自启项失败");
                }
            }
            else if (IsAutoStartEnabled())
            {
                // 若程序移动了目录，自动刷新注册表中的可执行文件路径
                RefreshRunPathIfChanged();
            }
        }

        /// <summary>
        /// 判断是否已完成过开机自启初始化标记，避免用户手动关闭自启后下次启动又被强制打开
        /// </summary>
        /// <returns>已初始化返回 true，否则返回 false</returns>
        private static bool IsAutoStartInitialized()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(AppStateKeyPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(AutoStartInitValueName);
                    return val != null && val.ToString() == "1";
                }
            }
            catch
            {
                return false;
            }
        }

        /// <summary>
        /// 记录已完成开机自启初始化标记
        /// </summary>
        private static void MarkAutoStartInitialized()
        {
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(AppStateKeyPath))
                {
                    if (key != null)
                    {
                        key.SetValue(AutoStartInitValueName, "1", RegistryValueKind.String);
                    }
                }
            }
            catch { }
        }

        /// <summary>
        /// 当开机自启已启用且当前程序路径与注册表不一致时，自动更新为最新路径
        /// </summary>
        private static void RefreshRunPathIfChanged()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, true))
                {
                    if (key == null) return;
                    string current = Convert.ToString(key.GetValue(AppName));
                    string expected = GetRunCommand();
                    if (!string.Equals(current, expected, StringComparison.OrdinalIgnoreCase))
                    {
                        key.SetValue(AppName, expected, RegistryValueKind.String);
                    }
                }
            }
            catch { }
        }

        /// <summary>
        /// 执行 schtasks.exe 命令并等待结束
        /// </summary>
        /// <param name="args">传递给 schtasks.exe 的命令行参数</param>
        /// <param name="elevate">是否通过 UAC 提权运行</param>
        /// <returns>进程退出码，异常时返回 -1</returns>
        private static int RunSchtasks(string args, bool elevate)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "schtasks.exe",
                    Arguments = args,
                    UseShellExecute = elevate,
                    CreateNoWindow = !elevate,
                    WindowStyle = elevate ? ProcessWindowStyle.Hidden : ProcessWindowStyle.Normal
                };
                if (elevate) psi.Verb = "runas";
                using (var p = Process.Start(psi))
                {
                    p.WaitForExit(8000);
                    return p.ExitCode;
                }
            }
            catch
            {
                return -1;
            }
        }
    }
}
