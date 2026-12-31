# X-Tunnel (X-NPS & X-NPC)

<p align="center">
  <b>High-Performance Multi-User Intranet Penetration System with P2P UDP Hole Punching, Auto Relay Fallback, DDNS & SSL Certificate Management</b><br/>
  <b>支持多用户隔离、P2P UDP 打洞直连、云中转自动降级、动态域名解析（DDNS）与 SSL 证书自动签发的内网穿透系统</b>
</p>

<p align="center">
  <a href="./README_ZH.md">中文文档 (Chinese)</a> |
  <a href="./README_EN.md">English Documentation</a> |
  <a href="https://github.com/xcoming88/xnps/releases/latest">Downloads / 下载安装包</a>
</p>

---

## Downloads / 安装包下载

Visit [GitHub Releases](https://github.com/xcoming88/xnps/releases/latest) to download prebuilt packages:
- **Linux Server / 服务端**: `xnps-server.zip` (includes `xnps_server`, Web dashboard, and PostgreSQL schema SQL)
- **Windows Client / Windows 客户端**: `XNPC-Desktop.exe` (single-file tray app)
- **Linux Client / Linux 客户端**: `xnpc-client.zip` (Node.js client + interactive `setup.js`)

---

## Highlights / 核心特性

- **P2P Direct + Auto Relay Fallback / P2P 打洞直连与自动降级**：Dual-stack IPv4/IPv6 UDP hole punching with reliable ARQ + stream multiplexing; automatically falls back to cloud TCP relay within 3 seconds if symmetric NAT blocks direct P2P.
- **Multi-User Isolation & RBAC / 多用户完全隔离与权限控制**：Self-service registration, `scrypt` salted password hashing, HMAC-SHA256 signed cookies, strict per-user isolation across clients, port mappings, DDNS, SSL certs, logs, and traffic stats; admin role (`is_admin`) gates global settings and ports `80`/`443`.
- **Global Port Conflict Detection / 全局端口冲突校验**：Validates reserved system ports, global DB uniqueness (`UNIQUE` index), and live TCP/UDP bind probing without leaking other users' rule names.
- **Windows Tray Desktop Client & Linux Client / 跨平台客户端**：Zero-dependency single-file Windows tray app (`XNPC-Desktop.exe` with auto Node.js bootstrap, real-time traffic/P2P status, remote desktop/shell) and lightweight Linux/Node.js CLI client (`xnpc_client.js`).
- **DDNS & SSL ACME Automation / 域名解析与证书管理**：Built-in Aliyun DNS / DNS.HE DDNS with public-reachability probing, plus Let's Encrypt / ZeroSSL ACME auto-issuance, auto-renewal, ZIP export, and SSRF-protected SSH deployment.

---

## Components / 核心组件

| Component | Path | Description |
| :--- | :--- | :--- |
| **XNPS Server** | `xnps/` | Core TCP/UDP tunnel server, P2P signaling (`6002`), traffic & access logging, DDNS trigger |
| **Web Dashboard** | `web/` | HTTPS management UI (`6001`) for users, clients, port mappings, DDNS, SSL certs, logs & speed test |
| **XNPC Client (Node.js)** | `xnpc/` | Cross-platform client supporting Visitor P2P proxy, reliable UDP mux, and relay fallback |
| **XNPC Desktop (Windows)** | `xnpc-desktop/` | Lightweight C# WinForms tray wrapper around `xnpc_client.js` |

See [中文文档](./README_ZH.md) or [English Documentation](./README_EN.md) for full deployment and usage instructions.
