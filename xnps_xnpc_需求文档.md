# X-NPS & X-NPC 核心架构规划方案 (X-Tunnel)

## 1. 核心目标
1. **高性能穿透**：基于 Node.js 原生 `net` 模块实现零拷贝数据转发。
2. **IP 透明性**：通过 **PROXY Protocol v1** 协议，透传原始访问者真实 IP。
3. **全协议兼容**：对 TCP、UDP、HTTP、WebSocket 实现全兼容透传。
4. **管理集成**：与现有的 `xnps_web_app` 数据库及其离线判定规则完全对齐。

---

## 2. 核心运维逻辑 (Operational Logic)

### 2.1 心跳与离线判定 (Heartbeat)
- **频率**：Client 每 **30 秒** 发送一次 `PING`。
- **服务端处理**：更新 `npc_client.last_heartbeat` 为当前时间，并回发 `PONG`。
- **离线判定规则**（对齐 Web 端）：
  - `last_heartbeat` 超过 **90 秒** 未更新，Web 界面判定为离线。
  - 控制连接断开时，服务端立即将 `status` 设为 `0`。

### 2.2 自动重连机制 (Auto Reconnect)
- **策略**：当 Client 与 Server 断开时，立即触发重连循环。
- **间隔**：
  - 第 1-5 次：每 5 秒重试。
  - 5 次以后：每 30 秒重试。
  - **原则**：始终重试，永不放弃，直到连接成功。

### 2.3 隧道技术方案说明 (Tunneling)
- **模式**：控制流长连接 + 数据流按需专线。
- **随时访问实现**：为了实现“无需等待、随时中转”，Server 会维护一个 **预连接池**。客户端上线后会预先建立 2-3 条空闲隧道待命，确保用户访问时瞬间配对。

---

## 3. 功能模块详细方法规划

### [SERVER] XNPS
#### xnps_server.js
- `handleHeartbeat()`: 处理 PING 指令，更新 DB 状态。
- `cleanupResources(clientId)`: **优雅回收**。当客户端离线，关闭所有代理端口监听器。

#### tunnel_manager.js
- `logTraffic(clientId, bytesIn, bytesOut)`: **流量统计**。累计数据并异步写入 `traffic_stats` 表。

### [CLIENT] XNPC
#### xnpc_client.js
- `startHeartbeat()`: 开启 30s 定时心跳。
- `reconnectManager()`: 负责断线后的避退重连逻辑。

---

## 4. 关键技术点确认
1. **数据库对齐**: 确保 `user_id` 和 `npc_client_id` 在统计和映射中正确关联。
2. **IP 透明性**: 使用 PROXY TCP4 格式。
3. **加密**: 通信保持**明文传输**，追求极致转发速度。

---

## 5. 网速测试 (SpeedTest) - 待实现
为了监控链路质量，系统需提供端到端的网速测试功能。

### 5.1 方向定义 (从访问者角度)
*   **上传 (Upload)**: 指访问者向内网服务器发送数据的能力。
    *   *逻辑流*: 访问者 -> XNPS -> XNPC。
    *   *测速实现*: XNPS 生成随机数据发送 -> XNPC 接收并确认。
*   **下载 (Download)**: 指访问者从内网服务器获取数据的能力。
    *   *逻辑流*: XNPC -> XNPS -> 访问者。
    *   *测速实现*: XNPC 生成随机数据发送 -> XNPS 接收并统计。

### 5.2 技术实现
*   **专用隧道**: 测速需在 6002 端口开启独立的 TCP 连接（专用测速隧道），严禁占用控制通道。
*   **调度中心**: Web 后台下发指令至 XNPS，由 XNPS 调度 XNPC 建立测速链接。
*   **非阻塞**: 测速过程不应影响心跳检测及其他正在进行的穿透业务数据。
*   **结果统计**: XNPS 统计字节流并计算平均 Mbps。

---

