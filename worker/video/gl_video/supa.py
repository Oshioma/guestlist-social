"""Minimal Supabase REST + Storage client (service role). Kept tiny on purpose."""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import quote

import requests

# Tables whose primary key isn't an `id` column (ordering by a missing
# column makes PostgREST answer 400).
ORDER_KEY = {
    "video_segment_matches": "project_id,segment_id",
}


class Supa:
    def __init__(self, url: str | None = None, key: str | None = None):
        self.url = (url or os.environ["SUPABASE_URL"]).rstrip("/")
        self.key = key or os.environ["SUPABASE_SERVICE_ROLE_KEY"]
        self.s = requests.Session()
        self.s.headers.update({"apikey": self.key, "Authorization": f"Bearer {self.key}"})

    def clone(self) -> Supa:
        """A separate client (own connection pool), e.g. for a background thread."""
        return Supa(self.url, self.key)

    # ── PostgREST ──
    def rpc(self, fn: str, args: dict) -> Any:
        r = self.s.post(f"{self.url}/rest/v1/rpc/{fn}", json=args, timeout=30)
        r.raise_for_status()
        return r.json() if r.content else None

    def update(self, table: str, match: dict, values: dict) -> None:
        params = {k: f"eq.{v}" for k, v in match.items()}
        r = self.s.patch(
            f"{self.url}/rest/v1/{table}", params=params, json=values,
            headers={"Prefer": "return=minimal"}, timeout=30,
        )
        r.raise_for_status()

    def select_one(self, table: str, match: dict, columns: str = "*") -> dict | None:
        params = {k: f"eq.{v}" for k, v in match.items()}
        params["select"] = columns
        params["limit"] = "1"
        r = self.s.get(f"{self.url}/rest/v1/{table}", params=params, timeout=30)
        r.raise_for_status()
        rows = r.json()
        return rows[0] if rows else None

    # ── Storage ──
    def signed_url(self, bucket: str, path: str, expires_in: int = 6 * 3600) -> str:
        r = self.s.post(
            f"{self.url}/storage/v1/object/sign/{bucket}/{quote(path)}",
            json={"expiresIn": expires_in}, timeout=30,
        )
        r.raise_for_status()
        signed = r.json().get("signedURL") or r.json().get("signedUrl")
        return f"{self.url}/storage/v1{signed}"

    def upload_file(self, bucket: str, path: str, local_path: str, content_type: str) -> None:
        with open(local_path, "rb") as fh:
            r = self.s.post(
                f"{self.url}/storage/v1/object/{bucket}/{quote(path)}",
                data=fh,
                headers={"Content-Type": content_type, "x-upsert": "true", "cache-control": "3600"},
                timeout=3600,
            )
        r.raise_for_status()

    def remove(self, bucket: str, paths: list[str]) -> None:
        r = self.s.delete(f"{self.url}/storage/v1/object/{bucket}", json={"prefixes": paths}, timeout=60)
        r.raise_for_status()

    # ── Bulk helpers ──
    def select_many(self, table: str, params: dict, columns: str = "*", page: int = 1000) -> list[dict]:
        """All matching rows, paged (PostgREST caps responses at max-rows).
        Paging needs a stable order: the table's key, unless one is given."""
        rows: list[dict] = []
        offset = 0
        while True:
            q = dict(params)
            q.update({"select": columns, "limit": str(page), "offset": str(offset),
                      "order": q.get("order", ORDER_KEY.get(table, "id"))})
            r = self.s.get(f"{self.url}/rest/v1/{table}", params=q, timeout=60)
            r.raise_for_status()
            batch = r.json()
            rows.extend(batch)
            if len(batch) < page:
                return rows
            offset += page

    def insert(self, table: str, rows: list[dict], chunk: int = 500) -> None:
        for i in range(0, len(rows), chunk):
            r = self.s.post(
                f"{self.url}/rest/v1/{table}", json=rows[i:i + chunk],
                headers={"Prefer": "return=minimal"}, timeout=120,
            )
            r.raise_for_status()

    def delete(self, table: str, params: dict) -> None:
        r = self.s.delete(f"{self.url}/rest/v1/{table}", params=params,
                          headers={"Prefer": "return=minimal"}, timeout=120)
        r.raise_for_status()

    def upload_bytes(self, bucket: str, path: str, data: bytes, content_type: str) -> None:
        r = self.s.post(
            f"{self.url}/storage/v1/object/{bucket}/{quote(path)}", data=data,
            headers={"Content-Type": content_type, "x-upsert": "true", "cache-control": "3600"}, timeout=120,
        )
        r.raise_for_status()

    def download(self, bucket: str, path: str, local_path: str) -> None:
        url = self.signed_url(bucket, path, 3600)
        with self.s.get(url, stream=True, timeout=600) as r:
            r.raise_for_status()
            with open(local_path, "wb") as fh:
                fh.writelines(r.iter_content(chunk_size=4 * 1024 * 1024))
