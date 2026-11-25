// Extracted from jinpy666/dbx-plugin-ssh backend/src/ssh.rs (MIT, Copyright
// (c) 2026 jinpy.he). Modified from original: the SOCKS/HTTP proxy lane
// (`DialTarget::Proxied`, MCP-only in the reference) is out of scope here;
// only the ProxyJump dial targets the lifecycle path can reach remain.

use russh::client::Handle;

use crate::ssh::connection::SshClient;

/// How the next SSH hop is reached: a fresh TCP connection, or a
/// direct-tcpip channel tunneled through an established jump-host handle.
pub(crate) enum DialTarget {
    Tcp((String, u16)),
    JumpStream(russh::ChannelStream<russh::client::Msg>),
}

impl DialTarget {
    pub(crate) async fn through_jump(
        jump: &Handle<SshClient>,
        host: &str,
        port: u16,
    ) -> Result<Self, String> {
        let channel = jump
            .channel_open_direct_tcpip(host, u32::from(port), "127.0.0.1", 0)
            .await
            .map_err(|error| format!("Failed to open tunnel to {host}:{port}: {error}"))?;
        Ok(Self::JumpStream(channel.into_stream()))
    }
}
