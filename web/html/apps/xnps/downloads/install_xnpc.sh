#!/usr/bin/env bash
set -e

BASE_URL="${XNPS_BASE_URL:-https://your-server-domain.com:6001/html/apps/xnps/downloads}"
INSTALL_DIR="$(pwd)"

echo "========================================"
echo "  X-NPC 客户端一键安装 (目录: $INSTALL_DIR)"
echo "========================================"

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

echo "⬇️  正在下载客户端包 xnpc-client.zip..."
TMP_ZIP="$(mktemp /tmp/xnpc-client.XXXXXX.zip)"
curl -fsSL "$BASE_URL/xnpc-client.zip" -o "$TMP_ZIP"
unzip -o -q "$TMP_ZIP" -d "$INSTALL_DIR"
rm -f "$TMP_ZIP"

if [ ! -f "$INSTALL_DIR/config.json" ] && [ -f "$INSTALL_DIR/config.example.json" ]; then
  cp "$INSTALL_DIR/config.example.json" "$INSTALL_DIR/config.json"
fi

echo ""
echo "✅ 安装完成！后续可随时执行以下命令重新配置客户端："
echo "   cd $INSTALL_DIR && node setup.js"
echo ""

if [ -r /dev/tty ]; then
  node "$INSTALL_DIR/setup.js" < /dev/tty
else
  echo "ℹ️  当前为非交互式终端，请手动执行: cd $INSTALL_DIR && node setup.js"
fi
