"""Unit and smoke tests for Tiered Secrets Vault and global redactor."""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from typing import Any

import keyring.backends.fail
import keyring.errors
import pytest
import structlog

from mcp_for_mcp.config import FILE_MODE, EnvConfig
from mcp_for_mcp.vault import (
    REDACTED,
    EncryptedFileVault,
    EnvLoader,
    InvalidSecretNameError,
    InvalidSecretRefError,
    KeychainVault,
    SecretNotFoundError,
    SecretRedactor,
    VaultBackend,
    VaultResolver,
    VaultTamperError,
    VaultUnavailableError,
    create_vault,
)


class _FakeKeyringBackend:
    priority = 5.0


class _FakeKeyringAPI:
    def __init__(self, *, fail_on_probe: bool = False, backend: Any = None) -> None:
        self._fail_on_probe = fail_on_probe
        self._backend = _FakeKeyringBackend() if backend is None else backend
        self._data: dict[tuple[str, str], str] = {}

    def get_keyring(self) -> Any:
        return self._backend

    def get_password(self, service_name: str, username: str) -> str | None:
        if self._fail_on_probe:
            raise keyring.errors.InitError("Headless D-Bus unavailable")
        return self._data.get((service_name, username))

    def set_password(self, service_name: str, username: str, password: str) -> None:
        self._data[(service_name, username)] = password

    def delete_password(self, service_name: str, username: str) -> None:
        key = (service_name, username)
        if key not in self._data:
            raise keyring.errors.PasswordDeleteError("missing")
        del self._data[key]


def test_encrypted_file_round_trip_and_posix_0600(tmp_path: Path) -> None:
    secrets_path = tmp_path / "secrets.enc"
    master_key = tmp_path / "master.key"
    vault = EncryptedFileVault(secrets_path, master_key)

    assert vault.list_names() == []
    assert vault.get("github_pat") is None

    vault.set("github_pat", "ghp_super_secret_token_1234")
    vault.set("linear_key", "lin_api_987654321")

    assert vault.get("github_pat") == "ghp_super_secret_token_1234"
    assert vault.list_names() == ["github_pat", "linear_key"]

    # Verify ciphertext on disk never contains plaintext secret values.
    raw_disk = secrets_path.read_text(encoding="utf-8")
    assert "ghp_super_secret_token_1234" not in raw_disk
    envelope = json.loads(raw_disk)
    assert envelope["v"] == 1
    assert envelope["alg"] == "AES-256-GCM"

    if os.name == "posix":
        assert stat.S_IMODE(master_key.stat().st_mode) == FILE_MODE
        assert stat.S_IMODE(secrets_path.stat().st_mode) == FILE_MODE

    assert vault.delete("linear_key") is True
    assert vault.delete("linear_key") is False
    assert vault.list_names() == ["github_pat"]


def test_encrypted_file_hex_master_key(tmp_path: Path) -> None:
    secrets_path = tmp_path / "secrets.enc"
    master_key = tmp_path / "external.key"
    master_key.write_text("ab" * 32 + "\n", encoding="utf-8")

    vault = EncryptedFileVault(secrets_path, master_key)
    vault.set("api_key", "sk-test-value-9999")
    assert vault.get("api_key") == "sk-test-value-9999"


def test_encrypted_file_tamper_and_missing_key_fail_closed(tmp_path: Path) -> None:
    secrets_path = tmp_path / "secrets.enc"
    master_key = tmp_path / "master.key"
    vault = EncryptedFileVault(secrets_path, master_key)
    vault.set("db_pass", "correct_horse_battery_staple")

    # Tamper with ciphertext bytes.
    envelope = json.loads(secrets_path.read_text(encoding="utf-8"))
    ct_chars = list(envelope["ct_b64"])
    ct_chars[0] = "A" if ct_chars[0] != "A" else "B"
    envelope["ct_b64"] = "".join(ct_chars)
    secrets_path.write_text(json.dumps(envelope), encoding="utf-8")

    with pytest.raises(VaultTamperError):
        vault.get("db_pass")

    # Corrupt JSON envelope.
    secrets_path.write_text("{not-valid-json", encoding="utf-8")
    with pytest.raises(VaultTamperError):
        vault.list_names()

    # Missing master key when secrets.enc exists must fail closed (never overwrite).
    secrets_path.write_text(json.dumps(envelope), encoding="utf-8")
    master_key.unlink()
    with pytest.raises(VaultTamperError):
        vault.set("another", "val12345")


