'use strict';

/**
 * AI 应用后端入口 (链式配置版)
 * 遵循 mmsrv 框架标准规范
 */
const mmsrv = require('../../lib/mmsrv/mmsrv.js');
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
// 1. 加载本地配置
const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));

// 2. 创建应用实例并进行链式配置
const app = new mmsrv.Server()
    .setHttps(true)
    .setPems('/etc/letsencrypt/live/your-domain.com/privkey.pem', '/etc/letsencrypt/live/your-domain.com/fullchain.pem')
    .setPort(config.port)
    .setDebug(false)
    .setDirectPaths(["/html"])
    .addForwardPaths({
        "/": "/html/apps/stock/index.html"
    });

// 3. 注册业务响应处理器
app.setResponseHandler(["analysis", "pm2", "stock"]);
app.name = "stock_web_app";
app.xnps_name = "stock_server";
// 4. 初始化业务数据库连接池
const dbConfig = {
    host: config.db.server || config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: config.db.dbname || config.db.database
};
const pool = new Pool(dbConfig);
pool.on('error', (err, client) => {
    console.error('❌ [Pool] 闲置连接发生异常:', err.message);
});

app.db = pool;
app.config = config;

// 5. 启动服务
app.start();

console.log(`🚀 Stock Server 启动成功，监听端口: ${app.port}`);
console.log(`✅ PostgreSQL 连接池已物理就绪 (Database: ${dbConfig.database})`);
