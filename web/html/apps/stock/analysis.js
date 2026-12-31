/**
 * analysis.js（客户端）- 股票数据分析与联动图表模块类
 * 
 * 职责：
 *   1. 动态加载 ECharts 图表库，构建 center 和 east 区域的 DOM UI 与 EasyUI 控件。
 *   2. 实现折线图的双图联动（包含收盘价与日成交额），支持前端动态“天数抽样”重新绘图。
 *   3. 监听折线图点点击事件，精准计算涵盖的日期序列。
 *   4. 支持按分割基准金额，动态分桶加载并绘制成交额分布图。
 *   5. 金额分布图采用 90 度旋转设计，以成交金额 (万元)、成交量 (手) 与成交笔数 (笔) 三曲线展示。
 *   6. 支持垂直滚动缩放（dataZoom），并深度定制 Tooltip 的完美易读格式。
 * 
 * 规范：
 *   1. 严格遵守“所有文字样式不允许使用粗体”（规则1），所有 ECharts 和自定义 DOM 样式均使用 normal 字体。
 *   2. 方法前均有详细的功能和参数说明注释（规则4）。
 *   3. 联动分析交互紧凑，完美支持自适应大小与错误防范。
 */

'use strict';

class Analysis {

    /**
     * Analysis 构造函数
     * @param {Object} app - 全局应用程序框架实例
     */
    constructor(app) {
        /** @type {Object} 全局app对象引用 */
        this.app = app;

        /** @type {string} Center 容器元素 ID */
        this.centerId = null;

        /** @type {string} East 容器元素 ID */
        this.eastId = null;

        /** @type {Object} 当前选中的股票数据对象 (e.g. { id, code, name }) */
        this.selectedStock = null;

        /** @type {Array<Object>} 接口获取的这只股票全部日级汇总数据列表 */
        this.allDailyData = [];

        /** @type {Array<string>} 当前点击折线图选中的具体日期范围 (格式：yyyy-MM-dd) */
        this.selectedDates = [];

        // ── EasyUI 控件 jQuery 对象 ───────────────────
        /** @type {jQuery} 天数输入框 */
        this.$dayInput = null;

        /** @type {jQuery} 金额分割输入下拉框 */
        this.$bucketInput = null;

        // ── ECharts 实例引用 ───────────────────────────
        /** @type {Object} 买入-卖出净值折线图实例 */
        this.dailyNetChart = null;

        /** @type {Object} 日收盘价折线图实例 */
        this.closeChart = null;

        /** @type {Object} 日成交额折线图实例 */
        this.amountChart = null;

        /** @type {Object} 买入成交分布图实例 */
        this.buyChart = null;

        /** @type {Object} 买卖净值分布图实例 */
        this.netChart = null;

        /** @type {Object} 卖出成交分布图实例 */
        this.sellChart = null;

        // ── ECharts 容器 jQuery 对象 ───────────────────
        /** @type {jQuery} 买入-卖出净值折线图容器 */
        this.$dailyNetChartContainer = null;

        /** @type {jQuery} 收盘价容器 */
        this.$closeChartContainer = null;

        /** @type {jQuery} 成交额容器 */
        this.$amountChartContainer = null;

        /** @type {jQuery} 买入图容器 */
        this.$buyChartContainer = null;

        /** @type {jQuery} 净值图容器 */
        this.$netChartContainer = null;

        /** @type {jQuery} 卖出图容器 */
        this.$sellChartContainer = null;

        // ── 净值分析及过滤相关属性 ─────────────────────
        /** @type {Array<string>} 当前 Center 折线图抽样展示的完整日期序列，用于确保三图 X 轴精确对齐 */
        this.sampledDates = [];

        /** @type {jQuery} 净值区间过滤 Slider 拖动 Bar */
        this.$sliderInput = null;

        /** @type {jQuery} Slider 拖动 Bar 右侧的刻度高雅注释展示 span */
        this.$sliderLabel = null;

        /** @type {number} 当前 Slider 过滤对应的分桶索引。-1 代表全量买入-全量卖出 */
        this.currentBucketIndex = -1;

        /** @type {string} 上一次渲染趋势图的股票代码，用于防重载过滤 */
        this.lastNetStockCode = null;

        /** @type {number} 上一次渲染趋势图的单笔分割基准金额，用于防重载过滤 */
        this.lastNetBucketSize = null;

        /** @type {Object} 上一次被保存的缩放起止日期对象 (e.g. { start, end }) */
        this.savedZoomDates = null;

        /** @type {jQuery} 缩放区间文字显示 span */
        this.$zoomRangeDisplay = null;
    }

    /**
     * init - 模块初始化，由 index.js 调用
     * 
     * @param {string} centerId - 绘制联动折线图与条件区的 center 容器元素 ID
     * @param {string} eastId   - 绘制分布分析柱状图与金额输入的 east 容器元素 ID
     */
    init(centerId, eastId) {
        var self = this;
        this.centerId = centerId;
        this.eastId = eastId;

        // ECharts 已由 index.js 预加载完毕，直接构建 UI 和图表实例
        self._buildUI();
        self._initCharts();
    }

    /**
     * selectStock - 响应西侧 Datagrid 股票选择事件
     * 
     * @param {Object} row - 被选中的股票行数据，格式为 { id, code, name }
     */
    async selectStock(row) {
        var self = this;
        if (!row || !row.code) return;

        this.selectedStock = row;

        // 渲染加载提示
        if (this.dailyNetChart) this.dailyNetChart.showLoading({ text: '数据加载中...' });
        if (this.closeChart) this.closeChart.showLoading({ text: '数据加载中...' });
        if (this.amountChart) this.amountChart.showLoading({ text: '数据加载中...' });

        try {
            // 向后端 API 请求当前股票的完整日收盘价与总成交额列表 (使用 mmsrv.server 异步调用)
            const data = await mmsrv.server.analysis.dailySummary(row.code);
            self.allDailyData = data || [];
            // 绘制折线联动图
            self.renderLineCharts();
        } catch (e) {
            $.messager.alert('错误', e.message || '获取股票日数据失败', 'error');
        } finally {
            if (self.dailyNetChart) self.dailyNetChart.hideLoading();
            if (self.closeChart) self.closeChart.hideLoading();
            if (self.amountChart) self.amountChart.hideLoading();
        }
    }

