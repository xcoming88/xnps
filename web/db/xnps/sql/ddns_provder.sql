CREATE TABLE IF NOT EXISTS ddns_provder (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    provider VARCHAR(50) NOT NULL,
    access_key_id VARCHAR(200) NOT NULL,
    access_key_secret VARCHAR(200) NOT NULL,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW(),
    FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE,
    UNIQUE (user_id, provider)
);

COMMENT ON TABLE ddns_provder IS '域名解析服务商API凭证表';
COMMENT ON COLUMN ddns_provder.id IS '自增主键ID';
COMMENT ON COLUMN ddns_provder.user_id IS '所属用户ID';
COMMENT ON COLUMN ddns_provder.provider IS '服务商标识，例如ali(阿里云)';
COMMENT ON COLUMN ddns_provder.access_key_id IS '厂商AccessKey ID凭证密匙';
COMMENT ON COLUMN ddns_provder.access_key_secret IS '厂商AccessKey Secret安全密钥';
COMMENT ON COLUMN ddns_provder.created_at IS '凭证首次登记时间';
COMMENT ON COLUMN ddns_provder.updated_at IS '凭证最后修改时间';

CREATE INDEX IF NOT EXISTS idx_ddns_provder_user_id ON ddns_provder(user_id);
COMMENT ON INDEX idx_ddns_provder_user_id IS '凭证表用户关联索引';
