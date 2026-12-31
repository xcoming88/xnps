const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execSync } = require('child_process');

const configPath = path.join(__dirname, 'config.json');

function ask(rl, prompt, defVal = '') {
    return new Promise((resolve) => {
        const suffix = defVal ? ` [${defVal}]` : '';
        rl.question(`${prompt}${suffix}: `, (ans) => {
            const v = ans.trim();
            resolve(v || defVal);
        });
    });
}

function sendTcp(host, port, line) {
    return new Promise((resolve, reject) => {
        const sock = net.connect(port, host, () => sock.write(line + '\n'));
        sock.setTimeout(6000);
        let buf = '';
        sock.on('data', (chunk) => {
            buf += chunk.toString();
            const idx = buf.indexOf('\n');
            if (idx !== -1) {
                const resp = buf.slice(0, idx).trim();
                sock.destroy();
                resolve(resp);
            }
        });
        sock.on('timeout', () => { sock.destroy(); reject(new Error('连接超时')); });
        sock.on('error', (err) => reject(err));
    });
}

async function main() {
    let cur = { xnps_address: '', npc_port: 6002, VKey: '', visitor_enabled: true };
    if (fs.existsSync(configPath)) {
        try { cur = Object.assign(cur, JSON.parse(fs.readFileSync(configPath, 'utf8'))); } catch (e) {}
    }

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('\n========================================');
    console.log('  X-NPC 客户端交互式配置向导');
    console.log('========================================');

    const addr = await ask(rl, '1. 服务端地址 (IPv4/IPv6/域名)', cur.xnps_address);
    const portStr = await ask(rl, '2. 控制端口', String(cur.npc_port || 6002));
    const port = parseInt(portStr, 10) || 6002;
    const mode = await ask(rl, '3. 认证方式: [1] 账号密码登录获取/新建客户端  [2] 直接输入 VKey', cur.VKey ? '2' : '1');

    let vkey = cur.VKey || '';
    if (mode === '1') {
        const username = await ask(rl, '   注册账号');
        const password = await ask(rl, '   登录密码');
        try {
            const resp = await sendTcp(addr, port, `AUTH ${JSON.stringify({ username, password })}`);
            if (resp.startsWith('AUTH_OK ')) {
                const data = JSON.parse(resp.slice(8));
                const clients = data.clients || [];
                if (clients.length > 0) {
                    console.log('\n   名下已有客户端:');
                    clients.forEach((c, i) => console.log(`     [${i + 1}] ${c.client_name} (${c.client_key})`));
                    console.log(`     [0] 新建客户端 (${os.hostname()})`);
                    const pick = await ask(rl, '   请选择序号', '1');
                    const idx = parseInt(pick, 10);
                    if (idx >= 1 && idx <= clients.length) {
                        vkey = clients[idx - 1].client_key;
                    } else {
                        const cname = await ask(rl, '   新客户端名称', os.hostname());
                        const r2 = await sendTcp(addr, port, `CREATE_CLIENT ${JSON.stringify({ username, password, clientName: cname })}`);
                        if (r2.startsWith('CREATE_CLIENT_OK ')) {
                            vkey = JSON.parse(r2.slice(17)).client_key;
                            console.log(`   ✅ 已创建客户端 [${cname}]`);
                        } else {
                            console.log('   ❌ 创建失败:', r2);
                        }
                    }
                } else {
                    const cname = await ask(rl, '   当前账号暂无客户端，请输入新客户端名称', os.hostname());
                    const r2 = await sendTcp(addr, port, `CREATE_CLIENT ${JSON.stringify({ username, password, clientName: cname })}`);
                    if (r2.startsWith('CREATE_CLIENT_OK ')) {
                        vkey = JSON.parse(r2.slice(17)).client_key;
                        console.log(`   ✅ 已创建客户端 [${cname}]`);
                    } else {
                        console.log('   ❌ 创建失败:', r2);
                    }
                }
            } else {
                console.log('   ❌ 登录失败:', resp.replace(/^AUTH_FAIL\s*/, ''));
            }
        } catch (e) {
            console.log('   ❌ 连接服务端失败:', e.message);
        }
    }

    if (!vkey || mode === '2') {
        vkey = await ask(rl, '4. 连接密钥 (VKey)', vkey);
    }

    const vis = await ask(rl, '5. 启用本地 Visitor P2P 代理? (y/n)', cur.visitor_enabled !== false ? 'y' : 'n');
    const nextCfg = {
        xnps_address: addr,
        npc_port: port,
        VKey: vkey,
        visitor_enabled: vis.toLowerCase() !== 'n'
    };

    fs.writeFileSync(configPath, JSON.stringify(nextCfg, null, 4), 'utf8');
    console.log(`\n✅ 配置已保存至 ${configPath}`);

    const startNow = await ask(rl, '6. 是否立即通过 PM2 启动/重启 xnpc_client? (y/n)', 'y');
    rl.close();

    if (startNow.toLowerCase() !== 'n') {
        try {
            execSync('pm2 describe xnpc_client >/dev/null 2>&1 && pm2 restart xnpc_client || pm2 start xnpc_client.js --name xnpc_client', {
                cwd: __dirname,
                stdio: 'inherit'
            });
            execSync('pm2 save', { cwd: __dirname, stdio: 'inherit' });
            console.log('\n🚀 xnpc_client 已启动！常用命令: pm2 logs xnpc_client | node setup.js');
        } catch (e) {
            console.log('\n⚠️ PM2 启动失败，可手动运行: node xnpc_client.js');
        }
    }
}

main();
