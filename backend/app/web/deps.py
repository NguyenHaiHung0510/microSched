"""Request-scoped guards and transaction dependencies for protected routes."""

import asyncio
import hashlib
import hmac
from collections.abc import AsyncIterator
from contextvars import ContextVar
from typing import TYPE_CHECKING

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import get_sessionmaker
from app.core.sessions import SESSION_COOKIE_NAME
from app.core.settings import get_settings
from app.domain.auth import PostgresSessionStore, SessionStore
from app.domain.models import AuthSession

if TYPE_CHECKING:
    from app.core.cron_timer import ReloadSink

CRON_TIMER_RELOAD_INFO_KEY = "cron_timer_reload_reason"
cron_reload_sink: ContextVar["ReloadSink | None"] | None = None


def get_cron_reload_sink() -> ContextVar["ReloadSink | None"]:
    """Create the timer ContextVar only for an enabled in-process timer."""
    global cron_reload_sink
    if cron_reload_sink is None:
        cron_reload_sink = ContextVar("microsched_cron_reload_sink", default=None)
    return cron_reload_sink


def _unauthenticated() -> HTTPException:
    """Build the single 401 used for every failed authentication path.

    Every failure returns the same body on purpose: telling a caller whether a
    session was missing, unknown, or expired only helps someone probing tokens.
    """
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Not authenticated",
    )


def get_session_store() -> SessionStore | None:
    """Return the session store, or None when the database is not configured.

    Constructing the store opens no connection, so this stays cheap enough to
    resolve before the guard has decided whether a request is worth a lookup.
    Tests override this with an in-memory double.
    """
    factory = get_sessionmaker()
    if factory is None:
        return None

    return PostgresSessionStore(factory, get_settings().session_ttl_days)


async def get_session(request: Request = None) -> AsyncIterator[AsyncSession]:
    """Yield one transaction-scoped database session for the whole HTTP request."""
    factory = get_sessionmaker()
    if factory is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Database is not configured",
        )

    async with factory() as db:
        try:
            yield db
            # Source triggers update one-shot rows in this same transaction.
            # A response middleware can run before this commit: reload only
            # through the established post-commit sink to avoid stale snapshots.
            if (
                request is not None
                and request.method in {"POST", "PATCH", "PUT", "DELETE"}
                and request.url.path.startswith(("/api/tasks", "/api/calendar", "/api/tracker"))
            ):
                db.info.setdefault(CRON_TIMER_RELOAD_INFO_KEY, "one_shot_source_write")
            await db.commit()
        except asyncio.CancelledError:
            await db.rollback()
            db.info.pop(CRON_TIMER_RELOAD_INFO_KEY, None)
            raise
        except Exception:
            await db.rollback()
            db.info.pop(CRON_TIMER_RELOAD_INFO_KEY, None)
            raise
        else:
            reason = db.info.pop(CRON_TIMER_RELOAD_INFO_KEY, None)
            # The disabled path does not create or read a ContextVar. Markers
            # remain transaction-local metadata and are simply discarded.
            if reason is not None and get_settings().enable_inprocess_cron:
                sink_context = cron_reload_sink
                if sink_context is not None:
                    sink = sink_context.get()
                    if sink is not None:
                        sink.request_reload(reason)


async def require_session(
    request: Request,
    store: SessionStore | None = Depends(get_session_store),
) -> AuthSession:
    """Reject any request that does not carry a live session cookie."""
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if not token:
        raise _unauthenticated()

    if store is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Database is not configured",
        )

    session = await store.load_valid(token)
    if session is None:
        raise _unauthenticated()

    return session


async def require_outbox_session(
    request: Request, session: AuthSession = Depends(require_session)
) -> AuthSession:
    """Fence typed outbox transport; authentication still comes only from the cookie."""
    principal = request.headers.get("X-MicroSched-Outbox-Principal")
    protocol = request.headers.get("X-MicroSched-Outbox-Protocol")
    if principal is None and protocol is None:
        return session  # Existing online clients retain the exact auth contract.
    expected = hashlib.sha256(session.user_email.strip().lower().encode("utf-8")).hexdigest()
    if principal is None or not hmac.compare_digest(principal, expected):
        raise HTTPException(
            status_code=401,
            detail="Outbox principal mismatch",
            headers={"X-MicroSched-Error-Code": "OUTBOX_PRINCIPAL_MISMATCH"},
        )
    task_route = request.url.path == "/api/tasks" or request.url.path.startswith("/api/tasks/")
    if protocol != "1" and not (protocol == "2" and task_route):
        raise HTTPException(
            status_code=409,
            detail="Outbox protocol unsupported",
            headers={"X-MicroSched-Error-Code": "OUTBOX_PROTOCOL_UNSUPPORTED"},
        )
    return session
