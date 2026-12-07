"""Application settings loaded from the environment."""

import ipaddress
import os
from decimal import Decimal
from functools import lru_cache
from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url

from app.core.database_urls import async_postgres_url


def _is_loopback_host(raw_host: str) -> bool:
    """Canonicalize a URL host and answer whether it can only be this machine."""
    host = raw_host.rstrip(".").lower()
    if host == "localhost":
        return True
    if host in {"host.docker.internal", "postgres", "db"}:
        # Docker Compose / service-container aliases: always local-scoped,
        # so they can never anchor a production host definition.
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


def _neon_known_hosts(url: object) -> frozenset[str]:
    """Expand a Neon endpoint host to cover both direct and -pooler spellings."""
    host = (getattr(url, "host", "") or "").rstrip(".").lower()
    hosts = {host}
    if host.endswith(".neon.tech"):
        # Neon inserts "-pooler" right after the endpoint id, which sits
        # somewhere before the region labels, so normalize by removing the
        # first "-pooler." occurrence and admit both spellings.
        canonical = host.replace("-pooler.", ".", 1)
        hosts.add(canonical)
        parts = canonical.split(".")
        if len(parts) > 1 and not parts[0].endswith("-pooler"):
            hosts.add(f"{parts[0]}-pooler.{'.'.join(parts[1:])}")
    return frozenset(hosts)


