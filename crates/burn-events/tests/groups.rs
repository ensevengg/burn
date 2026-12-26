//! Grouped scans against full ones, through the real binary, on a synthetic
//! home that random edits keep changing. A pin bump that ties two tools of
//! different groups together, or renames a client, fails here.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use serde_json::{json, Value};

const THREAD: &str = "0192f3a4-5b6c-7d8e-9f01-23456789abc";

struct Home {
    dir: tempfile::TempDir,
    n: u64,
    random: u64,
}

impl Home {
    fn new(seed: u64) -> Self {
        let home = Self {
            dir: tempfile::tempdir().unwrap(),
            n: 0,
            random: seed,
        };
        home.write(
            ".cc-mirror/mirror/variant.json",
            &json!({ "name": "mirror", "configDir": home.path(".cc-mirror/mirror/config") }),
        );
        home.prices(1.0);
        home
    }

    fn path(&self, relative: &str) -> PathBuf {
        self.dir.path().join(relative)
    }

    fn pick(&mut self, below: u64) -> u64 {
        self.random = self.random.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (self.random >> 33) % below
    }

    fn write(&self, relative: &str, value: &Value) {
        let path = self.path(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, value.to_string()).unwrap();
    }

    fn append(&self, relative: &str, first: &[Value], line: &Value) {
        let path = self.path(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let new = !path.exists();
        let mut file = fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
        for line in first.iter().filter(|_| new).chain([line]) {
            writeln!(file, "{line}").unwrap();
        }
    }

    /// Fresh lists, so nothing is downloaded.
    fn prices(&self, input: f64) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        for list in ["litellm", "openrouter", "models-dev"] {
            let rate = json!({
                "input_cost_per_token": input / 1e6,
                "output_cost_per_token": 5.0 / 1e6,
                "cache_read_input_token_cost": 0.1 / 1e6,
            });
            self.write(
                &format!("config/cache/pricing-{list}.json"),
                &json!({ "timestamp": now, "data": { "acme/coder": rate, "gpt-5.2-codex": rate } }),
            );
        }
    }

    fn run(&self, args: &[&str]) -> Output {
        // Nothing inherited: no harness directory of this machine is in reach.
        let mut command = Command::new(env!("CARGO_BIN_EXE_burn-events"));
        command.args(args).env_clear().env("HOME", self.dir.path());
        command.env("USERPROFILE", self.dir.path());
        command.env("TOKSCALE_CONFIG_DIR", self.path("config"));
        command.output().unwrap()
    }

    fn rows(&self, args: &[&str]) -> Vec<String> {
        let output = self.run(args);
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        let text = String::from_utf8(output.stdout).unwrap();
        text.lines().map(str::to_string).collect()
    }

    fn fingerprints(&self) -> Value {
        serde_json::from_str(&self.rows(&["--fingerprints"]).concat()).unwrap()
    }

