"""Persist independently fetched character metadata and user-owned names."""


def upgrade(conn):
    conn.execute(
        "CREATE TABLE IF NOT EXISTS characters ("
        "tag TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', "
        "work_tag TEXT NOT NULL DEFAULT '', zh_names TEXT NOT NULL DEFAULT '[]', "
        "other_names TEXT NOT NULL DEFAULT '[]', appearance_tags TEXT NOT NULL DEFAULT '[]', "
        "post_count INTEGER NOT NULL DEFAULT 0, thumb_cache_path TEXT NOT NULL DEFAULT '', "
        "fetched_at REAL NOT NULL DEFAULT 0, user_zh_names TEXT NOT NULL DEFAULT '[]', "
        "thumb_available INTEGER NOT NULL DEFAULT 0)"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_characters_fetched_at ON characters(fetched_at)")
