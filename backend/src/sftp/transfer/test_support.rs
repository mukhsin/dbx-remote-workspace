// Test-only construction helpers for the transfer engine: an in-memory
// event recorder behind the `TransferEvents` seam and an engine wired to
// throwaway directories. Pure offline setup — no SSH session is created,
// which is exactly what lets the offset/ack/resume/cancel behavior tests
// run without a container.

use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::sessions::manager::SessionManager;
use crate::sftp::client::SftpClient;

use super::events::TransferEvents;
use super::registry::TransferEngine;

/// One recorded outbound frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum RecordedEvent {
    Event { method: String, params: Value },
    Binary { channel: String, data: Vec<u8> },
}

/// Records every event the engine emits, in order.
#[derive(Debug, Clone, Default)]
pub(crate) struct RecordingEvents {
    frames: Arc<Mutex<Vec<RecordedEvent>>>,
}

impl RecordingEvents {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn snapshot(&self) -> Vec<RecordedEvent> {
        self.frames.lock().expect("recording sink").clone()
    }

    /// All JSON event payloads sent to `method`, in emission order.
    pub(crate) fn events(&self, method: &str) -> Vec<Value> {
        self.snapshot()
            .into_iter()
            .filter_map(|frame| match frame {
                RecordedEvent::Event {
                    method: sent,
                    params,
                } if sent == method => Some(params),
                _ => None,
            })
            .collect()
    }

    pub(crate) fn acks(&self) -> Vec<Value> {
        self.events("sftp/upload/ack")
    }

    pub(crate) fn progress(&self) -> Vec<Value> {
        self.events("sftp/transfer/progress")
    }

    /// All binary frames, as `(channel, data)` pairs in emission order.
    pub(crate) fn binary_frames(&self) -> Vec<(String, Vec<u8>)> {
        self.snapshot()
            .into_iter()
            .filter_map(|frame| match frame {
                RecordedEvent::Binary { channel, data } => Some((channel, data)),
                _ => None,
            })
            .collect()
    }

    pub(crate) fn clear(&self) {
        self.frames.lock().expect("recording sink").clear();
    }
}

impl TransferEvents for RecordingEvents {
    fn event(&self, method: &str, params: Value) -> Result<(), String> {
        self.frames
            .lock()
            .expect("recording sink")
            .push(RecordedEvent::Event {
                method: method.to_string(),
                params,
            });
        Ok(())
    }

    fn binary(&self, channel: &str, data: &[u8]) -> Result<(), String> {
        self.frames
            .lock()
            .expect("recording sink")
            .push(RecordedEvent::Binary {
                channel: channel.to_string(),
                data: data.to_vec(),
            });
        Ok(())
    }
}

/// An offline engine plus the handles a test needs to observe it.
pub(crate) struct TestEngine {
    pub(crate) engine: Arc<TransferEngine>,
    pub(crate) events: RecordingEvents,
    /// Keeps the session store and transfer directory alive for the engine.
    _store: tempfile::TempDir,
    _transfer_dir: tempfile::TempDir,
}

/// An engine with no SSH session behind it: every method that would touch
/// the network fails at the registry lookup, which is the seam the offline
/// tests exercise around.
pub(crate) fn test_engine() -> TestEngine {
    let store = tempfile::tempdir().expect("temp store");
    let transfer_dir = tempfile::tempdir().expect("temp transfer dir");
    let events = RecordingEvents::new();
    let engine = Arc::new(TransferEngine::new(
        Arc::new(SessionManager::new(store.path().to_path_buf())),
        Arc::new(SftpClient::new()),
        transfer_dir.path().to_path_buf(),
        Arc::new(events.clone()) as Arc<dyn TransferEvents>,
    ));
    TestEngine {
        engine,
        events,
        _store: store,
        _transfer_dir: transfer_dir,
    }
}