def test_keychain_round_trip_and_headless_fail_soft(tmp_path: Path) -> None:
    # Usable keychain mock.
    kr_ok = _FakeKeyringAPI()
    kc_ok = KeychainVault(keyring_api=kr_ok)
    assert kc_ok.is_available() is True
    kc_ok.set("slack_token", "xoxb-secret-1234")
    assert kc_ok.get("slack_token") == "xoxb-secret-1234"
    assert kc_ok.list_names() == ["slack_token"]
    assert kc_ok.delete("slack_token") is True
    assert kc_ok.list_names() == []

    # Headless / fail keyring must fail soft to Tier 2 in auto mode, never crash.
    cfg = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path), "MFM_VAULT_BACKEND": "auto"})
    kc_headless = KeychainVault(keyring_api=_FakeKeyringAPI(fail_on_probe=True))
    assert kc_headless.is_available() is False
    resolver = create_vault(cfg, keychain=kc_headless)
    assert resolver.active_backend == VaultBackend.ENCRYPTED_FILE

    # Fail keyring backend class also rejected.
    kc_fail_cls = KeychainVault(
        keyring_api=_FakeKeyringAPI(backend=keyring.backends.fail.Keyring())
    )
    assert kc_fail_cls.is_available() is False

    # Explicit keychain mode raises VaultUnavailableError if unavailable.
    cfg_kc = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path), "MFM_VAULT_BACKEND": "keychain"})
    with pytest.raises(VaultUnavailableError):
        create_vault(cfg_kc, keychain=kc_headless)


def test_env_tier_cannot_resolve_secret_refs(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        "# comment\nexport API_HOST=api.example.com\nMY_SECRET=should_not_resolve_as_secret\n",
        encoding="utf-8",
    )

    store = EncryptedFileVault(tmp_path / "secrets.enc", tmp_path / "master.key")
    store.set("REAL_SECRET", "top_secret_val_42")
    env_loader = EnvLoader(env_file, environ={})
    redactor = SecretRedactor()
    resolver = VaultResolver(store, env_loader, redactor=redactor)

    # env:VAR resolves from .env
    assert resolver.resolve_ref("env:API_HOST") == "api.example.com"
    assert resolver.resolve_string("https://${env:API_HOST}/v1") == "https://api.example.com/v1"

    # secret:NAME NEVER falls back to .env even when MY_SECRET exists in .env!
    with pytest.raises(SecretNotFoundError, match="MY_SECRET"):
        resolver.resolve_ref("secret:MY_SECRET")
    with pytest.raises(SecretNotFoundError, match="MY_SECRET"):
        resolver.resolve_string("${secret:MY_SECRET}")

    # secret:NAME resolves from encrypted store and registers with redactor.
    resolved = resolver.resolve_mapping(
        {
            "AUTH": "Bearer ${secret:REAL_SECRET}",
            "HOST": "${env:API_HOST}",
        }
    )
    assert resolved == {
        "AUTH": "Bearer top_secret_val_42",
        "HOST": "api.example.com",
    }
    assert redactor.scrub_str("leaked top_secret_val_42 here") == f"leaked {REDACTED} here"

    # Validation errors.
    with pytest.raises(InvalidSecretNameError):
        resolver.resolve_secret("bad-name!")
    with pytest.raises(InvalidSecretRefError):
        resolver.resolve_ref("unknown:FOO")
    with pytest.raises(SecretNotFoundError):
        resolver.resolve_env("MISSING_ENV_VAR")


