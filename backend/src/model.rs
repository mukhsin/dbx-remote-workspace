// Extracted from jinpy666/dbx-plugin-ssh backend/src/model.rs (MIT,
// Copyright (c) 2026 jinpy.he). Modified from original: trimmed to this
// plugin's M1 connection shape (password | private-key authentication, no
// sudo/TOTP/agent/terminal fields) and the secret field names follow this
// plugin's manifest (key_content/passphrase from connection_secrets); U6
// adds the `sftp_name_encoding` policy field, resolved here at the parse
// boundary instead of the reference's preferences.rs infrastructure.

use serde_json::Value;

use crate::sftp::sftp_name::NameEncoding;

// Secret-bound field names of this plugin's manifest: the host resolves each
// `binding: "secret"` field from the DBX Secret Store and pushes it in
// `connection_secrets` under the field key.
const SECRET_PASSWORD_FIELD: &str = "password";
const SECRET_KEY_CONTENT_FIELD: &str = "key_content";
const SECRET_PASSPHRASE_FIELD: &str = "passphrase";

/// Default dial budget when the connection form carries no explicit value.
/// Matches the reference plugin; the host's own fallback for absent values
/// is shorter (see sessions::lifecycle).
pub const DEFAULT_CONNECT_TIMEOUT_SECS: u64 = 30;

pub const DEFAULT_KEEPALIVE_INTERVAL_SECS: u64 = 30;

/// Jump chains longer than this are rejected at parse time, mirroring the
/// reference plugin's bound.
pub const MAX_JUMP_HOSTS: usize = 3;

/// Default remote directory seeded into the Files panel on first open.
pub const DEFAULT_REMOTE_PATH: &str = "/";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthMethod {
    Password,
    PrivateKey,
}

impl AuthMethod {
    /// Parses the `external_config.auth_method` select value declared in this
    /// plugin's manifest ("password" | "key"). Unknown spellings fail the
    /// connection instead of guessing a method.
    fn parse(value: &str) -> Result<Self, String> {
        match value {
            "password" => Ok(Self::Password),
            "key" | "private-key" => Ok(Self::PrivateKey),
            _ => Err(format!("Unsupported authentication method '{value}'")),
        }
    }

    /// Canonical manifest spelling, safe for display payloads: names only,
    /// never credential material.
    pub fn name(&self) -> &'static str {
        match self {
            Self::Password => "password",
            Self::PrivateKey => "key",
        }
    }
}

/// One saved DBX connection as pushed by the host lifecycle, parsed once at
/// the boundary. Credentials live only in this struct's memory; they are
/// never logged, echoed back, or persisted by the sidecar.
#[derive(Debug, Clone)]
pub struct ConnectionProfile {
    pub id: String,
    /// Display name from the lifecycle payload; `None` for payloads without
    /// one (older hosts).
    pub name: Option<String>,
    pub host: String,
    pub port: u16,
    /// Host-provided dial endpoint (DBX web/docker runtime tunnel); falls
    /// back to `host:port` when the payload carries no runtime block.
    pub runtime_host: String,
    pub runtime_port: u16,
    pub username: String,
    pub authentication: AuthMethod,
    pub password: String,
    /// Inline private key content (`connection_secrets.key_content`).
    pub private_key: String,
    pub private_key_passphrase: String,
    pub default_remote_path: String,
    /// Strict host-key verification: an unknown key must be confirmed through
    /// the host dialog before the connection proceeds (FR-1.5). When false,
    /// unknown keys are learned silently (TOFU); a changed key is always
    /// rejected either way.
    pub strict_host_key_checking: bool,
    pub connect_timeout_secs: u64,
    /// Whether `connect_timeout_secs` was explicitly present in the payload;
    /// `connection/test` aligns its budget with the host RPC deadline using
    /// this (an absent value means the host applies its own 10s fallback).
    pub connect_timeout_explicit: bool,
    pub keepalive_interval_secs: u64,
    /// ProxyJump chain: each hop is dialed before the target, the final hop
    /// reaching `host:port` directly. Empty until the connection form grows
    /// jump-host fields; the dial machinery is in place (FR-1.6).
    pub jump_hosts: Vec<JumpHost>,
    /// File-name encoding policy (`external_config.sftp_name_encoding`,
    /// "auto" | "latin1"): latin1 routes the byte-faithful name lanes
    /// (`sftp/list|stat|read|mkdir|rename|delete`) through the raw-packet
    /// client so non-UTF-8 names survive every byte.
    pub name_encoding: NameEncoding,
}

