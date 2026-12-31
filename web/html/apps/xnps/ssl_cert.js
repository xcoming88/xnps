/**
 * SSL 免费证书自动申请、续期与 SSH 部署模块 (ssl_cert.js)
 */
const ssl_cert = {
    gridId: 'sslCertGrid',

    providerHelp: {
        ali: '<b>阿里云 DNS 获取方法：</b><br>1. 登录阿里云控制台 -> 鼠标移至右上角头像 -> 点击 <b>AccessKey 管理</b>；<br>2. 创建 AccessKey（建议子账号仅授予 <code>AliyunDNSFullAccess</code> 权限）；<br>3. 将 <b>AccessKey ID</b> 填入 Key ID，<b>AccessKey Secret</b> 填入 Key Secret。',
        tencent: '<b>腾讯云 DNSPod 获取方法：</b><br>1. 登录腾讯云控制台 -> 进入 <b>访问管理 (CAM) -> API密钥管理</b>；<br>2. 新建密钥获取 <b>SecretId</b> 和 <b>SecretKey</b>（需具备 <code>QcloudDNSPodFullAccess</code> 权限）；<br>3. 分别填入下方 Key ID 与 Key Secret。',
        cloudflare: '<b>Cloudflare 获取方法：</b><br>1. 登录 Cloudflare -> 右上角 <b>My Profile -> API Tokens</b>；<br>2. 点击 <b>Create Token</b> -> 选择 <b>Edit zone DNS</b> 模板，权限选对应域名 Zone；<br>3. 将生成的 <b>API Token</b> 填入 Key Secret（Key ID 可留空）。',
        manual: '<b>手动 DNS 验证说明（无需 API Key）：</b><br>保存后点击「申请/续期」，系统会给出需要添加的 <code>_acme-challenge</code> TXT 解析记录；<br>请前往您的域名服务商控制台添加该 TXT 记录，等待 1 分钟生效后点击「验证并签发」即可。'
    },

    init: async function () {
        this.renderLayout();
        this.initGrid();
    },

    renderLayout: function () {
        const html = `
            <div class="easyui-layout" data-options="fit:true">
                <div data-options="region:'north',border:false" style="height:40px; padding:5px; background:#f5f5f5; border-bottom:1px solid #ddd; display:flex; align-items:center; gap:5px;">
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-add'" onclick="ssl_cert.showDialog()">新增证书</a>
                    <span style="color:#ccc">|</span>
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-reload'" onclick="ssl_cert.reloadData()">刷新</a>
                    <span style="color:#888; font-size:12px; margin-left:10px;">支持多域名与泛域名（如 example.com, *.example.com），自动模式下到期前30天自动续签并推送 SSH。</span>
                </div>
                <div data-options="region:'center',border:false">
                    <div id="${this.gridId}" style="width:100%; height:100%;"></div>
                </div>
            </div>

            <div id="sslCertDialog" style="display:none; padding:18px; overflow-y:auto;">
                <form id="sslCertForm">
                    <input type="hidden" name="id">
                    <input type="hidden" name="clone_from_id">
                    <div style="margin-bottom:12px;">
                        <label style="display:block; font-weight:bold; margin-bottom:4px;">域名列表（多个域名用逗号或空格分隔，支持泛域名 *.abc.com）</label>
                        <input name="domains" class="easyui-textbox" data-options="required:true, prompt:'例如：abc.com, *.abc.com'" style="width:100%; height:32px;">
                    </div>
                    <div style="display:flex; gap:10px; margin-bottom:12px;">
                        <div style="flex:1;">
                            <label style="display:block; font-weight:bold; margin-bottom:4px;">免费证书源 (ACME v2)</label>
                            <select id="caProviderSel" name="ca_provider" class="easyui-combobox" data-options="editable:false" style="width:100%; height:32px;">
                                <option value="letsencrypt">Let's Encrypt (首选，免EAB)</option>
                                <option value="zerossl">ZeroSSL (备选)</option>
                            </select>
                        </div>
                        <div style="flex:1;">
                            <label style="display:block; font-weight:bold; margin-bottom:4px;">
                                域名服务商（DNS 验证）
                                <a href="javascript:void(0)" onclick="ssl_cert.showProviderHelp()" style="display:inline-block; width:16px; height:16px; line-height:16px; text-align:center; background:#1890ff; color:#fff; border-radius:50%; text-decoration:none; font-size:12px; margin-left:4px;" title="查看如何获取 Key">?</a>
                            </label>
                            <select id="dnsProviderSel" name="dns_provider" class="easyui-combobox" data-options="editable:false, onChange:function(v){ ssl_cert.onProviderChange(v); }" style="width:100%; height:32px;">
                                <option value="ali">阿里云 DNS (自动续期)</option>
                                <option value="tencent">腾讯云 DNSPod (自动续期)</option>
                                <option value="cloudflare">Cloudflare (自动续期)</option>
                                <option value="manual">手动 DNS 验证 (无需 Key)</option>
                            </select>
                        </div>
                    </div>
                    <div id="dnsKeyBox" style="display:flex; gap:10px; margin-bottom:12px;">
                        <div style="flex:1;">
                            <label style="display:block; margin-bottom:4px;">Key ID / SecretId (Cloudflare 可留空)</label>
                            <input name="dns_key_id" class="easyui-textbox" style="width:100%; height:30px;">
                        </div>
                        <div style="flex:1;">
                            <label style="display:block; margin-bottom:4px;">Key Secret / API Token</label>
                            <input name="dns_key_secret" class="easyui-textbox" style="width:100%; height:30px;">
                        </div>
                    </div>
                    <div id="manualHintBox" style="display:none; background:#fffbe6; border:1px solid #ffe58f; padding:8px 12px; border-radius:4px; margin-bottom:12px; font-size:12px; color:#614700;">
                        未提供服务商 Key 时使用手动验证：保存后点击列表中「申请/续期」，按指引在域名控制台添加 TXT 记录即可签发。
                    </div>
                    <div style="border-top:1px dashed #ddd; padding-top:10px; margin-top:6px;">
                        <div style="font-weight:bold; color:#2a5298; margin-bottom:8px;">SSH 自动覆盖部署（可选，留空则仅保存在本系统下载）</div>
                        <div style="display:flex; gap:8px; margin-bottom:8px;">
                            <div style="flex:2;"><label style="display:block; font-size:12px;">SSH 主机 IP</label><input name="ssh_host" class="easyui-textbox" style="width:100%; height:28px;"></div>
                            <div style="flex:1;"><label style="display:block; font-size:12px;">端口</label><input name="ssh_port" class="easyui-numberbox" value="22" style="width:100%; height:28px;"></div>
                            <div style="flex:1;"><label style="display:block; font-size:12px;">用户名</label><input name="ssh_user" class="easyui-textbox" value="root" style="width:100%; height:28px;"></div>
                            <div style="flex:1;"><label style="display:block; font-size:12px;">SSH 密码</label><input name="ssh_password" type="password" class="easyui-textbox" style="width:100%; height:28px;"></div>
                        </div>
                        <div style="display:flex; gap:8px; margin-bottom:8px;">
                            <div style="flex:2;"><label style="display:block; font-size:12px;">远程证书目录</label><input name="remote_dir" class="easyui-textbox" data-options="prompt:'如 /etc/nginx/ssl/ 或 /home/xnps/ssl/'" style="width:100%; height:28px;"></div>
                            <div style="flex:1;"><label style="display:block; font-size:12px;">证书文件名</label><input name="cert_filename" class="easyui-textbox" value="fullchain.pem" style="width:100%; height:28px;"></div>
                            <div style="flex:1;"><label style="display:block; font-size:12px;">私钥文件名</label><input name="key_filename" class="easyui-textbox" value="privkey.pem" style="width:100%; height:28px;"></div>
                        </div>
                        <div style="display:flex; gap:8px; align-items:center;">
                            <div style="flex:3;"><label style="display:block; font-size:12px;">更新后执行命令（如 pm2 restart xnps_web 或 nginx -s reload）</label><input name="post_cmd" class="easyui-textbox" style="width:100%; height:28px;"></div>
                            <div style="flex:1; padding-top:16px;"><label><input type="checkbox" id="chkAutoRenew" checked> 到期自动续期</label></div>
                        </div>
                    </div>
                </form>
            </div>

            <div id="manualTxtDialog" style="display:none; padding:18px;">
                <div style="margin-bottom:10px; color:#333;">请登录您的域名服务商控制台，添加以下 <b>TXT</b> 记录（完成后等待约 1 分钟再点「验证并签发」）：</div>
                <div id="manualTxtContent" style="background:#f8fafc; border:1px solid #e2e8f0; padding:10px; border-radius:6px; font-family:Consolas,monospace; font-size:12px; max-height:240px; overflow:auto;"></div>
            </div>
        `;
        const $target = $(this.targetContainer || '#contentFrame');
        $target.html(html);
        $.parser.parse($target);
    },

    onProviderChange: function (val) {
        if (val === 'manual') {
            $('#dnsKeyBox').hide();
            $('#manualHintBox').show();
        } else {
            $('#dnsKeyBox').show();
            $('#manualHintBox').hide();
        }
    },

    showProviderHelp: function () {
        const v = $('#dnsProviderSel').combobox('getValue') || 'ali';
        $.messager.alert('域名服务商 Key 获取指引', this.providerHelp[v] || this.providerHelp.ali, 'info');
    },

    initGrid: function () {
        $(`#${this.gridId}`).table({
            columns: [[
                { field: 'id', title: 'ID', width: 50, align: 'center' },
                { field: 'domains', title: '域名列表', width: 220 },
                { field: 'ca_provider', title: '证书源', width: 100, align: 'center' },
                { field: 'dns_provider', title: '验证方式', width: 100, align: 'center' },
                {
                    field: 'status', title: '状态', width: 90, align: 'center',
                    formatter: (v, r) => {
                        if (v === 'active') return '<span style="background:#52c41a;color:#fff;padding:2px 6px;border-radius:8px;font-size:12px;">有效</span>';
                        if (v === 'error') return `<span title="${(r.last_error || '').replace(/"/g, '&quot;')}" style="background:#ff4d4f;color:#fff;padding:2px 6px;border-radius:8px;font-size:12px;cursor:help;">失败</span>`;
                        return '<span style="background:#faad14;color:#fff;padding:2px 6px;border-radius:8px;font-size:12px;">待签发</span>';
                    }
                },
                {
                    field: 'expires_at', title: '到期时间', width: 150, align: 'center',
                    formatter: (v) => v ? new Date(v).toLocaleString() : '-'
                },
                {
                    field: 'ssh_host', title: 'SSH 自动部署', width: 150,
                    formatter: (v, r) => v ? `${v}:${r.ssh_port || 22}` : '<span style="color:#aaa">仅本地保存</span>'
                },
                {
                    field: '_op', title: '操作', width: 320, align: 'center',
                    formatter: (v, r) => {
                        const rowStr = JSON.stringify(r).replace(/"/g, '&quot;');
                        return `
                            <a href="javascript:void(0)" style="color:#52c41a;margin-right:8px;" onclick="ssl_cert.applyCert(${r.id}, '${r.dns_provider}')">申请/续期</a>
                            ${r.has_cert ? `<a href="javascript:void(0)" style="color:#1890ff;margin-right:8px;" onclick="ssl_cert.downloadCert(${r.id})">下载</a>` : ''}
                            ${r.has_cert && r.ssh_host ? `<a href="javascript:void(0)" style="color:#722ed1;margin-right:8px;" onclick="ssl_cert.pushSsh(${r.id})">推送SSH</a>` : ''}
                            <a href="javascript:void(0)" style="color:#1890ff;margin-right:8px;" onclick="ssl_cert.showDialog(${rowStr})">编辑</a>
                            <a href="javascript:void(0)" style="color:#fa8c16;margin-right:8px;" onclick="ssl_cert.showDialog(${rowStr}, true)">克隆</a>
                            <a href="javascript:void(0)" style="color:#ff4d4f;" onclick="ssl_cert.delCert(${r.id})">删除</a>
                        `;
                    }
                }
            ]],
            data: []
        });
        this.reloadData();
    },

    reloadData: async function () {
        const $grid = $(`#${this.gridId}`);
        app.showLoading($grid);
        try {
            const rows = await mmsrv.server.ssl_cert.list();
            $grid.table('loadData', Array.isArray(rows) ? rows : []);
        } finally {
            app.hideLoading($grid);
        }
    },

    showDialog: function (row = null, isClone = false) {
        $('#sslCertForm').form('clear');
        if (row) {
            $('#sslCertForm').form('load', {
                ...row,
                id: isClone ? '' : row.id,
                clone_from_id: isClone ? row.id : '',
                dns_key_secret: row.dns_key_secret || '',
                ssh_password: row.ssh_password_mask || ''
            });
            $('#chkAutoRenew').prop('checked', row.auto_renew !== 0);
            this.onProviderChange(row.dns_provider);
        } else {
            $('#sslCertForm').form('load', {
                ca_provider: 'letsencrypt', dns_provider: 'ali',
                ssh_port: 22, ssh_user: 'root', cert_filename: 'fullchain.pem', key_filename: 'privkey.pem'
            });
            $('#chkAutoRenew').prop('checked', true);
            this.onProviderChange('ali');
        }
        $('#sslCertDialog').dialog({
            title: isClone ? '克隆并新增 SSL 证书' : (row ? '编辑证书配置' : '新增免费 SSL 证书'),
            width: 640,
            height: 510,
            modal: true,
            closed: false,
            buttons: [{
                text: '保存',
                iconCls: 'icon-ok',
                handler: async () => {
                    const arr = $('#sslCertForm').serializeArray();
                    const data = {};
                    arr.forEach(i => data[i.name] = i.value);
                    data.auto_renew = $('#chkAutoRenew').is(':checked') ? 1 : 0;
                    const res = await mmsrv.server.ssl_cert.save(data);
                    if (res && res.success) {
                        $('#sslCertDialog').dialog('close');
                        this.reloadData();
                    } else {
                        $.messager.alert('错误', (res && res.error) || '保存失败', 'error');
                    }
                }
            }, {
                text: '取消',
                handler: () => $('#sslCertDialog').dialog('close')
            }]
        });
    },

    applyCert: async function (id, provider) {
        if (provider === 'manual') {
            app.showLoading('#contentFrame', '正在向 ACME 申请验证记录...');
            const res = await mmsrv.server.ssl_cert.startManual(id);
            app.hideLoading('#contentFrame');
            if (!res || !res.success) return $.messager.alert('失败', (res && res.error) || '申请失败', 'error');

            const html = res.records.map(r =>
                `<div style="margin-bottom:8px;padding-bottom:8px;border-bottom:1px dashed #cbd5e1;">
                    <b>域名:</b> ${r.domain}<br>
                    <b>主机记录 (RR):</b> <span style="color:#c7254e">${r.rr}</span> (完整: ${r.fqdn})<br>
                    <b>记录类型:</b> TXT &nbsp;|&nbsp; <b>记录值:</b> <span style="color:#1890ff">${r.value}</span>
                </div>`
            ).join('');
            $('#manualTxtContent').html(html);
            $('#manualTxtDialog').dialog({
                title: '手动 DNS 验证签发',
                width: 580,
                modal: true,
                closed: false,
                buttons: [{
                    text: '已添加 TXT，立即验证并签发',
                    iconCls: 'icon-ok',
                    handler: async () => {
                        app.showLoading('#manualTxtDialog', '正在验证并签发证书...');
                        const vRes = await mmsrv.server.ssl_cert.verifyManual(id);
                        app.hideLoading('#manualTxtDialog');
                        if (vRes && vRes.success) {
                            $('#manualTxtDialog').dialog('close');
                            $.messager.alert('成功', '证书签发成功！' + (vRes.sshDeployed ? ' 已自动推送至 SSH 服务器。' : ''), 'info');
                            this.reloadData();
                        } else {
                            $.messager.alert('验证失败', (vRes && vRes.error) || '请确认 TXT 记录已生效后重试', 'error');
                        }
                    }
                }, { text: '取消', handler: () => $('#manualTxtDialog').dialog('close') }]
            });
            return;
        }

        const res = await mmsrv.server.ssl_cert.applyAuto(id);
        if (!res || !res.success) {
            $.messager.alert('签发失败', (res && res.error) || '未知错误', 'error');
            return;
        }

        const tipId = `sslTip_${id}_${Date.now()}`;
        const $win = $.messager.show({
            title: '证书申请进度（可关闭，60秒自动隐藏）',
            msg: `<div id="${tipId}" style="font-family:Consolas,monospace;font-size:12px;line-height:1.5;max-height:170px;overflow-y:auto;">正在启动后台签发任务...</div>`,
            width: 380,
            height: 230,
            timeout: 60000,
            showType: 'slide'
        });

        let closed = false;
        $win.panel({ onClose: () => { closed = true; clearInterval(timer); } });

        const timer = setInterval(async () => {
            if (closed) { clearInterval(timer); return; }
            try {
                const p = await mmsrv.server.ssl_cert.getProgress(id);
                if (p && p.logs && p.logs.length > 0) {
                    const $el = $(`#${tipId}`);
                    if ($el.length) {
                        $el.html(p.logs.map(l => `<div>${l}</div>`).join(''));
                        $el.scrollTop($el[0].scrollHeight);
                    }
                }
                if (p && (p.state === 'done' || p.state === 'error')) {
                    clearInterval(timer);
                    this.reloadData();
                    if (p.state === 'done') {
                        setTimeout(() => { try { $win.window('close'); } catch (e) {} }, 4000);
                    }
                }
            } catch (e) {
                // 若恰好遇到 pm2 restart xnps_web 重启瞬间，继续等待下一次轮询
            }
        }, 1500);
    },

    pushSsh: async function (id) {
        app.showLoading('#contentFrame', '正在通过 SSH 推送证书...');
        const res = await mmsrv.server.ssl_cert.pushSsh(id);
        app.hideLoading('#contentFrame');
        if (res && res.success) $.messager.show({ title: '成功', msg: '已覆盖部署并执行重启命令' });
        else $.messager.alert('推送失败', (res && res.error) || '失败', 'error');
    },

    downloadCert: async function (id) {
        const res = await mmsrv.server.ssl_cert.downloadZip(id);
        if (!res || !res.success) return $.messager.alert('失败', (res && res.error) || '下载失败', 'error');
        const bin = atob(res.base64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const blob = new Blob([arr], { type: 'application/zip' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = res.filename || 'ssl_cert.zip';
        a.click();
    },

    delCert: function (id) {
        $.messager.confirm('确认', '确定要删除该证书记录吗？', async (r) => {
            if (!r) return;
            await mmsrv.server.ssl_cert.delete(id);
            this.reloadData();
        });
    }
};
