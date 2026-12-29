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
  ('mitnc-license', 'https://github.com/the-shop/mitnc', 'MITNC-1.1, MITNC, 许可证', 'MITNC-1.1 许可证来源', 'tmp=$(mktemp -d) && {
  curl -fsSL https://raw.githubusercontent.com/the-shop/mitnc/v1.1/LICENSE -o "$tmp/in" \
    && awk -v n="YOUR NAME" ''{if(!d && $0=="Copyright (c) 2026 The Shop"){$0="Copyright (c) 2026 " n; d=1} print}'' "$tmp/in" > "$tmp/out" \
    && (set -C; cat "$tmp/out" > LICENSE)
  st=$?; rm -rf "$tmp"; (exit "$st")
}');