    /**
     * renderLineCharts - 过滤/抽样并绘制两个联动折线图，默认选中最后一个周期数据
     */
    renderLineCharts() {
        if (!this.selectedStock) {
            return;
        }

        var self = this;
        var N = parseInt(this.$dayInput.numberbox('getValue')) || 1;
        if (N < 1) N = 1;

        // 前端按天数 N 进行等间隔内存过滤抽样 (索引 0, N, 2N, 3N...)
        var sampledData = [];
        for (var i = 0; i < this.allDailyData.length; i += N) {
            sampledData.push(this.allDailyData[i]);
        }

        // 准备图表 X 轴与 Y 轴数据
        var dates = [];
        var closePrices = [];
        var totalAmounts = [];
        var totalVols = [];

        sampledData.forEach(function (item) {
            dates.push(item.trade_date);
            closePrices.push(parseFloat(item.close_price) || 0);
            // 将成交额换算为“万元”显示，保留2位小数
            var amtWan = (parseFloat(item.total_amount) || 0) / 10000;
            totalAmounts.push(parseFloat(amtWan.toFixed(2)));
            // 将成交量换算为“万手”显示，保留2位小数
            var volWan = (parseFloat(item.total_vol) || 0) / 10000;
            totalVols.push(parseFloat(volWan.toFixed(2)));
        });

        // 依据历史选定的时间范围计算当前股票的最接近起止索引，防越界设计
        var startIndex = 0;
        var endIndex = dates.length - 1;

        if (this.savedZoomDates) {
            // 寻找新股票中第一个大于或等于保存起始日期的索引
            for (var i = 0; i < dates.length; i++) {
                if (dates[i] >= this.savedZoomDates.start) {
                    startIndex = i;
                    break;
                }
            }
            // 寻找新股票中最后一个小于或等于保存结束日期的索引
            for (var i = dates.length - 1; i >= 0; i--) {
                if (dates[i] <= this.savedZoomDates.end) {
                    endIndex = i;
                    break;
                }
            }
            // 防御性安全校验
            if (startIndex > endIndex) {
                startIndex = 0;
                endIndex = dates.length - 1;
            }
        }

        // 初始化或刷新缩放区间文本提示
        if (dates.length > 0) {
            this._updateZoomRangeDisplay(dates[startIndex], dates[endIndex]);
        }

        // 1. 设置日收盘价折线图 Option (紧凑间隙设计，无粗体)
        var closeOption = {
            title: {
                text: '【' + this.selectedStock.name + '】日收盘价走势图 (复权)',
                left: 'center',
                textStyle: {
                    fontWeight: 'normal',
                    fontSize: 12,
                    color: '#37474F'
                }
            },
            tooltip: {
                trigger: 'axis',
                confine: true,
                appendToBody: true,
                formatter: function (params) {
                    var p = params[0];
                    return '交易日期: ' + p.name + '<br/>收盘价: ' + p.value + ' 元';
                }
            },
            grid: {
                top: 25,
                bottom: 22,
                left: 2,
                right: 2,
                containLabel: true
            },
            xAxis: {
                type: 'category',
                data: dates,
                axisLabel: {
                    fontSize: 10
                }
            },
            yAxis: {
                type: 'value',
                scale: true,
                axisLabel: {
                    formatter: '{value} 元',
                    fontSize: 10
                }
            },
            dataZoom: [
                {
                    type: 'inside',
                    xAxisIndex: 0,
                    startValue: startIndex,
                    endValue: endIndex
                },
                {
                    type: 'slider',
                    height: 20, // 调高滑块，更方便操作（满足问题1要求）
                    bottom: 1,
                    xAxisIndex: 0,
                    startValue: startIndex,
                    endValue: endIndex
                }
            ],
            series: [{
                data: closePrices,
                type: 'line',
                smooth: true,
                showSymbol: false,
                lineStyle: {
                    width: 1.5,
                    color: '#00897B'
                },
                itemStyle: {
                    color: '#00897B'
                }
            }]
        };

        // 2. 设置日成交额/成交量双曲线折线图 Option (紧凑间隙设计，无粗体)
        var amountOption = {
            title: {
                text: '【' + this.selectedStock.name + '】日总成交额与成交量走势图',
                left: 'center',
                textStyle: {
                    fontWeight: 'normal',
                    fontSize: 12,
                    color: '#37474F'
                }
            },
            legend: {
                data: ['成交额 (万元)', '成交量 (万手)'],
                selected: {
                    '成交量 (万手)': false // 默认关闭成交量曲线
                },
                top: 15,
                itemWidth: 15,
                itemHeight: 8,
                textStyle: {
                    fontSize: 9,
                    fontWeight: 'normal'
                }
            },

            tooltip: {
                trigger: 'axis',
                confine: true,
                appendToBody: true,
                formatter: function (params) {
                    var res = '交易日期: ' + params[0].name;
                    params.forEach(function (p) {
                        res += '<br/>' + p.marker + p.seriesName + ': ' + p.value + (p.seriesIndex === 0 ? ' 万元' : ' 万手');
                    });
                    return res;
                }
            },
            grid: {
                top: 35,
                bottom: 22,
                left: 2,
                right: 2,
                containLabel: true
            },
            xAxis: {
                type: 'category',
                data: dates,
                axisLabel: {
                    fontSize: 10
                }
            },
            yAxis: [
                {
                    type: 'value',
                    name: '成交额 (万元)',
                    nameTextStyle: { fontWeight: 'normal', fontSize: 9 },
                    axisLabel: {
                        formatter: '{value}',
                        fontSize: 10
                    }
                },
                {
                    type: 'value',
                    name: '成交量 (万手)',
                    nameTextStyle: { fontWeight: 'normal', fontSize: 9 },
                    axisLabel: {
                        formatter: '{value}',
                        fontSize: 10
                    },
                    splitLine: { show: false }
                }
            ],
            dataZoom: [
                {
                    type: 'inside',
                    xAxisIndex: 0,
                    startValue: startIndex,
                    endValue: endIndex
                },
                {
                    type: 'slider',
                    show: false, // 隐藏滑块，但保留组件用于联动同步 (解决 ECharts 按索引连动的限制)
                    xAxisIndex: 0,
                    startValue: startIndex,
                    endValue: endIndex
                }
            ],
            series: [
                {
                    name: '成交额 (万元)',
                    data: totalAmounts,
                    type: 'line',
                    yAxisIndex: 0,
                    smooth: true,
                    showSymbol: false,
                    lineStyle: {
                        width: 1.5,
                        color: '#E57373'
                    },
                    itemStyle: {
                        color: '#E57373'
                    }
                },
                {
                    name: '成交量 (万手)',
                    data: totalVols,
                    type: 'line',
                    yAxisIndex: 1,
                    smooth: true,
                    showSymbol: false,
                    lineStyle: {
                        width: 1.5,
                        color: '#FFB300'
                    },
                    itemStyle: {
                        color: '#FFB300'
                    }
                }
            ]
        };

        // 渲染图表
        this.closeChart.setOption(closeOption, true);
        this.amountChart.setOption(amountOption, true);

        // 缓存本次抽样展示的完整日期序列，供买卖净值趋势图做精确日期对齐
        this.sampledDates = dates;

        // 默认触发一次买卖净值趋势图的拉取与加载
        this.reloadDailyNetChart();

        // 重置联动关联
        echarts.connect('group_line');

        // 默认选中折线图的最后一个点（最新交易日或周期），触发右侧柱状图的加载，提供无缝开屏体验
        if (sampledData.length > 0) {
            this._handleLinePointClick(sampledData.length - 1);
        }
    }