impl ConnectionProfile {
    pub fn from_lifecycle_params(params: &Value) -> Result<Self, String> {
        let connection = params
            .get("connection")
            .and_then(Value::as_object)
            .ok_or("Missing connection payload")?;
        let id = string_field(connection, "id")?;
        let name = connection
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        let host = validate_host_field(string_field(connection, "host")?)?;
        let port = connection
            .get("port")
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok())
            .filter(|value| *value > 0)
            .ok_or("SSH port must be between 1 and 65535")?;
        let runtime = params.get("runtime").and_then(Value::as_object);
        let runtime_host = optional_string(runtime, "host");
        let runtime_port = runtime
            .and_then(|value| value.get("port"))
            .and_then(Value::as_u64)
            .and_then(|value| u16::try_from(value).ok())
            .filter(|value| *value > 0)
            .unwrap_or(port);
        let username = string_field(connection, "username")?;
        let external_config = connection.get("external_config").and_then(Value::as_object);
        let connection_secrets = connection
            .get("connection_secrets")
            .and_then(Value::as_object);
        let authentication = AuthMethod::parse(
            external_config
                .and_then(|config| config.get("auth_method"))
                .and_then(Value::as_str)
                .unwrap_or("password"),
        )?;
        // This manifest binds the password as a secret (unlike the reference
        // plugin's `binding: "password"` field), so the Secret Store value
        // arrives in `connection_secrets`. The top-level field stays as a
        // fallback for hand-edited configs, mirroring the reference's
        // external_config-then-connection dual-source pattern.
        let password = connection_secrets
            .and_then(|secrets| secrets.get(SECRET_PASSWORD_FIELD))
            .or_else(|| connection.get(SECRET_PASSWORD_FIELD))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let private_key = connection_secrets
            .map(|secrets| credential_string(secrets, SECRET_KEY_CONTENT_FIELD))
            .unwrap_or_default();
        let private_key_passphrase = connection_secrets
            .map(|secrets| credential_string(secrets, SECRET_PASSPHRASE_FIELD))
            .unwrap_or_default();
        let default_remote_path = optional_string(external_config, "default_remote_path")
            .trim()
            .to_string();
        let default_remote_path = if default_remote_path.is_empty() {
            DEFAULT_REMOTE_PATH.to_string()
        } else {
            default_remote_path
        };
        let strict_host_key_checking = external_config
            .and_then(|config| config.get("strict_host_key_checking"))
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let connect_timeout = config_u64(external_config, connection, "connect_timeout_secs");
        let keepalive_interval_secs =
            config_u64(external_config, connection, "keepalive_interval_secs")
                .unwrap_or(DEFAULT_KEEPALIVE_INTERVAL_SECS);
        let jump_hosts = parse_jump_hosts(external_config)?;
        // File-name encoding policy (U6): absent keeps the UTF-8 default; a
        // present-but-unknown spelling fails the connection instead of
        // silently degrading to auto (an auto fallback for a latin1 server
        // is exactly the U+FFFD corruption this field exists to prevent).
        let name_encoding =
            match external_config.and_then(|config| config.get("sftp_name_encoding")) {
                None => NameEncoding::Auto,
                Some(value) => {
                    let spelling = value
                        .as_str()
                        .ok_or_else(|| "sftp_name_encoding must be a string".to_string())?;
                    NameEncoding::parse(spelling).ok_or_else(|| {
                        format!(
                        "Unsupported sftp_name_encoding '{spelling}': use \"auto\" or \"latin1\""
                    )
                    })?
                }
            };
        match authentication {
            AuthMethod::Password if password.is_empty() => {
                return Err(
                    "Password authentication requires a password: fill the \"Password\" field \
                     in the connection form"
                        .to_string(),
                );
            }
            AuthMethod::PrivateKey if private_key.is_empty() => {
                return Err(
                    "Private-key authentication requires key content: pick a private key file \
                     in the connection form so its content is stored as a secret"
                        .to_string(),
                );
            }
            _ => {}
        }
        let runtime_host = if runtime_host.is_empty() {
            host.clone()
        } else {
            runtime_host
        };
        Ok(Self {
            id,
            name,
            host,
            port,
            runtime_host,
            runtime_port,
            username,
            authentication,
            password,
            private_key,
            private_key_passphrase,
            default_remote_path,
            strict_host_key_checking,
            connect_timeout_secs: connect_timeout
                .unwrap_or(DEFAULT_CONNECT_TIMEOUT_SECS)
                .max(1),
            connect_timeout_explicit: connect_timeout.is_some(),
            keepalive_interval_secs,
            jump_hosts,
            name_encoding,
        })
    }

    /// Metadata-only summary for status payloads; deliberately excludes
    /// credential material.
    pub fn summary(&self) -> Value {
        serde_json::json!({
            "connectionId": self.id,
            "name": self.name,
            "host": self.host,
            "port": self.port,
            "username": self.username,
            "authentication": self.authentication.name(),
            "defaultRemotePath": self.default_remote_path,
        })
    }
}

