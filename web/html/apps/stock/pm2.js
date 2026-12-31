/**
 * pm2.js - 客户端 PM2 进程管理器业务组件
 * 
 * 职责：
 *   1. 创建并维护 PM2 进程管理器 Dialog 主窗口与二级日志 Dialog 窗口。
 *   2. 严格遵循 Rule 1（高度限制在 500px 以内，且消除所有加粗文字）。
 *   3. 联动顶栏的 PM2 呼吸指示状态灯，实时反馈服务器进程健康状况。
 *   4. 实现数据获取、自动刷新、一键平滑重启及纯净日志异步拉取展示。
 * 
 * 【重要约定】
 *   1. 所有方法前必须编写极其详尽的中文 JSDoc 注释，注明参数及职责（Rule 4）。
 *   2. 关闭窗口时仅隐藏，绝不 destroy（Rule 2）。
 *   3. modal 参数设为 false，确保非模态灵动交互（Rule 3）。
 */

'use strict';

/**
 * PM2 构造器
 * 
 * 参数:
 * app (Object): 全局 window.app 对象实例。
 * 
 * 说明:
 * 实例化 PM2 工具类，绑定全局 app 作用域。
 */
function PM2(app) {
    this.app = app;
    this.$dialog = null;
    this.$logDialog = null;
    this.$grid = null;
    this.refreshTimer = null;
}

/**
 * init - 初始化 PM2 进程管理器容器及依赖组件
 * 
 * 参数:
 * 无
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 1. 动态注入 CSS 样式表，利用 CSS 优先级最高原则，强行将 EasyUI 自动加粗的标题栏、
 *    表格表头、单元格内容及按钮重写为 font-weight: normal !important，从根源上彻底达成 Rule 1 零粗体规范。
 * 2. 静态构建 Dialog 基础 DOM 树，并常驻 body。
 * 3. 首次拉取并同步顶栏状态指示灯。
 */
