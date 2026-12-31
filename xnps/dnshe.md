
 **API地址：** `https://api005.dnshe.com/index.php?m=domain_hub`

 **认证方式：** API Key + API Secret

 **支持格式：** JSON

curl -X GET "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=subdomains&action=list"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"

# 0 列出子域名

curl -X GET "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=subdomains&action=list"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"

返回：JSON:

```
{
  "success": true,
  "count": 2,
  "subdomains": [
    {
      "id": 1,
      "subdomain": "test",
      "rootdomain": "example.com",
      "full_domain": "test.example.com",
      "status": "active",
      "created_at": "2025-10-19 10:00:00",
      "updated_at": "2025-10-19 10:00:00"
    },
    {
      "id": 2,
      "subdomain": "api",
      "rootdomain": "example.com",
      "full_domain": "api.example.com",
      "status": "active",
      "created_at": "2025-10-19 11:00:00",
      "updated_at": "2025-10-19 11:00:00"
    }
  ]
}
```

# 0.1 创建子域名

curl -X POST "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=subdomains&action=register"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"
  -H "Content-Type: application/json"
  -d '{
    "subdomain": "myapp",
    "rootdomain": "example.com"
  }'

返回：json:

```
{
  "success": true,
  "message": "Subdomain registered successfully",
  "subdomain_id": 3,
  "full_domain": "myapp.example.com"
}
```

# 0.2 删除子域名

curl -X POST "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=subdomains&action=delete"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"
  -H "Content-Type: application/json"
  -d '{
    "subdomain_id": 1
  }'

返回：JSON

```
{
  "success": true,
  "message": "Subdomain deleted successfully",
  "subdomain_id": 1,
  "full_domain": "test.example.com",
  "dns_records_deleted": 4
}
```

# 1 列出DNS记录

curl -X GET "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=dns_records&action=list&subdomain_id=1"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"

返回：JSON

```
{
  "success": true,
  "count": 2,
  "records": [
    {
      "id": 1,
      "record_id": "5a0ce6c4d1d4c71bc5e60a2a2a0e4997",
      "name": "test.example.com",
      "type": "A",
      "content": "192.168.1.1",
      "ttl": 600,
      "priority": null,
      "line": null,
      "proxied": false,
      "status": "active",
      "created_at": "2025-10-19 10:05:00",
      "updated_at": "2025-10-19 10:05:00"
    },
    {
      "id": 2,
      "name": "www.test.example.com",
      "type": "CNAME",
      "content": "test.example.com",
      "ttl": 600,
      "priority": null,
      "proxied": false,
      "status": "active",
      "created_at": "2025-10-19 10:10:00"
    }
  ]
}
```

# 2 创建DNS记录

curl -X POST "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=dns_records&action=create"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"
  -H "Content-Type: application/json"
  -d '{
    "subdomain_id": 1,
    "type": "AAAA",
    "content": "ipv6",
    "ttl": 600
  }'

返回：JSON

```
{
  "success": true,
  "message": "DNS record created successfully",
  "id": 3,
  "record_id": "5a0ce6c4d1d4c71bc5e60a2a2a0e4997"
}
```

# 3 更新DNS记录

curl -X POST "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=dns_records&action=update"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"
  -H "Content-Type: application/json"
  -d '{
    "id": 1,
    "type": "A",
    "content": "192.168.1.200",
    "ttl": 600
  }'

返回：JSON：

```
{
  "success": true,
  "message": "DNS record updated successfully",
  "id": 1,
  "record_id": "5a0ce6c4d1d4c71bc5e60a2a2a0e4997"
}
```

# 4 删除DNS记录

curl -X POST "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=dns_records&action=delete"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"
  -H "Content-Type: application/json"
  -d '{
    "id": 1
  }'

或：

curl -X POST "https://api005.dnshe.com/index.php?m=domain_hub&endpoint=dns_records&action=delete"
  -H "X-API-Key: cfsd_xxxxxxxxxx"
  -H "X-API-Secret: yyyyyyyyyyyy"
  -H "Content-Type: application/json"
  -d '{
    "record_id": "5a0ce6c4d1d4c71bc5e60a2a2a0e4997"
  }'

返回：JSON：

```
{
  "success": true,
  "message": "DNS record deleted successfully"
}
```

# 5