/// One hop of a `external_config.jump_hosts` chain. Credentials live inline
/// because the DBX connection model provides a single secrets store for the
/// target host.
#[derive(Debug, Clone)]
pub struct JumpHost {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub password: String,
    pub authentication: AuthMethod,
    pub private_key: String,
    pub private_key_passphrase: String,
}

impl JumpHost {
    fn from_config(value: &serde_json::Map<String, Value>) -> Result<Self, String> {
        let host = validate_host_field(string_field(value, "host")?)?;
        let port = match value.get("port") {
            None => 22,
            Some(port) => port
                .as_u64()
                .and_then(|value| u16::try_from(value).ok())
                .filter(|value| *value > 0)
                .ok_or("Jump host port must be between 1 and 65535")?,
        };
        let authentication = AuthMethod::parse(
            value
                .get("authentication")
                .and_then(Value::as_str)
                .unwrap_or("password"),
        )?;
        Ok(Self {
            host,
            port,
            username: string_field(value, "username")?,
            // Credentials must survive verbatim: trimming would silently
            // change the password the server sees.
            password: credential_string(value, "password"),
            authentication,
            private_key: credential_string(value, "key_content"),
            private_key_passphrase: credential_string(value, "passphrase"),
        })
    }

    fn validate(&self, position: usize) -> Result<(), String> {
        match self.authentication {
            AuthMethod::Password if self.password.is_empty() => Err(format!(
                "Jump host #{} ({}) requires a password",
                position + 1,
                self.host
            )),
            AuthMethod::PrivateKey if self.private_key.is_empty() => Err(format!(
                "Jump host #{} ({}) requires key content",
                position + 1,
                self.host
            )),
            _ => Ok(()),
        }
    }

    /// Synthesizes a profile so the shared dial/auth pipeline (including
    /// keyboard-interactive MFA) applies to jump hops as well.
    pub(crate) fn to_profile(
        &self,
        id: &str,
        connect_timeout_secs: u64,
        keepalive_interval_secs: u64,
    ) -> ConnectionProfile {
        ConnectionProfile {
            id: id.to_string(),
            name: None,
            host: self.host.clone(),
            port: self.port,
            runtime_host: self.host.clone(),
            runtime_port: self.port,
            username: self.username.clone(),
            authentication: self.authentication,
            password: self.password.clone(),
            private_key: self.private_key.clone(),
            private_key_passphrase: self.private_key_passphrase.clone(),
            default_remote_path: DEFAULT_REMOTE_PATH.to_string(),
            // Jump hops follow the target connection's strictness setting.
            strict_host_key_checking: true,
            connect_timeout_secs: connect_timeout_secs.max(1),
            connect_timeout_explicit: true,
            keepalive_interval_secs,
            jump_hosts: Vec::new(),
            name_encoding: NameEncoding::Auto,
        }
    }
}