    /**
     * reloadDistChart - 根据当前所选股票、分割基准及日期范围，重新加载买卖分布数据并绘制
     */
    async reloadDistChart() {
        var self = this;
        if (!this.selectedStock || !this.selectedDates || this.selectedDates.length === 0) {
            return;
        }

        // 获取分割金额大小
        var bucketVal = this.$bucketInput.combobox('getValue');
        var bucketSize = parseFloat(bucketVal) || 100000; // 默认10万

        if (this.buyChart) this.buyChart.showLoading({ text: '分布计算中...' });
        if (this.netChart) this.netChart.showLoading({ text: '分布计算中...' });
        if (this.sellChart) this.sellChart.showLoading({ text: '分布计算中...' });

        try {
            // 向后端 API 请求买卖分桶分布 (使用 mmsrv.server 异步代理)
            const data = await mmsrv.server.analysis.tickDistribution(
                this.selectedStock.code,
                this.selectedDates,
                bucketSize
            );
            self._renderDistributionCharts(data || [], bucketSize);
        } catch (e) {
            $.messager.alert('错误', e.message || '获取单笔交易分布失败', 'error');
        } finally {
            if (self.buyChart) self.buyChart.hideLoading();
            if (self.netChart) self.netChart.hideLoading();
            if (self.sellChart) self.sellChart.hideLoading();
        }
    }

    /**
     * reloadDailyNetChart - 发起远程方法调度，获取每日特定区间的买入-卖出净差值走势数据
     * 
     * 功能描述：
     *   从 East 区域获取当前的分割金额基准，并结合当前 Slider 过滤对应的分桶索引 (currentBucketIndex),
     *   向后端 API 发起请求，并在渲染前为净值折线图添加优雅的 Loading 遮罩。
     */
    async reloadDailyNetChart() {
        var self = this;
        if (!this.selectedStock || !this.dailyNetChart) {
            return;
        }

        // 获取 East 区域当前的分割金额大小
        var bucketVal = this.$bucketInput ? this.$bucketInput.combobox('getValue') : '100000';
        var bucketSize = parseFloat(bucketVal) || 100000;

        // 缓存本次请求的股票代码和分桶金额基准，用于在下钻分析日期时拦截非必要趋势图重载的判断
        this.lastNetStockCode = this.selectedStock.code;
        this.lastNetBucketSize = bucketSize;

        // 展现 Loading 状态
        this.dailyNetChart.showLoading({ text: '净值计算中...' });

        try {
            // 发送请求获取每日净买卖差额与差量
            const data = await mmsrv.server.analysis.dailyNet(
                this.selectedStock.code,
                bucketSize,
                this.currentBucketIndex
            );
            self._renderDailyNetChart(data || []);
        } catch (e) {
            $.messager.alert('错误', e.message || '获取每日净买卖数据失败', 'error');
        } finally {
            if (self.dailyNetChart) self.dailyNetChart.hideLoading();
        }
    }