def test_redactor_nested_exception_and_structlog() -> None:
    redactor = SecretRedactor()
    secret = "sk-live-9876543210"
    redactor.register(secret)
    redactor.register("abc")  # length < 4 must be ignored

    nested = {
        "headers": {"Authorization": f"Bearer {secret}"},
        "items": [f"token={secret}", ("tuple", secret), 42, "abc"],
        "raw": f"bytes-{secret}".encode(),
    }
    scrubbed = redactor.scrub_value(nested)
    assert scrubbed["headers"]["Authorization"] == f"Bearer {REDACTED}"
    assert scrubbed["items"][0] == f"token={REDACTED}"
    assert scrubbed["items"][1] == ("tuple", REDACTED)
    assert scrubbed["items"][2] == 42
    assert scrubbed["items"][3] == "abc"
    assert scrubbed["raw"] == f"bytes-{REDACTED}".encode()

    # Exception scrubbing.
    try:
        raise RuntimeError(f"upstream failed with key {secret}")
    except RuntimeError as exc:
        scrubbed_exc = redactor.scrub_exception(exc)
        assert secret not in scrubbed_exc
        assert REDACTED in scrubbed_exc

    # structlog integration.
    captured: list[str] = []
    logger = structlog.wrap_logger(
        structlog.PrintLogger(),
        processors=[
            redactor.make_structlog_processor(),
            structlog.processors.JSONRenderer(),
        ],
    )
    # Use processor directly to assert deterministic dict output.
    proc = redactor.make_structlog_processor()
    event = proc(
        logger,
        "error",
        {
            "event": f"auth failed for {secret}",
            "nested": {"secret": secret},
            "exc_info": RuntimeError(f"boom {secret}"),
        },
    )
    assert secret not in json.dumps(event)
    assert REDACTED in event["event"]
    assert event["nested"]["secret"] == REDACTED
    assert REDACTED in event["exception"]
    assert captured == []


def test_encrypted_file_corrupt_keys_and_envelopes_fail_closed(tmp_path: Path) -> None:
    secrets_path = tmp_path / "vault" / "secrets.enc"
    master_key = tmp_path / "vault" / "master.key"
    vault = EncryptedFileVault(secrets_path, master_key)
    assert vault.secrets_path == secrets_path
    assert vault.master_key_file == master_key
    assert vault.is_available() is True
    assert vault.health().available is True

    vault.set("k1", "secret_val_1234")
    if os.name == "posix":
        assert stat.S_IMODE(tmp_path.joinpath("vault").stat().st_mode) == 0o700
        assert stat.S_IMODE(secrets_path.stat().st_mode) == 0o600
        assert stat.S_IMODE(master_key.stat().st_mode) == 0o600

    with pytest.raises(TypeError):
        vault.set("k2", 12345)  # type: ignore[arg-type]

    # Non-dict envelope
    saved_env = secrets_path.read_text(encoding="utf-8")
    secrets_path.write_text("[]", encoding="utf-8")
    with pytest.raises(VaultTamperError, match="JSON object"):
        vault.get("k1")

    # Wrong version / alg
    secrets_path.write_text(json.dumps({"v": 99, "alg": "AES-256-GCM"}), encoding="utf-8")
    with pytest.raises(VaultTamperError, match="envelope header"):
        vault.get("k1")

    # Missing nonce_b64 / ct_b64
    secrets_path.write_text(json.dumps({"v": 1, "alg": "AES-256-GCM"}), encoding="utf-8")
    with pytest.raises(VaultTamperError, match="missing nonce_b64"):
        vault.get("k1")

    # Invalid base64
    secrets_path.write_text(
        json.dumps({"v": 1, "alg": "AES-256-GCM", "nonce_b64": "!!!", "ct_b64": "!!!"}),
        encoding="utf-8",
    )
    with pytest.raises(VaultTamperError, match="invalid base64"):
        vault.get("k1")

    # Invalid nonce/ct length
    secrets_path.write_text(
        json.dumps({"v": 1, "alg": "AES-256-GCM", "nonce_b64": "AAAA", "ct_b64": "AAAA"}),
        encoding="utf-8",
    )
    with pytest.raises(VaultTamperError, match="invalid nonce"):
        vault.get("k1")

    # Restore valid secrets.enc and corrupt master key in multiple ways
    secrets_path.write_text(saved_env, encoding="utf-8")
    master_key.write_bytes(b"\xff\xfe\xfd")  # non-utf8, wrong length
    with pytest.raises(VaultTamperError, match="invalid length"):
        vault.get("k1")

    master_key.write_text("zz" * 32, encoding="utf-8")  # 64 chars, invalid hex
    with pytest.raises(VaultTamperError, match="not valid hex"):
        vault.get("k1")

    master_key.write_text("short", encoding="utf-8")
    with pytest.raises(VaultTamperError, match="32 raw bytes or 64 hex"):
        vault.get("k1")


