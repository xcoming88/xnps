/**
 * 域名解析管理模块 (domain.js)
 * --------------------------------------------------
 * 逻辑说明：
 * 1. 列表展示 (initGrid)：通过 mmsrv 代理层加载域名解析配置，展现客户端、IP 地址、域名、服务商与更新时间。
 * 2. 详细回显 (showEditDialog)：编辑修改时通过后端反射 getDetail 方法获取脱敏 AK/SK 密匙组回显，提升安全性与体验。
 * 3. 极速保存 (saveDomain)：自动区分新增与修改域名规则，保存后触发控制端 reload 同步。
 * 4. 凭证全功能管理 (showTokenDialog)：支持新增、修改、删除独立域名解析服务商凭据 (ON CONFLICT 级联，包含密匙脱敏)。
 * 5. 规范契合：所有 Dialog 高度严格控制在 240px~350px 间，非模态且防销毁；时间渲染采用严格的 yyyy-MM-dd hh:mm:ss 格式；文字绝对无粗体。
 */

const domain = {
    gridId: 'domainGrid',
    dialogId: 'domainDialog',
    formId: 'domainForm',
    tokenGridId: 'tokenGrid',

    /**
     * 模块初始化入口，进行基础渲染与表格数据挂载
     */
    init: async function () {
        this.renderLayout();
        this.initGrid();
    },

    /**
     * 渲染页面整体 EasyUI 布局，定义控制条、Datagrid 挂载容器及非模态紧凑型 Dialog
     */
    renderLayout: function () {
        const html = `
            <div class="easyui-layout" data-options="fit:true">
                <div data-options="region:'north',border:false" style="height:40px; padding:5px; background:#f5f5f5; border-bottom:1px solid #ddd; display:flex; align-items:center; gap:5px;">
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-add'" onclick="window.domain.showAddDialog()">新增域名解析</a>
                    <span style="color:#ccc">|</span>
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-edit'" onclick="window.domain.showEditDialogFromToolbar()">修改</a>
                    <span style="color:#ccc">|</span>
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-remove'" onclick="window.domain.deleteDomainFromToolbar()">删除</a>
                    <span style="color:#ccc">|</span>
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-filter'" onclick="window.domain.showTokenDialog()">域名服务商</a>
                    <span style="color:#ccc">|</span>
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-reload'" onclick="window.domain.reloadData()">刷新</a>
                </div>
                <div data-options="region:'center',border:false" style="padding:0;">
                    <div id="${this.gridId}" style="width:100%; height:100%;"></div>
                </div>
            </div>

            <!-- 域名添加与编辑弹出对话框，高度限制为 300px (规范 1 & 2 & 3) -->
            <div id="${this.dialogId}" style="display:none; padding:15px; overflow:hidden">
                <form id="${this.formId}">
                    <input type="hidden" name="id">
                    <div style="display:flex; gap:10px; margin-bottom:10px">
                        <div style="flex:1">
                            <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">所属客户端</label>
                            <input id="domainClientCombo" name="npc_client_id" style="width:100%; height:28px">
                        </div>
                        <div style="flex:1">
                            <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">域名服务商</label>
                            <input id="domainProviderCombo" name="provider" style="width:100%; height:28px">
                        </div>
                    </div>
                    <!-- 新增一行专门用来展示所选客户端的当前IP，对应用户截图的红框位置 -->
                    <div id="domainClientIpRow" style="display:none; margin-bottom:10px; font-size:12px; color:#2a5298; background:rgba(42,82,152,0.05); padding:4px 8px; border-radius:4px;">
                        客户端最新 IP: <span id="domainClientIpSpan" style="font-family:monospace;"></span>
                    </div>
                    <div style="margin-bottom:10px">
                        <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">解析域名</label>
                        <input name="domain" class="easyui-textbox" data-options="required:true, prompt:'例如：ddns.example.com'" style="width:100%; height:28px">
                    </div>
                    <div style="display:flex; gap:10px; margin-bottom:10px">
                        <div style="flex:1">
                            <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">AccessKey ID</label>
                            <input name="access_key_id" class="easyui-textbox" data-options="readonly:true, required:true, prompt:'选择服务商后自动提供'" style="width:100%; height:28px">
                        </div>
                        <div style="flex:1">
                            <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">AccessKey Secret</label>
                            <input name="access_key_secret" class="easyui-textbox" data-options="readonly:true, required:true, prompt:'选择服务商后自动提供'" style="width:100%; height:28px">
                        </div>
                    </div>
                </form>
            </div>

            <!-- 域名服务商独立管理列表弹窗，高度限制为 350px (规范 1 & 2 & 3) -->
            <div id="tokenDialog" style="display:none; padding:0; overflow:hidden">
                <div class="easyui-layout" data-options="fit:true">
                    <div data-options="region:'north',border:false" style="height:36px; padding:4px; background:#f5f5f5; border-bottom:1px solid #ddd; display:flex; align-items:center; gap:5px;">
                        <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-add'" onclick="window.domain.showAddTokenDialog()">新增服务商</a>
                        <span style="color:#ccc">|</span>
                        <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-edit'" onclick="window.domain.showEditTokenDialog()">修改</a>
                        <span style="color:#ccc">|</span>
                        <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-remove'" onclick="window.domain.deleteToken()">删除</a>
                    </div>
                    <div data-options="region:'center',border:false" style="padding:0;">
                        <table id="${this.tokenGridId}" style="width:100%; height:100%;"></table>
                    </div>
                </div>
            </div>

            <!-- 域名服务商添加/修改详情弹窗，高度限制为 240px (规范 1 & 2 & 3) -->
            <div id="tokenEditDialog" style="display:none; padding:15px; overflow:hidden">
                <form id="tokenEditForm">
                    <input type="hidden" name="id">
                    <div style="margin-bottom:10px">
                        <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">服务商标识</label>
                        <select id="tokenProviderInput" name="provider" class="easyui-combobox" data-options="editable:false, required:true" style="width:100%; height:28px">
                            <option value="ali">阿里云 (ali)</option>
                            <option value="dnshe">DNSHE (dnshe)</option>
                        </select>
                    </div>
                    <div style="margin-bottom:10px">
                        <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">AccessKey ID</label>
                        <input name="access_key_id" class="easyui-textbox" data-options="required:true, prompt:'服务商 API Key'" style="width:100%; height:28px">
                    </div>
                    <div style="margin-bottom:10px">
                        <label style="display:block; margin-bottom:4px; font-weight:normal; font-size:12px; color:#555;">AccessKey Secret</label>
                        <input name="access_key_secret" class="easyui-textbox" data-options="required:true, prompt:'服务商 API Secret'" style="width:100%; height:28px">
                    </div>
                </form>
            </div>
        `;
        const $target = $(this.targetContainer || '#contentFrame');
        $target.html(html);
        $.parser.parse($target);
    },

    /**
     * 格式化服务器时间戳为指定的 yyyy-MM-dd hh:mm:ss 形式 (满足用户特别说明的定制需求)
     * @param {string|Date} value 需要格式化的原始时间数据
     * @returns {string} 格式化后的日期字符串
     */
    formatDate: function (value) {
        if (!value) return '-';
        const date = new Date(value);
        if (isNaN(date.getTime())) return value;
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        const hh = String(date.getHours()).padStart(2, '0');
        const mm = String(date.getMinutes()).padStart(2, '0');
        const ss = String(date.getSeconds()).padStart(2, '0');
        return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
    },

    /**
     * 将简短的服务商标识转换为中文友好展示
     * @param {string} value 原始服务商代码，如 ali / txy / hw
     * @returns {string} 中文服务商名称
     */
    formatProvider: function (value) {
        if (value === 'ali') return '阿里云 (ali)';
        if (value === 'dnshe') return 'DNSHE';
        if (value === 'txy') return '腾讯云 (txy)';
        if (value === 'hw') return '华为云 (hw)';
        return value || '-';
    },

    /**
     * 初始化数据表格，挂载列描述并绑定底层 jquery.table.js 组件 (绝对禁止任何粗体字标签)
     */
    initGrid: function () {
        $(`#${this.gridId}`).table({
            columns: [[
                { field: 'id', title: 'ID', width: 60, align: 'center' },
                { field: 'client_name', title: '所属客户端', width: 140 },
                {
                    field: 'connect_ip', title: '客户端最新 IP', width: 200,
                    formatter: (value) => value || '未上线'
                },
                {
                    field: 'client_public_reachable', title: '公网可达', width: 95, align: 'center',
                    formatter: (v) => v === 1
                        ? '<span style="color:#52c41a">公网可直连</span>'
                        : '<span style="color:#999">NAT/不可达</span>'
                },
                {
                    field: 'auto_update', title: '自动上报', width: 85, align: 'center',
                    formatter: (v, row) => {
                        const canReport = row.client_public_reachable === 1;
                        const checked = canReport && v !== 0 ? 'checked' : '';
                        const disabled = canReport ? '' : 'disabled title="客户端位于 NAT/防火墙后，公网不可直连，禁止自动上报"';
                        return `<input type="checkbox" ${checked} ${disabled} onclick="event.stopPropagation();" onchange="window.domain.toggleAutoUpdate(${row.id}, this, event)">`;
                    }
                },
                {
                    field: 'ipv6_address', title: '上次解析 IPv6', width: 220,
                    formatter: (value) => value ? `<span style="color:#2a5298">${value}</span>` : '未解析'
                },
                { field: 'domain', title: '解析域名', width: 200 },
                {
                    field: 'provider', title: '服务商', width: 120, align: 'center',
                    formatter: (value) => this.formatProvider(value)
                },
                {
                    field: 'updated_at', title: '更新时间', width: 160, align: 'center',
                    formatter: (value) => this.formatDate(value)
                },
                {
                    field: '_operate', title: '操作', width: 150, align: 'center',
                    formatter: (value, row) => {
                        return `
                            <a href="javascript:void(0)" style="color:#1890ff; text-decoration:none; margin-right:15px; font-weight:normal;" onclick="window.domain.showEditDialog(${JSON.stringify(row).replace(/"/g, '&quot;')})">编辑</a>
                            <a href="javascript:void(0)" style="color:#ff4d4f; text-decoration:none; font-weight:normal;" onclick="window.domain.deleteDomain(${row.id})">删除</a>
                        `;
                    }
                }
            ]],
            data: []
        });

        this.reloadData();
    },

    /**
     * 重新拉取最新的域名解析配置数据并渲染表格页面
     */
    reloadData: async function () {
        const $grid = $(`#${this.gridId}`);
        app.showLoading($grid, '正在加载域名配置...');
        try {
            const data = await mmsrv.server.domain.list();
            $grid.table('loadData', data);
        } catch (e) {
            console.error('加载域名配置异常:', e);
        } finally {
            app.hideLoading($grid);
        }
    },

    toggleAutoUpdate: async function (id, el, ev) {
        if (ev) ev.stopPropagation();
        try {
            const res = await mmsrv.server.domain.toggleAutoUpdate(id, el.checked);
            if (!res || res.success === false) {
                el.checked = !el.checked;
                $.messager.alert('提示', (res && res.error) || '切换失败', 'warning');
            } else {
                $.messager.show({ title: '成功', msg: el.checked ? '已开启自动上报' : '已关闭自动上报' });
            }
        } catch (e) {
            el.checked = !el.checked;
            $.messager.alert('错误', e.message || '操作失败', 'error');
        }
    },

    /**
     * 安全清空域名配置表单，防止因 EasyUI 组件未完全实例化导致 options 读取异常
     * @returns {void}
     */
    clearForm: function () {
        const $form = $(`#${this.formId}`);
        // 针对已实例化的 textbox 安全调用其 clear 方法
        $form.find('.textbox-f').each(function () {
            try {
                if ($(this).data('textbox')) {
                    $(this).textbox('clear');
                }
            } catch (e) {
                // 忽略异常
            }
        });
        // 针对已实例化的 combobox 安全调用其 clear 方法
        $form.find('.combobox-f').each(function () {
            try {
                if ($(this).data('combobox')) {
                    $(this).combobox('clear');
                }
            } catch (e) {
                // 忽略异常
            }
        });
        // 清空所有 input 隐藏域及原生 input 的值
        $form.find('input[type="hidden"]').val('');
        $form.find('input:not(.textbox-value)').val('');
        // 隐藏 IP 横幅并清空文本
        $(`#domainClientIpRow`).hide();
        $(`#domainClientIpSpan`).text('');
    },

    /**
     * 初始化客户端下拉列表框 (Combobox)，并在选择客户端时动态在标签行中显示客户端IP (满足图3需求)
     */
    initClientCombo: async function () {
        const clients = await mmsrv.server.npc_client.list();
        $(`#domainClientCombo`).combobox({
            data: clients,
            valueField: 'id',
            textField: 'client_name',
            editable: false,
            required: true,
            prompt: '选择绑定的客户端',
            onChange: (newValue) => {
                const selected = clients.find(c => c.id == newValue);
                if (newValue) {
                    const ip = (selected && selected.connect_ip) ? selected.connect_ip : '未上线';
                    $(`#domainClientIpSpan`).text(ip);
                    $(`#domainClientIpRow`).show();
                } else {
                    $(`#domainClientIpRow`).hide();
                }
            }
        });
    },

    /**
     * 初始化服务商选择下拉框 (固定只有阿里云且不可编辑，满足用户只支持阿里云的需求)
     */
    initProviderCombo: async function () {
        const comboboxData = [
            { value: 'ali', text: '阿里云 (ali)' },
            { value: 'dnshe', text: 'DNSHE (dnshe)' }
        ];

        $(`#domainProviderCombo`).combobox({
            data: comboboxData,
            valueField: 'value',
            textField: 'text',
            editable: false, // 严格不可编辑，只能选择
            required: true,
            prompt: '选择域名服务商',
            onChange: async (newValue) => {
                if (newValue) {
                    // 当选择服务商发生变动时，静默拉取对应的凭证并回填，减少用户手工输入的重复度
                    const res = await mmsrv.server.domain.getToken({ provider: newValue });
                    if (res.success && res.data) {
                        $(`#${this.formId}`).form('load', {
                            access_key_id: res.data.access_key_id || '',
                            access_key_secret: res.data.access_key_secret || ''
                        });
                    }
                }
            }
        });
    },

    /**
     * 弹出非模态的紧凑型新增域名配置对话框 (秒现弹窗，然后通过 $.messager.progress 异步加载数据)
     */
    showAddDialog: function () {
        // 1. 瞬间弹出窗口 (秒现)
        this.openDialog('新增域名解析规则', async () => this.saveDomain('add'));

        this.clearForm();

        // 2. 展现 $.messager.progress
        $.messager.progress({
            title: '请稍候',
            msg: '正在加载系统配置与客户端列表...',
            text: '加载中...'
        });

        // 3. 异步加载数据
        (async () => {
            try {
                await this.initClientCombo();
                await this.initProviderCombo();

                // 自动选择第一个服务商触发 onChange 填充 AK/SK
                const providers = $(`#domainProviderCombo`).combobox('getData');
                if (providers.length > 0) {
                    $(`#domainProviderCombo`).combobox('setValue', providers[0].value);
                }
            } catch (e) {
                console.error('加载初始化数据异常:', e);
            } finally {
                // 4. 关闭 $.messager.progress
                $.messager.progress('close');
            }
        })();
    },

    /**
     * 弹出编辑域名配置对话框 (秒现弹窗，然后通过 $.messager.progress 异步获取后端详情)
     * @param {Object} row 选中的当前行数据对象
     */
    showEditDialog: function (row) {
        // 1. 瞬间弹出窗口 (秒现)
        this.openDialog('编辑域名解析规则', async () => this.saveDomain('update'));

        this.clearForm();

        // 2. 展现 $.messager.progress
        $.messager.progress({
            title: '请稍候',
            msg: '正在读取该域名解析规则的凭证详情...',
            text: '加载中...'
        });

        // 3. 异步获取详情
        (async () => {
            try {
                await this.initClientCombo();
                await this.initProviderCombo();

                const res = await mmsrv.server.domain.getDetail({ id: row.id });
                if (res.success) {
                    $(`#${this.formId}`).form('load', res.data);
                    $(`#domainProviderCombo`).combobox('setValue', res.data.provider);
                } else {
                    $.messager.alert('错误', res.error, 'error');
                    $(`#${this.dialogId}`).dialog('close');
                }
            } catch (e) {
                console.error('获取编辑详情异常:', e);
                $(`#${this.dialogId}`).dialog('close');
            } finally {
                // 4. 关闭 $.messager.progress
                $.messager.progress('close');
            }
        })();
    },

    /**
     * 表单数据提交保存，智能分流后端 add/update 控制器方法
     * @param {string} type 动作类型：add 或者是 update
     */
    saveDomain: async function (type) {
        if (!$(`#${this.formId}`).form('validate')) return;

        const data = {};
        $(`#${this.formId}`).serializeArray().forEach(item => data[item.name] = item.value);

        $('#saveDomainBtn').linkbutton('disable').linkbutton({ text: '保存中...' });
        try {
            const res = await mmsrv.server.domain[type](data);
            if (res.success) {
                $(`#${this.dialogId}`).dialog('close');
                this.reloadData();
                $.messager.show({ title: '通知', msg: '保存域名解析规则成功' });
            } else {
                $.messager.alert('错误', res.error, 'error');
            }
        } finally {
            $('#saveDomainBtn').linkbutton('enable').linkbutton({ text: '确定' });
        }
    },

    /**
     * 物理删除域名解析配置，完成后触发后端 RELOAD 通知
     * @param {number} id 域名配置表中的主键 ID
     */
    deleteDomain: function (id) {
        $.messager.confirm('确认', '确定要删除此域名解析及同步规则吗？', async (r) => {
            if (r) {
                const res = await mmsrv.server.domain.delete({ id: id });
                if (res.success) {
                    this.reloadData();
                    $.messager.show({ title: '通知', msg: '删除成功' });
                } else {
                    $.messager.alert('错误', res.error, 'error');
                }
            }
        });
    },

    /**
     * 打开通用弹窗的统一方法 (高度限制 260px，非模态 modal:false，文字无粗体)
     * @param {string} title 弹窗标题
     * @param {Function} onSave 点击保存确定的异步回调函数
     */
    openDialog: function (title, onSave) {
        $(`#${this.dialogId}`).dialog({
            title: title,
            width: 460,
            height: 300,
            modal: false, // 严格满足规范 3：不要使用 modal=true
            closed: false,
            // 按钮字体及文字严禁使用粗体样式，完全契合规范 1
            buttons: [{
                text: '确定',
                id: 'saveDomainBtn',
                iconCls: 'icon-ok',
                handler: onSave,
                style: { fontWeight: 'normal' }
            }, {
                text: '取消',
                handler: () => $(`#${this.dialogId}`).dialog('close'),
                style: { fontWeight: 'normal' }
            }]
        });
    },

    // =========================================================================
    // 域名服务商 (Token 凭证) 全套管理交互 (新增、修改、删除)
    // =========================================================================

    /**
     * 弹出域名服务商管理列表对话框，并渲染加载 EasyUI Datagrid 列表 (高度 350px，非模态，关闭不销毁)
     */
    showTokenDialog: function () {
        // 1. 初始化 Datagrid 容器，加入 AccessKey Secret 显示 (满足要求 1)
        $(`#${this.tokenGridId}`).datagrid({
            fit: true,
            border: false,
            singleSelect: true,
            columns: [[
                { field: 'id', title: 'ID', width: 50, align: 'center' },
                {
                    field: 'provider', title: '服务商标识', width: 120,
                    formatter: (value) => this.formatProvider(value)
                },
                { field: 'access_key_id', title: 'AccessKey ID', width: 130 },
                { field: 'access_key_secret', title: 'AccessKey Secret', width: 150 },
                {
                    field: 'updated_at', title: '更新时间', width: 160, align: 'center',
                    formatter: (value) => this.formatDate(value)
                }
            ]]
        });

        // 2. 加载凭据数据
        this.reloadTokens();

        // 3. 弹出非模态弹窗，宽度调至 660px 完美呈现新增列 (规范 1 & 2 & 3)
        $(`#tokenDialog`).dialog({
            title: '域名服务商凭证管理',
            width: 660,
            height: 350,
            modal: false, // 不要使用 modal=true (规范 3)
            closed: false,
            // 关闭时不销毁 (规范 2)
            buttons: [{
                text: '关闭',
                handler: () => $(`#tokenDialog`).dialog('close'),
                style: { fontWeight: 'normal' }
            }]
        });
    },

    /**
     * 从后端反射拉取所有配置好的域名服务商凭证，并载入 Datagrid 表格中
     */
    reloadTokens: async function () {
        app.showLoading($(`#tokenDialog`), '正在拉取服务商凭据...');
        try {
            const data = await mmsrv.server.domain.tokenList();
            $(`#${this.tokenGridId}`).datagrid('loadData', data);
        } catch (e) {
            console.error('加载服务商列表异常:', e);
        } finally {
            app.hideLoading($(`#tokenDialog`));
        }
    },

    /**
     * 弹出添加服务商凭证对话框 (高度 240px，非模态)
     */
    showAddTokenDialog: function () {
        $(`#tokenEditForm`).form('clear');
        $(`#tokenProviderInput`).combobox('enable');
        this.openTokenEditDialog('新增域名服务商凭证', async () => this.saveToken());
    },

    /**
     * 弹出修改选中的服务商凭证对话框 (秒现弹窗，然后异步填充数据以保障秒现的极致体验)
     */
    showEditTokenDialog: function () {
        const row = $(`#${this.tokenGridId}`).datagrid('getSelected');
        if (!row) {
            $.messager.alert('提示', '请先选择需要修改的服务商凭证行！', 'info');
            return;
        }

        // 1. 瞬间弹出窗口 (秒现)
        this.openTokenEditDialog('修改域名服务商凭证', async () => this.saveToken());

        $(`#tokenEditForm`).form('clear');

        // 2. 展现 $.messager.progress
        $.messager.progress({
            title: '请稍候',
            msg: '正在读取服务商密匙凭证...',
            text: '加载中...'
        });

        // 3. 延时填充（确保动画与弹窗秒现）
        setTimeout(() => {
            $(`#tokenEditForm`).form('load', row);
            $(`#tokenProviderInput`).combobox('setValue', row.provider);
            $(`#tokenProviderInput`).combobox('disable');

            // 4. 关闭 $.messager.progress
            $.messager.progress('close');
        }, 100);
        0
    },

    /**
     * 保存/更新域名服务商凭据表单，完成后重载列表并刷新主域名关联 combobox
     */
    saveToken: async function () {
        if (!$(`#tokenEditForm`).form('validate')) return;

        const data = {};
        // 针对已禁用的 combobox，手动注入值保证发送
        $(`#tokenEditForm`).serializeArray().forEach(item => data[item.name] = item.value);
        if (!data.provider) {
            data.provider = $(`#tokenProviderInput`).combobox('getValue');
        }

        $('#saveTokenBtn').linkbutton('disable').linkbutton({ text: '保存中...' });
        try {
            const res = await mmsrv.server.domain.saveToken(data);
            if (res.success) {
                $(`#tokenEditDialog`).dialog('close');
                this.reloadTokens();
                $.messager.show({ title: '通知', msg: '保存凭证成功' });
            } else {
                $.messager.alert('错误', res.error, 'error');
            }
        } finally {
            $('#saveTokenBtn').linkbutton('enable').linkbutton({ text: '确定' });
        }
    },

    /**
     * 物理删除选中的域名服务商凭据 (不影响已经生成的静态 domain 解析配置记录)
     */
    deleteToken: function () {
        const row = $(`#${this.tokenGridId}`).datagrid('getSelected');
        if (!row) {
            $.messager.alert('提示', '请先选择需要删除的服务商凭据行！', 'info');
            return;
        }

        $.messager.confirm('确认', `确定要删除服务商 [${this.formatProvider(row.provider)}] 的 API 凭证吗？`, async (r) => {
            if (r) {
                const res = await mmsrv.server.domain.deleteToken({ id: row.id });
                if (res.success) {
                    this.reloadTokens();
                    $.messager.show({ title: '通知', msg: '删除成功' });
                } else {
                    $.messager.alert('错误', res.error, 'error');
                }
            }
        });
    },

    /**
     * 打开域名服务商编辑/新增弹窗的统一方法 (高度限制 240px，非模态 modal:false，文字无粗体)
     * @param {string} title 对话框标题
     * @param {Function} onSave 点击保存确定的异步回调函数
     */
    openTokenEditDialog: function (title, onSave) {
        $(`#tokenEditDialog`).dialog({
            title: title,
            width: 380,
            height: 280,
            modal: false, // 不要使用 modal=true
            closed: false,
            // 按钮字体及文字严禁使用粗体样式，完全契合规范 1
            buttons: [{
                text: '确定',
                id: 'saveTokenBtn',
                iconCls: 'icon-ok',
                handler: onSave,
                style: { fontWeight: 'normal' }
            }, {
                text: '取消',
                handler: () => $(`#tokenEditDialog`).dialog('close'),
                style: { fontWeight: 'normal' }
            }]
        });
    },

    /**
     * 从主表格工具栏触发编辑修改域名解析规则弹窗 (满足图5要求)
     * @returns {void}
     */
    showEditDialogFromToolbar: function () {
        const row = $(`#${this.gridId}`).table('getSelected');
        if (!row) {
            $.messager.alert('提示', '请先选择需要修改的域名解析记录！', 'info');
            return;
        }
        this.showEditDialog(row);
    },

    /**
     * 从主表格工具栏触发删除域名解析规则确认 (满足图5要求)
     * @returns {void}
     */
    deleteDomainFromToolbar: function () {
        const row = $(`#${this.gridId}`).table('getSelected');
        if (!row) {
            $.messager.alert('提示', '请先选择需要删除的域名解析记录！', 'info');
            return;
        }
        this.deleteDomain(row.id);
    }
};

// 显式挂载到 window 全局变量，彻底解决浏览器 inline onclick 作用域链中与 document.domain 碰撞的问题！
window.domain = domain;
