"""Minimal Supabase REST + Storage client (service role). Kept tiny on purpose."""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import quote

import requests


class Supa:
    def __init__(self, url: str | None = None, key: str | None = None):
        self.url = (url or os.environ["SUPABASE_URL"]).rstrip("/")
        self.key = key or os.environ["SUPABASE_SERVICE_ROLE_KEY"]
        self.s = requests.Session()
        self.s.headers.update({"apikey": self.key, "Authorization": f"Bearer {self.key}"})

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
