# X-Tunnel (X-NPS & X-NPC) 中文文档

[English Documentation](./README_EN.md) | [返回首页](./README.md)

**X-Tunnel** 是一套基于 Node.js 与 PostgreSQL 构建的高性能内网穿透系统，支持 **多用户自助注册隔离、P2P UDP 打洞直连、云中转自动降级、DDNS 动态域名解析、SSL 证书自动签发续期**，并提供 **Windows 单文件托盘客户端** 与 **Linux 轻量客户端**。

---

## 核心特性

- **P2P 打洞直连 + 云中转无缝降级**
  - 客户端自动收集本机全部 IPv4/IPv6 网卡地址及服务端探测到的公网 UDP 端点，并发打洞、先通先用。
  - 内置可靠 UDP（ARQ 重传 + 多路复用）承载 TCP 流量；若 3 秒内因对称 NAT 无法直连，自动无感降级为云服务器 TCP 中转。
- **多用户隔离与安全加固**
  - 支持用户自助注册，密码使用 `crypto.scrypt` 随机盐哈希存储，会话 Cookie 采用 HMAC-SHA256 签名校验（防伪造）。
  - 客户端、端口映射、DDNS 凭据、SSL 证书、访问日志、流量统计与测速会话严格按 `user_id` 隔离。
  - 区分管理员（`is_admin = 1`）与普通用户：系统全局配置及 `80`/`443` 端口仅管理员可用；增量重载仅刷新对应客户端，不踢断其他在线用户。
- **全局端口冲突检测**
  - 自动拦截系统配置保留端口、跨用户全局唯一性（含数据库唯一索引）以及服务器实时 TCP/UDP 端口占用探测；冲突提示不泄露其他用户的规则名称。
- **Windows 桌面托盘端 & Linux 客户端**
  - `XNPC-Desktop.exe` 单文件绿色运行，自动检测/下载便携版 Node.js，支持账号密码一键登录或创建客户端、开机无感自启、托盘状态指示灯（绿=P2P直连 / 蓝=已连接中转 / 红=断开）。
  - Linux 客户端支持交互式向导 `node setup.js` 与 PM2 后台托管。
- **域名解析（DDNS）与 SSL 证书管理**
  - 支持阿里云 DNS 与 DNS.HE；客户端上线后服务端反向探测是否公网可达，仅公网可达时才允许开启自动上报。
  - 内置 Let's Encrypt / ZeroSSL ACME 签发（支持自动 DNS-01 与手动 TXT 验证）、到期前 30 天自动续期、PEM/Nginx/Apache 多格式 ZIP 下载，以及带 SSRF 防护的 SSH 自动部署。

---

## 项目结构

```text
xnps/
├── xnps/                  # 服务端核心（控制通道、隧道配对、P2P UDP 信令、DDNS）
├── xnpc/                  # 跨平台 Node.js 客户端核心（P2P、可靠 UDP、Visitor 代理）
├── xnpc-desktop/          # Windows C# WinForms 托盘客户端源码与编译脚本
├── web/
│   ├── db/                # PostgreSQL 建表 SQL 与初始化脚本
│   ├── html/apps/xnps/    # Web 管理后台前端页面与使用帮助
│   └── server/apps/xnps/  # Web 管理后台 API 处理器与配置模板
└── scripts/
    └── build_release.js   # 客户端与服务端混淆打包脚本
```

---

## 快速部署

### 1. 环境要求
- **服务端**：Node.js 18+、PostgreSQL 13+、PM2（推荐）
- **防火墙放行端口**：
  - `6001/TCP`：Web 管理后台（HTTPS）
  - `6002/TCP`：客户端控制通道与中转隧道
  - `6002/UDP`：P2P 打洞信令与 NAT 公网端点探测
  - 自定义业务映射端口（建议 `10000 ~ 49000`）

### 2. 初始化数据库与配置文件
> 也可以直接前往 [GitHub Releases](https://github.com/xcoming88/xnps/releases/latest) 下载预打包好的 **`xnps-server.zip`**（服务端）、**`XNPC-Desktop.exe`**（Windows 托盘客户端）与 **`xnpc-client.zip`**（Linux 客户端）。

1. 在 PostgreSQL 中创建数据库（如 `xnps`），复制 `web/db/config.example.json` 为 `web/db/config.json` 后运行 `node web/db/create.js all` 一键建表（或手动导入 `web/db/xnps/sql/` 下全部 8 个 `.sql` 文件）。
2. 复制配置模板并填写真实数据库连接与随机 `cookie_secret`：
   ```bash
   cp web/server/apps/xnps/config.example.json web/server/apps/xnps/config.json
   ```
   > 建议为 `cookie_secret` 生成 64 位随机十六进制字符串：`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
3. 安装依赖：
   ```bash
   cd xnps && npm install
   cd ../web/server && npm install
   ```

### 3. 启动服务端
```bash
# 启动核心穿透服务端
cd xnps && pm2 start xnps_server.js --name xnps_server

# 启动 Web 管理后台
cd ../web/server/apps/xnps && pm2 start xnps.js --name xnps_web
```
首次启动后访问 `https://<你的服务器地址>:6001` 注册账号；首位管理员（`id = 1`）自动具备管理员权限（`is_admin = 1`）。

### 4. 部署客户端
- **Windows 客户端**：进入 `xnpc-desktop/` 执行 `build.bat`（需先在根目录运行 `node scripts/build_release.js` 生成嵌入脚本），双击运行生成的 `XNPC-Desktop.exe`，输入服务端地址、端口 `6002` 及账号密码登录即可。
- **Linux 客户端**：
  ```bash
  cd xnpc
  cp config.example.json config.json   # 或运行 node setup.js 交互式配置
  pm2 start xnpc_client.js --name xnpc_client
  ```

---

## 访问内网服务的方式

| 方式 | 适用场景 | 连接地址示例 | 传输路径 |
| :--- | :--- | :--- | :--- |
| **直连公网域名** | 未安装客户端的设备 / 浏览器 | `your-server-domain.com:25432` | 云服务器中转 |
| **通过 XNPC 本地代理** | 已安装客户端的电脑 / 虚拟机（推荐） | `127.0.0.1:25432` | **优先 P2P 直连**，3 秒失败自动降级云中转 |

> **注意**：每台设备必须使用各自独立的客户端（`VKey`），切勿多台设备共用同一个 `VKey`，否则会在服务端互相踢下线。

---

## 开源许可

本项目基于 [LICENSE](./LICENSE) 开源。
