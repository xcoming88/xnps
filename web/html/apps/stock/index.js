/**
 * NPS内网穿透管理系统 - 主框架入口
 */
const app = {
    user: null, // 全局用户实例

    // 🚀 初始化应用环境
    init: async function () {
        // 1. 加载核心类库
        await mmsrv.loadlib("easyui");
        await mmsrv.loadjs("/html/lib/crypto.js");
        await mmsrv.loadjs("/html/lib/mmsrv/jquery.table.js");
        await mmsrv.loadjs("/html/lib/echarts/echarts.min.js");
        await mmsrv.loadjs("/html/apps/stock/analysis.js");
        await mmsrv.loadjs("/html/apps/stock/pm2.js");
        await mmsrv.loadjs("/html/apps/stock/stock.js");
        $(async () => {
            // 3. 注入全局美化样式
            this.injectStyles();
            // 4. 构建并显示主界面
            this.setupUI();
        });
    },

    /**
     * 注入全局美化样式
     */
    injectStyles: function () {
        const style = `
            html, body {
            margin: 0 !important;
            padding: 0 !important;
            width: 100%;
            height: 100%;
            overflow: hidden;
        }
        /* 调整 EasyUI BorderLayout 分割线宽度至 2px，颜色为现代高雅浅灰 */
        .layout-split-proxy-h, .layout-split-h {
            width: 2px !important;
            background: #CFD8DC !important;
        }
        .layout-split-proxy-v, .layout-split-v {
            height: 2px !important;
            background: #CFD8DC !important;
        }
        /* 清除 center 和 east 面板容器的默认内边距 */
        #center-panel, #east-panel {
            padding: 0px !important;
        }
        `;
        const styleSheet = document.createElement('style');
        styleSheet.textContent = style;
        document.head.appendChild(styleSheet);
    },

    /**
     * setupUI - 程序入口方法
     * 
     * 负责：
     *   1. 构建 EasyUI BorderLayout 布局（north / west / center）
     *   2. 在 west 区域创建工具栏（添加/修改/删除）和股票列表容器
     *   3. 依次加载各功能模块并初始化
     * 
     * 新模块加载位置：在本方法末尾，按顺序调用 app.模块名.init()
     */
    setupUI: function () {

        // ── 1. 创建 West 区域的工具按钮容器并追加至 body ──
        var $tools = $('<div>').attr('id', 'west-tools');

        $('<a>').attr({
            href: 'javascript:void(0)',
            'class': 'icon-add',
            title: '添加股票'
        }).on('click', function () {
            if (app.stock) app.stock.add();
        }).appendTo($tools);

        $('<a>').attr({
            href: 'javascript:void(0)',
            'class': 'icon-edit',
            title: '修改股票'
        }).on('click', function () {
            if (app.stock) app.stock.edit();
        }).appendTo($tools);

        $('<a>').attr({
            href: 'javascript:void(0)',
            'class': 'icon-remove',
            title: '删除股票'
        }).on('click', function () {
            if (app.stock) app.stock.remove();
        }).appendTo($tools);

        $tools.appendTo('body');

        // ── 2. 先构建所有的 DOM 节点并追加到 body 中，设置好 data-options 属性 ──

        // North 区域：顶部标题栏（左右 Flex 两端排列布局）
        var $north = $('<div>').attr('data-options', "region:'north',border:false")
            .css({
                height: '36px',
                background: '#455A64',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '0 16px'
            });

        // 左侧：系统标题（非粗体）
        $('<div>').css({ display: 'flex', alignItems: 'center' }).append(
            $('<span>').text('股票数据分析系统').css({ color: '#fff', fontSize: '15px', fontWeight: 'normal' })
        ).appendTo($north);

        // 右侧：PM2 进程管理入口按钮
        var $pm2Btn = $('<a>').attr({
            id: 'top-pm2-btn',
            href: 'javascript:void(0)'
        }).css({
            color: '#ECEFF1',
            fontSize: '13px',
            textDecoration: 'none',
            display: 'flex',
            alignItems: 'center',
            background: '#546E7A',
            padding: '4px 10px',
            borderRadius: '3px',
            transition: 'background 0.2s'
        }).hover(
            function () { $(this).css('background', '#78909C'); },
            function () { $(this).css('background', '#546E7A'); }
        ).on('click', function () {
            if (app.pm2) app.pm2.show();
        });

        // 呼吸状态点：灰色代表拉取中或休眠，绿色代表活跃运行，红色代表存在进程异常
        $('<span>').attr('id', 'top-pm2-dot').css({
            width: '8px',
            height: '8px',
            borderRadius: '50%',
            background: '#B0BEC5',
            marginRight: '6px',
            display: 'inline-block'
        }).appendTo($pm2Btn);

        // 按钮文本完全重置为非粗体（Rule 1）
        $('<span>').text('PM2 进程管理').css({ fontWeight: 'normal' }).appendTo($pm2Btn);

        $('<div>').append($pm2Btn).appendTo($north);
        $north.appendTo('body');

        // West 区域：股票列表外面板（在 data-options 中绑定 tools 指向 #west-tools）
        var $westPanel = $('<div>').attr({
            id: 'west-panel',
            'data-options': "region:'west',title:'股票列表',split:true,border:true,tools:'#west-tools'"
        }).css({
            width: '220px'
        }).appendTo('body');

        // West 内部：股票列表容器
        $('<div>').attr('id', 'stock-list-container')
            .appendTo($westPanel);

        // Center 区域：主内容区（包含收盘价与成交额折线联动图）
        $('<div>').attr({
            id: 'center-panel',
            'data-options': "region:'center',border:true,title:'收盘价与成交额日折线图'"
        }).appendTo('body');

        // East 区域：分析主内容区（包含单笔成交额柱状图与金额过滤器）
        $('<div>').attr({
            id: 'east-panel',
            'data-options': "region:'east',title:'单笔成交买卖分布对比',split:true,border:true"
        }).css({
            width: '600px'
        }).appendTo('body');

        // ── 3. 调用 layout()，使 EasyUI 自动解析并渲染 BorderLayout ──
        $('body').layout();

        app.stock = new Stock(app);
        app.stock.init('stock-list-container');
        app.analysis = new Analysis(app);
        app.analysis.init('center-panel', 'east-panel');
        app.pm2 = new PM2(app);
        app.pm2.init();
    }

};

// 启动应用
app.init();