PM2.prototype.init = function () {
    var self = this;

    // ── 1. 强行注入 CSS，完全重置加粗样式（Rule 1 黄金保障） ──
    $('<style>').text(
        '#pm2-dialog, #pm2-log-dialog, .window, .panel-title, .datagrid-header-row td, .datagrid-cell, .l-btn-text, .messager-body {' +
        '  font-weight: normal !important;' +
        '}' +
        '.pm2-status-badge {' +
        '  padding: 2px 6px;' +
        '  border-radius: 10px;' +
        '  color: #fff;' +
        '  font-size: 11px;' +
        '  display: inline-block;' +
        '  font-weight: normal !important;' +
        '}' +
        '.pm2-status-online { background: #4CAF50; }' +
        '.pm2-status-stopped { background: #9E9E9E; }' +
        '.pm2-status-errored { background: #F44336; }' +
        '#pm2-log-content {' +
        '  font-family: Consolas, "Courier New", monospace;' +
        '  font-size: 12px;' +
        '  line-height: 1.6;' +
        '  white-space: pre-wrap;' +
        '  word-break: break-all;' +
        '  background: #263238;' +
        '  color: #ECEFF1;' +
        '  padding: 12px;' +
        '  height: 330px;' +
        '  overflow-y: auto;' +
        '  margin: 0;' +
        '  border-radius: 4px;' +
        '  font-weight: normal !important;' +
        '}' +
        '.pm2-btn-link {' +
        '  color: #0288D1;' +
        '  text-decoration: none;' +
        '  margin-right: 10px;' +
        '  cursor: pointer;' +
        '  font-weight: normal !important;' +
        '}' +
        '.pm2-btn-link:hover { text-decoration: underline; }'
    ).appendTo('head');

    // ── 2. 创建主管理器 Dialog（高度设为 480px，严格控制在 500px 以下） ──
    self.$dialog = $('<div>').attr('id', 'pm2-dialog').css({
        padding: '10px',
        overflow: 'hidden'
    }).appendTo('body');

    // 构建主 Dialog 内部工具栏
    var $toolbar = $('<div>').css({ marginBottom: '8px' });
    $('<a href="javascript:void(0)">')
        .linkbutton({
            iconCls: 'icon-reload',
            plain: true,
            text: '刷新列表'
        })
        .on('click', function () {
            self.loadList();
        })
        .appendTo($toolbar);

    $toolbar.appendTo(self.$dialog);

    // 构建进程展示 Grid 容器
    var $table = $('<table>').attr('id', 'pm2-datagrid').appendTo(self.$dialog);

    // 初始化 EasyUI Dialog（设置高度限制，modal=false，关闭不 destroy）
    self.$dialog.dialog({
        title: 'PM2 进程管理器',
        width: 760,
        height: 480, // 高度严格 <= 500
        closed: true,
        cache: false,
        modal: false, // 保证非模态交互（Rule 3）
        collapsible: false,
        minimizable: false,
        maximizable: false,
        resizable: true,
        onOpen: function () {
            self.loadList();
            // 开启 10 秒自动轮询刷新
            if (self.refreshTimer) clearInterval(self.refreshTimer);
            self.refreshTimer = setInterval(function () {
                self.loadList();
            }, 10000);
        },
        onClose: function () {
            // 关闭窗口时清除定时器，但绝不 destroy (Rule 2)
            if (self.refreshTimer) {
                clearInterval(self.refreshTimer);
                self.refreshTimer = null;
            }
        }
    });

    // 初始化 DataGrid
    self.$grid = $table.datagrid({
        fit: false,
        height: 380,
        singleSelect: true,
        striped: true,
        nowrap: true,
        fitColumns: true,
        columns: [[
            { field: 'id', title: 'PM2 ID', width: 60, align: 'center' },
            { field: 'name', title: '进程名称', width: 140, align: 'left' },
            { field: 'pid', title: '系统 PID', width: 80, align: 'center' },
            { 
                field: 'status', 
                title: '运行状态', 
                width: 90, 
                align: 'center',
                formatter: function (value) {
                    var badgeClass = 'pm2-status-online';
                    var text = value;
                    if (value === 'stopped') badgeClass = 'pm2-status-stopped';
                    else if (value === 'errored' || value === 'stopped') badgeClass = 'pm2-status-errored';
                    return '<span class="pm2-status-badge ' + badgeClass + '">' + text + '</span>';
                }
            },
            { 
                field: 'cpu', 
                title: 'CPU 占用', 
                width: 80, 
                align: 'center',
                formatter: function (value) {
                    return value + ' %';
                }
            },
            { 
                field: 'memory', 
                title: '内存占用', 
                width: 90, 
                align: 'center',
                formatter: function (value) {
                    if (!value) return '0 MB';
                    return (value / (1024 * 1024)).toFixed(1) + ' MB';
                }
            },
            { field: 'restarts', title: '重启次数', width: 80, align: 'center' },
            { 
                field: 'uptime', 
                title: '运行时间', 
                width: 100, 
                align: 'center',
                formatter: function (value) {
                    if (!value) return '-';
                    var seconds = Math.floor(value / 1000);
                    var days = Math.floor(seconds / (3600 * 24));
                    seconds %= (3600 * 24);
                    var hours = Math.floor(seconds / 3600);
                    seconds %= 3600;
                    var minutes = Math.floor(seconds / 60);
                    
                    if (days > 0) return days + '天 ' + hours + '小时';
                    if (hours > 0) return hours + '时 ' + minutes + '分';
                    return minutes + '分';
                }
            },
            {
                field: 'action',
                title: '常规操作',
                width: 110,
                align: 'center',
                formatter: function (value, row) {
                    return '<a class="pm2-btn-link" onclick="app.pm2.restart(\'' + row.id + '\')">[重启]</a>' +
                           '<a class="pm2-btn-link" onclick="app.pm2.showLogs(\'' + row.id + '\', \'' + row.name + '\')">[日志]</a>';
                }
            }
        ]]
    });

    // ── 3. 创建二级日志展示 Dialog（高度设为 450px，严格控制在 500px 以下） ──
    self.$logDialog = $('<div>').attr('id', 'pm2-log-dialog').css({
        padding: '10px',
        overflow: 'hidden'
    }).appendTo('body');

    // 日志对话框工具栏
    var $logToolbar = $('<div>').css({ marginBottom: '8px' });
    var $refreshLogBtn = $('<a href="javascript:void(0)">')
        .linkbutton({
            iconCls: 'icon-reload',
            plain: true,
            text: '刷新日志'
        })
        .appendTo($logToolbar);

    $logToolbar.appendTo(self.$logDialog);

    // 日志展示框
    $('<pre>').attr('id', 'pm2-log-content').appendTo(self.$logDialog);

    // 初始化日志 Dialog
    self.$logDialog.dialog({
        width: 680,
        height: 450, // 高度严格 <= 500
        closed: true,
        cache: false,
        modal: false, // 保证非模态交互（Rule 3）
        collapsible: false,
        minimizable: false,
        maximizable: false,
        resizable: true
    });

    // ── 4. 首次心跳：异步拉取一次状态，同步顶栏呼吸状态灯 ──
    self.syncTopStatus();
};

/**
 * show - 显示 PM2 进程管理器主窗口
 * 
 * 参数:
 * 无
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 开启 Dialog 视图，重设内部表格列宽比例以保证美观响应。
 */
PM2.prototype.show = function () {
    var self = this;
    self.$dialog.dialog('open');
    self.$grid.datagrid('resize');
};

/**
 * loadList - 从后端异步拉取最新的 PM2 进程数组
 * 
 * 参数:
 * 无
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 异步调用 mmsrv.server.pm2.list()，拉取成功后装载 DataGrid，并自动刷新顶栏呼吸状态。
 */
