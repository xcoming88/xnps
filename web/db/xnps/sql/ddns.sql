CREATE TABLE IF NOT EXISTS ddns (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL,
    npc_client_id INTEGER NOT NULL,
    ipv6_address VARCHAR(100),
    provider VARCHAR(50) NOT NULL,
    domain VARCHAR(200) NOT NULL,
    auto_update SMALLINT DEFAULT 1,
    updated_at TIMESTAMP DEFAULT NOW(),
    FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE,
    FOREIGN KEY (npc_client_id) REFERENCES npc_client(id) ON DELETE CASCADE
);

COMMENT ON TABLE ddns IS '域名DDNS解析配置表';
COMMENT ON COLUMN ddns.id IS '自增主键ID';
COMMENT ON COLUMN ddns.user_id IS '所属用户ID';
COMMENT ON COLUMN ddns.npc_client_id IS '关联的NPC客户端ID';
COMMENT ON COLUMN ddns.ipv6_address IS '上次解析成功记录的IPv6地址';
COMMENT ON COLUMN ddns.provider IS '域名服务商类型，例如ali(阿里云)';
COMMENT ON COLUMN ddns.domain IS '需要解析的完整域名，例如ddns.example.com';
COMMENT ON COLUMN ddns.auto_update IS '是否自动上报更新到域名服务商：1=开启，0=关闭';
COMMENT ON COLUMN ddns.updated_at IS '最近一次成功解析更新的时间';

CREATE INDEX IF NOT EXISTS idx_ddns_user_id ON ddns(user_id);
COMMENT ON INDEX idx_ddns_user_id IS '域名表所属用户ID检索索引';

CREATE INDEX IF NOT EXISTS idx_ddns_npc_client_id ON ddns(npc_client_id);
COMMENT ON INDEX idx_ddns_npc_client_id IS '域名表NPC客户端ID检索索引';