def test_keychain_edge_cases_and_health(tmp_path: Path) -> None:
    class _ErrorKeyring(_FakeKeyringAPI):
        def __init__(self, *, fail_get_keyring: bool = False, fail_ops: bool = False) -> None:
            super().__init__()
            self._fail_get_keyring = fail_get_keyring
            self._fail_ops = fail_ops

        def get_keyring(self) -> Any:
            if self._fail_get_keyring:
                raise RuntimeError("no keyring")
            return super().get_keyring()

        def get_password(self, service_name: str, username: str) -> str | None:
            if self._fail_ops and username != "__mfm_probe__":
                raise keyring.errors.KeyringError("read error")
            return super().get_password(service_name, username)

        def set_password(self, service_name: str, username: str, password: str) -> None:
            if self._fail_ops:
                raise keyring.errors.KeyringError("write error")
            super().set_password(service_name, username, password)

        def delete_password(self, service_name: str, username: str) -> None:
            if self._fail_ops:
                raise keyring.errors.KeyringError("delete error")
            super().delete_password(service_name, username)

    kc_bad_probe = KeychainVault(keyring_api=_ErrorKeyring(fail_get_keyring=True))
    assert kc_bad_probe.backend == VaultBackend.KEYCHAIN
    assert kc_bad_probe.service_name == "mcp-for-mcp"
    assert kc_bad_probe.health().available is False
    with pytest.raises(VaultUnavailableError):
        kc_bad_probe.get("api_key")

    kc_unavail = KeychainVault(keyring_api=_FakeKeyringAPI(backend=keyring.backends.fail.Keyring()))
    assert kc_unavail.health().available is False

    kc_ops = KeychainVault(keyring_api=_ErrorKeyring(fail_ops=True))
    assert kc_ops.health().available is True
    with pytest.raises(VaultUnavailableError):
        kc_ops.get("api_key")
    with pytest.raises(VaultUnavailableError):
        kc_ops.set("api_key", "val")
    with pytest.raises(VaultUnavailableError):
        kc_ops.delete("api_key")

    kc_ok = KeychainVault(keyring_api=_FakeKeyringAPI())
    with pytest.raises(InvalidSecretNameError):
        kc_ok.get("__mfm_secret_index__")
    with pytest.raises(TypeError):
        kc_ok.set("api_key", 123)  # type: ignore[arg-type]
    assert kc_ok.delete("never_existed") is False

    # Corrupt index JSON handled gracefully
    kc_ok._kr.set_password("mcp-for-mcp", "__mfm_secret_index__", "{bad-json")
    assert kc_ok.list_names() == []
    kc_ok._kr.set_password("mcp-for-mcp", "__mfm_secret_index__", '{"not": "a list"}')
    assert kc_ok.list_names() == []

    # create_vault explicit keychain and encrypted_file modes
    cfg_kc = EnvConfig.from_env({"MFM_DATA_DIR": str(tmp_path), "MFM_VAULT_BACKEND": "keychain"})
    r_kc = create_vault(cfg_kc, keychain=kc_ok)
    assert r_kc.active_backend == VaultBackend.KEYCHAIN

    cfg_enc = EnvConfig.from_env(
        {"MFM_DATA_DIR": str(tmp_path), "MFM_VAULT_BACKEND": "encrypted_file"}
    )
    r_enc = create_vault(cfg_enc, keychain=kc_ok)
    assert r_enc.active_backend == VaultBackend.ENCRYPTED_FILE


