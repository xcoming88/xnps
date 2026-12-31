/**
 * pm2Handler.js（服务端）- PM2 进程管理处理器类
 * --------------------------------------------------
 * 职责：
 *   继承自 Handler 标准类，提供 PM2 进程状态列表拉取、指定进程一键重启及纯文本日志读取功能。
 *   客户端通过 mmsrv.server.pm2.method() 动态远程调用。
 * 
 * 规范：
 *   1. 每个方法前具有详细的 JSDoc 参数与功能说明注释（规则 4）。
 *   2. 具备针对服务器上未配置 PM2 时的优雅退回及高容错保护。
 */

'use strict';

const Handler = require('../../lib/mmsrv/handler.js');
const { exec } = require('child_process');

/**
 * 提取终端 stdout 原始输出中的 JSON 数组数据
 * 
 * @param {string} str - 终端原始输出字符串
 * @returns {Array|null} 返回解析成功的 JSON 数组，解析失败则返回 null
 */
function extractJsonArray(str) {
    const startIdx = str.indexOf('[');
    const endIdx = str.lastIndexOf(']');
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        try {
            return JSON.parse(str.substring(startIdx, endIdx + 1));
        } catch (e) {
            console.error('[PM2 JSON PARSE ERROR]', e);
            return null;
        }
    }
    return null;
}

class Pm2Handler extends Handler {
    /**
     * Pm2Handler 构造函数
     * @param {Object} server - mmsrv Server 服务端实例
     */
    constructor(server) {
        super(server);
    }

    /**
     * 获取全部 PM2 运行中的进程状态列表
     * 执行 pm2 jlist 命令获取所有运行进程的完整原始参数并过滤返回核心信息
     * 
     * @returns {Promise<Array<Object>>} 返回格式化后的进程信息数组
     */
    list() {
        return new Promise((resolve, reject) => {
            exec('pm2 jlist', (err, stdout, stderr) => {
                if (err) {
                    console.warn('[PM2 LIST ERROR] 执行 pm2 jlist 失败，可能未安装 PM2 环境:', err.message);
                    return resolve([]); // 正常返回空数组，不破坏应用流程
                }

                const rawList = extractJsonArray(stdout);
                if (!rawList) {
                    console.warn('[PM2 LIST ERROR] 解析 PM2 进程列表失败，输出数据非标准的 JSON 数组');
                    return resolve([]); // 正常返回空数组，不破坏应用流程
                }

                // 过滤并映射出前端表格所需的精简字段
                const formattedList = rawList.map(item => {
                    const env = item.pm2_env || {};
                    const monit = item.monit || {};
                    return {
                        id: item.pm_id,                             // PM2 进程内部 ID
                        name: item.name,                            // 进程名称
                        pid: item.pid,                              // 系统物理 PID
                        status: env.status || 'unknown',            // 运行状态 (online, stopped, errored 等)
                        cpu: monit.cpu || 0,                        // CPU 占用百分比 (%)
                        memory: monit.memory || 0,                  // 内存占用量 (Bytes)
                        restarts: env.restart_time || 0,            // 重启次数
                        uptime: env.pm_uptime || 0                  // 已运行时间 (ms)
                    };
                });

                resolve(formattedList);
            });
        });
    }

    /**
     * 重启指定的 PM2 进程
     * 
     * @param {string|number} id - 进程的 pm_id 或进程名称 (必填)
     * @returns {Promise<Object>} 返回执行操作的结果及提示信息
     */
    restart(id) {
        if (id === undefined || id === null || id === '') {
            throw new Error('请求参数缺失：请传入要重启的进程 ID 或名称。');
        }

        // 强行安全清洗，防止注入执行非法系统指令
        const cleanId = String(id).replace(/[^a-zA-Z0-9_\-]/g, '');

        return new Promise((resolve, reject) => {
            exec(`pm2 restart ${cleanId}`, (err, stdout, stderr) => {
                if (err) {
                    console.error(`[PM2 RESTART ERROR] 重启进程 ${cleanId} 失败:`, err.message);
                    return resolve({ success: false, message: `重启进程失败: ${err.message}` }); // 正常 resolve 错误信息给前端
                }
                resolve({ success: true, message: `进程 ${cleanId} 已成功发出重启指令。` });
            });
        });
    }

    /**
     * 获取指定进程的最近 100 行纯文本日志
     * 使用 --raw 选项以避免日志中夹杂 ANSI 终端颜色转义符干扰前端显示
     * 
     * @param {string|number} id - 进程的 pm_id 或名称 (必填)
     * @returns {Promise<Object>} 返回包含 logs 纯文本内容的对象
     */
    logs(id) {
        if (id === undefined || id === null || id === '') {
            throw new Error('参数错误：未指定要获取日志的进程 ID 或名称。');
        }

        const cleanId = String(id).replace(/[^a-zA-Z0-9_\-]/g, '');

        return new Promise((resolve, reject) => {
            // 限制只提取 100 行历史日志，使用 --raw 提取没有 ANSI 转义控制字符的干净日志
            exec(`pm2 logs ${cleanId} --lines 100 --nostream --raw`, (err, stdout, stderr) => {
                if (err) {
                    console.warn(`[PM2 LOGS WARN] 读取进程 ${cleanId} 日志出现状态提示:`, err.message);
                }
                
                const logsText = stdout || stderr || '该进程目前无任何日志输出。';
                resolve({
                    success: true,
                    logs: logsText
                });
            });
        });
    }
}

module.exports = Pm2Handler;
