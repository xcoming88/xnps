'use strict';

const https = require('https');
const crypto = require('crypto');

/**
 * 阿里云 DNS 域名解析 (DDNS IPv6) 核心同步组件 (DDNS_Ali 类)
 * 封装了针对阿里云公网 DNS 解析的增、改、查等 OpenAPI 操作
 */
class DDNS_Ali {
    /**
     * 构造函数，初始化阿里云 API 凭证
     * @param {string} accessKeyId 阿里云 AccessKey ID
     * @param {string} accessKeySecret 阿里云 AccessKey Secret
     */
    constructor(accessKeyId, accessKeySecret) {
        this.accessKeyId = accessKeyId;
        this.accessKeySecret = accessKeySecret;
    }

    /**
     * 对 URL 参数进行百分号编码 (符合 RFC 3986 与阿里云签名规范)
     * @param {string} str 需要编码的原始字符串
     * @returns {string} 编码后的字符串
     */
    percentEncode(str) {
        return encodeURIComponent(str)
            .replace(/\+/g, '%20')
            .replace(/\*/g, '%2A')
            .replace(/%7E/g, '~');
    }

    /**
     * 将完整域名拆分为主域名与主机记录（例如：ddns.example.com -> 主域名 example.com，主机记录 ddns）
     * @param {string} fullDomain 需要解析的完整域名
     * @returns {Object} 包含主域名 domainName 与主机记录 rr 的对象
     */
    splitDomain(fullDomain) {
        const parts = fullDomain.trim().toLowerCase().split('.');
        if (parts.length <= 2) {
            return { domainName: fullDomain, rr: '@' };
        }
        
        // 常见双后缀 TLD
        const doubleTlds = ['com.cn', 'net.cn', 'org.cn', 'edu.cn', 'gov.cn', 'co.uk', 'me.uk', 'org.uk'];
        const last2 = parts.slice(-2).join('.');
        
        let mainDomainPartsCount = 2;
        if (doubleTlds.includes(last2) && parts.length >= 3) {
            mainDomainPartsCount = 3;
        }
        
        const domainName = parts.slice(-mainDomainPartsCount).join('.');
        const rr = parts.slice(0, parts.length - mainDomainPartsCount).join('.');
        
        return { domainName, rr: rr || '@' };
    }

    /**
     * 向阿里云请求 OpenAPI 接口并计算 HMAC-SHA1 签名
     * @param {Object} queryParams 阿里云接口的特定业务请求参数
     * @returns {Promise<Object>} 返回解析后的 API 返回数据对象
     */
    sendRequest(queryParams) {
        return new Promise((resolve, reject) => {
            // 公共系统级请求参数
            const sysParams = {
                Format: 'JSON',
                Version: '2015-01-09',
                AccessKeyId: this.accessKeyId,
                SignatureMethod: 'HMAC-SHA1',
                SignatureNonce: crypto.randomBytes(16).toString('hex'),
                SignatureVersion: '1.0',
                Timestamp: new Date().toISOString().replace(/\.\d{3}/, '')
            };

            const allParams = Object.assign({}, sysParams, queryParams);
            const sortedKeys = Object.keys(allParams).sort();
            const canonicalizedQueryString = sortedKeys
                .map(key => `${this.percentEncode(key)}=${this.percentEncode(allParams[key].toString())}`)
                .join('&');

            const stringToSign = `GET&${this.percentEncode('/')}&${this.percentEncode(canonicalizedQueryString)}`;
            const hmac = crypto.createHmac('sha1', this.accessKeySecret + '&');
            const signature = hmac.update(stringToSign).digest('base64');
            const finalUrl = `https://alidns.aliyuncs.com/?${canonicalizedQueryString}&Signature=${this.percentEncode(signature)}`;

            https.get(finalUrl, (res) => {
                let data = '';
                res.on('data', chunk => data += chunk);
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        if (res.statusCode >= 400 || parsed.Code) {
                            reject(new Error(parsed.Message || `HTTP ${res.statusCode}: ${data}`));
                        } else {
                            resolve(parsed);
                        }
                    } catch (e) {
                        reject(new Error(`解析响应失败: ${data}`));
                    }
                });
            }).on('error', err => reject(err));
        });
    }

    /**
     * 为当前绑定的 AccessKey 执行 DDNS 更新
     * @param {string} fullDomain 完整需要解析的域名
     * @param {string} ipv6Address 最新待绑定的公网 IPv6 地址
     * @returns {Promise<boolean>} 更新成功或地址无变动返回 true，失败则 reject 异常
     */
    async update(fullDomain, ipv6Address) {
        const recType = ipv6Address.includes(':') ? 'AAAA' : 'A';
        const { domainName, rr } = this.splitDomain(fullDomain);
        console.log(`[DDNS-Ali] 开始对 ${fullDomain} 进行 ${recType} 记录检测 (主: ${domainName}, RR: ${rr})`);

        // 1. 查询现有的记录
        const searchRes = await this.sendRequest({
            Action: 'DescribeSubDomainRecords',
            SubDomain: fullDomain,
            Type: recType
        });

        const recordList = searchRes.DomainRecords?.Record || [];
        const existingRecord = recordList.find(r => r.RR === rr && r.Type === recType);

        if (existingRecord) {
            if (existingRecord.Value === ipv6Address) {
                console.log(`[DDNS-Ali] 域名 ${fullDomain} 解析已是最新 [${ipv6Address}]`);
                return true;
            }

            console.log(`[DDNS-Ali] 检测到 IP 变更：${existingRecord.Value} -> ${ipv6Address}，正在更新记录 ${existingRecord.RecordId}...`);
            await this.sendRequest({
                Action: 'UpdateDomainRecord',
                RecordId: existingRecord.RecordId,
                RR: rr,
                Type: recType,
                Value: ipv6Address
            });
            console.log(`[DDNS-Ali] 域名 ${fullDomain} 解析更新成功: ${ipv6Address}`);
            return true;
        } else {
            console.log(`[DDNS-Ali] 解析记录不存在，正在为 ${fullDomain} 新增 ${recType} 记录 [${ipv6Address}]...`);
            await this.sendRequest({
                Action: 'AddDomainRecord',
                DomainName: domainName,
                RR: rr,
                Type: recType,
                Value: ipv6Address
            });
            console.log(`[DDNS-Ali] 域名 ${fullDomain} 解析新增成功: ${ipv6Address}`);
            return true;
        }
    }
}

module.exports = DDNS_Ali;