    /// One more message, sometimes a rewritten or a removed file, for `tool`.
    fn edit(&mut self, tool: &str) {
        self.n += 1;
        let n = self.n;
        let ms = 1_790_000_000_000 + n * 1_000;
        let at = chrono::DateTime::from_timestamp_millis(ms as i64).unwrap().to_rfc3339();
        // Every third model came through a gateway tokscale renames.
        let model = if n % 3 == 0 { "hf:acme/coder" } else { "coder" };
        // Ids repeat within a tool (forked sessions) and across tools.
        let id = format!("id-{}", n - self.pick(3).min(n - 1));
        let s = self.pick(3);
        match tool {
            "claude" | "cc-mirror" => {
                let root = if tool == "claude" { ".claude" } else { ".cc-mirror/mirror/config" };
                self.append(&format!("{root}/projects/p/s{s}.jsonl"), &[], &json!({
                    "type": "assistant", "timestamp": at, "sessionId": format!("s{s}"), "requestId": id,
                    "message": { "id": id, "role": "assistant", "model": model, "content": [],
                        "usage": { "input_tokens": 10 + n, "output_tokens": 5, "cache_read_input_tokens": 900 } },
                }));
            }
            "codex" => {
                let owner = if s == 0 { "openclaw" } else { "codex_exec" };
                self.append(
                    &format!(".codex/sessions/2026/09/21/rollout-2026-09-21T10-00-00-{THREAD}{s}.jsonl"),
                    &[
                        json!({ "timestamp": at, "type": "session_meta", "payload": {
                            "id": format!("{THREAD}{s}"), "originator": owner, "source": "cli", "model_provider": "openai" } }),
                        json!({ "timestamp": at, "type": "turn_context", "payload": { "turn_id": "turn-1", "model": "gpt-5.2-codex" } }),
                    ],
                    &json!({ "timestamp": at, "type": "event_msg", "payload": { "type": "token_count", "info": {
                        "total_token_usage": { "input_tokens": 100 * n, "cached_input_tokens": 2, "output_tokens": 3 * n },
                        "last_token_usage": { "input_tokens": 100 + n, "cached_input_tokens": 2, "output_tokens": 3 } } } }),
                );
            }
            // Mirrors turns of the Codex threads above, or runs its own.
            "openclaw" => {
                let mirror = format!("codex-app-server:{THREAD}{}:turn-1:assistant", self.pick(4));
                self.append(
                    &format!(".openclaw/agents/a/sessions/o{s}.jsonl"),
                    &[json!({ "type": "session", "id": format!("o{s}"), "version": 3, "timestamp": at, "cwd": "/r" })],
                    &json!({ "type": "message", "id": id, "message": { "role": "assistant", "content": [], "provider": "openai",
                        "model": "gpt-5.2-codex", "usage": { "input": 40 + n, "output": 3, "cacheRead": 8, "cacheWrite": 0, "totalTokens": 51 + n },
                        "idempotencyKey": if n % 2 == 0 { json!(mirror) } else { Value::Null }, "timestamp": ms } }),
                );
            }
            "opencode" => {
                let message = json!({ "id": id, "sessionID": format!("s{s}"), "role": "assistant", "modelID": model, "providerID": "acme",
                    "tokens": { "input": 10 + n, "output": 5, "reasoning": 0, "cache": { "read": 9, "write": 1 } }, "time": { "created": ms } });
                if n % 2 == 0 {
                    return self.write(&format!(".local/share/opencode/storage/message/s{s}/{id}.json"), &message);
                }
                let db = self.database(".local/share/opencode/opencode.db",
                    "create table if not exists message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
                     create table if not exists session (id text primary key, directory text, title text, time_updated integer);");
                db.execute("insert or replace into message values (?1, ?2, ?3, ?3, ?4)",
                    (&id, format!("s{s}"), ms as i64, message.to_string())).unwrap();
                db.execute("insert or replace into session values (?1, '/repo', ?2, ?3)",
                    (format!("s{s}"), format!("title {n}"), ms as i64)).unwrap();
            }
            "pi" => self.append(
                &format!(".pi/agent/sessions/p/s{s}.jsonl"),
                &[json!({ "type": "session", "id": format!("s{s}"), "timestamp": at, "cwd": "/repo" })],
                &json!({ "type": "message", "id": id, "parentId": null, "timestamp": at, "message": { "role": "assistant", "model": model,
                    "provider": "acme", "responseId": id, "usage": { "input": 10 + n, "output": 5, "cacheRead": 10, "cacheWrite": 5, "totalTokens": 30 + n } } }),
            ),
            "zcode" => self.append(&format!(".zcode/projects/p/s{s}.jsonl"), &[], &json!({
                "role": "assistant", "sessionId": format!("s{s}"), "timestamp": at, "model": "glm-5.2", "content": "x",
                "usage": { "input_tokens": 10 + n, "output_tokens": 5, "input_cache_read": 2 } })),
            "muse" => self.append(&format!(".local/share/muse/sessions/2026/09/21/m{s}/session.jsonl"), &[], &json!({
                "schema_version": 1, "stream": { "kind": "session", "id": format!("m{s}") }, "sequence": n, "recorded_at": ms * 1_000,
                "record_type": "event", "payload_type": "runtime.session", "payload_schema_version": 1, "payload": { "kind": "run", "run_id": "r",
                    "event": { "kind": "model_completed", "duration_ms": 5, "finish_reason": "stop", "model": model,
                        "usage": { "input_tokens": 10 + n, "output_tokens": 5, "cached_tokens": 1, "reasoning_tokens": 0 } } } })),
            "lmstudio" => {
                let path = self.path(&format!(".lmstudio/server-logs/2026-09/2026-09-21.{s}.log"));
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                let mut file = fs::OpenOptions::new().create(true).append(true).open(path).unwrap();
                let response = json!({ "id": id, "model": "local", "choices": [],
                    "usage": { "prompt_tokens": 10 + n, "completion_tokens": 5, "total_tokens": 15 + n } });
                writeln!(file, "[2026-09-21 10:00:{:02}][INFO][local]\nFinal response: {response:#}", n % 60).unwrap();
            }
            "hermes" => {
                let db = self.database(".hermes/state.db",
                    "create table if not exists sessions (id text primary key, source text, model text, started_at real, ended_at real, message_count integer,
                     input_tokens integer, output_tokens integer, cache_read_tokens integer, cache_write_tokens integer, reasoning_tokens integer,
                     billing_provider text, estimated_cost_usd real, actual_cost_usd real);");
                db.execute("insert or replace into sessions values (?1, 'cli', 'coder', ?2, null, 1, ?3, 5, 0, 0, 0, 'acme', null, null)",
                    (&id, ms as f64 / 1_000.0, 10 + n as i64)).unwrap();
            }
            "grok" => self.append(".grok/logs/unified.jsonl",
                &[json!({ "ts": at, "pid": 1, "sid": "g", "msg": "model changed", "ctx": { "model": "grok-4.5" } })],
                &json!({ "ts": at, "pid": 1, "sid": "g", "msg": "shell.turn.inference_done", "ctx": { "loop_index": n,
                    "prompt_tokens": 10 + n, "cached_prompt_tokens": 1, "completion_tokens": 5, "reasoning_tokens": 0 } })),
            // In no group.
            "qwen" => self.append(&format!(".qwen/projects/p/chats/s{s}.jsonl"), &[], &json!({
                "type": "assistant", "sessionId": format!("s{s}"), "timestamp": at, "model": "qwen3-coder", "uuid": id,
                "usageMetadata": { "promptTokenCount": 10 + n, "candidatesTokenCount": 5, "thoughtsTokenCount": 0, "cachedContentTokenCount": 1 } })),
            _ => unreachable!("{tool}"),
        }
    }

    fn database(&self, relative: &str, schema: &str) -> rusqlite::Connection {
        let path = self.path(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = rusqlite::Connection::open(path).unwrap();
        db.execute_batch(schema).unwrap();
        db
    }

    /// Cut or delete one transcript of a tool.
    fn shrink(&mut self, directory: &str) {
        let mut files = Vec::new();
        list(&self.path(directory), &mut files);
        if files.is_empty() {
            return;
        }
        files.sort();
        let file = files[self.pick(files.len() as u64) as usize].clone();
        if self.pick(2) == 0 {
            return fs::remove_file(file).unwrap();
        }
        let text = fs::read_to_string(&file).unwrap();
        let keep = text.lines().count() / 2;
        let kept: String = text.lines().take(keep).map(|line| format!("{line}\n")).collect();
        fs::write(file, kept).unwrap();
    }
}

fn list(directory: &Path, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(directory).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            list(&path, files);
        } else {
            files.push(path);
        }
    }
}