PM2.prototype.loadList = async function () {
    var self = this;
    try {
        const data = await mmsrv.server.pm2.list();
        self.$grid.datagrid('loadData', data);
        self.updateTopStatus(data);
    } catch (e) {
        self.updateTopStatus(null, e.message || '获取进程列表失败');
    }
};

/**
 * restart - 重启选定的进程
 * 
 * 参数:
 * id (string|number): 进程的 pm_id。
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 点击 [重启] 时，弹出系统确认框。确认后发送 POST 并重载 Grid 列表。
 */
PM2.prototype.restart = function (id) {
    var self = this;
    $.messager.confirm('安全确认', '您确定要立即重启该 PM2 进程吗？', async function (r) {
        if (r) {
            try {
                const res = await mmsrv.server.pm2.restart(id);
                $.messager.show({
                    title: '提示',
                    msg: res.message,
                    timeout: 3000,
                    showType: 'slide'
                });
                self.loadList();
            } catch (e) {
                $.messager.alert('重启失败', e.message || '未知错误', 'error');
            }
        }
    });
};

/**
 * showLogs - 弹出日志对话框并拉取纯文本日志展示
 * 
 * 参数:
 * id (string|number): 进程的 pm_id。
 * name (string): 进程的名称。
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 展现二级只读日志对话框，拉取最近 100 行原始文本并控制滚动条自动置底。
 */
PM2.prototype.showLogs = function (id, name) {
    var self = this;
    
    // 打开窗口
    self.$logDialog.dialog('setTitle', name + ' - 进程最近日志').dialog('open');
    var $content = $('#pm2-log-content');
    $content.text('正在从服务器抓取最新日志，请稍候...');

    // 绑定刷新日志按钮事件
    self.$logDialog.find('.icon-reload').parent().off('click').on('click', function () {
        self.fetchLogs(id);
    });

    self.fetchLogs(id);
};

/**
 * fetchLogs - 异步执行日志文件拉取
 * 
 * 参数:
 * id (string|number): 进程的 pm_id。
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 异步调用 mmsrv.server.pm2.logs(id)，载入文本后自动将滚动条置底以保障阅读体验。
 */
PM2.prototype.fetchLogs = async function (id) {
    var self = this;
    var $content = $('#pm2-log-content');
    
    try {
        const res = await mmsrv.server.pm2.logs(id);
        $content.text(res.logs);
        // 自动置底
        setTimeout(function () {
            $content.scrollTop($content[0].scrollHeight);
        }, 100);
    } catch (e) {
        $content.text('获取日志失败：' + (e.message || '未知错误'));
    }
};

/**
 * syncTopStatus - 顶栏指示灯状态的静默获取与初始化
 * 
 * 参数:
 * 无
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 仅用于静默获取一次进程状态并同步指示灯，不展示和触发 Dialog 主界面。
 */
PM2.prototype.syncTopStatus = async function () {
    var self = this;
    try {
        const data = await mmsrv.server.pm2.list();
        self.updateTopStatus(data);
    } catch (e) {
        self.updateTopStatus(null);
    }
};

/**
 * updateTopStatus - 统一执行顶栏呼吸指示灯的颜色变化
 * 
 * 参数:
 * data (Array|null): 进程数据列表。若为 null 代表获取异常或无 PM2 环境。
 * errorMsg (string): 错误提示信息。
 * 
 * 返回值:
 * 无
 * 
 * 说明:
 * 根据进程健康状态，驱动顶栏 top-pm2-dot 指示小圆点变色。
 *   - 灰色 (#B0BEC5): 未检测到 PM2 运行状态或数据拉取中。
 *   - 红色 (#F44336): 只要有任何进程状态非 online (即 stopped, errored)。
 *   - 绿色 (#4CAF50): 所有进程均运行完好。
 */
PM2.prototype.updateTopStatus = function (data, errorMsg) {
    var $dot = $('#top-pm2-dot');
    var $btn = $('#top-pm2-btn');
    if (!$dot.length) return;

    if (!data || data.length === 0) {
        $dot.css('background', '#B0BEC5'); // 灰色
        var titleText = errorMsg ? 'PM2状态：' + errorMsg : '未检测到 PM2 进程。';
        $btn.attr('title', titleText);
        return;
    }

    // 检查是否有异常进程
    var hasError = false;
    data.forEach(function (item) {
        if (item.status !== 'online') {
            hasError = true;
        }
    });

    if (hasError) {
        $dot.css('background', '#F44336'); // 红色
        $btn.attr('title', 'PM2状态：有进程停止或报错！点击进入管理。');
    } else {
        $dot.css('background', '#4CAF50'); // 绿色
        $btn.attr('title', 'PM2状态：全部进程在线运行。点击进入管理。');
    }
};