    /**
     * _renderDailyNetChart - 绘制最顶部的“买入-卖出的成交金额/成交量”双轴折线走势图
     * 
     * 功能描述：
     *   1. 为防范有些单日特定分桶内完全没有交易导致日期缺失，将接口返回数据放入 Map 中。
     *   2. 遍历 Center 已经抽样出的完整 trade_date 日期列表 (this.sampledDates) 进行读取对齐，缺失的日期填充 0。
     *   3. 渲染双 Y 轴折线图（左轴为净成交额，右轴为净成交量），默认通过 Legend 配置关闭成交量曲线，避免与成交额重叠。
     *   4. 所有文字样式采用 normal 字体设计（不使用粗体，满足 Rule 1）。
     * 
     * @param {Array<Object>} dbData - 后端返回的日级买卖净额聚合数据列表
     */
    _renderDailyNetChart(dbData) {
        if (!this.dailyNetChart || !this.selectedStock) return;

        // 依据历史选定的时间范围计算当前股票的最接近起止索引，防越界设计
        var startIndex = 0;
        var endIndex = this.sampledDates.length - 1;

        if (this.savedZoomDates) {
            for (var i = 0; i < this.sampledDates.length; i++) {
                if (this.sampledDates[i] >= this.savedZoomDates.start) {
                    startIndex = i;
                    break;
                }
            }
            for (var i = this.sampledDates.length - 1; i >= 0; i--) {
                if (this.sampledDates[i] <= this.savedZoomDates.end) {
                    endIndex = i;
                    break;
                }
            }
            if (startIndex > endIndex) {
                startIndex = 0;
                endIndex = this.sampledDates.length - 1;
            }
        }

        // 构造日期映射 Map
        var dataMap = {};
        if (dbData && Array.isArray(dbData)) {
            dbData.forEach(function (row) {
                dataMap[row.trade_date] = row;
            });
        }

        // 以 this.sampledDates 为主轴进行精确对齐补零
        var netAmounts = [];
        var netVols = [];

        this.sampledDates.forEach(function (date) {
            var row = dataMap[date];
            if (row) {
                // 净成交额换算为“万元”显示，保留2位小数
                var amtWan = (parseFloat(row.net_amount) || 0) / 10000;
                netAmounts.push(parseFloat(amtWan.toFixed(2)));
                // 净成交量换算为“万手”显示，保留2位小数
                var volWan = (parseFloat(row.net_vol) || 0) / 10000;
                netVols.push(parseFloat(volWan.toFixed(2)));
            } else {
                netAmounts.push(0);
                netVols.push(0);
            }
        });

        // 获取当前 Slider 提示文本作为图表副标题
        var filterName = '总量';
        if (this.currentBucketIndex >= 0 && this.$sliderLabel) {
            filterName = this.$sliderLabel.text();
        } else {
            filterName = '买入 - 卖出';
        }

        var netOption = {
            title: {
                text: '【' + this.selectedStock.name + '】' + filterName + ' 走势图',
                left: 'center',
                textStyle: {
                    fontWeight: 'normal',
                    fontSize: 12,
                    color: '#37474F'
                }
            },
            legend: {
                data: ['净成交额 (万元)', '净成交量 (万手)'],
                selected: {
                    '净成交量 (万手)': false // 默认关闭成交量曲线以避免交叠
                },
                top: 15,
                itemWidth: 15,
                itemHeight: 8,
                textStyle: {
                    fontSize: 9,
                    fontWeight: 'normal'
                }
            },
            tooltip: {
                trigger: 'axis',
                confine: true,
                appendToBody: true,
                formatter: function (params) {
                    var dateStr = params[0].name;
                    var res = '交易日期: ' + dateStr;
                    params.forEach(function (p) {
                        var unit = p.seriesIndex === 0 ? ' 万元' : ' 万手';
                        var val = parseFloat(p.value) || 0;
                        // 净值为正代表净买入，净值为负代表净卖出
                        var directionText = val >= 0 ? ' (净买入)' : ' (净卖出)';
                        var color = p.seriesIndex === 0 ? '#E57373' : '#FFB300';
                        res += '<br/>' + p.marker + p.seriesName + ': <span style="color:' + color + '; font-weight:normal;">' + val + unit + directionText + '</span>';
                    });
                    return res;
                }
            },
            grid: {
                top: 35,
                bottom: 22,
                left: 2,
                right: 2,
                containLabel: true
            },
            xAxis: {
                type: 'category',
                data: this.sampledDates,
                axisLabel: {
                    fontSize: 10
                }
            },
            yAxis: [
                {
                    type: 'value',
                    name: '净额 (万)',
                    nameTextStyle: { fontWeight: 'normal', fontSize: 9 },
                    axisLabel: {
                        formatter: '{value}',
                        fontSize: 10
                    }
                },
                {
                    type: 'value',
                    name: '净量 (万手)',
                    nameTextStyle: { fontWeight: 'normal', fontSize: 9 },
                    axisLabel: {
                        formatter: '{value}',
                        fontSize: 10
                    },
                    splitLine: { show: false }
                }
            ],
            dataZoom: [
                {
                    type: 'inside',
                    xAxisIndex: 0,
                    startValue: startIndex,
                    endValue: endIndex
                },
                {
                    type: 'slider',
                    show: false, // 隐藏滑块，但保留组件用于联动同步 (解决 ECharts 按索引连动的限制)
                    xAxisIndex: 0,
                    startValue: startIndex,
                    endValue: endIndex
                }
            ],
            series: [
                {
                    name: '净成交额 (万元)',
                    data: netAmounts,
                    type: 'line',
                    yAxisIndex: 0,
                    smooth: true,
                    showSymbol: false,
                    lineStyle: {
                        width: 1.5,
                        color: '#E57373'
                    },
                    itemStyle: {
                        color: '#E57373'
                    }
                },
                {
                    name: '净成交量 (万手)',
                    data: netVols,
                    type: 'line',
                    yAxisIndex: 1,
                    smooth: true,
                    showSymbol: false,
                    lineStyle: {
                        width: 1.5,
                        color: '#FFB300'
                    },
                    itemStyle: {
                        color: '#FFB300'
                    }
                }
            ]
        };

        this.dailyNetChart.setOption(netOption, true);
    }

    /**
     * _updateSliderConfig - 动态更新 Center 顶部条件栏 Slider 拖动 Bar 的范围和事件绑定
     * 
     * 功能描述：
     *   1. 当 East 区域渲染分布图并计算得出最大分桶 maxIndex 后，动态调用此方法更新 Slider 的 max 属性为 maxIndex + 1。
     *   2. 绑定 input 事件，在拖拽滑动时，实时更新右侧的高雅注释文字，总量或区间划分（免网络抖动）。
     *   3. 绑定 change 事件，在释放鼠标时，保存分桶索引并自动调用 reloadDailyNetChart() 重载折线图。
     * 
     * @param {number} maxIndex   - East 计算得出的最大分桶索引
     * @param {number} bucketSize - East 单笔成交分割基准大小 (元)
     */
    _updateSliderConfig(maxIndex, bucketSize) {
        var self = this;
        if (!this.$sliderInput || !this.$sliderLabel) return;

        // 重新调整 Slider 刻度上限
        var maxLimit = maxIndex + 1;
        this.$sliderInput.attr('max', maxLimit);

        // 如果当前选中的分桶索引超出了新上限，则重置为 0 (总量)
        var currentVal = parseInt(this.$sliderInput.val()) || 0;
        if (currentVal > maxLimit) {
            currentVal = 0;
            this.$sliderInput.val(0);
            this.currentBucketIndex = -1;
            // 状态重置为总量模式，需要同步重新载入趋势图以对齐总量
            this.reloadDailyNetChart();
        }

        // 绑定拖动中的 input 事件（仅平滑更新高雅文本，不发起网络请求）
        this.$sliderInput.off('input').on('input', function () {
            var val = parseInt($(this).val()) || 0;
            if (val === 0) {
                self.$sliderLabel.text('买入-卖出');
            } else {
                var startWan = ((val - 1) * bucketSize) / 10000;
                var endWan = (val * bucketSize) / 10000;
                self.$sliderLabel.text(startWan + '-' + endWan + '万区间');
            }
        });

        // 绑定拖拽释放或点击的 change 事件（触发重载）
        this.$sliderInput.off('change').on('change', function () {
            var val = parseInt($(this).val()) || 0;
            self.currentBucketIndex = val - 1; // 刻度 i 对应分桶索引 i - 1
            self.reloadDailyNetChart();
        });

        // 主动触发一次 input 事件，同步刷新高雅注释文字
        this.$sliderInput.trigger('input');

        // 如果当前选中的是分桶过滤，且分割基准 bucketSize 或股票发生了变化，才需要重载净值图。
        // 如果仅是点击特定交易日期下钻（股票与分割大小完全一致），则无需重复加载，防止无谓刷新。
        if (this.currentBucketIndex >= 0) {
            if (this.lastNetBucketSize !== bucketSize || this.lastNetStockCode !== this.selectedStock.code) {
                this.reloadDailyNetChart();
            }
        }
    }

