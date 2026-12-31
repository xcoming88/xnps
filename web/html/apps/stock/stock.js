/**
 * stock.js（客户端）- 股票列表管理模块类
 * --------------------------------------------------
 * 职责：
 *   在指定容器内渲染股票列表，并提供新增、编辑、删除等基础管理功能。
 *   结合 mmsrv 框架实现更安全的远程方法调度，不依赖静态 URL 通信。
 * 
 * 调用方式：
 *   const stock = new Stock(app);
 *   stock.init(containerId);
 * 
 * 规范：
 *   - 模块内部 UI 对话框均复用单例模式，关闭时不销毁仅隐藏。
 *   - 对话框高度设为 240px 严格小于 500px（规范 1）。
 *   - 弹窗 modal 属性设为 false 保证灵动性（规范 3）。
 *   - 所有方法均具备详尽的中文参数与功能描述 JSDoc 注释（规范 4）。
 */

'use strict';

class Stock {

    /**
     * Stock 构造函数
     * @param {Object} app - 全局应用程序框架的实例，用于读取配置等
     */
    constructor(app) {
        /** @type {Object} 全局 app 对象引用 */
        this.app = app;

        /** @type {jQuery} 股票列表 datagrid 的 jQuery 对象 */
        this.$grid = null;

        /** @type {jQuery} 添加对话框 jQuery 对象（延迟创建，复用） */
        this.$dlgAdd = null;

        /** @type {jQuery} 添加对话框中的 form jQuery 对象 */
        this.$formAdd = null;

        /** @type {jQuery} 添加对话框中的"代码"输入框 jQuery 对象 */
        this.$addCode = null;

        /** @type {jQuery} 添加对话框中的"名称"输入框 jQuery 对象 */
        this.$addName = null;

        /** @type {jQuery} 修改对话框 jQuery 对象（延迟创建，复用） */
        this.$dlgEdit = null;

        /** @type {jQuery} 修改对话框中的 form jQuery 对象 */
        this.$formEdit = null;

        /** @type {jQuery} 修改对话框中的"代码"输入框 jQuery 对象 */
        this.$editCode = null;

        /** @type {jQuery} 修改对话框中的"名称"输入框 jQuery 对象 */
        this.$editName = null;
    }

    /**
     * _buildGrid - 在指定容器内创建股票列表 datagrid (使用 mmsrv 框架的高效 loader)
     * 
     * @param {string} containerId - 由调用方传入的容器元素 ID
     */
    _buildGrid(containerId) {
        var self = this;
        this.$grid = $('<table>');
        $('#' + containerId).append(this.$grid);

        this.$grid.datagrid({
            loadMsg: '加载中...',
            fitColumns: true,
            singleSelect: true,
            pagination: false,
            columns: [[
                { field: 'id', title: 'ID', width: 40, align: 'center' },
                { field: 'code', title: '代码', width: 70, align: 'center' },
                { field: 'name', title: '名称', width: 100 }
            ]],
            loader: async function (param, success, error) {
                try {
                    const data = await mmsrv.server.stock.list();
                    success(data);
                } catch (e) {
                    error(e);
                }
            },
            onSelect: function (index, row) {
                if (self.app.analysis) {
                    self.app.analysis.selectStock(row);
                }
            },
            onLoadError: function () {
                $.messager.alert('错误', '股票列表加载失败', 'error');
            }
        });
    }

    /**
     * _buildAddDialog - 延迟创建添加股票对话框（单例复用模式）
     * 内部所有的 DOM 元素均保存在本实例变量中，避免硬编码选择器冲突
     */
    _buildAddDialog() {
        if (this.$dlgAdd) return;

        var self = this;

        this.$addCode = $('<input>').attr({ name: 'code', 'class': 'easyui-textbox' })
            .css('width', '180px')
            .attr('data-options', "required:true,validType:'length[1,10]',prompt:'例如：300144'");

        this.$addName = $('<input>').attr({ name: 'name', 'class': 'easyui-textbox' })
            .css('width', '180px')
            .attr('data-options', "required:true,validType:'length[1,50]',prompt:'例如：宋城演艺'");

        this.$formAdd = $('<form>').attr('method', 'post').append(
            $('<div>').css({ padding: '16px 20px' }).append(this._formRow('股票代码', this.$addCode)),
            $('<div>').css({ padding: '0 20px 16px' }).append(this._formRow('股票名称', this.$addName))
        );

        this.$dlgAdd = $('<div>').appendTo('body').append(this.$formAdd);

        this.$dlgAdd.dialog({
            title: '添加股票',
            width: 300,
            height: 240,
            closed: true,
            modal: false, // 遵循规范 3：不要使用 modal=true
            buttons: [
                { text: '确定', handler: function () { self._doAdd(); } },
                { text: '取消', handler: function () { self.$dlgAdd.dialog('close'); } }
            ],
            onClose: function () { /* 关闭时不销毁仅隐藏，复用实例 */ }
        });

        $.parser.parse(this.$dlgAdd);
    }