class Settings(BaseSettings):
    """Runtime configuration for the application."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    # The single answer to "where am I running", so no guard ever has to infer it
    # from a neighbouring setting. Two properties are deliberate:
    #
    #   Default is "production" - the only value ever written down is the one that
    #   relaxes a safety rule, and it is written only on a laptop. Forgetting to set
    #   this can therefore never make production lenient.
    #
    #   Literal, not str - `APP_ENV=prod` is a typo that would silently read as "not
    #   production" and disable the guards it gates. Pydantic rejects it at startup
    #   instead, which is the whole point of having one explicit answer.
    app_env: Literal["production", "local"] = "production"

    app_name: str = "microSched"
    app_version: str = "0.1.0"
    git_sha: str = "unknown"
    database_url: str | None = None
    neon_develop_branch_key: str | None = None

    google_client_id: str | None = None
    google_client_secret: str | None = None
    allowed_emails: str = ""
    # Login identities are entrances to one Owner workspace. False is a
    # non-destructive compatibility rollback; it never changes stored rows.
    mimi_owner_workspace_enabled: bool = False
    oauth_state_secret: str | None = None
    private_pin_bootstrap: str | None = None
    # App-held AES-256 key for the encrypted columns; crypto.py validates and uses it.
    encryption_master_key: str | None = None

    # Dark until migration + commissioning. A device credential has its own scope.
    migarden_enabled: bool = False
    migarden_public_origin: str | None = None
    migarden_schedule_build_id: str | None = Field(
        default=None, pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$"
    )
    migarden_schedule_blocks_enabled: bool = False
    migarden_schedule_reservations_enabled: bool = False

    @field_validator("migarden_public_origin")
    @classmethod
    def validate_migarden_origin(cls, value: str | None) -> str | None:
        if not value:
            return None
        origin = urlsplit(value)
        if (
            origin.scheme not in {"http", "https"}
            or not origin.hostname
            or origin.username
            or origin.password
            or origin.path not in {"", "/"}
            or origin.query
            or origin.fragment
        ):
            raise ValueError("MIGARDEN_PUBLIC_ORIGIN must be an HTTP(S) origin")
        return value.rstrip("/")

    enable_inprocess_cron: bool = False
    # Activate additional Task outcomes after every serving instance understands them.
    task_outcomes_enabled: bool = False
    vapid_private_key: str | None = None
    vapid_public_key: str | None = None
    vapid_claims_sub: str | None = None

    # Mimi P1 ships dark in production. The deterministic route is available
    # only in APP_ENV=local; enabling real chat or live provider egress is a
    # separate, explicit configuration decision.
    mimi_real_chat_enabled: bool = False
    mimi_live_provider_enabled: bool = False
    mimi_context_v1_enabled: bool = False
    # Private deployment input only; never part of settings dumps or UI config.
    mimi_owner_memory_v1: SecretStr | None = Field(
        default=None, repr=False, exclude=True, frozen=True
    )
    # Code rollback ignores the versioned events; existing retention is unchanged.
    mimi_working_projection_enabled: bool = True
    # Alpha can explicitly select LangGraph; feature flags remain dark by default.
    mimi_runner: Literal["current", "langgraph"] = "current"
    mimi_workflow_pilot_enabled: bool = False
    mimi_public_origin: str | None = None
    mimi_preview_ttl_minutes: int = 180
    mimi_run_deadline_seconds: int = 1_800
    # Provisional emergency bounds, not a per-run dollar budget.
    # Issued leases freeze these values; changing config does not alter old runs.
    mimi_run_max_turns: int = 32
    mimi_run_max_tool_calls: int = 64
    mimi_standard_api_key: str | None = None
    # Explicit alpha transport selection; no automatic fallback on route failure.
    mimi_transport: Literal["httpx", "openai_sdk"] = "httpx"
    mimi_text_response_format: Literal["structured", "natural"] = "structured"
    mimi_route_min_uptime_percent: float = 95.0
    mimi_route_uptime_window: Literal["1d", "30m"] = "1d"
    mimi_route_catalog_checked_at: float | None = None
    mimi_route_catalog_sha256: str | None = None
    mimi_route_qualification_expires_at: float | None = None
    mimi_route_qualification_sha256: str | None = None
    mimi_route_qualified_provider_names: tuple[str, ...] = ()
    # Trusted deployment qualification receipts, never supplied by model/UI.
    # Empty means no adaptive endpoint is certified. No provider roster.
    mimi_route_qualifications_json: str = "[]"
    mimi_collection_enabled: bool = False
    mimi_calendar_read_enabled: bool = False
    mimi_voice_enabled: bool = False
    mimi_voice_v2_enabled: bool = False
    mimi_voice_v2_max_seconds: int = Field(default=5_400, ge=30, le=5_400)
    mimi_voice_v2_compression_enabled: bool = True
    mimi_gemini_api_key: SecretStr | None = Field(default=None, repr=False)
    # A finite session, never an automatic paid reconnect. QA can lower this.
    mimi_voice_max_seconds: int = Field(default=300, ge=30, le=600)
    mimi_revision_collection: bool = False
    mimi_notifications_enabled: bool = False
    # Legacy values remain readable for old receipts and explicit rollback tests.
    # New conversation runs always bind the native gateway policy.
    mimi_route_mode: Literal["native", "exact", "adaptive"] = "native"
    mimi_route_model: str | None = None
    mimi_route_provider: str | None = None
    mimi_route_quantization: str | None = None
    mimi_route_allowed_providers: str = ""
    mimi_route_allowed_quantizations: str = ""
    mimi_route_forced_tool_choice: Literal["none", "required", "function"] = "none"
    mimi_route_reasoning_effort: Literal[
        "default", "none", "minimal", "low", "medium", "high", "max"
    ] = "high"
    # Endpoint metadata, never the compaction trigger or a byte-as-token gate.
    mimi_route_context_tokens: int = 1_048_576
    # Financial upper bound from the admitted native capacity snapshot, not bytes.
    mimi_route_billing_prompt_ceiling: int | None = Field(default=None, ge=1, le=16_777_216)
    mimi_route_capacity_source: str | None = None
    mimi_compaction_trigger_tokens: Literal[100_000, 272_000] = 272_000
    mimi_max_payload_bytes: int = 2_097_152
    mimi_input_codepoints: int = Field(default=50_000, ge=1_000, le=100_000)
    mimi_operating_policy_revision: int = 0
    mimi_model_price_caps_json: str = "{}"
    mimi_route_identity_aliases_json: str = "{}"
    # At most four runs: guard + worker + observer <=12 of the existing15
    # ORM pool connections; auth returns its checkout before SSE. LangGraph adds
    # one direct checkpoint connection/run. Default two leaves ample Task room.
    mimi_max_active_runs: int = 2
    # Legacy wire cap; in native mode this is context planning reserve only.
    mimi_route_max_output_tokens: int = 4_096
    mimi_route_max_input_price: float | Decimal | None = None
    mimi_route_max_output_price: float | Decimal | None = None
    mimi_route_require_zdr: bool = True

    # auth-brief §2 allows 60-90 days; 90 chosen because the window is rolling, so it
    # only fires after 90 days of zero use. See the 007 PR for the full rationale.
    session_ttl_days: int = 90
    # Only ever false for local http development; production keeps cookies Secure.
    # Left as its own switch on purpose: it answers "how are cookies transported",
    # not "where am I running". Ask `is_production` for the latter.
    session_cookie_secure: bool = True
    # Deliberate escape hatch for the rare case of inspecting the real prod DB
    # from a laptop. Any other local-vs-production host collision refuses boot.
    allow_prod_db_in_local: bool = False
    # Production host references for the fail-closed local guard. The runtime
    # never connects through them; they only define which hosts are prod.
    neon_owner_url: str | None = None
    neon_migrator_url: str | None = None

    @field_validator("mimi_compaction_trigger_tokens", mode="before")
    @classmethod
    def parse_compaction_trigger_environment(cls, value: object) -> object:
        """Allow the approved integer preset through environment string input."""
        return int(value) if value in {"100000", "272000"} else value

    @model_validator(mode="after")
    def validate_cron_and_vapid_settings(self) -> "Settings":
        # Capture the DECLARED database URL (OS env or .env) before the develop
        # branch redirect below swaps in the runtime value. The local guard
        # judges the declared intent: a prod URL plus a valid develop key is
        # remedied by the redirect, while a prod URL without any key (or a key
        # pointing back at prod) must still fail closed.
        declared_database_url = self.database_url
        if not self.is_production and self.neon_develop_branch_key:
            self.database_url = async_postgres_url(self.neon_develop_branch_key)
        if self.is_production:
            # Production cookies are always Secure; no env override can weaken this.
            self.session_cookie_secure = True
        elif "session_cookie_secure" not in self.model_fields_set:
            # Unconfigured local runs over plain http, where a Secure cookie is
            # dropped by the browser. An explicit local value is still respected,
            # whether it came from the OS env or from backend/.env.
            self.session_cookie_secure = False
        if not self.is_production:
            # Fail-closed host check for every local boot. Production hosts
            # are known ONLY through the dedicated Neon references
            # (NEON_OWNER_URL, NEON_MIGRATOR_URL): a remote DATABASE_URL could
            # be staging just as well, so it must never define what "prod"
            # means. With a branch key present but zero prod references the guard
            # would be a silent no-op, so refuse to boot instead. The check judges
            # the EFFECTIVE runtime host (post-redirect), so a branch key pointed
            # back at prod - direct or pooler spelling - cannot sneak past.
            simple_local_hosts = {
                h.rstrip(".") for h in ("host.docker.internal.", "postgres.", "db.")
            }
            declared_host = ""
            if declared_database_url:
                declared_host = (make_url(declared_database_url).host or "").rstrip(".").lower()
            declared_is_local = (
                _is_loopback_host(declared_host) or declared_host in simple_local_hosts
            )
            if declared_database_url and not declared_is_local and not self.allow_prod_db_in_local:
                ref_hosts: set[str] = set()
                for ref in (self.neon_owner_url, self.neon_migrator_url):
                    if ref:
                        ref_hosts |= _neon_known_hosts(make_url(ref))
                if declared_host not in ref_hosts:
                    raise ValueError(
                        "APP_ENV=local only accepts a loopback DATABASE_URL; point "
                        "NEON_DEVELOP_BRANCH_KEY at the develop branch or set "
                        "ALLOW_PROD_DB_IN_LOCAL=true explicitly."
                    )
            prod_refs = [self.neon_owner_url, self.neon_migrator_url]
            # A loopback production reference is meaningless: production can
            # never live on the developer laptop or a CI service container.
            # Drop such refs (CI sets NEON_MIGRATOR_URL to localhost Postgres),
            # but keep the refusal below when no real anchor remains, so the
            # guard cannot be silently disabled by a bogus local ref.
            prod_refs = [
                ref
                for ref in prod_refs
                if ref and not _is_loopback_host((make_url(ref).host or "").rstrip(".").lower())
            ]
            if self.neon_develop_branch_key and not any(prod_refs):
                raise ValueError(
                    "NEON_DEVELOP_BRANCH_KEY requires at least one production "
                    "reference (NEON_OWNER_URL or NEON_MIGRATOR_URL) so the "
                    "fail-closed local guard can recognize a production host."
                )
            prod_hosts: set[str] = set()
            for ref in prod_refs:
                if ref:
                    prod_hosts |= _neon_known_hosts(make_url(ref))
        current_host = ""
        if self.database_url:
            current_host = (make_url(self.database_url).host or "").rstrip(".").lower()
        if not self.is_production and self.database_url:
            if current_host in prod_hosts and not self.allow_prod_db_in_local:
                raise ValueError(
                    "APP_ENV=local refuses to start with the production DATABASE_URL; "
                    "point NEON_DEVELOP_BRANCH_KEY at the develop branch or set "
                    "ALLOW_PROD_DB_IN_LOCAL=true explicitly."
                )
        if self.is_production and self.enable_inprocess_cron:
            if not self.database_url:
                raise ValueError(
                    "database_url is required when enable_inprocess_cron is True in production"
                )
            if not self.vapid_private_key or not self.vapid_public_key or not self.vapid_claims_sub:
                raise ValueError(
                    (
                        "VAPID keys and vapid_claims_sub are required "
                        "when enable_inprocess_cron is True in production"
                    )
                )
        if (
            self.is_production
            and self.migarden_enabled
            and not (
                self.migarden_public_origin and self.migarden_public_origin.startswith("https://")
            )
        ):
            raise ValueError("MIGARDEN_ENABLED in production requires an HTTPS origin")
        if self.is_production and self.mimi_real_chat_enabled and not self.mimi_public_origin:
            raise ValueError(
                "MIMI_PUBLIC_ORIGIN is required when Mimi real chat is enabled in production"
            )
        # Explicit alpha configuration supports the same transport/runner in
        # production. Egress, origin, route, privacy and confirmation guards stay.
        if not 65_536 <= self.mimi_max_payload_bytes <= 4_194_304:
            raise ValueError("MIMI_MAX_PAYLOAD_BYTES must be between 65536 and 4194304")
        if not 1 <= self.mimi_max_active_runs <= 4:
            raise ValueError("MIMI_MAX_ACTIVE_RUNS must be between 1 and 4")
        if self.mimi_runner == "langgraph" and not (
            self.mimi_context_v1_enabled and self.mimi_live_provider_enabled
        ):
            raise ValueError("MIMI_RUNNER=langgraph requires the P1C-A context runner path")
        if self.mimi_live_provider_enabled and not self.mimi_real_chat_enabled:
            raise ValueError("MIMI_LIVE_PROVIDER_ENABLED requires MIMI_REAL_CHAT_ENABLED")
        if self.mimi_live_provider_enabled:
            required_route = {
                "MIMI_STANDARD_API_KEY": self.mimi_standard_api_key,
                "MIMI_ROUTE_MODEL": self.mimi_route_model,
                "MIMI_ROUTE_MAX_INPUT_PRICE": self.mimi_route_max_input_price,
                "MIMI_ROUTE_MAX_OUTPUT_PRICE": self.mimi_route_max_output_price,
            }
            if self.mimi_route_mode == "exact":
                required_route.update(
                    {
                        "MIMI_ROUTE_PROVIDER": self.mimi_route_provider,
                        "MIMI_ROUTE_QUANTIZATION": self.mimi_route_quantization,
                    }
                )
            elif self.mimi_route_mode == "adaptive":
                required_route.update(
                    {
                        "MIMI_ROUTE_ALLOWED_QUANTIZATIONS": (
                            self.mimi_route_allowed_quantizations.strip()
                        ),
                    }
                )
            # Discovery replaces a static allowlist only in the admitted
            # collection/model seam; arbitrary adaptive routes remain bounded.
            if self.mimi_route_mode == "adaptive" and not (
                self.mimi_collection_enabled
                and self.mimi_route_model
                in {"deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash-1017"}
            ):
                required_route["MIMI_ROUTE_ALLOWED_PROVIDERS"] = (
                    self.mimi_route_allowed_providers.strip()
                )
            missing = [
                name
                for name, value in required_route.items()
                if value is None or (isinstance(value, str) and not value.strip())
            ]
            if missing:
                raise ValueError("live Mimi route requires exact config: " + ", ".join(missing))
        if self.mimi_route_context_tokens < 16_384:
            raise ValueError("MIMI_ROUTE_CONTEXT_TOKENS must be at least 16384")
        if not 256 <= self.mimi_route_max_output_tokens <= 32_768:
            raise ValueError("MIMI_ROUTE_MAX_OUTPUT_TOKENS must be between 256 and 32768")
        for field_name in ("mimi_route_max_input_price", "mimi_route_max_output_price"):
            price = getattr(self, field_name)
            if price is not None:
                from app.agent.config_policy import finite_price

                finite_price(price)
        if not 1 <= self.mimi_preview_ttl_minutes <= 180:
            raise ValueError("MIMI_PREVIEW_TTL_MINUTES must be between 1 and 180")
        if not 1 <= self.mimi_run_max_turns <= 128:
            raise ValueError("MIMI_RUN_MAX_TURNS must be between 1 and 128")
        if not 1 <= self.mimi_run_max_tool_calls <= 256:
            raise ValueError("MIMI_RUN_MAX_TOOL_CALLS must be between 1 and 256")
        if not 30 <= self.mimi_run_deadline_seconds <= 7_200:
            raise ValueError("MIMI_RUN_DEADLINE_SECONDS must be between 30 and 7200")
        return self

    @field_validator("mimi_route_min_uptime_percent")
    @classmethod
    def finite_uptime_threshold(cls, value):
        import math

        if not math.isfinite(value) or not 0 <= value < 100:
            raise ValueError("uptime threshold must be finite and0<=value<100")
        return value

    @property
    def mimi_allowed_provider_list(self) -> tuple[str, ...]:
        return tuple(
            item.strip() for item in self.mimi_route_allowed_providers.split(",") if item.strip()
        )

    @property
    def mimi_allowed_quantization_list(self) -> tuple[str, ...]:
        return tuple(
            item.strip()
            for item in self.mimi_route_allowed_quantizations.split(",")
            if item.strip()
        )

    @property
    def is_production(self) -> bool:
        """Answer the one question every environment-dependent guard should ask."""
        return self.app_env == "production"

    @property
    def allowed_email_set(self) -> frozenset[str]:
        """Return the login allowlist, normalized the same way as Google's claim."""
        return frozenset(
            entry.strip().lower() for entry in self.allowed_emails.split(",") if entry.strip()
        )

    @field_validator("database_url", mode="before")
    @classmethod
    def use_async_postgres_driver(cls, value: object) -> object:
        """Normalize provider-style Postgres URLs for SQLAlchemy async usage."""
        if not isinstance(value, str) or not value:
            return value

        if value.startswith(("postgres://", "postgresql://")):
            return async_postgres_url(value)
        return value

    @field_validator("mimi_owner_memory_v1")
    @classmethod
    def bounded_owner_memory(cls, value: SecretStr | None) -> SecretStr | None:
        from app.agent.owner_context import validate_owner_memory

        return validate_owner_memory(value)

    @model_validator(mode="wrap")
    @classmethod
    def protect_owner_memory_input(cls, value, handler):
        # Seal before any field/model validation. Otherwise an unrelated
        # configuration error can echo the original private input dictionary.
        if isinstance(value, dict) and isinstance(value.get("mimi_owner_memory_v1"), str):
            value = {**value, "mimi_owner_memory_v1": SecretStr(value["mimi_owner_memory_v1"])}
        return handler(value)


@lru_cache
def get_settings() -> Settings:
    """Return the process-wide settings instance."""
    if os.environ.get("MIMI_P0_DISABLE_DOTENV") == "1":
        return Settings(_env_file=None)
    return Settings()