    /**
     * _saveZoomRange - 获取收盘价折线图当前的缩放区间索引并转换为绝对交易日期保存
     * 
     * 功能描述：
     *   在用户通过拖拽滑块或滚轮缩放调整折线图的可视范围时被调用。
     *   该方法从收盘价图表中提取当前 dataZoom 的 startValue 与 endValue 坐标，
     *   并结合本周期已抽样的 trade_date 列表解析成绝对日期保存在内存中，同时更新顶部文本显示。
     */
    _saveZoomRange() {
        if (!this.closeChart || !this.sampledDates || this.sampledDates.length === 0) return;

        var option = this.closeChart.getOption();
        if (option && option.dataZoom && option.dataZoom[0]) {
            var dz = option.dataZoom[0];
            // 获取图表缩放的起止数据点索引 (考虑到可能尚未执行显式缩放而返回 undefined，提供基于百分比的备用计算逻辑)
            var startIdx = dz.startValue !== undefined ? Math.round(dz.startValue) : Math.round((dz.start / 100) * (this.sampledDates.length - 1));
            var endIdx = dz.endValue !== undefined ? Math.round(dz.endValue) : Math.round((dz.end / 100) * (this.sampledDates.length - 1));

            // 防御性合法性校验
            if (startIdx >= 0 && endIdx < this.sampledDates.length && startIdx <= endIdx) {
                var start = this.sampledDates[startIdx];
                var end = this.sampledDates[endIdx];
                this.savedZoomDates = {
                    start: start,
                    end: end
                };
                this._updateZoomRangeDisplay(start, end);
            }
        }
    }

    /**
     * _updateZoomRangeDisplay - 更新顶部条件栏中缩放日期范围的文本显示
     * 
     * @param {string} start - 缩放起始的交易日期，格式：yyyy-MM-dd
     * @param {string} end   - 缩放结束的交易日期，格式：yyyy-MM-dd
     */
    _updateZoomRangeDisplay(start, end) {
        if (this.$zoomRangeDisplay) {
            this.$zoomRangeDisplay.text(start + ' 至 ' + end);
        }
    }

    /**
     * _buildUI - 构建页面的 DOM 结构并进行 EasyUI 解析 (间隙调至 2px，充分利用空间)
     */
    _buildUI() {
        var self = this;

        // ── 1. 构建 Center 条件栏与折线图容器 (极度紧凑间隙 2px) ──
        var $condBar = $('<div>').css({
            height: '28px',
            padding: '2px 8px',
            background: '#ECEFF1',
            borderBottom: '1px solid #CFD8DC',
            display: 'flex',
            alignItems: 'center',
            gap: '0px',
            boxSizing: 'border-box'
        });

        $condBar.append($('<span>').text('天数：').css({ fontSize: '11px', fontWeight: 'normal', color: '#37474F' }));

        this.$dayInput = $('<input>').attr({ 'class': 'easyui-numberbox' })
            .css('width', '50px')
            .attr('data-options', "min:1,value:1,precision:0");
        $condBar.append(this.$dayInput);

        var $btnQuery = $('<a>').attr({ href: 'javascript:void(0)', 'class': 'easyui-linkbutton' })
            .text('刷新图表')
            .on('click', function () {
                self.renderLineCharts();
            });
        $condBar.append($btnQuery);

        // 新增 Slider 拖动 Bar 与高雅文字提示
        $condBar.append($('<span>').text('净值区间：').css({ fontSize: '11px', fontWeight: 'normal', color: '#37474F', marginLeft: '4px' }));

        this.$sliderInput = $('<input>').attr({
            type: 'range',
            min: '0',
            max: '0',
            value: '0',
            step: '1'
        }).css({
            width: '120px',
            cursor: 'pointer',
            margin: '0 4px',
            verticalAlign: 'middle'
        });
        $condBar.append(this.$sliderInput);

        this.$sliderLabel = $('<span>').text('买入-卖出').css({
            fontSize: '11px',
            fontWeight: 'normal',
            color: '#546E7A',
            marginLeft: '2px'
        });
        $condBar.append(this.$sliderLabel);

        // 新增：显示缩放区间的文本元素（使用 normal 字体，满足规则 1）
        this.$zoomRangeDisplay = $('<span>').css({
            fontSize: '11px',
            fontWeight: 'normal',
            color: '#37474F',
            marginLeft: '4px'
        });
        $condBar.append(this.$zoomRangeDisplay);

        // 折线图容器包裹层 (精确 calc 高度，让 ECharts 能在初始化时获取像素高度)
        var $chartsWrap = $('<div>').css({
            width: '100%',
            height: 'calc(100% - 28px)',
            display: 'flex',
            flexDirection: 'column',
            padding: '2px',
            gap: '2px',
            boxSizing: 'border-box',
            background: '#FAFAFA'
        });

        // 新增的买卖净成交额/量折线图容器 (均分高度)
        this.$dailyNetChartContainer = $('<div>').css({
            flex: 1,
            width: '100%'
        });

        this.$closeChartContainer = $('<div>').css({
            flex: 1,
            width: '100%'
        });

        this.$amountChartContainer = $('<div>').css({
            flex: 1,
            width: '100%'
        });

        $chartsWrap.append(this.$dailyNetChartContainer, this.$closeChartContainer, this.$amountChartContainer);

        // 渲染到 center 面板
        $('#' + this.centerId).append($condBar, $chartsWrap);

        // ── 2. 构建 East 条件栏与并排买卖分布图容器 (各300并排，间隙2px) ──
        var $eastBar = $('<div>').css({
            height: '28px',
            padding: '2px 8px',
            background: '#ECEFF1',
            borderBottom: '1px solid #CFD8DC',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            boxSizing: 'border-box'
        });

        $eastBar.append($('<span>').text('单笔分割基准：').css({ fontSize: '11px', fontWeight: 'normal', color: '#37474F' }));

        this.$bucketInput = $('<input>').attr({ 'class': 'easyui-combobox' })
            .css('width', '80px');
        $eastBar.append(this.$bucketInput);

        // 增加当前选择日期文本容器
        this.$dateDisplay = $('<span>')
            .css({
                marginLeft: 'auto',
                fontSize: '11px',
                fontWeight: 'normal',
                color: '#546E7A'
            })
            .text('选择日期：无');
        $eastBar.append(this.$dateDisplay);

        // 并排图表容器包裹层 (精确 calc 高度，让 ECharts 能在初始化时获取像素高度)
        var $eastChartsWrap = $('<div>').css({
            width: '100%',
            height: 'calc(100% - 28px)',
            display: 'flex',
            flexDirection: 'row',
            padding: '2px',
            gap: '2px',
            boxSizing: 'border-box',
            background: '#FAFAFA'
        });

        this.$buyChartContainer = $('<div>').css({
            flex: 1.2, // 🚀 左右等宽，空间宽敞
            height: '100%',
            boxSizing: 'border-box'
        });

        this.$netChartContainer = $('<div>').css({
            flex: 1, // 🚀 中间略窄
            height: '100%',
            boxSizing: 'border-box',
            borderLeft: '1px solid #00882bff', // 🚀 左分界线
            borderRight: '1px solid #00882bff' // 🚀 右分界线
        });

        this.$sellChartContainer = $('<div>').css({
            flex: 1.2, // 🚀 左右等宽
            height: '100%',
            boxSizing: 'border-box'
        });

        $eastChartsWrap.append(this.$buyChartContainer, this.$netChartContainer, this.$sellChartContainer);

        // 渲染到 east 面板
        $('#' + this.eastId).append($eastBar, $eastChartsWrap);

        // ── 3. 调用 EasyUI 解析器，统一渲染初始化追加的 EasyUI 控件 ──
        $.parser.parse('#' + this.centerId);
        $.parser.parse('#' + this.eastId);

        // ── 4. 初始化金额分割的 Combobox 选项 ──
        this.$bucketInput.combobox({
            valueField: 'value',
            textField: 'text',
            data: [
                { value: '50000', text: '5万' },
                { value: '100000', text: '10万' },
                { value: '200000', text: '20万' },
                { value: '300000', text: '30万' },
                { value: '500000', text: '50万' },
                { value: '1000000', text: '100万' }
            ],
            value: '100000', // 默认一笔10万
            editable: true,
            onChange: function () {
                self.reloadDistChart();
            }
        });
    }