def test_env_loader_parsing_and_resolver_properties(tmp_path: Path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text(
        "EMPTY=\n"
        'DOUBLE_Q="line1\\n\\"quoted\\"\\\\end"\n'
        "SINGLE_Q='literal # not comment'\n"
        "UNQUOTED=value_here # trailing comment\n"
        "MALFORMED_LINE_NO_EQUALS\n"
        "=missing_key\n"
        "OVERRIDE_ME=from_file\n",
        encoding="utf-8",
    )
    loader = EnvLoader(env_file, environ={"OVERRIDE_ME": "from_host"})
    assert loader.backend == VaultBackend.ENV
    assert loader.env_file == env_file
    assert loader.health().available is True
    assert ".env" in loader.health().detail

    assert loader.get("EMPTY") == ""
    assert loader.get("DOUBLE_Q") == 'line1\n"quoted"\\end'
    assert loader.get("SINGLE_Q") == "literal # not comment"
    assert loader.get("UNQUOTED") == "value_here"
    assert loader.get("OVERRIDE_ME") == "from_host"

    absent_loader = EnvLoader(tmp_path / "missing.env", environ={})
    assert "absent" in absent_loader.health().detail
    assert absent_loader.load_dotenv() == {}

    store = EncryptedFileVault(tmp_path / "secrets.enc", tmp_path / "master.key")
    redactor = SecretRedactor()
    resolver = VaultResolver(store, loader, redactor=redactor)
    assert resolver.store is store
    assert resolver.env_loader is loader
    assert resolver.redactor is redactor
    assert set(resolver.health().keys()) == {"secret_store", "env_loader"}
    assert resolver.resolve_string("plain string without refs") == "plain string without refs"
    with pytest.raises(InvalidSecretRefError):
        resolver.resolve_ref("")
    with pytest.raises(InvalidSecretRefError):
        resolver.resolve_string("${bad:REF}")


def test_redactor_extended_types_cycles_and_global_processor() -> None:
    from mcp_for_mcp.vault.redactor import get_global_redactor, structlog_redactor_processor

    r = SecretRedactor()
    assert r.scrub_str("") == ""
    assert r.scrub_str("no secrets") == "no secrets"
    assert r.scrub_bytes(b"") == b""
    assert r.scrub_bytes(b"no secrets") == b"no secrets"

    s1 = "secret_alpha_1111"
    s2 = "secret_beta_2222"
    r.register_many([s1, s2, "ab"])
    assert r.scrub_value(bytearray(f"ba-{s1}".encode())) == bytearray(f"ba-{REDACTED}".encode())
    assert REDACTED in r.scrub_value(ValueError(f"bad {s2}"))
    assert r.scrub_value({s1, "ok"}) == {REDACTED, "ok"}
    assert r.scrub_value(frozenset({s2, "ok"})) == frozenset({REDACTED, "ok"})

    # Cyclic container must not infinite-recurse
    cyclic: dict[str, Any] = {"msg": f"val={s1}"}
    cyclic["self"] = cyclic
    scrubbed_cyclic = r.scrub_value(cyclic)
    assert scrubbed_cyclic["msg"] == f"val={REDACTED}"

    # Unregister & clear
    r.unregister(s1)
    assert s1 in r.scrub_str(s1)
    assert REDACTED in r.scrub_str(s2)
    r.clear()
    assert s2 in r.scrub_str(s2)

    # Structlog exc_info=True and 3-tuple exc_info
    r.register(s1)
    proc = r.make_structlog_processor()
    try:
        raise RuntimeError(f"boom {s1}")
    except RuntimeError:
        import sys

        ev1 = proc(None, "error", {"event": "fail", "exc_info": True})
        assert s1 not in ev1["exception"]
        assert REDACTED in ev1["exception"]

        ev2 = proc(None, "error", {"event": "fail", "exc_info": sys.exc_info()})
        assert s1 not in ev2["exception"]
        assert REDACTED in ev2["exception"]

    ev3 = proc(None, "info", {"event": "other", "exc_info": f"plain {s1}"})
    assert ev3["exc_info"] == f"plain {REDACTED}"

    # Global redactor singleton
    gr = get_global_redactor()
    gr.register("global_secret_9999")
    try:
        ev_g = structlog_redactor_processor(None, "info", {"msg": "global_secret_9999"})
        assert ev_g["msg"] == REDACTED
    finally:
        gr.unregister("global_secret_9999")
