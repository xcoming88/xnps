'use strict';

const https = require('https');

/**
 * Hurricane Electric DNS (dnshe.com) 域名解析 (DDNS IPv6) 核心同步组件 (DDNS_Dnshe 类)
 * 封装了针对 HE DNS 的子域名 Zone 寻址、自动注册、三级 DNS 解析记录匹配、增量创建与修改等操作，并附带高防震自适应重试防线
 */
class DDNS_Dnshe {
    /**
     * 构造函数，初始化 HE API 凭证
     * @param {string} accessKeyId HE API Key
     * @param {string} accessKeySecret HE API Secret
     */
    constructor(accessKeyId, accessKeySecret) {
        this.accessKeyId = accessKeyId;
        this.accessKeySecret = accessKeySecret;
    }

    /**
     * 将完整域名智能切分为 Hurricane Electric 所需的主机名 (subdomain) 与根域名 (rootdomain)
     * @param {string} fullDomain 完整需要切分的域名
     * @param {Array<Object>} subdomainsList 已经从 API 获取的子域名列表，用于数据辅助判定
     * @returns {Object} 包含主机名 subdomain 与根域名 rootdomain 的对象
     */
    splitDomainForHe(fullDomain, subdomainsList = []) {
        const targetDomain = fullDomain.trim().toLowerCase();

        // 1. 优先从已有在线子域名列表中匹配，根据现有记录的 rootdomain 寻找后缀匹配，极其鲁棒
        for (const sub of subdomainsList) {
            const root = sub.rootdomain.toLowerCase();
            if (targetDomain.endsWith('.' + root)) {
                const subStr = targetDomain.slice(0, -(root.length + 1));
                if (subStr) {
                    return { subdomain: subStr, rootdomain: root };
                }
            }
        }

        // 2. 如果无已有记录参考，执行常规顶级域名切分
        const parts = targetDomain.split('.');
        if (parts.length <= 2) {
            return { subdomain: '@', rootdomain: targetDomain };
        }

        // 双后缀顶级域名扩充 (追加 cc.cd 等测试常用三段后缀)
        const doubleTlds = ['com.cn', 'net.cn', 'org.cn', 'edu.cn', 'gov.cn', 'co.uk', 'me.uk', 'org.uk', 'cc.cd'];
        const last2 = parts.slice(-2).join('.');
        
        let mainDomainPartsCount = 2;
        if (doubleTlds.includes(last2) && parts.length >= 3) {
            mainDomainPartsCount = 3;
        }

        const rootdomain = parts.slice(-mainDomainPartsCount).join('.');
        const subdomain = parts.slice(0, parts.length - mainDomainPartsCount).join('.');

        return { subdomain, rootdomain };
    }

