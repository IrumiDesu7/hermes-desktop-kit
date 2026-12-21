"""Usage limits backend, mounted at /api/plugins/desktop-kit/.

GET  /limits   cached snapshot (refetched when older than CACHE_TTL_S)
POST /refresh  force a refetch

Claude/Codex/OpenRouter come from Hermes's own ``agent.account_usage`` fetchers.
OpenCode Go has no Hermes fetcher, so it uses the endpoint T3 Code uses:
GET https://opencode.ai/zen/go/v1/usage with the Go API key as bearer token.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import socket
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import httpx
from fastapi import APIRouter

logger = logging.getLogger(__name__)
router = APIRouter()

CACHE_TTL_S = 300  # Anthropic's usage endpoint returns 429 when polled more often
PLAN_TTL_S = 3600
DEFAULT_RETRY_AFTER_S = 300
_lock = threading.Lock()
_last_good: dict[str, dict[str, Any]] = {}  # last successful snapshot per provider, shown while rate-limited
_blocked_until: dict[str, float] = {}  # monotonic deadline from a 429 Retry-After, per provider
_plan_cache: dict[str, tuple[float, Optional[str]]] = {}
_host_name: Optional[str] = None
_cache: Optional[dict[str, Any]] = None
_cache_at = 0.0

# Providers with a built-in Hermes fetcher. A provider with no credential returns None and is skipped.
HERMES_PROVIDERS = (("anthropic", "Claude"), ("openai-codex", "Codex"), ("openrouter", "OpenRouter"))

LABELS = {"Current session": "Session", "Current week": "Weekly", "Opus week": "Opus · Weekly",
          "Sonnet week": "Sonnet · Weekly"}


def _iso(dt: Optional[datetime]) -> Optional[str]:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def _window_mins(label: str) -> Optional[int]:
    low = label.lower()
    if "session" in low or "5h" in low or "5-hour" in low or "hour" in low:
        return 300
    if "week" in low:
        return 10080
    return None


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _host() -> str:
    """The Mac's ComputerName (what T3 shows as "Signed in"), else the hostname."""
    global _host_name
    if _host_name is None:
        try:
            _host_name = subprocess.run(["scutil", "--get", "ComputerName"], capture_output=True, text=True,
                                        timeout=3).stdout.strip()
        except (OSError, subprocess.SubprocessError):
            _host_name = ""
        _host_name = _host_name or socket.gethostname()
    return _host_name


def _claude_plan() -> Optional[str]:
    """Plan name from Anthropic's OAuth profile endpoint (the one Claude Code reads). Cached for an hour."""
    hit = _plan_cache.get("anthropic")
    if hit and time.monotonic() - hit[0] < PLAN_TTL_S:
        return hit[1]
    plan = None
    try:
        from agent.anthropic_credentials import resolve_anthropic_token
        token = (resolve_anthropic_token() or "").strip()
        if token:
            resp = httpx.get("https://api.anthropic.com/api/oauth/profile", timeout=8.0, headers={
                "Authorization": f"Bearer {token}", "Accept": "application/json",
                "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code/2.1.0"})
            if resp.status_code == 200:
                account = resp.json().get("account") or {}
                if account.get("has_claude_max"):
                    plan = "Claude Max Subscription"
                elif account.get("has_claude_pro"):
                    plan = "Claude Pro Subscription"
    except Exception:
        logger.debug("desktop-kit: Claude plan lookup failed", exc_info=True)
    _plan_cache["anthropic"] = (time.monotonic(), plan)
    return plan


def _rate_limited(slug: str, label: str, wait_s: float) -> dict[str, Any]:
    mins = max(1, round(wait_s / 60))
    return {"id": slug, "label": label, "available": False, "windows": [], "details": [],
            "reason": f"Rate limited by the provider. Retrying in about {mins} min.", "checked_at": _now_iso()}


def _hermes_provider(slug: str, label: str) -> Optional[dict[str, Any]]:
    from agent.account_usage import describe_fetch_error, fetch_account_usage

    if time.monotonic() < _blocked_until.get(slug, 0.0):
        return _rate_limited(slug, label, _blocked_until[slug] - time.monotonic())
    errors: list[BaseException] = []
    snap = fetch_account_usage(slug, on_error=errors.append)
    if snap is None:
        if errors:
            exc = errors[0]
            if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 429:
                try:
                    wait = float(exc.response.headers.get("retry-after", ""))
                except ValueError:
                    wait = DEFAULT_RETRY_AFTER_S
                _blocked_until[slug] = time.monotonic() + wait
                return _rate_limited(slug, label, wait)
            return {"id": slug, "label": label, "available": False,
                    "reason": describe_fetch_error(exc), "windows": [], "details": [], "checked_at": _now_iso()}
        return None  # no credential for this provider
    windows = []
    for w in snap.windows:
        name = LABELS.get(w.label, w.label)
        windows.append({
            "id": f"{slug}:{w.label}",
            "label": name,
            "used_percent": w.used_percent,
            "resets_at": _iso(w.reset_at),
            "window_mins": _window_mins(w.label),
            "detail": w.detail,
        })
    plan = snap.plan or (_claude_plan() if slug == "anthropic" else None)
    return {
        "id": slug, "label": label, "plan": plan, "host": _host(),
        "available": snap.available, "reason": snap.unavailable_reason,
        "windows": windows, "details": list(snap.details), "checked_at": _iso(snap.fetched_at),
    }


