const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const JavaScriptObfuscator = require('javascript-obfuscator');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const DOWNLOADS = path.join(ROOT, 'web', 'html', 'apps', 'xnps', 'downloads');

function obfuscateCode(code, relPath, target = 'node') {
    const hexPrefix = '_' + crypto.createHash('md5').update(relPath).digest('hex').slice(0, 4) + '_';
    return JavaScriptObfuscator.obfuscate(code, {
        compact: true,
        controlFlowFlattening: true,
        controlFlowFlatteningThreshold: 0.75,
        deadCodeInjection: true,
        deadCodeInjectionThreshold: 0.4,
        debugProtection: false,
        disableConsoleOutput: false,
        identifierNamesGenerator: 'hexadecimal',
        identifiersPrefix: hexPrefix,
        log: false,
        renameGlobals: false,
        rotateStringArray: true,
        selfDefending: true,
        stringArray: true,
        stringArrayThreshold: 0.75,
        target,
        transformObjectKeys: true,
        unicodeEscapeSequence: true
    }).getObfuscatedCode();
}

function cleanDir(dir) {
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
}

function copyAndObfuscateTree(srcDir, dstDir, relBase, opts = {}) {
    const {
        target = 'node',
        excludeFiles = new Set(['config.json', 'sync.ffs_db']),
        excludeExts = new Set(['.pem', '.key', '.crt', '.log', '.ffs_gui']),
        skipObfuscateDirs = []
    } = opts;

    fs.mkdirSync(dstDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'min.js' || entry.name === 'downloads') continue;
        const srcPath = path.join(srcDir, entry.name);
        const dstPath = path.join(dstDir, entry.name);
        const relPath = path.posix.join(relBase, entry.name);

        if (entry.isDirectory()) {
            copyAndObfuscateTree(srcPath, dstPath, relPath, opts);
            continue;
        }

        const ext = path.extname(entry.name).toLowerCase();
        if (excludeFiles.has(entry.name) || excludeExts.has(ext)) continue;

        if (ext === '.js' && !skipObfuscateDirs.some(p => relPath.startsWith(p))) {
            console.log(`[混淆] ${relPath} (${target})`);
            const raw = fs.readFileSync(srcPath, 'utf8');
            const out = obfuscateCode(raw, relPath, target);
            fs.writeFileSync(dstPath, out, 'utf8');
            execFileSync(process.execPath, ['-c', dstPath]);
        } else {
            fs.copyFileSync(srcPath, dstPath);
        }
    }
}

function zipDir(srcDir, outZip) {
    if (fs.existsSync(outZip)) fs.unlinkSync(outZip);
    execFileSync('powershell.exe', [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${srcDir}\\*' -DestinationPath '${outZip}' -Force`
    ], { stdio: 'inherit' });
}

function main() {
    cleanDir(DIST);
    fs.mkdirSync(DOWNLOADS, { recursive: true });

    // 1. 构建混淆版客户端 (dist/xnpc)
    const distXnpc = path.join(DIST, 'xnpc');
    fs.mkdirSync(distXnpc, { recursive: true });
    for (const f of ['xnpc_client.js', 'p2p_manager.js', 'reliable_udp.js', 'setup.js']) {
        const raw = fs.readFileSync(path.join(ROOT, 'xnpc', f), 'utf8');
        const out = obfuscateCode(raw, `xnpc/${f}`, 'node');
        const outPath = path.join(distXnpc, f);
        fs.writeFileSync(outPath, out, 'utf8');
        execFileSync(process.execPath, ['-c', outPath]);
        console.log(`[混淆] xnpc/${f} -> dist/xnpc/${f}`);
    }
    for (const f of ['package.json', 'config.example.json']) {
        fs.copyFileSync(path.join(ROOT, 'xnpc', f), path.join(distXnpc, f));
    }

    // 2. 构建混淆版服务端 (dist/xnps-server)
    const distSrv = path.join(DIST, 'xnps-server');
    fs.mkdirSync(distSrv, { recursive: true });
    copyAndObfuscateTree(path.join(ROOT, 'xnps'), path.join(distSrv, 'xnps'), 'xnps', { target: 'node' });
    copyAndObfuscateTree(path.join(ROOT, 'web', 'server'), path.join(distSrv, 'web/server'), 'web/server', { target: 'node' });
    copyAndObfuscateTree(path.join(ROOT, 'web', 'db', 'xnps'), path.join(distSrv, 'web/db/xnps'), 'web/db/xnps', { target: 'node' });
    copyAndObfuscateTree(path.join(ROOT, 'web', 'html'), path.join(distSrv, 'web/html'), 'web/html', {
        target: 'browser',
        skipObfuscateDirs: ['web/html/lib']
    });
    fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(distSrv, 'package.json'));

    // 3. 打包下载 ZIP
    zipDir(distXnpc, path.join(DOWNLOADS, 'xnpc-client.zip'));
    zipDir(distSrv, path.join(DOWNLOADS, 'xnps-server.zip'));
    console.log('✅ 混淆与打包完成:', DOWNLOADS);
}

main();
