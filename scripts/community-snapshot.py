"""Freeze the community import inputs in one read transaction. Never publish this DB."""
import os
from pathlib import Path
import sqlite3
import sys


def capture(source: Path, output: Path, contacts: bool) -> None:
    os.umask(0o077)
    if output.resolve().is_relative_to(Path(__file__).resolve().parents[1]):
        raise ValueError("Keep snapshots outside the repository")
    if output.parent.stat().st_mode & 0o077:
        raise ValueError("Use a private output directory")
    output.touch(mode=0o600, exist_ok=False)
    db = sqlite3.connect(output, uri=True)
    try:
        db.execute("ATTACH DATABASE ? AS frozen", (source.resolve(strict=True).as_uri() + "?mode=ro",))
        db.execute("BEGIN")
        tables = [
            ("raw", "id,kind,key,body", "where kind='search'"),
            ("issues", "key,data", ""),
            ("restricted", "key", ""),
            ("users", "user_key,username,display_name", ""),
            ("directory_units", "path,name", ""),
            ("directory_entries", "position,affiliate_code,source_id,kind,affiliate_name,given_name,family_name,organization_label", ""),
            ("directory_roles", "unit_path,contact_id,display,role,term_end", ""),
            ("spaces", "space_key,name,space_type,space_status,default_included,excluded_reason,page_count,homepage_id", ""),
            ("pages", "id,space_key,version_number,content_hash,is_deleted", ""),
            ("raw_items", "kind,fetched_at", "where kind='directory-source'"),
        ]
        if contacts:
            tables.append(("directory_contacts", "position,email,phone", ""))
        for table, columns, condition in tables:
            db.execute(f"CREATE TABLE main.{table} AS SELECT {columns} FROM frozen.{table} {condition}")
        for table, key in [("issues", "key"), ("raw", "id"), ("pages", "id")]:
            db.execute(f"CREATE UNIQUE INDEX main.{table}_{key} ON {table} ({key})")
        db.commit()
    finally:
        db.close()


if __name__ == "__main__":
    _, source, dest, mode = sys.argv
    if mode not in ("shared", "private"):
        raise ValueError("Specify shared or private")
    capture(Path(source), Path(dest), mode == "private")