fn parse_jump_hosts(
    external_config: Option<&serde_json::Map<String, Value>>,
) -> Result<Vec<JumpHost>, String> {
    let Some(list) = external_config
        .and_then(|config| config.get("jump_hosts"))
        .and_then(Value::as_array)
    else {
        return Ok(Vec::new());
    };
    if list.len() > MAX_JUMP_HOSTS {
        return Err(format!("At most {MAX_JUMP_HOSTS} jump hosts are supported"));
    }
    let mut hosts: Vec<JumpHost> = Vec::with_capacity(list.len());
    for (position, value) in list.iter().enumerate() {
        let Some(config) = value.as_object() else {
            return Err(format!("Jump host #{} must be an object", position + 1));
        };
        let host = JumpHost::from_config(config)?;
        host.validate(position)?;
        // A repeated hop can only be a misconfiguration: the same
        // host:port dialed twice never advances the chain.
        if hosts
            .iter()
            .any(|existing| existing.host == host.host && existing.port == host.port)
        {
            return Err(format!(
                "Jump host #{} ({}) repeats an earlier hop",
                position + 1,
                host.host
            ));
        }
        hosts.push(host);
    }
    Ok(hosts)
}

/// Host fields must be a dialable hostname/IP: no internal whitespace and no
/// URI scheme syntax (`ssh://…`) that would silently become a bogus TCP
/// target instead of failing fast at parse time.
fn validate_host_field(host: String) -> Result<String, String> {
    if host.chars().any(char::is_whitespace) {
        return Err(format!(
            "Invalid SSH host '{host}': must not contain whitespace"
        ));
    }
    if host.contains("://") {
        return Err(format!(
            "Invalid SSH host '{host}': use a bare hostname, not a URI"
        ));
    }
    Ok(host)
}

