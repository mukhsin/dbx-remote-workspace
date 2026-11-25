use dbx_plugin_sdk::{
    PluginEmitter, PluginError, PluginHandler, PluginMetadata, PluginServer, PluginTransport,
    RequestContext,
};
use serde_json::{json, Value};

/// M1 ping sidecar. The dispatch table grows one arm per RPC method from
/// REQUIREMENTS.md section 6; every unknown method falls through to
/// method_not_found so the manifest and the dispatch can never drift silently.
struct Handler;

impl PluginHandler for Handler {
    fn handle(
        &self,
        _context: RequestContext,
        method: &str,
        params: Value,
        _emitter: &PluginEmitter,
    ) -> Result<Value, PluginError> {
        match method {
            "ping" => Ok(json!({
                "plugin": env!("CARGO_PKG_NAME"),
                "version": env!("CARGO_PKG_VERSION"),
                "echo": params,
            })),
            _ => Err(PluginError::method_not_found(method)),
        }
    }
}

fn main() -> std::io::Result<()> {
    PluginServer::new(
        PluginMetadata::new("io.github.mukhsin.remote-workspace", env!("CARGO_PKG_VERSION"))
            .with_capability("events"),
        Handler,
    )
    .transport(PluginTransport::Framed)
    .serve()
}
