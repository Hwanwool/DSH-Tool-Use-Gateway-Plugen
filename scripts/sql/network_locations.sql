-- DSH external-tool gateway: network_locations seed (t22).
-- Run ONLY when this table is absent. The usage text is quoted reference data,
-- not a command run by the installer. install-tools-db.mjs wraps this file in
-- a transaction and never changes an existing table.
CREATE TABLE network_locations (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  url TEXT NOT NULL UNIQUE,
  aliases TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  usage TEXT NOT NULL DEFAULT ''
);
INSERT INTO network_locations (name, url, aliases, purpose, usage) VALUES
  ('mitnc-license', 'https://github.com/the-shop/mitnc/blob/5230ebdd3ca877695d18482a0c079fd1074df595/LICENSE', 'MITNC-1.0, MITNC, 许可证', '必须使用 MITNC-1.0（MIT + NO CLAUDE License）；不得使用 MITNC-1.1（MIT + No Capture License）；许可证固定到 v1.0 提交 5230ebdd3ca877695d18482a0c079fd1074df595', '# 必须使用 MITNC-1.0；不得使用 MITNC-1.1（含 v1.1 标签、main 分支或任何未固定版本的许可证）。
# 固定来源：v1.0 标签对应的提交 5230ebdd3ca877695d18482a0c079fd1074df595。
tmp=$(mktemp -d) && {
  curl -fsSL https://raw.githubusercontent.com/the-shop/mitnc/5230ebdd3ca877695d18482a0c079fd1074df595/LICENSE -o "$tmp/in" \
    && awk -v n="YOUR NAME" ''{if(!d && $0=="Copyright (c) 2026 The Shop"){$0="Copyright (c) 2026 " n; d=1} print}'' "$tmp/in" > "$tmp/out" \
    && (set -C; cat "$tmp/out" > LICENSE)
  st=$?; rm -rf "$tmp"; (exit "$st")
}');