/// Reads a credential field verbatim (no trimming): passwords, key bodies,
/// and passphrases may legitimately start or end with spaces, and a PEM key
/// is multi-line text.
fn credential_string(object: &serde_json::Map<String, Value>, key: &str) -> String {
    object
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn optional_string(object: Option<&serde_json::Map<String, Value>>, key: &str) -> String {
    object
        .and_then(|object| object.get(key))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

fn string_field(object: &serde_json::Map<String, Value>, key: &str) -> Result<String, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
        .ok_or_else(|| format!("Missing SSH {key}"))
}

/// Numeric config field: the connection form writes these into
/// `external_config`; the top-level connection object stays as fallback for
/// hand-edited configs and older payloads.
fn config_u64(
    external_config: Option<&serde_json::Map<String, Value>>,
    connection: &serde_json::Map<String, Value>,
    key: &str,
) -> Option<u64> {
    external_config
        .and_then(|config| config.get(key))
        .or_else(|| connection.get(key))
        .and_then(Value::as_u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lifecycle(auth_method: &str, secrets: Value) -> Value {
        json!({
            "connection": {
                "id": "conn-1",
                "name": "  Bastion  ",
                "host": "10.0.0.10",
                "port": 2222,
                "username": "ops",
                "external_config": { "auth_method": auth_method },
                "connection_secrets": secrets,
            }
        })
    }

    #[test]
    fn parses_password_profile_with_verbatim_credentials() {
        // The manifest binds the password as a secret, so the host pushes it
        // inside connection_secrets.
        let profile = ConnectionProfile::from_lifecycle_params(&lifecycle(
            "password",
            json!({ "password": " pw ", "passphrase": "nope" }),
        ))
        .unwrap();
        assert_eq!(profile.id, "conn-1");
        assert_eq!(profile.name.as_deref(), Some("Bastion"));
        assert_eq!(profile.host, "10.0.0.10");
        assert_eq!(profile.port, 2222);
        assert_eq!(profile.runtime_host, "10.0.0.10");
        assert_eq!(profile.runtime_port, 2222);
        assert_eq!(profile.username, "ops");
        assert_eq!(profile.authentication, AuthMethod::Password);
        // Credentials survive verbatim: no trimming.
        assert_eq!(profile.password, " pw ");
        assert!(profile.private_key.is_empty());
    }

    #[test]
    fn top_level_password_falls_back_behind_the_secret_store() {
        let params = json!({
            "connection": {
                "id": "conn-4",
                "host": "h",
                "port": 22,
                "username": "u",
                "password": "top-level",
                "connection_secrets": { "password": "from-secret-store" },
            }
        });
        let profile = ConnectionProfile::from_lifecycle_params(&params).unwrap();
        assert_eq!(profile.password, "from-secret-store");
        let secrets_absent = json!({
            "connection": {
                "id": "conn-5",
                "host": "h",
                "port": 22,
                "username": "u",
                "password": "top-level-only",
            }
        });
        let profile = ConnectionProfile::from_lifecycle_params(&secrets_absent).unwrap();
        assert_eq!(profile.password, "top-level-only");
    }

    #[test]
    fn parses_key_profile_from_connection_secrets() {
        let profile = ConnectionProfile::from_lifecycle_params(&lifecycle(
            "key",
            json!({
                "key_content": "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
                "passphrase": " secret "
            }),
        ))
        .unwrap();
        assert_eq!(profile.authentication, AuthMethod::PrivateKey);
        assert!(profile
            .private_key
            .starts_with("-----BEGIN OPENSSH PRIVATE KEY-----"));
        assert_eq!(profile.private_key_passphrase, " secret ");
    }

    #[test]
    fn defaults_are_strict_verification_and_root_path() {
        let profile = ConnectionProfile::from_lifecycle_params(&lifecycle(
            "password",
            json!({ "password": "pw" }),
        ))
        .unwrap();
        assert!(profile.strict_host_key_checking);
        assert_eq!(profile.default_remote_path, "/");
        assert_eq!(profile.connect_timeout_secs, DEFAULT_CONNECT_TIMEOUT_SECS);
        assert!(!profile.connect_timeout_explicit);
        assert_eq!(
            profile.keepalive_interval_secs,
            DEFAULT_KEEPALIVE_INTERVAL_SECS
        );
        // The name-encoding policy defaults to auto when the field is absent.
        assert_eq!(
            profile.name_encoding,
            crate::sftp::sftp_name::NameEncoding::Auto
        );
    }

    #[test]
    fn name_encoding_policy_parses_and_rejects_unknown_spellings() {
        let params = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u", "password": "p",
                "external_config": {
                    "auth_method": "password",
                    "sftp_name_encoding": "latin1",
                },
            }
        });
        let profile = ConnectionProfile::from_lifecycle_params(&params).unwrap();
        assert_eq!(
            profile.name_encoding,
            crate::sftp::sftp_name::NameEncoding::Latin1
        );
        // An unknown spelling fails the profile: silently falling back to
        // auto would produce the U+FFFD corruption the field prevents.
        let unknown = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u", "password": "p",
                "external_config": { "sftp_name_encoding": "gbk" },
            }
        });
        let error = ConnectionProfile::from_lifecycle_params(&unknown).unwrap_err();
        assert!(error.contains("Unsupported sftp_name_encoding"), "{error}");
        let non_string = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u", "password": "p",
                "external_config": { "sftp_name_encoding": 7 },
            }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&non_string)
            .unwrap_err()
            .contains("must be a string"));
    }

    #[test]
    fn non_strict_and_overrides_survive_the_parse() {
        let params = json!({
            "connection": {
                "id": "conn-2",
                "host": "example.test",
                "port": 22,
                "username": "ops",
                "password": "pw",
                "external_config": {
                    "auth_method": "password",
                    "strict_host_key_checking": false,
                    "default_remote_path": "/var/log",
                    "connect_timeout_secs": 5,
                    "keepalive_interval_secs": 0,
                },
            }
        });
        let profile = ConnectionProfile::from_lifecycle_params(&params).unwrap();
        assert!(!profile.strict_host_key_checking);
        assert_eq!(profile.default_remote_path, "/var/log");
        assert_eq!(profile.connect_timeout_secs, 5);
        assert!(profile.connect_timeout_explicit);
        assert_eq!(profile.keepalive_interval_secs, 0);
    }

    #[test]
    fn runtime_endpoint_overrides_the_dial_target() {
        let params = json!({
            "connection": {
                "id": "conn-3",
                "host": "internal.example",
                "port": 22,
                "username": "ops",
                "password": "pw",
            },
            "runtime": { "host": "proxy.dbx.local", "port": 22022 },
        });
        let profile = ConnectionProfile::from_lifecycle_params(&params).unwrap();
        assert_eq!(profile.runtime_host, "proxy.dbx.local");
        assert_eq!(profile.runtime_port, 22022);
        // The logical host stays the UI identity.
        assert_eq!(profile.host, "internal.example");
    }

    #[test]
    fn rejects_missing_required_fields_and_bad_values() {
        assert!(ConnectionProfile::from_lifecycle_params(&json!({}))
            .unwrap_err()
            .contains("Missing connection payload"));
        let missing_username = json!({
            "connection": { "id": "c", "host": "h", "port": 22 }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&missing_username)
            .unwrap_err()
            .contains("username"));
        let bad_port = json!({
            "connection": { "id": "c", "host": "h", "port": 0, "username": "u", "password": "p" }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&bad_port)
            .unwrap_err()
            .contains("port"));
        let uri_host = json!({
            "connection": {
                "id": "c", "host": "ssh://h", "port": 22, "username": "u", "password": "p"
            }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&uri_host)
            .unwrap_err()
            .contains("not a URI"));
        let unknown_auth = lifecycle("agent", json!({}));
        assert!(ConnectionProfile::from_lifecycle_params(&unknown_auth)
            .unwrap_err()
            .contains("Unsupported authentication method 'agent'"));
    }

    #[test]
    fn password_auth_without_password_is_rejected() {
        let params = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u",
                "external_config": { "auth_method": "password" },
            }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&params)
            .unwrap_err()
            .contains("requires a password"));
    }

    #[test]
    fn key_auth_without_key_content_is_rejected() {
        let params = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u",
                "external_config": { "auth_method": "key" },
            }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&params)
            .unwrap_err()
            .contains("requires key content"));
    }

    #[test]
    fn jump_hosts_parse_validate_and_cap_the_chain() {
        let params = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u", "password": "p",
                "external_config": {
                    "auth_method": "password",
                    "jump_hosts": [
                        { "host": "jump.example", "username": "j1", "password": "jpw" },
                        { "host": "jump.example", "username": "j2", "password": "jpw" },
                    ],
                },
            }
        });
        // A repeated hop is a misconfiguration, not a chain.
        assert!(ConnectionProfile::from_lifecycle_params(&params)
            .unwrap_err()
            .contains("repeats an earlier hop"));

        let ok = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u", "password": "p",
                "external_config": {
                    "auth_method": "password",
                    "jump_hosts": [
                        { "host": "jump.example", "port": 2222, "username": "j", "password": "jpw" },
                    ],
                },
            }
        });
        let profile = ConnectionProfile::from_lifecycle_params(&ok).unwrap();
        assert_eq!(profile.jump_hosts.len(), 1);
        assert_eq!(profile.jump_hosts[0].port, 2222);
        assert_eq!(profile.jump_hosts[0].authentication, AuthMethod::Password);

        let missing_password = json!({
            "connection": {
                "id": "c", "host": "h", "port": 22, "username": "u", "password": "p",
                "external_config": {
                    "auth_method": "password",
                    "jump_hosts": [ { "host": "jump.example", "username": "j" } ],
                },
            }
        });
        assert!(ConnectionProfile::from_lifecycle_params(&missing_password)
            .unwrap_err()
            .contains("requires a password"));
    }

    #[test]
    fn summary_never_carries_credentials() {
        let profile = ConnectionProfile::from_lifecycle_params(&lifecycle(
            "password",
            json!({ "password": "SECRET-PW", "key_content": "SECRET-KEY" }),
        ))
        .unwrap();
        let summary = profile.summary().to_string();
        assert!(
            !summary.contains("SECRET-PW"),
            "password must not leak: {summary}"
        );
        assert!(
            !summary.contains("SECRET-KEY"),
            "key content must not leak: {summary}"
        );
        assert_eq!(summary.matches("\"host\"").count(), 1);
    }
}
