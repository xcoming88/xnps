/**
 * 用户模块 - 处理登录、登出、状态检查等功能
 */
const User = {
    data: null, // 内存中保存的用户信息

    /**
     * 用户登录
     * @param {string} username - 用户名
     * @param {string} password - 密码
     * @returns {Object} 用户信息
     */
    async login(username, password) {
        const result = await mmsrv.server.user.login(username, password);

        if (result.success === false) {
            throw new Error(result.error || '登录失败');
        }

        this.data = result;
        return result;
    },

    /**
     * 从 Cookie 中解析用户数据（支持加密与非加密模式）
     * @returns {Object|null} 用户数据对象或 null
     */
    getUserData() {
        const match = document.cookie.match(/(?:^|;\s*)xnps_user=([^;]+)/);
        const cookieValue = match ? match[1] : null;
        if (!cookieValue) return null;

        try {
            // 新版 HMAC 签名格式：<base64url(payloadJSON)>.<sig>
            if (cookieValue.includes('.')) {
                const payloadB64 = cookieValue.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
                const pad = payloadB64.length % 4 ? '='.repeat(4 - (payloadB64.length % 4)) : '';
                const binStr = atob(payloadB64 + pad);
                const bytes = Uint8Array.from(binStr, c => c.charCodeAt(0));
                const jsonStr = new TextDecoder('utf-8').decode(bytes);
                return JSON.parse(jsonStr);
            }
            // 兼容旧版明文 Base64
            return JSON.parse(atob(cookieValue));
        } catch (e) {
            return null;
        }
    },

    /**
     * 检查登录状态
     * @returns {boolean} 是否已登录
     */
    async checkLogin() {
        try {
            const userData = this.getUserData();
            if (!userData || !userData.token) {
                return false;
            }

            // 调用后端验证 token 有效性
            const valid = await mmsrv.server.user.validateToken(userData.token);
            if (valid) {
                this.data = userData;
            }
            return valid;
        } catch (e) {
            console.error('Check login error:', e);
            return false;
        }
    },

    /**
     * 用户登出
     */
    async logout() {
        this.data = null;
        // 清除 Cookie
        document.cookie = 'xnps_user=; path=/; expires=Thu, 01 Jan 1970 00:00:00 UTC';
        await mmsrv.server.user.logout();
    },

    /**
     * 处理登出逻辑（带确认）
     */
    async handleLogout() {
        $.messager.confirm('确认', '确定要退出登录吗？', async (r) => {
            if (r) {
                await this.logout();
                location.reload();
            }
        });
    },

    /**
     * 获取当前登录数据
     * @returns {Object|null}
     */
    getLoginData() {
        return this.data;
    },

    /**
     * 修改密码
     * @param {string} oldPassword 
     * @param {string} newPassword 
     */
    async updatePassword(oldPassword, newPassword) {
        const result = await mmsrv.server.user.updatePassword(oldPassword, newPassword);
        if (result.success === false) {
            throw new Error(result.error || '修改密码失败');
        }
        return result;
    },

    /**
     * 显示登录对话框
     * @param {Function} onSuccess - 登录成功回调
     */
    showLoginDialog(onSuccess) {
        let $dialog = $('#loginDialog');

        if (!$dialog.length) {
            const loginHtml = `
                <div id="loginDialog" class="login-dialog" style="display:none; overflow:hidden">
                    <div style="text-align: center; margin-bottom: 25px;">
                        <h2 style="color: #1e3c72; margin: 0;">NPS 内网穿透</h2>
                        <p style="color: #999; margin-top: 5px;">管理系统登录</p>
                    </div>
                    <div style="margin-bottom: 20px;">
                        <label class="label">用户名</label>
                        <input id="username" type="text" style="width:100%; height:38px;" />
                    </div>
                    <div style="margin-bottom: 18px;">
                        <label class="label">密码</label>
                        <input id="password" type="text" style="width:100%; height:38px;" />
                    </div>
                    <div style="text-align: right;">
                        <a href="/html/apps/xnps/help.html" target="_blank" style="color:#2a5298; text-decoration:none; font-size:13px;">使用帮助与客户端下载 &raquo;</a>
                    </div>
                </div>
            `;
            $('body').append(loginHtml);
            $dialog = $('#loginDialog');

            $('#username').textbox({
                prompt: '请输入用户名',
                iconCls: 'icon-man',
                iconWidth: 38
            });
            $('#password').passwordbox({
                prompt: '请输入密码',
                iconCls: 'icon-lock',
                iconWidth: 38
            });
        }

        $dialog.dialog({
            title: '安全登录',
            width: 400,
            height: 380,
            closed: false,
            cache: false,
            modal: true,
            closable: false,
            border: 'thin',
            cls: 'c1',
            buttons: [{
                text: '注册账号',
                width: 90,
                height: 36,
                handler: () => {
                    $dialog.dialog('close');
                    this.showRegisterDialog(onSuccess);
                }
            }, {
                text: '登 录',
                id: 'loginBtn',
                width: 100,
                height: 36,
                handler: async () => {
                    const username = $('#username').textbox('getValue');
                    const password = $('#password').passwordbox('getValue');

                    if (!username || !password) {
                        $.messager.show({ title: '提示', msg: '请输入用户名和密码' });
                        return;
                    }

                    $('#loginBtn').linkbutton('disable').linkbutton({ text: '登录中...' });

                    try {
                        await this.login(username, password);
                        $dialog.dialog('close');
                        if (typeof onSuccess === 'function') {
                            await onSuccess();
                        }
                    } catch (e) {
                        $.messager.alert('登录失败', e.message, 'error');
                    } finally {
                        $('#loginBtn').linkbutton({ text: '登 录' }).linkbutton('enable');
                    }
                }
            }]
        });
    },

    /**
     * 显示注册对话框
     * @param {Function} onSuccess - 注册并登录成功回调
     */
    showRegisterDialog(onSuccess) {
        let $dialog = $('#registerDialog');
        if (!$dialog.length) {
            const regHtml = `
                <div id="registerDialog" class="login-dialog" style="display:none; overflow:hidden">
                    <div style="text-align: center; margin-bottom: 18px;">
                        <h2 style="color: #1e3c72; margin: 0;">注册新账号</h2>
                        <p style="color: #999; margin-top: 5px;">注册后可管理自己的客户端与端口映射</p>
                    </div>
                    <div style="margin-bottom: 14px;">
                        <label class="label">用户名 (3~32位字母/数字/下划线)</label>
                        <input id="regUsername" type="text" style="width:100%; height:34px;" />
                    </div>
                    <div style="margin-bottom: 14px;">
                        <label class="label">密码 (至少6位)</label>
                        <input id="regPassword" type="text" style="width:100%; height:34px;" />
                    </div>
                    <div style="margin-bottom: 10px;">
                        <label class="label">确认密码</label>
                        <input id="regPasswordConfirm" type="text" style="width:100%; height:34px;" />
                    </div>
                </div>
            `;
            $('body').append(regHtml);
            $dialog = $('#registerDialog');
            $('#regUsername').textbox({ prompt: '请输入用户名', iconCls: 'icon-man', iconWidth: 34 });
            $('#regPassword').passwordbox({ prompt: '请输入密码', iconCls: 'icon-lock', iconWidth: 34 });
            $('#regPasswordConfirm').passwordbox({ prompt: '再次输入密码', iconCls: 'icon-lock', iconWidth: 34 });
        }

        $dialog.dialog({
            title: '用户注册',
            width: 400,
            height: 410,
            closed: false,
            cache: false,
            modal: true,
            closable: false,
            border: 'thin',
            buttons: [{
                text: '返回登录',
                width: 90,
                height: 36,
                handler: () => {
                    $dialog.dialog('close');
                    this.showLoginDialog(onSuccess);
                }
            }, {
                text: '立即注册',
                id: 'regSubmitBtn',
                width: 110,
                height: 36,
                handler: async () => {
                    const u = $('#regUsername').textbox('getValue').trim();
                    const p1 = $('#regPassword').passwordbox('getValue');
                    const p2 = $('#regPasswordConfirm').passwordbox('getValue');
                    if (!u || !p1) {
                        $.messager.show({ title: '提示', msg: '请填写完整注册信息' });
                        return;
                    }
                    if (p1 !== p2) {
                        $.messager.alert('提示', '两次输入的密码不一致', 'warning');
                        return;
                    }
                    $('#regSubmitBtn').linkbutton('disable').linkbutton({ text: '注册中...' });
                    try {
                        const result = await mmsrv.server.user.register(u, p1);
                        if (result && result.success === false) {
                            throw new Error(result.error || '注册失败');
                        }
                        this.data = result;
                        $dialog.dialog('close');
                        $.messager.show({ title: '成功', msg: '注册并登录成功！' });
                        if (typeof onSuccess === 'function') await onSuccess();
                    } catch (e) {
                        $.messager.alert('注册失败', e.message, 'error');
                    } finally {
                        $('#regSubmitBtn').linkbutton({ text: '立即注册' }).linkbutton('enable');
                    }
                }
            }]
        });
    },

    /**
     * 显示修改帐号（密码）对话框
     */
    showAccountDialog() {
        let $dialog = $('#accountDialog');

        if (!$dialog.length) {
            const dialogHtml = `
                <div id="accountDialog" style="padding: 25px; display:none; overflow:hidden">
                    <div style="margin-bottom: 15px;">
                        <label class="label">当前密码</label>
                        <input id="oldPassword" type="text" style="width:100%; height:32px;" />
                    </div>
                    <div style="margin-bottom: 15px;">
                        <label class="label">新密码</label>
                        <input id="newPassword" type="text" style="width:100%; height:32px;" />
                    </div>
                    <div style="margin-bottom: 15px;">
                        <label class="label">确认新密码</label>
                        <input id="confirmPassword" type="text" style="width:100%; height:32px;" />
                    </div>
                </div>
            `;
            $('body').append(dialogHtml);
            $dialog = $('#accountDialog');

            $('#oldPassword').passwordbox({ prompt: '输入当前密码' });
            $('#newPassword').passwordbox({ prompt: '输入新密码' });
            $('#confirmPassword').passwordbox({ prompt: '再次输入新密码' });
        }

        $dialog.dialog({
            title: '修改帐号密码',
            width: 350,
            height: 320,
            modal: true,
            closed: false,
            buttons: [{
                text: '保存修改',
                id: 'saveAccountBtn',
                iconCls: 'icon-ok',
                handler: async () => {
                    const oldPass = $('#oldPassword').passwordbox('getValue');
                    const newPass = $('#newPassword').passwordbox('getValue');
                    const confPass = $('#confirmPassword').passwordbox('getValue');

                    if (!oldPass || !newPass) {
                        $.messager.alert('提示', '请填写完整信息');
                        return;
                    }

                    if (newPass !== confPass) {
                        $.messager.alert('提示', '两次输入的新密码不一致');
                        return;
                    }

                    $('#saveAccountBtn').linkbutton('disable').linkbutton({ text: '保存中...' });

                    try {
                        await this.updatePassword(oldPass, newPass);
                        $.messager.show({ title: '成功', msg: '密码修改成功' });
                        $dialog.dialog('close');
                    } catch (e) {
                        $.messager.alert('错误', e.message, 'error');
                    } finally {
                        $('#saveAccountBtn').linkbutton({ text: '保存修改' }).linkbutton('enable');
                    }
                }
            }, {
                text: '取消',
                handler: () => $dialog.dialog('close')
            }]
        });
    }
};
