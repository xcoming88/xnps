/**
 * NPC 客户端管理模块 (npc_client.js)
 * --------------------------------------------------
 * 逻辑说明：
 * 1. 初始化 (init)：在首页导航点击后通过 app.js 动态加载并调用。
 * 2. 数据展示：使用 EasyUI DataGrid 展示客户端列表，并实时判断在线状态。
 * 3. 异步操作：通过 mmsrv.server.npc_client 代理调用后端方法。
 * 4. 安全交互：删除操作会弹出二次确认，告知级联删除风险。
 */

const npc_client = {
    // 数据表格容器 ID
    gridId: 'npcClientGrid',

    /**
     * 模块初始化入口
     */
    init: async function () {
        this.injectStyles();
        this.renderLayout();
        this.initGrid();
    },

    /**
     * 动态注入所需样式 (如修复 icon-copy 缺失)
     */
    injectStyles: function () {
        // 移除自定义绘图，改用 EasyUI 标准图标
    },

    /**
     * 渲染页面基础布局
     * 包括顶部工具栏、表格容器以及编辑/新增对话框
     */
    renderLayout: function () {
        const html = `
            <div class="easyui-layout" data-options="fit:true">
                <div data-options="region:'north',border:false" style="height:40px; padding:5px; background:#f5f5f5; border-bottom:1px solid #ddd; display:flex; align-items:center; gap:5px;">
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-add'" onclick="npc_client.showAddDialog()">新增客户端</a>
                    <span style="color:#ccc">|</span>
                    <a href="javascript:void(0)" class="easyui-linkbutton" data-options="plain:true,iconCls:'icon-reload'" onclick="npc_client.reloadData()">刷新</a>
                </div>
                <div data-options="region:'center',border:false" style="padding:0;">
                    <div id="${this.gridId}" style="width:100%; height:100%;"></div>
                </div>
            </div>

            <!-- 新增/编辑客户端对话框 -->
            <div id="npcClientDialog" style="display:none; padding:20px; overflow:hidden">
                <form id="npcClientForm">
                    <input type="hidden" name="id">
                    <div style="margin-bottom:15px">
                        <label class="label" style="display:block; margin-bottom:5px">客户端名称</label>
                        <input name="client_name" class="easyui-textbox" data-options="required:true, prompt:'例如：家里的树莓派'" style="width:100%; height:32px">
                    </div>
                    <div style="color:#888; font-size:12px;">
                        提示：新增成功后将自动生成 VKey，用于客户端连接认证。
                    </div>
                </form>
            </div>
        `;
        const $target = $(this.targetContainer || '#contentFrame');
        $target.html(html);
        $.parser.parse($target);
    },

    /**
     * 初始化数据表格组件 (使用 jquery.table.js)
     * 配置展示列、居中对齐、状态渲染及操作按钮
     */
    initGrid: function () {
        $(`#${this.gridId}`).table({
            columns: [[
                { field: 'id', title: 'ID', width: 60, align: 'center' },
                { field: 'client_name', title: '客户端名称', width: 150 },
                {
                    field: 'client_key', title: '连接密钥 (VKey)', width: 260,
                    formatter: (value) => {
                        return `<span style="font-family:monospace; color:#2a5298;">${value}</span>`;
                    }
                },
                {
                    field: 'is_online', title: '状态', width: 80, align: 'center',
                    formatter: (value) => {
                        if (value === 1) {
                            return '<span style="background:#4caf50; color:#fff; padding:2px 6px; border-radius:10px; font-size:12px;">在线</span>';
                        } else {
                            return '<span style="background:#9e9e9e; color:#fff; padding:2px 6px; border-radius:10px; font-size:12px;">离线</span>';
                        }
                    }
                },
                {
                    field: 'connect_ip', title: '最近连接 IP', width: 150, align: 'center',
                    formatter: (value) => value ? `<span style="color:#2a5298; font-family:monospace;">${value}</span>` : '<span style="color:#ccc">-</span>'
                },
                {
                    field: 'udp_endpoint', title: 'UDP 端点 (P2P)', width: 160, align: 'center',
                    formatter: (value) => value ? `<span style="color:#52c41a; font-family:monospace;">${value}</span>` : '<span style="color:#ccc">-</span>'
                },
                {
                    field: 'last_heartbeat', title: '最后心跳', width: 160, align: 'center',
                    formatter: (value) => {
                        if (!value) return '<span style="color:#ccc">-</span>';
                        const date = new Date(value);
                        // 根据用户特别说明要求：此列时间需要显示到 hh:mm:ss 部分
                        const Y = date.getFullYear();
                        const M = String(date.getMonth() + 1).padStart(2, '0');
                        const D = String(date.getDate()).padStart(2, '0');
                        const hh = String(date.getHours()).padStart(2, '0');
                        const mm = String(date.getMinutes()).padStart(2, '0');
                        const ss = String(date.getSeconds()).padStart(2, '0');
                        return `${Y}-${M}-${D} ${hh}:${mm}:${ss}`;
                    }
                },
                {
                    field: '_operate', title: '操作', width: 180, align: 'center',
                    formatter: (value, row) => {
                        return `
                            <a href="javascript:void(0)" style="color:#1890ff; text-decoration:none; margin-right:10px" 
                               onclick="npc_client.showEditDialog(${JSON.stringify(row).replace(/"/g, '&quot;')})">编辑</a>
                            <a href="javascript:void(0)" style="color:#ff4d4f; text-decoration:none; margin-right:10px" 
                               onclick="npc_client.deleteClient(${row.id})">删除</a>
                            <a href="javascript:void(0)" style="color:#2a5298; text-decoration:none" 
                               onclick="npc_client.refreshKey(${row.id})">重置Key</a>
                        `;
                    }
                }
            ]],
            data: []
        });

        this.reloadData();
    },

    /**
     * 异步重新加载数据
     * 通过 mmsrv 代理异步调用后端 list 方法，加载到 table 中并展示
     */
    reloadData: async function () {
        const $grid = $(`#${this.gridId}`);
        app.showLoading($grid);
        try {
            const data = await mmsrv.server.npc_client.list();
            if ($grid.length === 0) return;
            $grid.table('loadData', data);
        } catch (e) {
            console.error('加载 NPC 客户端数据失败:', e);
        } finally {
            app.hideLoading($grid);
        }
    },

    /**
     * 弹出新增客户端对话框
     * 清空原有表单内容，弹出对话框并配置保存事件
     */
    showAddDialog: function () {
        $('#npcClientForm').form('clear');
        this.openDialog('新增客户端', async () => {
            const name = $('input[name="client_name"]').val();
            if (!name) return;

            $('#saveNpcBtn').linkbutton('disable').linkbutton({ text: '保存中...' });
            try {
                const res = await mmsrv.server.npc_client.add(name);
                if (res.success) {
                    $('#npcClientDialog').dialog('close');
                    this.reloadData();
                } else {
                    $.messager.alert('错误', res.error, 'error');
                }
            } finally {
                $('#saveNpcBtn').linkbutton('enable').linkbutton({ text: '确定' });
            }
        });
    },

    /**
     * 弹出编辑客户端对话框
     * 将选中行的数据填充进表单，打开对话框并配置保存事件
     * @param {object} row 当前编辑的客户端数据行对象
     */
    showEditDialog: function (row) {
        $('#npcClientForm').form('load', row);
        this.openDialog('编辑客户端', async () => {
            const name = $('input[name="client_name"]').val();
            $('#saveNpcBtn').linkbutton('disable').linkbutton({ text: '保存中...' });
            try {
                const res = await mmsrv.server.npc_client.update(row.id, name);
                if (res.success) {
                    $('#npcClientDialog').dialog('close');
                    this.reloadData();
                } else {
                    $.messager.alert('错误', res.error, 'error');
                }
            } finally {
                $('#saveNpcBtn').linkbutton('enable').linkbutton({ text: '确定' });
            }
        });
    },

    /**
     * 对话框通用打开与配置方法
     * @param {string} title 对话框的标题文字
     * @param {function} onSave 点击保存“确定”按钮时的异步回调函数
     */
    openDialog: function (title, onSave) {
        $('#npcClientDialog').dialog({
            title: title,
            width: 350,
            height: 240,
            modal: false, // 遵循规范 3：所有 window/dialog 不要使用 modal=true
            closed: false,
            buttons: [{
                text: '确定',
                id: 'saveNpcBtn',
                iconCls: 'icon-ok',
                handler: onSave
            }, {
                text: '取消',
                handler: () => $('#npcClientDialog').dialog('close')
            }]
        });
    },

    /**
     * 删除指定的 NPC 客户端
     * 删除前展示二次确认警告以说明级联删除的潜在风险
     * @param {number} id 待删除客户端的 ID
     */
    deleteClient: function (id) {
        $.messager.confirm('极其重要', '删除此客户端将同时删除其名下所有的“端口映射”及“日志”，此操作不可恢复！是否确定？', async (r) => {
            if (r) {
                const res = await mmsrv.server.npc_client.delete(id);
                if (res.success) {
                    this.reloadData();
                } else {
                    $.messager.alert('错误', res.error, 'error');
                }
            }
        });
    },

    /**
     * 重置指定的 NPC 客户端 VKey 连接密钥
     * 重置前会进行警告，重置将断开现有客户端的连接
     * @param {number} id 待重置的客户端 ID
     */
    refreshKey: function (id) {
        $.messager.confirm('确认', '重置密钥会导致现有的客户端连接断开，需要更新客户端配置，是否继续？', async (r) => {
            if (r) {
                const res = await mmsrv.server.npc_client.refreshKey(id);
                if (res.success) {
                    $.messager.show({ title: '成功', msg: '密钥重置成功' });
                    this.reloadData();
                } else {
                    $.messager.alert('错误', res.error, 'error');
                }
            }
        });
    },

    /**
     * 辅助复制密钥方法：手动复制指定 VKey 至剪贴板并展示提示消息
     * @param {string} key 待复制的 VKey 字符串
     */
    copyKey: function (key) {
        mmsrv.copyToClipboard(key);
        $.messager.show({ title: '成功', msg: '密钥已复制到剪贴板' });
    }
};
