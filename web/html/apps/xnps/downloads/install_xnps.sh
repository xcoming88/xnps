#!/usr/bin/env bash
set -e

BASE_URL="${XNPS_BASE_URL:-https://your-server-domain.com:6001/html/apps/xnps/downloads}"
INSTALL_DIR="$(pwd)"

echo "========================================"
echo "  X-NPS 服务端一键安装 (目录: $INSTALL_DIR)"
echo "========================================"

if [ ! -r /dev/tty ]; then
  echo "❌ 需要交互式终端输入数据库连接信息，请在 SSH 终端中直接执行"
  exit 1
fi

echo "请先提供已就绪的 PostgreSQL 数据库连接信息（若无可用数据库将中止安装）："
read -rp "  数据库主机 [127.0.0.1]: " DB_HOST < /dev/tty
DB_HOST="${DB_HOST:-127.0.0.1}"
read -rp "  数据库端口 [5432]: " DB_PORT < /dev/tty
DB_PORT="${DB_PORT:-5432}"
read -rp "  数据库账号 [postgres]: " DB_USER < /dev/tty
DB_USER="${DB_USER:-postgres}"
read -rsp "  数据库密码: " DB_PASS < /dev/tty
echo ""
read -rp "  目标库名 [xnps]: " DB_NAME < /dev/tty
DB_NAME="${DB_NAME:-xnps}"

echo "🔍 正在检测数据库网络连通性 ($DB_HOST:$DB_PORT)..."
if ! timeout 4 bash -c ">/dev/tcp/$DB_HOST/$DB_PORT" 2>/dev/null; then
  echo "❌ 无法连接到 PostgreSQL ($DB_HOST:$DB_PORT)，请先安装并启动数据库后再运行本脚本！"
  exit 1
fi

for cmd in curl unzip tar; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "📦 正在安装 $cmd..."
    (apt-get update -qq && apt-get install -y -qq "$cmd") || (yum install -y -q "$cmd") || {
      echo "❌ 请先手动安装 $cmd"; exit 1;
    }
  fi
done

ensure_nodejs() {
  local need_install=0
  if ! command -v node >/dev/null 2>&1; then
    need_install=1
  else
    local major
    major="$(node -v | sed 's/^v//' | cut -d. -f1)"
    if [ "${major:-0}" -lt 16 ]; then
      echo "⚠️  当前 Node.js 版本过低 ($(node -v))，需要 v16+，将自动更新..."
      need_install=1
    fi
  fi

  if [ "$need_install" -eq 1 ]; then
    local arch node_arch="x64"
    arch="$(uname -m)"
    case "$arch" in
      x86_64|amd64) node_arch="x64" ;;
      aarch64|arm64) node_arch="arm64" ;;
      *) echo "❌ 暂不支持自动安装架构: $arch，请手动安装 Node.js 18+"; exit 1 ;;
    esac
    local ver="v20.18.1"
    local tgz="node-${ver}-linux-${node_arch}.tar.xz"
    local tmp_tgz="/tmp/$tgz"
    echo "⬇️  正在下载 Node.js ${ver} (${node_arch})..."
    curl -fL --progress-bar "https://npmmirror.com/mirrors/node/${ver}/${tgz}" -o "$tmp_tgz" \
      || curl -fL --progress-bar "https://nodejs.org/dist/${ver}/${tgz}" -o "$tmp_tgz"
    rm -rf /usr/local/node
    mkdir -p /usr/local/node
    tar -xf "$tmp_tgz" -C /usr/local/node --strip-components=1
    rm -f "$tmp_tgz"
    ln -sf /usr/local/node/bin/node /usr/local/bin/node
    ln -sf /usr/local/node/bin/npm /usr/local/bin/npm
    ln -sf /usr/local/node/bin/npx /usr/local/bin/npx
    export PATH="/usr/local/node/bin:$PATH"
    echo "✅ Node.js $(node -v) 安装完成"
  fi

  if ! command -v pm2 >/dev/null 2>&1; then
    echo "📦 正在安装 PM2..."
    npm install -g pm2
    [ -x /usr/local/node/bin/pm2 ] && ln -sf /usr/local/node/bin/pm2 /usr/local/bin/pm2
  fi
}

ensure_nodejs