const TOOLS: [&str; 11] = [
    "claude", "cc-mirror", "codex", "openclaw", "opencode", "pi", "zcode", "muse", "lmstudio", "hermes", "grok",
];

fn client(row: &str) -> String {
    let row: Value = serde_json::from_str(row).unwrap();
    row["client"].as_str().unwrap().to_string()
}

/// The group a row belongs to, by the patterns the reporter goes by.
fn group_of(fingerprints: &Value, client: &str) -> Option<String> {
    let groups = fingerprints["groups"].as_array().unwrap();
    let mut matching = groups.iter().filter(|group| {
        group["clients"].as_array().unwrap().iter().any(|pattern| {
            let pattern = pattern.as_str().unwrap();
            pattern.strip_suffix('*').map_or(client == pattern, |prefix| client.starts_with(prefix))
        })
    });
    let group = matching.next().map(|group| group["name"].as_str().unwrap().to_string());
    assert!(matching.next().is_none(), "{client} is in two groups");
    group
}

fn by_group(fingerprints: &Value, rows: Vec<String>) -> BTreeMap<Option<String>, Vec<String>> {
    let mut groups: BTreeMap<_, Vec<String>> = BTreeMap::new();
    for row in rows {
        groups.entry(group_of(fingerprints, &client(&row))).or_default().push(row);
    }
    groups
}

