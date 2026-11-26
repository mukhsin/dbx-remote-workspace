// `#[ignore]` integration tests against the live M2 SSH test container
// (docs/E2E_M2.md environment step: OpenSSH on 127.0.0.1:2222, user `e2e`).
// Run manually with `cargo test -- --ignored` from `backend/` while the
// container is up.
//
// Everything authenticates with the ed25519 key: the container's sshd runs
// unprivileged and cannot read /etc/shadow, so key auth is the lane the
// fixture supports (the provisioning defect behind the unused password.txt
// is recorded in the M2 U2 report). Each test works inside its own
// `/tmp/e2e-m2/u2-<unique>/` directory created through SFTP and removes it
// again at the end. The U6 test additionally shells into the container
// (`podman exec`, the container is Alpine busybox) to create a file whose
// name carries a raw non-UTF-8 byte — exactly the case the high-level
// client cannot even see.

use std::process::Output;

use super::container_env::{
    cleanup, env_with_key, env_with_key_and_name_encoding, mkdirs, unique_work_root, CONNECTION_ID,
    CONTAINER_NAME,
};

#[tokio::test]
#[ignore]
async fn home_reports_the_remote_home_directory() {
    let env = env_with_key().await.expect("container env");
    let home = env
        .client
        .home(&env.sessions, CONNECTION_ID)
        .await
        .expect("sftp home");
    assert!(home.starts_with('/'), "home must be absolute: {home}");
}

