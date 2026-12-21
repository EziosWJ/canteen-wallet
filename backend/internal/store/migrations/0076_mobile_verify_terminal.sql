INSERT INTO terminals (id, credential_hash, name, enabled, created_at)
VALUES ('terminal_mobile_verify', randomblob(32), '手机核销', 1, strftime('%Y-%m-%dT%H:%M:%fZ','now'));