    /**
     * _initCharts - 创建 ECharts 实例，并配置联动与点击交互
     */
    _initCharts() {
        var self = this;

        // 初始化 ECharts 实例
        this.dailyNetChart = echarts.init(this.$dailyNetChartContainer[0]);
        this.closeChart = echarts.init(this.$closeChartContainer[0]);
        this.amountChart = echarts.init(this.$amountChartContainer[0]);
        this.buyChart = echarts.init(this.$buyChartContainer[0]);
        this.netChart = echarts.init(this.$netChartContainer[0]);
        this.sellChart = echarts.init(this.$sellChartContainer[0]);

        // 绑定 ECharts 实例至 group_line，以实现多图 axisPointer 和数据缩放联动
        this.dailyNetChart.group = 'group_line';
        this.closeChart.group = 'group_line';
        this.amountChart.group = 'group_line';
        echarts.connect('group_line');

        // 监听收盘价折线图的缩放事件，保存缩放范围并更新顶部文本显示
        this.closeChart.on('datazoom', function () {
            self._saveZoomRange();
        });

        // 升级为 ZRender 全局点击监听，支持点击网格空白处自适应对齐最近的数据点，极大改善点选小圆圈的难度
        this.dailyNetChart.getZr().on('click', function (params) {
            var pointInPixel = [params.offsetX, params.offsetY];
            if (self.dailyNetChart.containPixel('grid', pointInPixel)) {
                var pointInGrid = self.dailyNetChart.convertFromPixel({ gridIndex: 0 }, pointInPixel);
                var dataIndex = Math.round(pointInGrid[0]);
                self._handleLinePointClick(dataIndex);
            }
        });

        this.closeChart.getZr().on('click', function (params) {
            var pointInPixel = [params.offsetX, params.offsetY];
            if (self.closeChart.containPixel('grid', pointInPixel)) {
                var pointInGrid = self.closeChart.convertFromPixel({ gridIndex: 0 }, pointInPixel);
                var dataIndex = Math.round(pointInGrid[0]);
                self._handleLinePointClick(dataIndex);
            }
        });

        this.amountChart.getZr().on('click', function (params) {
            var pointInPixel = [params.offsetX, params.offsetY];
            if (self.amountChart.containPixel('grid', pointInPixel)) {
                var pointInGrid = self.amountChart.convertFromPixel({ gridIndex: 0 }, pointInPixel);
                var dataIndex = Math.round(pointInGrid[0]);
                self._handleLinePointClick(dataIndex);
            }
        });

        // 监听视口大小变化，自适应重绘图表尺寸
        $(window).on('resize', function () {
            if (self.dailyNetChart) self.dailyNetChart.resize();
            if (self.closeChart) self.closeChart.resize();
            if (self.amountChart) self.amountChart.resize();
            if (self.buyChart) self.buyChart.resize();
            if (self.netChart) self.netChart.resize();
            if (self.sellChart) self.sellChart.resize();
        });
    }

    /**
     * _handleLinePointClick - 处理折线图点点击事件，计算具体涵盖的日期并加载 East 买卖拆分图
     * @param {number} dataIndex - ECharts 折线图中被点击的点的索引 (从0开始)
     */
    _handleLinePointClick(dataIndex) {
        if (!this.allDailyData || this.allDailyData.length === 0) return;

        var N = parseInt(this.$dayInput.numberbox('getValue')) || 1;
        if (N < 1) N = 1;

        // 索引还原：该点包含的原始交易日序列范围
        var startIndex = dataIndex * N;
        var endIndex = Math.min((dataIndex + 1) * N - 1, this.allDailyData.length - 1);

        var selectedDates = [];
        for (var i = startIndex; i <= endIndex; i++) {
            selectedDates.push(this.allDailyData[i].trade_date);
        }

        // 缓存当前选中的日期，供后续条件（分割金额）改变时使用
        this.selectedDates = selectedDates;

        // 更新顶部所选日期的文本显示
        if (selectedDates && selectedDates.length > 0) {
            if (selectedDates.length === 1) {
                this.$dateDisplay.text('选择日期：' + selectedDates[0]);
            } else {
                this.$dateDisplay.text('选择日期：' + selectedDates[0] + ' 至 ' + selectedDates[selectedDates.length - 1]);
            }
        } else {
            this.$dateDisplay.text('选择日期：无');
        }

        // 加载右侧买卖拆分分布图
        this.reloadDistChart();
    }