    /**
     * 向 HE DNS 发起 https 请求并进行 JSON 通信
     * @param {string} method 请求方法：'GET' 或 'POST'
     * @param {string} endpoint 接口端点，例如 subdomains, dns_records
     * @param {string} action 接口操作，例如 list, create, update
     * @param {Object} [queryParams] GET 请求附加的 Query 参数
     * @param {Object} [postBody] POST 请求附加的 JSON Body 数据
     * @returns {Promise<Object>} 解析后的响应 JSON 对象
     */
    sendRequest(method, endpoint, action, queryParams = {}, postBody = null) {
        return new Promise((resolve, reject) => {
            let url = `https://api005.dnshe.com/index.php?m=domain_hub&endpoint=${endpoint}&action=${action}`;
            
            // 拼接 Query 参数
            Object.keys(queryParams).forEach(key => {
                url += `&${encodeURIComponent(key)}=${encodeURIComponent(queryParams[key])}`;
            });

            const headers = {
                'X-API-Key': this.accessKeyId,
                'X-API-Secret': this.accessKeySecret,
                'Accept': 'application/json'
            };

            let postData = '';
            if (method === 'POST' && postBody) {
                headers['Content-Type'] = 'application/json';
                postData = JSON.stringify(postBody);
                headers['Content-Length'] = Buffer.byteLength(postData);
            }

            const options = {
                method: method,
                headers: headers
            };

            const req = https.request(url, options, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        if (res.statusCode >= 400 || !parsed.success) {
                            reject(new Error(parsed.message || `HTTP ${res.statusCode}: ${data}`));
                        } else {
                            resolve(parsed);
                        }
                    } catch (e) {
                        reject(new Error(`解析 HE 响应失败: ${data}`));
                    }
                });
            });

            req.on('error', err => reject(err));

            if (method === 'POST' && postData) {
                req.write(postData);
            }
            req.end();
        });
    }

    /**
     * 核心对外同步接口，为当前绑定的凭据执行 DDNS 域名解析同步更新 (内置高鲁棒自适应延迟重试)
     * @param {string} fullDomain 需要解析的完整域名
     * @param {string} ipv6Address 待绑定的最新公网 IPv6 地址
     * @returns {Promise<boolean>} 同步成功或无变动返回 true，失败则 reject
     */
    async update(fullDomain, ipv6Address) {
        let retryCount = 0;
        const maxRetries = 3;
        const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

        while (retryCount < maxRetries) {
            try {
                return await this._doUpdate(fullDomain, ipv6Address);
            } catch (e) {
                const errMsg = e.message || '';
                const isTemporary = errMsg.includes('temporarily unavailable') || errMsg.includes('busy') || errMsg.includes('unavailable');
                
                if (isTemporary && retryCount < maxRetries - 1) {
                    retryCount++;
                    console.warn(`[DDNS-Dnshe] ⚠️ 域名 ${fullDomain} 同步时 HE 平台返回临时繁忙 (${errMsg})，将在 3 秒后发起第 ${retryCount} 次重试...`);
                    await delay(3000);
                } else {
                    throw e;
                }
            }
        }
    }

    /**
     * 真实的单次 DDNS 域名解析同步更新实现 (三级 AAAA DNS 记录)
     * @param {string} fullDomain 需要解析的完整域名
     * @param {string} ipv6Address 待绑定的最新公网 IPv6 地址
     * @returns {Promise<boolean>} 同步成功或无变动返回 true，失败则 reject
     * @private
     */
    async _doUpdate(fullDomain, ipv6Address) {
        const targetDomain = fullDomain.trim().toLowerCase();
        console.log(`[DDNS-Dnshe] 开始对 ${targetDomain} 进行 AAAA 记录检测...`);

        // 1. 获取所有的子域名(在HE里是二级域名 Zone)列表以寻找 subdomain_id
        const domainListRes = await this.sendRequest('GET', 'subdomains', 'list');
        const subdomains = domainListRes.subdomains || [];
        
        // 2. 智能最长后缀匹配寻找能承载 targetDomain 的已注册二级域名 (Zone)
        let matchedSubdomain = null;
        let maxMatchLength = 0;
        for (const sub of subdomains) {
            const full = sub.full_domain.toLowerCase();
            if (targetDomain === full || targetDomain.endsWith('.' + full)) {
                if (full.length > maxMatchLength) {
                    matchedSubdomain = sub;
                    maxMatchLength = full.length;
                }
            }
        }

        let subdomainId;
        let zoneDomain;
        if (!matchedSubdomain) {
            // 3. 账号下未找到承载的二级域名，执行二级域名自动注册 (Zone 创建)
            const { subdomain, rootdomain } = this.splitDomainForHe(targetDomain, subdomains);
            console.log(`[DDNS-Dnshe] 账号下未找到承载二级域名，正在尝试注册新二级域名: ${subdomain} (根域名: ${rootdomain})...`);
            
            const regRes = await this.sendRequest('POST', 'subdomains', 'register', {}, {
                subdomain: subdomain,
                rootdomain: rootdomain
            });
            
            subdomainId = regRes.subdomain_id;
            zoneDomain = `${subdomain}.${rootdomain}`.toLowerCase();
            console.log(`[DDNS-Dnshe] 二级域名 ${subdomain}.${rootdomain} 自动注册成功，分配 ID: ${subdomainId}`);
        } else {
            subdomainId = matchedSubdomain.id;
            zoneDomain = matchedSubdomain.full_domain.toLowerCase();
            console.log(`[DDNS-Dnshe] 成功定位承载该三级解析的二级域名 Zone: ${matchedSubdomain.full_domain} (ID: ${subdomainId})`);
        }

        // 动态计算该三级域名相对于二级 Zone 域名的相对主机前缀
        let relativeName = '';
        if (zoneDomain) {
            if (targetDomain === zoneDomain) {
                relativeName = '@';
            } else if (targetDomain.endsWith('.' + zoneDomain)) {
                relativeName = targetDomain.slice(0, -(zoneDomain.length + 1));
            }
        }

        // 4. 列出该二级域名 Zone 下的所有 DNS 三级记录
        const recordsRes = await this.sendRequest('GET', 'dns_records', 'list', { subdomain_id: subdomainId });
        const records = recordsRes.records || [];
        
        // 寻找匹配 AAAA 类型且完整 name 与 targetDomain 相同的解析记录
        const existingRecord = records.find(r => r.type === 'AAAA' && r.name.toLowerCase() === targetDomain);

        if (existingRecord) {
            // 解析记录存在，比对 IP
            if (existingRecord.content === ipv6Address) {
                console.log(`[DDNS-Dnshe] 域名 ${targetDomain} 解析已是最新 [${ipv6Address}]`);
                return true;
            }

            console.log(`[DDNS-Dnshe] 检测到 IP 变更：${existingRecord.content} -> ${ipv6Address}，正在更新记录 ID ${existingRecord.id}...`);
            
            // 5. 执行修改三级解析记录 (传入记录的主键 id 和计算出的相对主机前缀 name)
            await this.sendRequest('POST', 'dns_records', 'update', {}, {
                id: existingRecord.id,
                name: relativeName,
                type: 'AAAA',
                content: ipv6Address,
                ttl: 600
            });
            console.log(`[DDNS-Dnshe] 域名 ${targetDomain} 解析更新成功: ${ipv6Address}`);
            return true;
        } else {
            // 解析记录不存在，执行新建三级解析记录
            console.log(`[DDNS-Dnshe] 解析记录不存在，正在为 ${targetDomain} 新增 AAAA 记录 [${ipv6Address}]...`);
            
            // 6. 执行创建三级解析记录
            await this.sendRequest('POST', 'dns_records', 'create', {}, {
                subdomain_id: subdomainId,
                name: relativeName,
                type: 'AAAA',
                content: ipv6Address,
                ttl: 600
            });
            console.log(`[DDNS-Dnshe] 域名 ${targetDomain} 解析新增成功: ${ipv6Address}`);
            return true;
        }
    }
}

module.exports = DDNS_Dnshe;
