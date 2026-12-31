# X-Tunnel (X-NPS & X-NPC)

[中文文档](./README_ZH.md) | [Back to Home](./README.md)

**X-Tunnel** is a high-performance intranet penetration system built with Node.js and PostgreSQL. It supports **multi-user isolation, P2P UDP hole punching with automatic cloud relay fallback, DDNS, and automated SSL certificate management**, with both a **single-file Windows tray client** and a **lightweight Linux client**.

---

## Key Features

- **P2P Direct Connection + Seamless Cloud Relay Fallback**
  - Clients gather all local IPv4/IPv6 interface addresses plus the server-observed public UDP endpoint and punch concurrently (first reachable path wins).
  - Reliable UDP layer (ARQ retransmission + stream multiplexing) carries TCP traffic directly; automatically falls back to TCP cloud relay after 3 seconds under strict symmetric NAT.
- **Multi-User Isolation & Security Hardening**
  - Self-service user registration, `crypto.scrypt` per-user salted password hashing, and HMAC-SHA256 signed session cookies.
  - Strict `user_id` isolation across clients, port mappings, DDNS credentials, SSL certificates, access logs, traffic stats, and speed tests.
  - Admin role (`is_admin = 1`) protects global server settings and ports `80`/`443`; scoped client reload refreshes only affected listeners without disconnecting other users.
- **Global Port Conflict Detection**
  - Enforces reserved system ports, cross-user global uniqueness (backed by a PostgreSQL `UNIQUE` index), and live TCP/UDP port binding probes without exposing other users' rule names.
- **Windows Tray Client & Linux Client**
  - `XNPC-Desktop.exe` is a zero-dependency single-file Windows tray app with auto Node.js download, account login/client creation, autostart, and color-coded tray indicator (Green = P2P Direct, Blue = Connected/Relay, Red = Disconnected).
  - Linux client includes interactive `node setup.js` wizard and PM2 support.
- **DDNS & Automated SSL Certificates**
  - Aliyun DNS & DNS.HE DDNS with reverse public-reachability probing (prevents reporting unreachable NAT addresses).
  - Let's Encrypt & ZeroSSL ACME issuance (auto DNS-01 or manual TXT), 30-day auto-renewal, multi-format ZIP download (PEM / Nginx / Apache), and SSRF-protected SSH auto-deployment.

---

## Repository Layout

```text
xnps/
├── xnps/                  # Core tunnel server (control channel, pairing, P2P UDP signaling, DDNS)
├── xnpc/                  # Cross-platform Node.js client (P2P manager, reliable UDP, Visitor proxy)
├── xnpc-desktop/          # Windows C# WinForms tray wrapper & build script
├── web/
│   ├── db/                # PostgreSQL table schemas & init scripts
│   ├── html/apps/xnps/    # Web dashboard UI & help center
│   └── server/apps/xnps/  # Web API handlers & config example
└── scripts/
    └── build_release.js   # Release bundling script
```

---

## Quick Start

### 1. Prerequisites
- **Server**: Node.js 18+, PostgreSQL 13+, PM2 (recommended)
- **Firewall Ports**:
  - `6001/TCP`: Web management dashboard (HTTPS)
  - `6002/TCP`: Client control channel & relay data tunnel
  - `6002/UDP`: P2P hole-punching signaling & NAT endpoint discovery
  - Custom mapped service ports (recommended range `10000 - 49000`)

### 2. Database & Configuration
> Prebuilt packages (**`xnps-server.zip`** for Linux server, **`XNPC-Desktop.exe`** for Windows tray client, and **`xnpc-client.zip`** for Linux client) are available on [GitHub Releases](https://github.com/xcoming88/xnps/releases/latest).

1. Create a PostgreSQL database (e.g. `xnps`), copy `web/db/config.example.json` to `web/db/config.json`, and run `node web/db/create.js all` to create all 8 tables (or execute the SQL files in `web/db/xnps/sql/`).
2. Copy the example config and fill in your database settings and a strong random `cookie_secret`:
   ```bash
   cp web/server/apps/xnps/config.example.json web/server/apps/xnps/config.json
   ```
   > Generate a 64-char hex `cookie_secret`: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
3. Install dependencies:
   ```bash
   cd xnps && npm install
   cd ../web/server && npm install
   ```

### 3. Start Server
```bash
# Start core tunnel server
cd xnps && pm2 start xnps_server.js --name xnps_server

# Start web dashboard
cd ../web/server/apps/xnps && pm2 start xnps.js --name xnps_web
```
Visit `https://<your-server-address>:6001` to register. The first user (`id = 1`) is granted admin privileges (`is_admin = 1`).

### 4. Start Client
- **Windows**: Run `node scripts/build_release.js` from repo root, then run `xnpc-desktop/build.bat` to build `XNPC-Desktop.exe`. Launch it and sign in with your server address, port `6002`, and account credentials.
- **Linux**:
  ```bash
  cd xnpc
  cp config.example.json config.json   # or run: node setup.js
  pm2 start xnpc_client.js --name xnpc_client
  ```

---

## Accessing Internal Services

| Method | Best For | Example Address | Data Path |
| :--- | :--- | :--- | :--- |
| **Direct Public Domain** | Browsers / devices without XNPC | `your-server-domain.com:25432` | Cloud server relay |
| **XNPC Local Visitor Proxy** | Workstations / remote VMs (Recommended) | `127.0.0.1:25432` | **P2P UDP direct first**, falls back to relay after 3s |

> **Important**: Each machine running `XNPC-Desktop.exe` or `xnpc_client.js` must use its own unique client `VKey`. Sharing one `VKey` across two machines will cause them to kick each other offline in a loop.

---

## License

See [LICENSE](./LICENSE).
