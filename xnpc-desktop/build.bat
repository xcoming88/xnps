@echo off
if not exist "%~dp0..\dist\xnpc\xnpc_client.js" (
    echo Missing obfuscated JS in dist\xnpc\! Run: node scripts\build_release.js
    exit /b 1
)
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize+ /target:winexe ^
  /out:"%~dp0XNPC-Desktop.exe" ^
  /r:System.Windows.Forms.dll ^
  /r:System.Drawing.dll ^
  /r:System.Web.Extensions.dll ^
  /r:System.IO.Compression.FileSystem.dll ^
  /r:Microsoft.CSharp.dll ^
  /resource:"%~dp0..\dist\xnpc\xnpc_client.js",xnpc_client.js ^
  /resource:"%~dp0..\dist\xnpc\p2p_manager.js",p2p_manager.js ^
  /resource:"%~dp0..\dist\xnpc\reliable_udp.js",reliable_udp.js ^
  /resource:"%~dp0assets\xterm.min.js",xterm.min.js ^
  /resource:"%~dp0assets\xterm.css",xterm.css ^
  "%~dp0Program.cs" "%~dp0AutoStartHelper.cs" "%~dp0RemoteShellForm.cs" "%~dp0RemoteDesktopForm.cs"
if %errorlevel% neq 0 (
    echo Build failed!
    exit /b 1
)
echo Build success: %~dp0XNPC-Desktop.exe