    /**
     * _buildEditDialog - 延迟创建修改股票对话框（单例复用模式）
     * 内部所有的 DOM 元素均保存在本实例变量中，避免硬编码选择器冲突
     */
    _buildEditDialog() {
        if (this.$dlgEdit) return;

        var self = this;

        this.$editCode = $('<input>').attr({ name: 'code', 'class': 'easyui-textbox' })
            .css('width', '180px')
            .attr('data-options', "required:true,validType:'length[1,10]'");

        this.$editName = $('<input>').attr({ name: 'name', 'class': 'easyui-textbox' })
            .css('width', '180px')
            .attr('data-options', "required:true,validType:'length[1,50]'");

        this.$formEdit = $('<form>').attr('method', 'post').append(
            $('<div>').css({ padding: '16px 20px' }).append(this._formRow('股票代码', this.$editCode)),
            $('<div>').css({ padding: '0 20px 16px' }).append(this._formRow('股票名称', this.$editName))
        );

        this.$dlgEdit = $('<div>').appendTo('body').append(this.$formEdit);

        this.$dlgEdit.dialog({
            title: '修改股票',
            width: 300,
            height: 240,
            closed: true,
            modal: false, // 遵循规范 3：不要使用 modal=true
            buttons: [
                { text: '确定', handler: function () { self._doEdit(); } },
                { text: '取消', handler: function () { self.$dlgEdit.dialog('close'); } }
            ],
            onClose: function () { /* 关闭时不销毁仅隐藏，复用实例 */ }
        });

        $.parser.parse(this.$dlgEdit);
    }

    /**
     * _formRow - 创建一行标准表单标签与控件排版
     * 
     * @param {string} label  - 标签文字
     * @param {jQuery} $input - 输入控件的 jQuery 对象
     * @returns {jQuery}
     */
    _formRow(label, $input) {
        return $('<div>').css({ marginBottom: '4px' }).append(
            $('<label>').text(label + '：').css({ display: 'inline-block', width: '70px', textAlign: 'right' }),
            $input
        );
    }

    /**
     * _doAdd - 执行新增股票的异步提交逻辑
     */
    async _doAdd() {
        var self = this;
        if (!this.$formAdd.form('validate')) return;

        var code = this.$addCode.textbox('getValue').trim();
        var name = this.$addName.textbox('getValue').trim();

        try {
            await mmsrv.server.stock.add(code, name);
            self.$dlgAdd.dialog('close');
            self.$grid.datagrid('reload');
            $.messager.show({ title: '成功', msg: '股票已添加', timeout: 2000 });
        } catch (e) {
            $.messager.alert('失败', e.message || '添加失败', 'error');
        }
    }

    /**
     * _doEdit - 执行修改股票的异步提交逻辑
     */
    async _doEdit() {
        var self = this;
        if (!this.$formEdit.form('validate')) return;

        var row = this.$grid.datagrid('getSelected');
        var code = this.$editCode.textbox('getValue').trim();
        var name = this.$editName.textbox('getValue').trim();

        try {
            await mmsrv.server.stock.update(row.id, code, name);
            self.$dlgEdit.dialog('close');
            self.$grid.datagrid('reload');
            $.messager.show({ title: '成功', msg: '股票已修改', timeout: 2000 });
        } catch (e) {
            $.messager.alert('失败', e.message || '修改失败', 'error');
        }
    }

    /**
     * init - 股票列表组件初始化入口，由 index.js 调用
     * 
     * @param {string} containerId - 渲染股票列表的外部容器 DOM 元素 ID
     */
    init(containerId) {
        this._buildGrid(containerId);
    }

    /**
     * add - 唤起新增股票对话框界面
     */
    add() {
        this._buildAddDialog();
        this.$formAdd.form('reset');
        this.$dlgAdd.dialog('open').dialog('center');
    }

    /**
     * edit - 唤起修改股票对话框界面，并回显选中行数据
     */
    edit() {
        var row = this.$grid.datagrid('getSelected');
        if (!row) {
            $.messager.alert('提示', '请先选择一条股票记录', 'info');
            return;
        }
        this._buildEditDialog();
        this.$editCode.textbox('setValue', row.code);
        this.$editName.textbox('setValue', row.name);
        this.$dlgEdit.dialog('open').dialog('center');
    }

    /**
     * remove - 确认删除指定股票的核心事务方法
     * 仅删除 stock 表中行数据，不对已抓取的历史 ticks 物理表进行连带删除
     */
    remove() {
        var self = this;
        var row = this.$grid.datagrid('getSelected');
        if (!row) {
            $.messager.alert('提示', '请先选择一条股票记录', 'info');
            return;
        }
        $.messager.confirm('确认删除',
            '确定要删除股票【' + row.name + '（' + row.code + '）】吗？<br>注：历史抓取数据不会被删除。',
            async function (ok) {
                if (!ok) return;
                try {
                    await mmsrv.server.stock.delete(row.id);
                    self.$grid.datagrid('reload');
                    $.messager.show({ title: '成功', msg: '股票已删除', timeout: 2000 });
                } catch (e) {
                    $.messager.alert('失败', e.message || '删除失败', 'error');
                }
            }
        );
    }

}

// 挂载至全局 window，以供 index.js 能够正常引用并实例化类
window.Stock = Stock;