## 6. P2P 直连方案（UDP 打洞 + KCP 传输 + 自动降级） - 规划中

为减少对云服务器带宽的依赖、降低端到端延迟，在两端均部署 `xnpc` 的场景下，引入 **“先打洞、再传输、最后自动降级”** 的 P2P 直连机制，同时完全兼容现有的云服务器中转模式。

### 6.1 接入模式与域名透明切换
1. **无 `xnpc` 的普通访问端**：直接连接公网域名（如 `your-domain.com:25432` 或 `db.your-domain.com:25432`），由云服务器直接中转（原有逻辑不变）。
2. **有 `xnpc` 的客户端**：
   - **标准模式**：本地业务软件连接 `127.0.0.1:<listen_port>`，由本地 `xnpc` 接管转发。
   - **透明域名模式（可选）**：使用独立业务子域名（如 `db.your-domain.com`），`xnpc` 启动时在本地 `hosts` 将该子域名临时指向 `127.0.0.1`（退出时清理）；业务软件仍统一填写 `db.your-domain.com:25432`，有客户端时自动走本机 `xnpc`（优先 P2P，失败降级云中转），无客户端时走公网 DNS 云中转。

### 6.2 第一步：UDP 打洞与信令协调
- **端口复用**：`xnps` 复用 `6002`（`npc_port`）同时监听 **UDP `6002`**，不占用 `6003`（stock）、`6004`（xync）等业务映射端口，也无需额外放行新端口号。
- **NAT 地址探测与保活**：`xnpc` 绑定固定本地 UDP 端口，每 **20 秒**向 `xnps:6002` 发送 `UDP_PING <VKey>`；`xnps` 记录其公网 `(udpIp, udpPort)` 并回传 `UDP_PONG <udpIp> <udpPort>`。
- **候选地址（Candidates）**：`xnpc` 收集三类地址用于并发探测，按优先级排序：**同局域网 IPv4 > 公网 IPv6 > 公网 NAT IPv4:Port**。
- **打洞流程**：
  1. 访问端 `xnpc` 通过 TCP `6002` 发送 `P2P_REQ <mappingId>`。
  2. `xnps` 通过 TCP `6002` 向双方下发对端候选地址 `P2P_OFFER <peerCandidates>`。
  3. 双方使用同一本地 UDP Socket 并发向对端所有候选地址发送 `P2P_HELLO <token>`（每 200ms 一轮，持续 3 秒），收到后回复 `P2P_HELLO_ACK`，锁定最先连通的最优通道。

### 6.3 第二步：KCP 可靠传输与多路复用
- **KCP 可靠层**：在打通的 UDP 通道上运行 **KCP** 协议（负责丢包重传、有序交付、拥塞控制），使 UDP 通道能够稳定承载数据库、SSH、RDP 等 TCP 业务。
- **流复用（Mux）**：两台 `xnpc` 之间只需建立一条 KCP 隧道，通过 9 字节帧头 `[streamId:4B][cmd:1B][length:4B][payload]` 实现多连接复用（`OPEN=1` / `DATA=2` / `CLOSE=3`）。
- **流量统计对齐**：目标端 `xnpc` 定期随 `PING` 心跳上报 `P2P_STATS <mappingId> <bytesIn> <bytesOut>`，由 `xnps` 写入 `traffic_stats` 表。

### 6.4 第三步：自动降级与恢复（Relay Fallback）
- **3 秒超时降级**：若 3 秒内 P2P 打洞未成功（如双端对称型 NAT），访问端 `xnpc` 自动降级为普通 TCP 连接云服务器真实 IP（如 `your-server-domain.com:25432`）走云中转，保证 100% 可用。
- **后台重探**：降级后现有连接保持不断开；后台低频（如每 60 秒）重探一次 P2P，打洞恢复后新建立的连接自动切回直连。

---

## 7. Windows 桌面托盘客户端（EXE）方案 - 规划中

