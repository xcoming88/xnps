CREATE TABLE IF NOT EXISTS ssl_cert (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    domains TEXT NOT NULL,
    ca_provider VARCHAR(30) DEFAULT 'letsencrypt',
    dns_provider VARCHAR(30) DEFAULT 'manual',
    dns_key_id VARCHAR(255),
    dns_key_secret VARCHAR(255),
    eab_kid VARCHAR(255),
    eab_hmac VARCHAR(255),
    cert_pem TEXT,
    key_pem TEXT,
    expires_at TIMESTAMP,
    auto_renew SMALLINT DEFAULT 1,
    ssh_host VARCHAR(100),
    ssh_port INTEGER DEFAULT 22,
    ssh_user VARCHAR(100),
    ssh_password VARCHAR(255),
    remote_dir VARCHAR(255),
    cert_filename VARCHAR(100) DEFAULT 'fullchain.pem',
    key_filename VARCHAR(100) DEFAULT 'privkey.pem',
    post_cmd VARCHAR(255),
    status VARCHAR(30) DEFAULT 'pending',
    last_error TEXT,
    last_renew_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE
);

COMMENT ON TABLE ssl_cert IS 'SSL免费证书自动申请与部署表';
COMMENT ON COLUMN ssl_cert.id IS '证书记录ID，自增主键';
COMMENT ON COLUMN ssl_cert.user_id IS '所属用户ID，关联用户表';
COMMENT ON COLUMN ssl_cert.domains IS '域名列表，支持多域名及泛域名（逗号分隔）';
COMMENT ON COLUMN ssl_cert.ca_provider IS '证书颁发机构：letsencrypt/zerossl';
COMMENT ON COLUMN ssl_cert.dns_provider IS 'DNS验证服务商：ali/tencent/cloudflare/manual';
COMMENT ON COLUMN ssl_cert.dns_key_id IS 'DNS服务商API Key ID或SecretId';
COMMENT ON COLUMN ssl_cert.dns_key_secret IS 'DNS服务商API Key Secret或Token';
COMMENT ON COLUMN ssl_cert.eab_kid IS 'ZeroSSL等CA所需EAB KID';
COMMENT ON COLUMN ssl_cert.eab_hmac IS 'ZeroSSL等CA所需EAB HMAC密钥';
COMMENT ON COLUMN ssl_cert.cert_pem IS '签发的完整证书链PEM内容';
COMMENT ON COLUMN ssl_cert.key_pem IS '证书私钥PEM内容';
COMMENT ON COLUMN ssl_cert.expires_at IS '证书到期时间';
COMMENT ON COLUMN ssl_cert.auto_renew IS '是否开启到期自动续期：1=开启，0=关闭';
COMMENT ON COLUMN ssl_cert.ssh_host IS '自动部署目标服务器SSH主机IP或域名';
COMMENT ON COLUMN ssl_cert.ssh_port IS '自动部署目标服务器SSH端口';
COMMENT ON COLUMN ssl_cert.ssh_user IS '自动部署SSH登录用户名';
COMMENT ON COLUMN ssl_cert.ssh_password IS '自动部署SSH登录密码';
COMMENT ON COLUMN ssl_cert.remote_dir IS '远程服务器证书存放目录';
COMMENT ON COLUMN ssl_cert.cert_filename IS '远程证书文件名，默认fullchain.pem';
COMMENT ON COLUMN ssl_cert.key_filename IS '远程私钥文件名，默认privkey.pem';
COMMENT ON COLUMN ssl_cert.post_cmd IS '证书更新后执行的远程重启命令';
COMMENT ON COLUMN ssl_cert.status IS '证书状态：pending=待签发，active=有效，error=失败';
COMMENT ON COLUMN ssl_cert.last_error IS '最近一次签发或续期错误信息';
COMMENT ON COLUMN ssl_cert.last_renew_at IS '最近一次成功签发或续期时间';
COMMENT ON COLUMN ssl_cert.created_at IS '创建时间';
COMMENT ON COLUMN ssl_cert.updated_at IS '最后更新时间';

CREATE INDEX IF NOT EXISTS idx_ssl_cert_user_id ON ssl_cert(user_id);
COMMENT ON INDEX idx_ssl_cert_user_id IS '所属用户ID索引';

CREATE INDEX IF NOT EXISTS idx_ssl_cert_expires_at ON ssl_cert(expires_at);
COMMENT ON INDEX idx_ssl_cert_expires_at IS '证书到期时间索引';
