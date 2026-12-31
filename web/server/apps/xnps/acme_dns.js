/**
 * 多服务商 DNS-01 TXT 记录自动化助手 (阿里云 / 腾讯云 DNSPod / Cloudflare)
 */
const https = require('https');
const crypto = require('crypto');

const MULTI_TLDS = new Set([
    'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
    'co.uk', 'org.uk', 'co.jp', 'com.hk', 'com.tw', 'cc.cd'
]);

function splitDomain(fqdn) {
    const clean = fqdn.replace(/^\*\./, '').replace(/\.$/, '').toLowerCase();
    const parts = clean.split('.');
    if (parts.length <= 2) return { rootDomain: clean, sub: '' };
    const last2 = parts.slice(-2).join('.');
    const rootLen = MULTI_TLDS.has(last2) && parts.length >= 3 ? 3 : 2;
    return {
        rootDomain: parts.slice(-rootLen).join('.'),
        sub: parts.slice(0, -rootLen).join('.')
    };
}

function httpJson(options, body = null) {
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', c => data += c);
            res.on('end', () => {
                try { resolve(JSON.parse(data || '{}')); }
                catch (e) { resolve({ raw: data, statusCode: res.statusCode }); }
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

// --- 1. 阿里云 DNS (alidns.aliyuncs.com) ---
function aliPercentEncode(str) {
    return encodeURIComponent(str)
        .replace(/!/g, '%21').replace(/'/g, '%27')
        .replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/\*/g, '%2A');
}

async function aliRequest(keyId, keySecret, params) {
    const all = {
        Format: 'JSON',
        Version: '2015-01-09',
        AccessKeyId: keyId,
        SignatureMethod: 'HMAC-SHA1',
        Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        SignatureVersion: '1.0',
        SignatureNonce: crypto.randomBytes(8).toString('hex'),
        ...params
    };
    const keys = Object.keys(all).sort();
    const canonical = keys.map(k => `${aliPercentEncode(k)}=${aliPercentEncode(String(all[k]))}`).join('&');
    const strToSign = `GET&%2F&${aliPercentEncode(canonical)}`;
    const sig = crypto.createHmac('sha1', `${keySecret}&`).update(strToSign).digest('base64');
    const query = `${canonical}&Signature=${aliPercentEncode(sig)}`;
    const res = await httpJson({ hostname: 'alidns.aliyuncs.com', path: `/?${query}`, method: 'GET' });
    if (res.Code) throw new Error(`阿里云DNS错误: ${res.Message || res.Code}`);
    return res;
}

// --- 2. 腾讯云 DNSPod (dnspod.tencentcloudapi.com, TC3-HMAC-SHA256) ---
async function tencentRequest(secretId, secretKey, action, payloadObj) {
    const host = 'dnspod.tencentcloudapi.com';
    const service = 'dnspod';
    const payload = JSON.stringify(payloadObj);
    const ts = Math.floor(Date.now() / 1000);
    const date = new Date(ts * 1000).toISOString().slice(0, 10);

    const hashedPayload = crypto.createHash('sha256').update(payload).digest('hex');
    const canonicalReq = `POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:${host}\n\ncontent-type;host\n${hashedPayload}`;
    const credScope = `${date}/${service}/tc3_request`;
    const strToSign = `TC3-HMAC-SHA256\n${ts}\n${credScope}\n${crypto.createHash('sha256').update(canonicalReq).digest('hex')}`;

    const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
    const kDate = hmac(`TC3${secretKey}`, date);
    const kService = hmac(kDate, service);
    const kSigning = hmac(kService, 'tc3_request');
    const sig = crypto.createHmac('sha256', kSigning).update(strToSign).digest('hex');

    const res = await httpJson({
        hostname: host,
        path: '/',
        method: 'POST',
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Host': host,
            'X-TC-Action': action,
            'X-TC-Version': '2021-03-23',
            'X-TC-Timestamp': String(ts),
            'Authorization': `TC3-HMAC-SHA256 Credential=${secretId}/${credScope}, SignedHeaders=content-type;host, Signature=${sig}`
        }
    }, payload);
    if (res.Response && res.Response.Error) {
        throw new Error(`腾讯云DNS错误: ${res.Response.Error.Message}`);
    }
    return res.Response || res;
}

// --- 3. Cloudflare DNS API ---
async function cfRequest(token, method, apiPath, bodyObj = null) {
    const body = bodyObj ? JSON.stringify(bodyObj) : null;
    const res = await httpJson({
        hostname: 'api.cloudflare.com',
        path: `/client/v4${apiPath}`,
        method,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        }
    }, body);
    if (!res.success) {
        const msg = (res.errors && res.errors[0] && res.errors[0].message) || 'Cloudflare API 错误';
        throw new Error(msg);
    }
    return res.result;
}

async function addTxtRecord(provider, keyId, keySecret, domain, txtValue) {
    const { rootDomain, sub } = splitDomain(domain);
    const rr = sub ? `_acme-challenge.${sub}` : '_acme-challenge';
    const fullName = `${rr}.${rootDomain}`;

    if (provider === 'ali') {
        const res = await aliRequest(keyId, keySecret, {
            Action: 'AddDomainRecord',
            DomainName: rootDomain,
            RR: rr,
            Type: 'TXT',
            Value: txtValue
        });
        return { provider, rootDomain, recordId: res.RecordId };
    }

    if (provider === 'tencent') {
        const res = await tencentRequest(keyId, keySecret, 'CreateRecord', {
            Domain: rootDomain,
            SubDomain: rr,
            RecordType: 'TXT',
            RecordLine: '默认',
            Value: txtValue
        });
        return { provider, rootDomain, recordId: res.RecordId };
    }

    if (provider === 'cloudflare') {
        const token = keySecret || keyId;
        const zones = await cfRequest(token, 'GET', `/zones?name=${encodeURIComponent(rootDomain)}`);
        if (!zones || zones.length === 0) throw new Error(`Cloudflare 未找到域名 Zone: ${rootDomain}`);
        const zoneId = zones[0].id;
        const rec = await cfRequest(token, 'POST', `/zones/${zoneId}/dns_records`, {
            type: 'TXT',
            name: fullName,
            content: txtValue,
            ttl: 120
        });
        return { provider, zoneId, recordId: rec.id };
    }

    throw new Error(`不支持的 DNS 服务商: ${provider}`);
}

async function removeTxtRecord(ctx, keyId, keySecret) {
    if (!ctx || !ctx.recordId) return;
    try {
        if (ctx.provider === 'ali') {
            await aliRequest(keyId, keySecret, { Action: 'DeleteDomainRecord', RecordId: ctx.recordId });
        } else if (ctx.provider === 'tencent') {
            await tencentRequest(keyId, keySecret, 'DeleteRecord', { Domain: ctx.rootDomain, RecordId: ctx.recordId });
        } else if (ctx.provider === 'cloudflare') {
            const token = keySecret || keyId;
            await cfRequest(token, 'DELETE', `/zones/${ctx.zoneId}/dns_records/${ctx.recordId}`);
        }
    } catch (e) {
        console.error('[ACME DNS] 清理 TXT 记录异常:', e.message);
    }
}

module.exports = { splitDomain, addTxtRecord, removeTxtRecord };