#[tokio::test]
#[ignore]
async fn list_sorts_directories_before_files() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/zeta"))
        .await
        .expect("mkdir zeta");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/alpha"))
        .await
        .expect("mkdir alpha");
    env.client
        .write(
            &env.sessions,
            CONNECTION_ID,
            &format!("{root}/README.md"),
            b"r",
        )
        .await
        .expect("write README");
    env.client
        .write(
            &env.sessions,
            CONNECTION_ID,
            &format!("{root}/data.bin"),
            b"d",
        )
        .await
        .expect("write data");

    let entries = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list");

    let names: Vec<&str> = entries.iter().map(|entry| entry.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["alpha", "zeta", "data.bin", "README.md"],
        "directories first (case-insensitive), then files"
    );
    assert_eq!(entries[0].kind, "directory");
    assert_eq!(entries[3].kind, "file");
    assert_eq!(entries[3].content_type.as_deref(), Some("text/plain"));
    assert!(entries.iter().all(|entry| entry.uri.starts_with("sftp:/")));
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn stat_reports_files_directories_and_missing_paths() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");
    let file = format!("{root}/payload.txt");
    let payload = b"stat me".repeat(64);
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &payload)
        .await
        .expect("write payload");

    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &file)
        .await
        .expect("stat file");
    assert_eq!(stat["kind"], "file");
    assert_eq!(stat["size"], payload.len() as u64);
    assert_eq!(stat["path"], file);
    assert!(stat["mode"]
        .as_str()
        .is_some_and(|mode| mode.ends_with("44") || mode.ends_with("00")));

    let dir = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("stat dir");
    assert_eq!(dir["kind"], "directory");

    let missing = env
        .client
        .stat(
            &env.sessions,
            CONNECTION_ID,
            &format!("{root}/no-such-file"),
        )
        .await;
    assert!(missing.is_err(), "stat of a missing path must fail");
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn mkdir_creates_a_directory_and_rejects_bad_paths() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/created"))
        .await
        .expect("mkdir created");
    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &format!("{root}/created"))
        .await
        .expect("stat created");
    assert_eq!(stat["kind"], "directory");

    // Boundary guards: relative and traversal-shaped paths are rejected by
    // the U1 normalizer before any SFTP traffic happens.
    let relative = env
        .client
        .mkdir(&env.sessions, CONNECTION_ID, "relative/dir")
        .await;
    assert!(relative.is_err());
    let traversal = env
        .client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}/../escape"))
        .await;
    assert!(traversal.is_err());
    let backslash = env
        .client
        .mkdir(&env.sessions, CONNECTION_ID, &format!("{root}\\bad"))
        .await;
    assert!(backslash.is_err());
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn rename_moves_a_file_and_fails_on_missing_sources() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");
    let source = format!("{root}/before.txt");
    let target = format!("{root}/after.log");
    env.client
        .write(&env.sessions, CONNECTION_ID, &source, b"rename me")
        .await
        .expect("write source");
    env.client
        .rename(&env.sessions, CONNECTION_ID, &source, &target)
        .await
        .expect("rename");
    assert!(
        env.client
            .stat(&env.sessions, CONNECTION_ID, &source)
            .await
            .is_err(),
        "source must be gone"
    );
    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &target)
        .await
        .expect("stat target");
    assert_eq!(stat["kind"], "file");

    let missing = env
        .client
        .rename(
            &env.sessions,
            CONNECTION_ID,
            &format!("{root}/no-such"),
            &target,
        )
        .await;
    assert!(missing.is_err(), "renaming a missing source must fail");
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn delete_removes_files_empty_dirs_and_trees_but_never_root() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");

    // A plain file.
    let file = format!("{root}/gone.txt");
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, b"bye")
        .await
        .expect("write");
    env.client
        .delete(&env.sessions, CONNECTION_ID, &file, false)
        .await
        .expect("delete file");
    assert!(env
        .client
        .stat(&env.sessions, CONNECTION_ID, &file)
        .await
        .is_err());

    // An empty directory without the recursive flag.
    let empty = format!("{root}/empty-dir");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &empty)
        .await
        .expect("mkdir empty");
    env.client
        .delete(&env.sessions, CONNECTION_ID, &empty, false)
        .await
        .expect("delete empty dir");

    // A non-empty directory refuses the non-recursive delete, a recursive
    // one removes the whole tree.
    let tree = format!("{root}/tree");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &tree)
        .await
        .expect("mkdir tree");
    let nested = format!("{tree}/inner");
    env.client
        .mkdir(&env.sessions, CONNECTION_ID, &nested)
        .await
        .expect("mkdir nested");
    env.client
        .write(
            &env.sessions,
            CONNECTION_ID,
            &format!("{nested}/leaf.bin"),
            b"leaf",
        )
        .await
        .expect("write leaf");
    assert!(
        env.client
            .delete(&env.sessions, CONNECTION_ID, &tree, false)
            .await
            .is_err(),
        "non-recursive delete of a non-empty directory must fail"
    );
    env.client
        .delete(&env.sessions, CONNECTION_ID, &tree, true)
        .await
        .expect("recursive tree delete");
    assert!(
        env.client
            .stat(&env.sessions, CONNECTION_ID, &tree)
            .await
            .is_err(),
        "tree must be gone"
    );

    // The filesystem root is refused by the operation layer itself, with
    // the reference's top-level message regardless of the recursive flag
    // (the recursive variant inside the tree walk stays defense in depth).
    let root_refusal = env
        .client
        .delete(&env.sessions, CONNECTION_ID, "/", false)
        .await
        .expect_err("root delete must be refused");
    assert!(
        root_refusal.contains("Refusing to delete the filesystem root"),
        "{root_refusal}"
    );
    let recursive_refusal = env
        .client
        .delete(&env.sessions, CONNECTION_ID, "///", true)
        .await
        .expect_err("normalized root delete must be refused too");
    assert!(
        recursive_refusal.contains("Refusing to delete the filesystem root"),
        "{recursive_refusal}"
    );
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn read_returns_whole_small_payloads_and_truncates_exact_bytes() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");
    let file = format!("{root}/pattern.bin");
    let payload: Vec<u8> = (0..1024u32).map(|byte| (byte % 251) as u8).collect();
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &payload)
        .await
        .expect("write pattern");

    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("full read");
    assert_eq!(data, payload);
    assert!(!truncated);

    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 16)
        .await
        .expect("truncated read");
    assert_eq!(data, payload[..16]);
    assert!(truncated);

    // Offset semantics: the read starts at the offset; bytes exist past the
    // window, so the truncated flag is set even though the window itself is
    // full (take(max+1) sees one byte beyond the cap).
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 10, 8)
        .await
        .expect("offset read");
    assert_eq!(data, payload[10..18]);
    assert!(truncated);

    // The last window of the file reports no truncation: offset at
    // len - max means nothing survives past the cap.
    let last_offset = (payload.len() - 8) as u64;
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, last_offset, 8)
        .await
        .expect("tail read");
    assert_eq!(data, payload[payload.len() - 8..]);
    assert!(!truncated);

    // Past EOF: empty read, no truncation.
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 10_000, 16)
        .await
        .expect("eof read");
    assert!(data.is_empty());
    assert!(!truncated);
    cleanup(&env, &root).await;
}

#[tokio::test]
#[ignore]
async fn write_round_trips_atomically_overwrites_and_enforces_the_cap() {
    let env = env_with_key().await.expect("container env");
    let root = unique_work_root("u2");
    mkdirs(&env, &root).await.expect("work root");
    let file = format!("{root}/round-trip.bin");

    let first: Vec<u8> = b"first-payload".repeat(512);
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &first)
        .await
        .expect("first write");
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("read back");
    assert_eq!(data, first);
    assert!(!truncated);

    // Overwrite: the commit moves the old target aside and renames the
    // staged file into place, so the reader sees only the new content.
    let second: Vec<u8> = b"second-payload!".repeat(1024);
    env.client
        .write(&env.sessions, CONNECTION_ID, &file, &second)
        .await
        .expect("overwrite");
    let (data, _) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("read back overwrite");
    assert_eq!(data, second);

    // The base64 entry shape decodes, then hits the same cap.
    env.client
        .write_base64(&env.sessions, CONNECTION_ID, &file, "aGVsbG8=")
        .await
        .expect("base64 write");
    let (data, _) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &file, 0, 256 * 1024)
        .await
        .expect("read back base64");
    assert_eq!(data, b"hello");

    let cap = env
        .client
        .write(
            &env.sessions,
            CONNECTION_ID,
            &file,
            &vec![0u8; 1024 * 1024 + 1],
        )
        .await
        .expect_err("over-cap write must be rejected");
    assert!(cap.contains("1 MiB"), "{cap}");
    assert!(cap.contains("streaming transfer API"), "{cap}");
    let bad_base64 = env
        .client
        .write_base64(&env.sessions, CONNECTION_ID, &file, "not-base64!!")
        .await;
    assert!(bad_base64.is_err());

    // No staging leftovers beside the target after all of that.
    let leftovers = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list root");
    assert!(
        leftovers
            .iter()
            .all(|entry| !entry.name.contains(".dbx-upload-")),
        "staging files must be cleaned up: {:?}",
        leftovers
            .iter()
            .map(|entry| &entry.name)
            .collect::<Vec<_>>()
    );
    cleanup(&env, &root).await;
}