TMP_STAGE="$(mktemp -d /tmp/xnps-stage.XXXXXX)"
TMP_ZIP="$TMP_STAGE/xnps-server.zip"
trap 'rm -rf "$TMP_STAGE"' EXIT

echo "⬇️  正在下载服务端包进行数据库校验与建表..."
curl -fsSL "$BASE_URL/xnps-server.zip" -o "$TMP_ZIP"
unzip -o -q "$TMP_ZIP" -d "$TMP_STAGE/app"

cd "$TMP_STAGE/app"
npm install --omit=dev --silent

echo "🛢️  正在验证数据库账号并初始化库 [$DB_NAME] 与数据表..."
DB_HOST="$DB_HOST" DB_PORT="$DB_PORT" DB_USER="$DB_USER" DB_PASS="$DB_PASS" DB_NAME="$DB_NAME" node -e '
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
(async () => {
  const base = { host: process.env.DB_HOST, port: parseInt(process.env.DB_PORT, 10), user: process.env.DB_USER, password: process.env.DB_PASS };
  const dbName = process.env.DB_NAME;
  const admin = new Client({ ...base, database: "postgres" });
  await admin.connect();
  const chk = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [dbName]);
  if (chk.rows.length === 0) {
    await admin.query(`CREATE DATABASE "${dbName.replace(/"/g, "")}"`);
    console.log("  ✅ 已创建数据库:", dbName);
  } else {
    console.log("  ✅ 数据库已存在:", dbName);
  }
  await admin.end();

  const db = new Client({ ...base, database: dbName });
  await db.connect();
  const sqlDir = path.join(process.cwd(), "web/db/xnps/sql");
  const order = ["user.sql", "npc_client.sql", "port_mapping.sql", "access_log.sql", "traffic_stats.sql", "ddns_provder.sql", "ddns.sql", "ssl_cert.sql"];
  for (const f of order) {
    const p = path.join(sqlDir, f);
    if (fs.existsSync(p)) {
      await db.query(fs.readFileSync(p, "utf8"));
      console.log("  ✅ 已执行建表:", f);
    }
  }
  await db.query("ALTER TABLE \"user\" ADD COLUMN IF NOT EXISTS is_admin SMALLINT DEFAULT 0");
  await db.query("ALTER TABLE npc_client ADD COLUMN IF NOT EXISTS udp_endpoint VARCHAR(80)");
  await db.query("ALTER TABLE npc_client ADD COLUMN IF NOT EXISTS public_reachable SMALLINT DEFAULT 0");
  await db.query("ALTER TABLE port_mapping ADD COLUMN IF NOT EXISTS p2p_enabled SMALLINT DEFAULT 1");
  await db.query("ALTER TABLE ddns ADD COLUMN IF NOT EXISTS auto_update SMALLINT DEFAULT 1");
  await db.end();
})().catch(err => {
  console.error("❌ 数据库校验或建表失败:", err.message);
  process.exit(1);
});
'

echo "📂 数据库初始化成功，正在部署到 $INSTALL_DIR..."
cp -a "$TMP_STAGE/app/." "$INSTALL_DIR/"

CFG_FILE="$INSTALL_DIR/web/server/apps/xnps/config.json"
if [ ! -f "$CFG_FILE" ]; then
  RAND_KEY="$(node -e "console.log(require('crypto').randomBytes(12).toString('base64url'))")"
  COOKIE_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  cat > "$CFG_FILE" <<EOF
{
    "port": 6001,
    "npc_port": 6002,
    "secretKey": "$RAND_KEY",
    "cookie_secret": "$COOKIE_SECRET",
    "db": {
        "host": "$DB_HOST",
        "port": $DB_PORT,
        "database": "$DB_NAME",
        "user": "$DB_USER",
        "password": "$DB_PASS"
    }
}
EOF
  echo "✅ 已自动生成配置文件（含独立随机 secretKey 与 cookie_secret）: $CFG_FILE"
fi

echo ""
echo "✅ 服务端安装完成！请放置 HTTPS 证书 (privkey.pem / fullchain.pem) 到:"
echo "   $INSTALL_DIR/web/server/apps/xnps/"
echo "   然后执行以下命令启动："
echo "   pm2 start $INSTALL_DIR/xnps/xnps_server.js --name xnps_server"
echo "   pm2 start $INSTALL_DIR/web/server/apps/xnps/xnps.js --name xnps_web"
echo "   pm2 save"