def _opencode_go_key() -> Optional[str]:
    key = (os.environ.get("OPENCODE_GO_API_KEY") or "").strip()
    if not key:
        try:
            from hermes_cli.config import get_env_value
            key = (get_env_value("OPENCODE_GO_API_KEY") or "").strip()
        except Exception:
            key = ""
    if not key:
        # OpenCode's own login, the same file T3 Code reads.
        data_home = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
        try:
            auth = json.loads((Path(data_home) / "opencode" / "auth.json").read_text())
            entry = auth.get("opencode-go") or {}
            if entry.get("type") == "api":
                key = str(entry.get("key") or "").strip()
        except (OSError, ValueError, AttributeError):
            pass
    return key or None


def _opencode_go() -> Optional[dict[str, Any]]:
    key = _opencode_go_key()
    if not key:
        return None
    base = {"id": "opencode-go", "label": "OpenCode Go", "plan": "OpenCode Go Subscription", "host": _host(),
            "details": [], "checked_at": _now_iso()}
    try:
        resp = httpx.get("https://opencode.ai/zen/go/v1/usage",
                         headers={"Authorization": f"Bearer {key}", "Accept": "application/json"}, timeout=8.0)
    except httpx.HTTPError as exc:
        return {**base, "available": False, "reason": type(exc).__name__, "windows": []}
    if resp.status_code == 403:
        return {**base, "available": False, "reason": "This key has no OpenCode Go subscription.", "windows": []}
    if resp.status_code != 200:
        return {**base, "available": False, "reason": f"HTTP {resp.status_code}", "windows": []}
    try:
        usage = resp.json()["usage"]
    except (ValueError, KeyError, TypeError):
        return {**base, "available": False, "reason": "Unexpected response from OpenCode.", "windows": []}
    windows = []
    for key_name, label, mins in (("rolling", "Session", 300), ("weekly", "Weekly", 10080), ("monthly", "Monthly", None)):
        w = usage.get(key_name)
        if not isinstance(w, dict):
            continue
        pct = w.get("percent")
        if w.get("status") == "limited":
            pct = 100
        windows.append({"id": f"opencode-go:{key_name}", "label": f"Go · {label}",
                        "used_percent": float(pct) if isinstance(pct, (int, float)) else None,
                        "resets_at": w.get("resetsAt"), "window_mins": mins, "detail": None})
    return {**base, "available": bool(windows), "reason": None, "windows": windows}


def _collect() -> dict[str, Any]:
    providers: list[dict[str, Any]] = []
    for slug, label in HERMES_PROVIDERS:
        try:
            item = _hermes_provider(slug, label)
        except Exception as exc:  # fail open per provider
            logger.debug("desktop-kit: %s failed", slug, exc_info=True)
            item = {"id": slug, "label": label, "available": False, "reason": type(exc).__name__,
                    "windows": [], "details": [], "checked_at": _now_iso()}
        if item and item.get("available"):
            _last_good[slug] = item
        elif item and slug in _last_good:
            item = {**_last_good[slug], "stale": True}  # keep the last known numbers instead of an error card
        if item:
            providers.append(item)
    try:
        go = _opencode_go()
    except Exception as exc:
        go = {"id": "opencode-go", "label": "OpenCode Go", "available": False, "reason": type(exc).__name__,
              "windows": [], "details": [], "checked_at": _now_iso()}
    if go:
        providers.append(go)
    return {"providers": providers, "fetched_at": _now_iso()}


def _snapshot(force: bool) -> dict[str, Any]:
    global _cache, _cache_at
    with _lock:
        if not force and _cache is not None and time.monotonic() - _cache_at < CACHE_TTL_S:
            return _cache
        _cache = _collect()
        _cache_at = time.monotonic()
        return _cache


@router.get("/limits")
async def limits():
    return await asyncio.to_thread(_snapshot, False)


@router.post("/refresh")
async def refresh():
    return await asyncio.to_thread(_snapshot, True)