// ---------------------------------------------------------------------------
// U6 — latin-1 raw byte lanes over a real non-UTF-8 name (S11's backend face)
// ---------------------------------------------------------------------------

/// Creates a file whose name carries a raw byte through the container shell:
/// busybox printf interprets the octal escape and xargs hands the byte name
/// to touch, so no quoting layer ever sees the name as text.
async fn create_raw_byte_file(dir: &str, printf_name: &str) -> Result<Output, String> {
    tokio::process::Command::new("podman")
        .args([
            "exec",
            CONTAINER_NAME,
            "sh",
            "-c",
            &format!("cd {dir} && printf '{printf_name}' | xargs touch"),
        ])
        .output()
        .await
        .map_err(|error| format!("podman exec failed: {error}"))
}

#[tokio::test]
#[ignore]
async fn latin1_lane_lists_operates_and_cleans_a_raw_byte_name() {
    let env = env_with_key_and_name_encoding("latin1")
        .await
        .expect("container env");
    let root = unique_work_root("u6");
    mkdirs(&env, &root).await.expect("work root");

    // The byte name exists only inside the container: `na<E4>ve.txt`, one
    // raw 0xE4 byte that the high-level client would surface as U+FFFD.
    let created = create_raw_byte_file(&root, "na\\344ve.txt")
        .await
        .expect("podman exec");
    assert!(
        created.status.success(),
        "podman exec failed: {}",
        String::from_utf8_lossy(&created.stderr)
    );

    // list: the escaped wire form with lossy, no U+FFFD anywhere.
    let entries = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("list raw bytes");
    let wire = serde_json::to_string(&entries).expect("serialize listing");
    assert!(
        !wire.contains('\u{FFFD}'),
        "no U+FFFD may reach the JSON: {wire}"
    );
    let listed = entries
        .iter()
        .find(|entry| entry.name == "na%E4ve.txt")
        .expect("escaped name in listing");
    assert!(
        listed.lossy,
        "the escape-rendered name must carry lossy: {listed:?}"
    );
    assert_eq!(listed.kind, "file");

    // stat through the escaped form.
    let escaped = format!("{root}/na%E4ve.txt");
    let stat = env
        .client
        .stat(&env.sessions, CONNECTION_ID, &escaped)
        .await
        .expect("stat escaped");
    assert_eq!(stat["kind"], "file");
    let stat_text = stat.to_string();
    assert!(
        !stat_text.contains('\u{FFFD}'),
        "stat JSON must stay clean: {stat_text}"
    );

    // read the empty file through the escaped form.
    let (data, truncated) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &escaped, 0, 64 * 1024)
        .await
        .expect("read escaped");
    assert!(data.is_empty());
    assert!(!truncated);

    // rename (escaped source -> escaped target) keeps the raw byte
    // round-tripping.
    let renamed_path = format!("{root}/renamed%E4ve.txt");
    env.client
        .rename(&env.sessions, CONNECTION_ID, &escaped, &renamed_path)
        .await
        .expect("raw rename");
    assert!(
        env.client
            .stat(&env.sessions, CONNECTION_ID, &escaped)
            .await
            .is_err(),
        "old name must be gone"
    );
    let (data, _) = env
        .client
        .read(&env.sessions, CONNECTION_ID, &renamed_path, 0, 64 * 1024)
        .await
        .expect("read renamed");
    assert!(data.is_empty());
    let entries = env
        .client
        .list(&env.sessions, CONNECTION_ID, &root)
        .await
        .expect("relist");
    let listed = entries
        .iter()
        .find(|entry| entry.name == "renamed%E4ve.txt")
        .expect("renamed raw name lists escaped");
    assert!(
        listed.lossy,
        "renamed raw name stays lossy-marked: {listed:?}"
    );

    // delete through the escaped form, then the tree through the raw lane.
    env.client
        .delete(&env.sessions, CONNECTION_ID, &renamed_path, false)
        .await
        .expect("raw delete");
    assert!(
        env.client
            .stat(&env.sessions, CONNECTION_ID, &renamed_path)
            .await
            .is_err(),
        "deleted name must be gone"
    );
    cleanup(&env, &root).await;
}