为解决当前 Windows 下 `xnpc` 后台静默运行（`pm2` + 计划任务）无法直观查看连接状态、速率与修改配置的问题，规划新增 **Windows 桌面托盘客户端（`XNPC-Desktop.exe`）**，同时**保留 `node xnpc_client.js` 独立运行能力**（供 Linux 服务器及命令行使用）。

### 7.1 架构设计（UI 壳 + Node 核心解耦）
- **核心解耦**：`xnpc_client.js` 保持纯 Node.js 核心，新增可选的本地 IPC 通道（`--ipc` 模式，通过 `127.0.0.1` WebSocket/HTTP 或 `stdio` JSON 事件流）向上层汇报状态、速率与日志，并接收启停、重连与配置重载指令。
- **Windows EXE 端**：推荐使用 **Tauri / C# (WPF/WinForms) / Electron** 打包为桌面程序，负责：
  1. **自动环境与配置管理**：自动检测本机 Node.js（或内置便携版 `node.exe`），引导/生成 `config.json`（`xnps_address`、`npc_port`、`VKey`、UDP 端口等），并一键托管启动/停止 `xnpc_client.js`（替代手工配置 `pm2` 与计划任务）。
  2. **系统托盘（右下角图标）**：
     - 图标状态指示：绿色（已连 `xnps` 且 P2P 直连就绪）、蓝色（已连 `xnps` / 云中转）、红色（断开/重连中）。
     - 右键菜单：打开主面板、连接/断开、开机自启开关（写入当前用户启动项）、打开日志、安全退出（退出时自动停止 `xnpc` 并清理临时 `hosts`）。
  3. **实时状态监控面板**：
     - `XNPS` 服务端连接状态与最近心跳延迟（ms）。
     - P2P 打洞状态（`直连 P2P` / `云中转降级` / `未连接`、对端 IP:Port、NAT 提示）。
     - **实时传输速率**（上传/下载 `KB/s` 或 `Mbps`）、累计流量、当前活跃连接数。
  4. **参数设置与日志查看**：可视化修改连接密钥 `VKey`、服务端地址与端口，保存后平滑重启 `xnpc_client.js`；内置实时滚动日志面板，便于排查连接与打洞问题。

---

## 8. 多用户注册与客户端账号认证方案

为将系统从单人专用升级为通用多租户服务，支持不同用户自助注册并隔离管理各自的客户端与端口映射：

### 8.1 Web 端用户注册与数据隔离
- **自助注册**：登录弹窗新增「注册账号」入口（`userHandler.register`），校验用户名（3~32 位字母/数字/下划线）与密码（≥ 6 位），检查重名后写入 `"user"` 表并自动登录。
- **租户隔离**：所有 `npc_client`、`port_mapping`、`access_log`、`traffic_stats`、`ddns` 均通过 `user_id` 严格隔离，用户仅能查看与操作自己名下的客户端及映射规则（`listen_port` 全局唯一避免冲突）。

### 8.2 客户端账号登录与自动拉取密钥
- **服务端协议扩展 (`xnps_server.js`)**：在 `6002` 控制端口新增未绑定密钥前的账号指令：
  - `AUTH <username> <password>`：校验 `"user"` 表账号密码，返回该用户名下全部客户端列表（`id`、`client_name`、`client_key`、`status`）。
  - `CREATE_CLIENT <username> <password> <clientName>`：校验账号后直接在服务端创建新客户端并生成 32 位 `VKey` 返回。
- **Windows EXE / Node 客户端**：
  - 桌面端支持填写「用户名 + 密码」一键登录拉取名下客户端列表（或直接新建客户端），自动填充 `VKey` 并保存 `config.json` 连接上线；同时保留直接填写 `VKey` 的兼容方式。
  - 无头 Node 客户端在 `config.json` 配置 `username` / `password` 且 `VKey` 为空时，启动自动认证并获取/创建本机客户端 `VKey`。

---
*方案已对齐现有数据库与 Web 端逻辑，请审核。*