fn check(seed: u64) {
    let mut home = Home::new(seed);
    for tool in TOOLS.iter().chain(&["qwen"]).cycle().take(36) {
        home.edit(tool);
    }
    let mut before = home.fingerprints();
    let full = home.rows(&[]);
    let clients: BTreeSet<String> = full.iter().map(|row| client(row)).collect();
    for tool in TOOLS.iter().filter(|tool| **tool != "cc-mirror").chain(&["qwen", "cc-mirror/mirror"]) {
        assert!(clients.contains(*tool), "the fixture has no {tool} rows: {clients:?}");
    }
    assert!(full.iter().all(|row| !row.contains("\"model_id\":\"hf:")));
    let mut kept = by_group(&before, full);

    for round in 0..40 {
        for _ in 0..=home.pick(3) {
            if home.pick(4) == 0 {
                let directories = [".claude/projects", ".codex/sessions", ".openclaw/agents", ".pi/agent", ".zcode/projects", ".lmstudio/server-logs"];
                let directory = directories[home.pick(6) as usize];
                home.shrink(directory);
            } else {
                let tool = TOOLS[home.pick(TOOLS.len() as u64) as usize];
                home.edit(tool);
            }
        }
        let after = home.fingerprints();
        assert_eq!(after["common"], before["common"]);
        assert_eq!(after["other"], before["other"]);
        let changed: Vec<String> = after["groups"].as_array().unwrap().iter()
            .zip(before["groups"].as_array().unwrap())
            .filter(|(now, then)| now["fingerprint"] != then["fingerprint"])
            .map(|(now, _)| now["name"].as_str().unwrap().to_string())
            .collect();
        if !changed.is_empty() {
            let names = changed.join(",");
            let rows = home.rows(&["--groups", &names, "--expect-common", after["common"].as_str().unwrap()]);
            kept.retain(|group, _| group.as_ref().is_none_or(|group| !changed.contains(group)));
            for (group, rows) in by_group(&after, rows) {
                assert!(group.as_ref().is_some_and(|group| changed.contains(group)), "{group:?} was not asked for");
                kept.insert(group, rows);
            }
        }
        // Byte for byte and in the same order within each group.
        assert_eq!(by_group(&after, home.rows(&[])), kept, "seed {seed}, round {round}, changed {changed:?}");
        before = after;
    }
}

#[test]
fn grouped_scans_add_up_to_a_full_scan() {
    std::thread::scope(|scope| {
        for seed in 1..=4 {
            scope.spawn(move || check(seed));
        }
    });
}

#[test]
fn shared_inputs_and_ungrouped_tools_are_told_apart() {
    let mut home = Home::new(9);
    home.edit("claude");
    let before = home.fingerprints();
    home.edit("qwen");
    let after = home.fingerprints();
    assert_ne!(after["other"], before["other"]);
    assert_eq!(after["groups"], before["groups"]);

    // Priced differently from the rows kept: refused, with nothing on stdout.
    home.prices(2.0);
    let repriced = home.fingerprints();
    assert_ne!(repriced["common"], after["common"]);
    let output = home.run(&["--groups", "claude", "--expect-common", after["common"].as_str().unwrap()]);
    assert_eq!(output.status.code(), Some(3));
    assert!(output.stdout.is_empty());
    assert_eq!(home.rows(&["--groups", "claude", "--expect-common", repriced["common"].as_str().unwrap()]).len(), 1);

    // Neither half of the pair alone, nor a group this build does not know.
    for args in [&["--groups", "claude"][..], &["--expect-common", "x"], &["--groups", "claude,new", "--expect-common", "x"]] {
        assert_eq!(home.run(args).status.code(), Some(2), "{args:?}");
    }
}