    /**
     * _renderDistributionCharts - 绘制主动买盘、主动卖盘以及净买卖博弈分布的三折线分布图 (极致2px间隙排版)
     * 
     * @param {Array<Object>} dbData     - 后端返回的包含 buyorsell 与 bucket_index 的联合分组聚合行数据
     * @param {number}        bucketSize - 一笔分割基准大小 (元)
     */
    _renderDistributionCharts(dbData, bucketSize) {
        if (!this.buyChart || !this.netChart || !this.sellChart || !this.selectedStock) return;

        var wanUnit = bucketSize / 10000; // 换算成“万”

        // ── 1. 查找全局最大分桶的索引，用于让所有图的 Y 轴分桶行严格对齐 ──
        var maxIndex = 0;
        dbData.forEach(function (item) {
            var idx = parseInt(item.bucket_index) || 0;
            if (idx > maxIndex) maxIndex = idx;
        });

        // 动态更新顶部条件栏中净值区间过滤 Slider 的配置
        this._updateSliderConfig(maxIndex, bucketSize);

        // ── 2. 数据补齐填充辅助函数 ──
        function fillData(subData) {
            var completeData = [];
            for (var i = 0; i <= maxIndex; i++) {
                var label = (i * wanUnit) + '-' + ((i + 1) * wanUnit) + '万';
                var found = subData.find(function (item) {
                    return parseInt(item.bucket_index) === i;
                });

                if (found) {
                    completeData.push({
                        label: label,
                        totalAmount: parseFloat(found.total_amount) || 0,
                        totalVol: parseInt(found.total_vol) || 0,
                        tickCount: parseInt(found.tick_count) || 0
                    });
                } else {
                    completeData.push({
                        label: label,
                        totalAmount: 0,
                        totalVol: 0,
                        tickCount: 0
                    });
                }
            }
            return completeData;
        }

        // 拆分买盘与卖盘数据并补齐
        var buyRaw = dbData.filter(function (d) { return parseInt(d.buyorsell) === 0; });
        var sellRaw = dbData.filter(function (d) { return parseInt(d.buyorsell) === 1; });

        var completeBuy = fillData(buyRaw);
        var completeSell = fillData(sellRaw);

        // ── 3. 新增：计算主动买入减主动卖出的差值分桶数据 (completeNet) ──
        var completeNet = [];
        for (var i = 0; i <= maxIndex; i++) {
            var buyItem = completeBuy[i];
            var sellItem = completeSell[i];
            completeNet.push({
                label: buyItem.label,
                totalAmount: buyItem.totalAmount - sellItem.totalAmount, // 净成交额 = 买入 - 卖出
                totalVol: buyItem.totalVol - sellItem.totalVol,       // 净成交量 = 买入 - 卖出
                tickCount: buyItem.tickCount - sellItem.tickCount      // 净成交笔数 = 买入 - 卖出
            });
        }

        // ── 4. 计算买盘与卖盘三个指标各自的全局最大值，用于对齐两侧图表对应指标的 X 轴量程 ──
        var globalMaxAmount = 0;
        var globalMaxVol = 0;
        var globalMaxTick = 0;

        [completeBuy, completeSell].forEach(function (list) {
            list.forEach(function (d) {
                var amt = parseFloat((d.totalAmount / 10000).toFixed(2)) || 0;
                var vol = d.totalVol || 0;
                var tick = d.tickCount || 0;
                if (amt > globalMaxAmount) globalMaxAmount = amt;
                if (vol > globalMaxVol) globalMaxVol = vol;
                if (tick > globalMaxTick) globalMaxTick = tick;
            });
        });

        // 向上取整，并留出 5% 的显示裕量
        globalMaxAmount = Math.ceil(globalMaxAmount * 1.05);
        if (globalMaxAmount <= 0) globalMaxAmount = 10;

        globalMaxVol = Math.ceil(globalMaxVol * 1.05);
        if (globalMaxVol <= 0) globalMaxVol = 100;

        globalMaxTick = Math.ceil(globalMaxTick * 1.05);
        if (globalMaxTick <= 0) globalMaxTick = 100;

        // ── 5. 新增：计算净值图各指标的最大绝对值，用于将 X 轴设为对称轴 ──
        var netMaxAmount = 0;
        var netMaxVol = 0;
        var netMaxTick = 0;

        completeNet.forEach(function (d) {
            var amtAbs = Math.abs(parseFloat((d.totalAmount / 10000).toFixed(2)) || 0);
            var volAbs = Math.abs(d.totalVol || 0);
            var tickAbs = Math.abs(d.tickCount || 0);
            if (amtAbs > netMaxAmount) netMaxAmount = amtAbs;
            if (volAbs > netMaxVol) netMaxVol = volAbs;
            if (tickAbs > netMaxTick) netMaxTick = tickAbs;
        });

        netMaxAmount = Math.ceil(netMaxAmount * 1.05);
        if (netMaxAmount <= 0) netMaxAmount = 10;

        netMaxVol = Math.ceil(netMaxVol * 1.05);
        if (netMaxVol <= 0) netMaxVol = 100;

        netMaxTick = Math.ceil(netMaxTick * 1.05);
        if (netMaxTick <= 0) netMaxTick = 100;

        // ── 6. 构造买、卖、净三图的配置函数，统一极简高雅的图表视觉 ──
        var self = this;
        function getChartOption(completeData, type) {
            var yCategories = completeData.map(function (d) { return d.label; });
            var xDataAmounts = completeData.map(function (d) {
                var wan = d.totalAmount / 10000;
                return parseFloat(wan.toFixed(2));
            });
            var xDataVols = completeData.map(function (d) { return d.totalVol; });
            var xDataTicks = completeData.map(function (d) { return d.tickCount; });

            // 左右图配色标准完全统一：[成交额(万元), 成交量(手), 成交笔数(笔)]
            var colors = ['#00ACC1', '#FFB300', '#8E24AA'];

            var chartTitle = '';
            var maxAmt = globalMaxAmount;
            var maxVol = globalMaxVol;
            var maxTick = globalMaxTick;

            var minAmt = 0;
            var minVol = 0;
            var minTick = 0;

            var isNet = (type === 'net');
            var isBuy = (type === 'buy');

            if (isNet) {
                chartTitle = '买卖净差额分布 (买入-卖出)';
                maxAmt = netMaxAmount;
                maxVol = netMaxVol;
                maxTick = netMaxTick;

                minAmt = -netMaxAmount;
                minVol = -netMaxVol;
                minTick = -netMaxTick;
            } else {
                chartTitle = isBuy ? '买入单笔分布' : '卖出单笔分布';
            }

            return {
                title: {
                    text: chartTitle,
                    left: 'center',
                    textStyle: {
                        fontWeight: 'normal',
                        fontSize: 11,
                        color: '#37474F'
                    }
                },
                legend: {
                    data: ['成交额 (万元)', '成交量 (手)', '成交笔数 (笔)'],
                    selected: {
                        '成交量 (手)': false // 默认关闭成交量折线，避免和成交额折线重合
                    },
                    top: 15,
                    itemWidth: 15,
                    itemHeight: 8,
                    textStyle: {
                        fontSize: 9,
                        fontWeight: 'normal'
                    }
                },
                tooltip: {
                    trigger: 'axis',
                    confine: false, // 🚀 物理关键：必须设为 false，允许 Tooltip 自由向左跨越图形边界（红框区域）
                    appendToBody: true, // 🚀 核心：挂载至 body 最外层，确保不受父级 overflow: hidden 裁剪影响
                    position: function (point, params, dom, rect, size) {
                        var x = point[0];
                        var y = point[1];
                        var boxWidth = size.contentSize[0];
                        var boxHeight = size.contentSize[1];
                        var viewWidth = size.viewSize[0];

                        // 计算最佳水平相对位置
                        var posX = x + 15;
                        if (type === 'sell') {
                            // 最右侧图表：提示框强制偏向鼠标左侧，实现完美的“左边伸出来”效果
                            posX = x - boxWidth - 15;
                        } else if (type === 'net') {
                            // 中间图表：根据鼠标在中轴的左侧还是右侧做自适应避让
                            if (x > viewWidth / 2) {
                                posX = x - boxWidth - 15;
                            } else {
                                posX = x + 15;
                            }
                        }

                        // 垂直居中对齐
                        var posY = y - boxHeight / 2;

                        return [posX, posY];
                    },
                    axisPointer: {
                        type: 'line',
                        lineStyle: {
                            color: '#B0BEC5',
                            type: 'dashed'
                        }
                    },
                    formatter: function (params) {
                        var idx = params[0].dataIndex;
                        var item = completeData[idx];
                        if (isNet) {
                            var amtStr = item.totalAmount >= 0 ?
                                '净买入 <span style="color:' + colors[0] + '">' + (item.totalAmount / 10000).toFixed(2) + '</span> 万元' :
                                '净卖出 <span style="color:' + colors[0] + '">' + Math.abs(item.totalAmount / 10000).toFixed(2) + '</span> 万元';

                            var volStr = item.totalVol >= 0 ?
                                '净买入 <span style="color:' + colors[1] + '">' + item.totalVol + '</span> 手' :
                                '净卖出 <span style="color:' + colors[1] + '">' + Math.abs(item.totalVol) + '</span> 手';

                            var tickStr = item.tickCount >= 0 ?
                                '净买入 <span style="color:' + colors[2] + '">' + item.tickCount + '</span> 笔' :
                                '净卖出 <span style="color:' + colors[2] + '">' + Math.abs(item.tickCount) + '</span> 笔';

                            return '<span style="color:#546E7A; font-size:11px;">' + item.label + '：<br/>' +
                                amtStr + '<br/>' +
                                volStr + '<br/>' +
                                tickStr + '</span>';
                        } else {
                            var sideText = isBuy ? '买入' : '卖出';
                            return '<span style="color:#546E7A; font-size:11px;">' + item.label + '，' +
                                sideText + '成交共 <span style="color:' + colors[2] + '">' + item.tickCount + '</span> 笔，' +
                                '共 <span style="color:' + colors[1] + '">' + item.totalVol + '</span> 手，' +
                                '共 <span style="color:' + colors[0] + '">' + (item.totalAmount / 10000).toFixed(2) + '</span> 万元</span>';
                        }
                    }
                },
                grid: {
                    top: 30,
                    bottom: 2,
                    left: 2,
                    right: 8,
                    containLabel: true
                },
                xAxis: [
                    {
                        type: 'value',
                        name: isNet ? '净额(万)' : '成交额(万)',
                        nameTextStyle: { fontWeight: 'normal', fontSize: 9 },
                        position: 'bottom',
                        min: minAmt,
                        max: maxAmt,
                        axisLabel: {
                            fontSize: 9
                        },
                        splitLine: {
                            lineStyle: {
                                type: 'dotted'
                            }
                        }
                    },
                    {
                        type: 'value',
                        name: '成交量(手)',
                        min: minVol,
                        max: maxVol,
                        show: false, // 隐藏该轴，避免轴线重叠干扰视觉
                        splitLine: { show: false }
                    },
                    {
                        type: 'value',
                        name: isNet ? '净笔数(笔)' : '成交笔数(笔)',
                        nameTextStyle: { fontWeight: 'normal', fontSize: 9 },
                        position: 'top',
                        min: minTick,
                        max: maxTick,
                        axisLabel: {
                            fontSize: 9
                        },
                        splitLine: { show: false }
                    }
                ],
                yAxis: {
                    type: 'category',
                    data: yCategories,
                    inverse: true, // 保持 0-10万 在顶部
                    axisLabel: {
                        fontSize: 9,
                        show: isBuy // 极致省地：只在最左侧的买入图表上显示 Y 轴分段刻度标签
                    }
                },
                dataZoom: [
                    {
                        type: 'inside',
                        yAxisIndex: 0
                    }
                ],
                series: [
                    {
                        name: '成交额 (万元)',
                        type: 'line',
                        xAxisIndex: 0,
                        smooth: true,
                        showSymbol: true,
                        symbolSize: 3,
                        data: xDataAmounts,
                        lineStyle: {
                            width: 1.2,
                            color: colors[0]
                        },
                        itemStyle: {
                            color: colors[0]
                        }
                    },
                    {
                        name: '成交量 (手)',
                        type: 'line',
                        xAxisIndex: 1,
                        smooth: true,
                        showSymbol: true,
                        symbolSize: 3,
                        data: xDataVols,
                        lineStyle: {
                            width: 1.2,
                            color: colors[1]
                        },
                        itemStyle: {
                            color: colors[1]
                        }
                    },
                    {
                        name: '成交笔数 (笔)',
                        type: 'line',
                        xAxisIndex: 2,
                        smooth: true,
                        showSymbol: true,
                        symbolSize: 3,
                        data: xDataTicks,
                        lineStyle: {
                            width: 1.2,
                            color: colors[2]
                        },
                        itemStyle: {
                            color: colors[2]
                        }
                    }
                ]
            };
        }

        // 分别绘制买入、净买卖分布和卖出三个极简紧凑图表
        this.buyChart.setOption(getChartOption(completeBuy, 'buy'), true);
        this.netChart.setOption(getChartOption(completeNet, 'net'), true);
        this.sellChart.setOption(getChartOption(completeSell, 'sell'), true);
    }

}

// 将 Analysis 类挂载至全局 window 对象，由主入口 main 异步引入
window.Analysis = Analysis;


