//! burn-events — burn's D2 export seam (see AGENTS.md in the burn repo).
//!
//! Calls tokscale-core's public unified-message pipeline (the same entry the
//! tokscale TUI uses) and writes one JSON object per line to stdout: the
//! already-normalized, priced `UnifiedMessage` plus burn's timezone evidence
//! (`source_offset_minutes`, `source_timezone`) and `cache_savings`. Everything else is the
//! upstream serde shape on purpose — when the intended upstream
//! `tokscale events --jsonl` export lands, burn's reporter parses it with the
//! same schema and this binary becomes disposable.
//!
//! Stdout is data, stderr is a human summary. Records whose timestamp is not
//! a positive epoch-ms value are skipped and counted on stderr: burn buckets
//! by UTC instant, and a record without one cannot be ordered.
//!
//! Prices come from the lists tokscale keeps in its cache directory (LiteLLM,
//! OpenRouter, models.dev). A scan prices from those copies without waiting for
//! the network; `--refresh-pricing` downloads the expired ones and is meant to
//! run beside the scans (see `scan_pricing` for when a scan still downloads).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::future::Future;
use std::io::{BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tokscale_core::pricing::{cache, litellm, models_dev, openrouter, ModelPricing, PricingService};
use tokscale_core::scanner::{scan_all_clients_with_scanner_settings, ScanResult, ScannerSettings};
use tokscale_core::sessions::synthetic::normalize_synthetic_gateway_fields;
use tokscale_core::{paths, ClientId, LocalParseOptions, UnifiedMessage, WorkspaceLabeler};

const USAGE: &str = "burn-events — emit tokscale UnifiedMessage records as JSONL (burn D2 seam)

Usage: burn-events [--since-ms <epoch-ms>]
       burn-events --groups <name,...> --expect-common <fingerprint>
       burn-events --refresh-pricing
       burn-events --fingerprint
       burn-events --fingerprints
       burn-events --capabilities
       burn-events --version

stdout: one JSON object per line. stderr: scan summary.

--fingerprints prints one JSON object with a fingerprint per scan group: tools
whose rows can be re-read without the others. --groups emits the rows of those
groups only, and exits 3 without rows when anything all groups share (prices,
settings, timezone) no longer matches --expect-common: scan everything then.

--refresh-pricing downloads the price lists older than an hour and exits 1 if
any of them failed. Set BURN_PRICING=cached on scans when something runs it
regularly: they then use the cached lists however old they are.";

const LITELLM_LIST: &str = "pricing-litellm.json";
const OPENROUTER_LIST: &str = "pricing-openrouter.json";
const MODELS_DEV_LIST: &str = "pricing-models-dev.json";
const PRICE_LISTS: [&str; 3] = [LITELLM_LIST, OPENROUTER_LIST, MODELS_DEV_LIST];

/// How old a list may be before a scan nobody refreshes prices for (an older
/// reporter, a run by hand) downloads it itself, the way every scan used to.
const UNATTENDED_MAX_AGE_SECS: u64 = 24 * 3600;
/// How long a first scan without any list waits before it goes on unpriced.
/// The reporter kills a scan at 90 seconds, and with it every event.
const FIRST_DOWNLOAD_WAIT: Duration = Duration::from_secs(45);

#[derive(Serialize)]
struct ExportRow<'a> {
    #[serde(flatten)]
    msg: &'a UnifiedMessage,
    source_offset_minutes: i32,
    source_timezone: Option<String>,
    /// USD this message's prompt caching saved; null when it has no API rate.
    cache_savings: Option<f64>,
}

/// What prompt caching saved on one message at API rates: the same request
/// with every cached token (read or written) billed as ordinary input, minus
/// its estimate as it happened. Net of cache-write premiums, so a message that
/// only fills the cache is negative. Both sides go through tokscale's own
/// estimate, so aliases, tiers and service-tier multipliers agree with `cost`.
///
/// `None` means there is no rate to compare against: local and free models, a
/// model the catalogs don't know, a row without a published cache rate, or
/// conflicting model evidence. Never reported as zero savings.
fn cache_savings(pricing: &PricingService, msg: &UnifiedMessage) -> Option<f64> {
    let cached = msg.tokens.cache_read.max(0) + msg.tokens.cache_write.max(0);
    if cached == 0 {
        return Some(0.0);
    }
    if msg.model_attribution_conflicted {
        return None;
    }
    let actual = pricing.estimate_message(msg);
    let mut uncached = msg.clone();
    uncached.tokens.input = msg.tokens.input.max(0).saturating_add(cached);
    uncached.tokens.cache_read = 0;
    uncached.tokens.cache_write = 0;
    uncached.tokens.cache_write_1h = 0;
    let full = pricing.estimate_message(&uncached);
    // Both sides must come from the same price row. `coverage` is not the test
    // here: it is tokscale's stricter leaderboard gate, and also rejects rows
    // whose estimate burn already shows as the message's cost.
    let (Some(row), Some(full_row)) = (&actual.selected, &full.selected) else {
        return None;
    };
    let published = |rate: Option<f64>| rate.is_some_and(|rate| rate.is_finite() && rate >= 0.0);
    let rates = &row.pricing;
    // An unpublished cache rate is estimated as free, which would count the
    // whole input price as saved.
    let comparable = row.source == full_row.source
        && row.matched_key == full_row.matched_key
        && full.cost > 0.0
        && rates.input_cost_per_token.is_some_and(|rate| rate.is_finite() && rate > 0.0)
        && (msg.tokens.cache_read <= 0 || published(rates.cache_read_input_token_cost))
        && (msg.tokens.cache_write <= 0
            || published(rates.cache_creation_input_token_cost)
            || published(rates.cache_creation_input_token_cost_above_1hr));
    comparable.then_some(full.cost - actual.cost)
}

#[derive(Serialize)]
struct Capabilities<'a> {
    protocol: u8,
    tokscale_version: &'a str,
    capabilities: [&'a str; 4],
}

fn capabilities() -> Capabilities<'static> {
    Capabilities {
        protocol: 2,
        tokscale_version: env!("CARGO_PKG_VERSION"),
        capabilities: ["fingerprint-v1", "cache-savings-v1", "pricing-refresh-v1", "scan-groups-v1"],
    }
}

/// AGENTS.md (D2): for sources tokscale leaves without a dedup_key, derive
/// `v1:<client>:<session_id>:<source_ts_ms>:<ordinal>` deterministically.
/// Ordinals are content-sorted positions within the session, so the key set
/// is stable no matter what order the parallel parser returned. Late-arriving
/// older messages can shift later ordinals — acceptable for the (currently
/// empty) set of parsers that emit no dedup_key, and identical duplicate rows
/// only trade their ordinals between themselves.
fn derive_missing_dedup_keys(messages: &mut [UnifiedMessage]) {
    let mut missing: BTreeMap<(String, String), Vec<usize>> = BTreeMap::new();
    for (i, msg) in messages.iter().enumerate() {
        if msg.dedup_key.as_deref().is_none_or(str::is_empty) {
            missing
                .entry((msg.client.clone(), msg.session_id.clone()))
                .or_default()
                .push(i);
        }
    }
    for indices in missing.values() {
        let mut sorted = indices.clone();
        sorted.sort_by(|&a, &b| content_cmp(&messages[a], &messages[b]));
        for (ord, i) in sorted.into_iter().enumerate() {
            let key = {
                let m = &messages[i];
                format!(
                    "v1:{}:{}:{}:{}",
                    m.client,
                    m.session_id,
                    m.timestamp,
                    ord + 1
                )
            };
            messages[i].dedup_key = Some(key);
        }
    }
}

fn content_cmp(a: &UnifiedMessage, b: &UnifiedMessage) -> Ordering {
    a.timestamp
        .cmp(&b.timestamp)
        .then_with(|| a.client.cmp(&b.client))
        .then_with(|| a.model_id.cmp(&b.model_id))
        .then_with(|| a.provider_id.cmp(&b.provider_id))
        .then_with(|| a.tokens.input.cmp(&b.tokens.input))
        .then_with(|| a.tokens.output.cmp(&b.tokens.output))
        .then_with(|| a.tokens.cache_read.cmp(&b.tokens.cache_read))
        .then_with(|| a.tokens.cache_write.cmp(&b.tokens.cache_write))
        .then_with(|| a.tokens.reasoning.cmp(&b.tokens.reasoning))
        .then_with(|| a.cost.total_cmp(&b.cost))
        .then_with(|| a.duration_ms.cmp(&b.duration_ms))
        .then_with(|| a.message_count.cmp(&b.message_count))
        .then_with(|| a.is_turn_start.cmp(&b.is_turn_start))
        .then_with(|| a.agent.cmp(&b.agent))
        .then_with(|| a.session_title.cmp(&b.session_title))
        .then_with(|| a.workspace_key.cmp(&b.workspace_key))
}

fn main() {
    let mut since_ms: Option<i64> = None;
    let mut fingerprint = false;
    let mut fingerprints = false;
    let mut groups: Option<Vec<ScanGroup>> = None;
    let mut expect_common: Option<String> = None;
    let mut refresh = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--version" => {
                println!("burn-events {}", env!("CARGO_PKG_VERSION"));
                return;
            }
            "--capabilities" => {
                println!(
                    "{}",
                    serde_json::to_string(&capabilities()).expect("serialize capabilities")
                );
                return;
            }
            "-h" | "--help" => {
                eprintln!("{USAGE}");
                return;
            }
            "--fingerprint" => fingerprint = true,
            "--fingerprints" => fingerprints = true,
            "--groups" => {
                groups = args
                    .next()
                    .and_then(|names| names.split(',').map(scan_group).collect());
                if groups.is_none() {
                    eprintln!("--groups needs known group names\n{USAGE}");
                    std::process::exit(2);
                }
            }
            "--expect-common" => expect_common = args.next(),
            "--refresh-pricing" => refresh = true,
            "--since-ms" => match args.next().and_then(|v| v.parse::<i64>().ok()) {
                Some(value) => since_ms = Some(value),
                None => {
                    eprintln!("--since-ms needs an epoch-ms integer\n{USAGE}");
                    std::process::exit(2);
                }
            },
            other => {
                eprintln!("unknown argument: {other}\n{USAGE}");
                std::process::exit(2);
            }
        }
    }

    if groups.is_some() != expect_common.is_some() {
        eprintln!("--groups and --expect-common go together\n{USAGE}");
        std::process::exit(2);
    }
    if fingerprint || fingerprints {
        let result = if fingerprints {
            group_fingerprints()
        } else {
            source_fingerprint()
        };
        match result {
            Ok(value) => {
                println!("{value}");
                return;
            }
            Err(err) => {
                eprintln!("[burn-events] fingerprint failed: {err}");
                std::process::exit(1);
            }
        }
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let result = rt.block_on(async {
        if refresh {
            refresh_pricing().await.map(|()| true)
        } else {
            run(since_ms, groups.zip(expect_common)).await
        }
    });
    // An abandoned first download may still sit in a name lookup, which
    // dropping the runtime would wait for.
    rt.shutdown_background();
    match result {
        Ok(true) => {}
        Ok(false) => {
            eprintln!("[burn-events] prices, settings or timezone changed: scan everything");
            std::process::exit(SHARED_INPUTS_CHANGED);
        }
        Err(err) => {
            eprintln!("[burn-events] fatal: {err}");
            std::process::exit(1);
        }
    }
}

/// Seconds since a cached list was downloaded; `None` when it is missing,
/// unreadable or stamped in the future, which tokscale refuses to load too.
/// Only the head is read: the lists are megabytes, and tokscale writes the
/// timestamp first.
fn list_age_secs(path: &Path, now_secs: u64) -> Option<u64> {
    let mut head = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(64)
        .read_to_end(&mut head)
        .ok()?;
    let head = String::from_utf8_lossy(&head);
    let digits = head.strip_prefix("{\"timestamp\":")?;
    let digits = &digits[..digits.find(|c: char| !c.is_ascii_digit())?];
    now_secs.checked_sub(digits.parse().ok()?)
}

/// Whether a scan may price from the cached lists alone. Attended (something
/// refreshes them beside the scans): any list will do, whatever its age, since
/// waiting here cannot bring a newer one sooner. Otherwise all three must be
/// younger than a day, so prices still move without a refresher.
fn cache_suffices(ages: &[Option<u64>], attended: bool) -> bool {
    if attended {
        ages.iter().any(Option::is_some)
    } else {
        ages.iter()
            .all(|age| age.is_some_and(|age| age <= UNATTENDED_MAX_AGE_SECS))
    }
}

/// Prices for one scan, from disk whenever the cached lists suffice.
/// `get_or_init` alone would re-download every list older than an hour first
/// and hold back all events until that ends, up to 90 seconds on a network
/// that accepts connections and then says nothing.
async fn scan_pricing(attended: bool) -> Result<Arc<PricingService>, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    let ages = PRICE_LISTS.map(|name| list_age_secs(&cache::get_cache_path(name), now));
    if cache_suffices(&ages, attended) {
        if let Some(pricing) = PricingService::load_cached_any_age() {
            return Ok(Arc::new(pricing));
        }
    }
    if !attended {
        return PricingService::get_or_init().await;
    }
    match tokio::time::timeout(FIRST_DOWNLOAD_WAIT, PricingService::get_or_init()).await {
        Ok(pricing) => pricing,
        Err(_) => {
            eprintln!("[burn-events] price lists are still downloading; this scan goes on without them");
            // Whatever did arrive is on disk; the refresh brings the rest.
            tokscale_core::network::go_offline();
            PricingService::get_or_init().await
        }
    }
}

type PriceList = HashMap<String, ModelPricing>;

/// Download the expired price lists. Each is saved on its own as it arrives,
/// atomically, so one that hangs, fails or is killed costs the others nothing
/// and only it is tried again next time.
async fn refresh_pricing() -> Result<(), String> {
    let (litellm, openrouter, models_dev) = tokio::join!(
        refresh_list(LITELLM_LIST, litellm::load_cached_any_age, litellm::fetch()),
        refresh_list(OPENROUTER_LIST, openrouter::load_cached_any_age, openrouter::fetch_all_mapped()),
        refresh_list(MODELS_DEV_LIST, models_dev::load_cached_any_age, models_dev::fetch()),
    );
    let failures: Vec<String> = [litellm, openrouter, models_dev]
        .into_iter()
        .filter_map(Result::err)
        .collect();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!("price refresh failed: {}", failures.join("; ")))
    }
}

async fn refresh_list(
    name: &str,
    load: fn() -> Option<PriceList>,
    fetch: impl Future<Output = Result<PriceList, String>>,
) -> Result<(), String> {
    let path = cache::get_cache_path(name);
    let modified = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    let (before, old) = (modified(&path), load());
    fetch.await.map_err(|err| format!("{name}: {err}"))?;
    // tokscale only warns when it cannot save. Such a list would be downloaded
    // again on every call while scans keep the old prices.
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    if list_age_secs(&path, now).is_none_or(|age| age > 3600) {
        return Err(format!("{name}: downloaded but could not be saved"));
    }
    if let (Some(before), Some(old)) = (before, old) {
        keep_mtime_if_unchanged(&path, before, &old, load);
    }
    Ok(())
}

/// Lists are rewritten on every download, mostly with the same prices. The
/// fingerprint goes by modification time, so an unchanged list gets its old
/// one back and does not cost a full rescan.
fn keep_mtime_if_unchanged(
    path: &Path,
    before: SystemTime,
    old: &PriceList,
    load: impl FnOnce() -> Option<PriceList>,
) {
    // Opened before the comparison: if another process replaces the list in
    // between, this handle is the replaced file and the new one keeps its time.
    let Ok(file) = std::fs::OpenOptions::new().write(true).open(path) else {
        return;
    };
    let same = load().is_some_and(|new| {
        matches!(
            (serde_json::to_value(old), serde_json::to_value(&new)),
            (Ok(old), Ok(new)) if old == new
        )
    });
    if same {
        // Failing only costs that rescan.
        let _ = file.set_modified(before);
    }
}

/// Emits every row, or only those of `only`'s groups. `Ok(false)`: nothing was
/// emitted, because the shared inputs no longer have the expected fingerprint
/// and rows of the other groups would not agree with these.
async fn run(
    since_ms: Option<i64>,
    only: Option<(Vec<ScanGroup>, String)>,
) -> Result<bool, String> {
    let started = Instant::now();
    let attended = std::env::var("BURN_PRICING").is_ok_and(|value| value == "cached");
    let pricing = scan_pricing(attended).await?;

    let scanner_settings = load_scanner_settings();
    // Checked after loading both: `get_or_init` itself may have just
    // downloaded new price lists.
    if let Some((_, expected)) = &only {
        if common_fingerprint()? != *expected {
            return Ok(false);
        }
    }
    let grouped = only.is_some();

    let options = LocalParseOptions {
        // Same env-root overrides the tokscale CLI honors by default (CLI
        // main.rs: env roots are on whenever no --home is pinned).
        use_env_roots: true,
        scanner_settings,
        clients: only.map(|(groups, _)| {
            groups
                .iter()
                .flat_map(|(_, clients)| clients.iter())
                .map(|client| client.as_str().to_string())
                .collect()
        }),
        ..LocalParseOptions::default()
    };
    let mut messages =
        tokscale_core::parse_local_unified_messages_with_pricing(options, Some(&pricing)).await?;
    let total = messages.len();
    if grouped {
        // tokscale's last step on a full scan. It skips this one when clients
        // are named without "synthetic", and naming that reads every tool.
        for msg in &mut messages {
            let raw = msg.model_id.clone();
            normalize_synthetic_gateway_fields(&mut msg.model_id, &mut msg.provider_id);
            msg.preserve_pricing_model(&raw);
        }
    }
    derive_missing_dedup_keys(&mut messages);

    // The labeler is the same core helper the TUI/report use to resolve a
    // workspace key to a display label (filesystem probes live on this
    // machine — the phone cannot do this).
    let zone = iana_time_zone::get_timezone().ok();
    let mut labeler = WorkspaceLabeler::default();
    for msg in &mut messages {
        if msg.workspace_label.is_none() {
            if let Some(key) = msg.workspace_key.as_deref() {
                msg.workspace_label = Some(labeler.label(key));
            }
        }
    }

    let stdout = std::io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let mut emitted = 0usize;
    let mut skipped = 0usize;
    for msg in &messages {
        if msg.timestamp <= 0 {
            skipped += 1;
            continue;
        }
        if let Some(since) = since_ms {
            if msg.timestamp < since {
                continue;
            }
        }
        use chrono::TimeZone;
        let source_offset_minutes = chrono::Local
            .timestamp_millis_opt(msg.timestamp)
            .single()
            .map(|t| t.offset().local_minus_utc() / 60)
            .unwrap_or(0);
        let row = ExportRow {
            msg,
            source_offset_minutes,
            source_timezone: zone.clone(),
            cache_savings: cache_savings(&pricing, msg),
        };
        serde_json::to_writer(&mut out, &row).map_err(|e| format!("serialize: {e}"))?;
        out.write_all(b"\n").map_err(|e| format!("write: {e}"))?;
        emitted += 1;
    }
    out.flush().map_err(|e| format!("flush: {e}"))?;

    eprintln!(
        "[burn-events] {emitted} record(s) written, {skipped} skipped (no timestamp), {total} scanned in {:?}",
        started.elapsed()
    );
    Ok(true)
}

/// Tools a rescan may read on their own. Two things make that safe, and both
/// were checked in tokscale's parse pipeline: a group's rows depend on no other
/// group's files, and no other lane emits rows under its clients. OpenClaw runs
/// Codex and mirrors its turns, so tokscale settles those two against each other
/// and they form one group.
///
/// Everything not listed is `other` and always costs a full scan: tools with
/// ties that are not worth splitting (Copilot, Devin, Antigravity, MiMo,
/// Codebuff), tools nobody has checked yet, and any a pin bump adds.
/// `tests/groups.rs` compares grouped scans with full ones.
const SCAN_GROUPS: [(&str, &[ClientId]); 9] = [
    ("claude", &[ClientId::Claude]),
    ("codex", &[ClientId::Codex, ClientId::OpenClaw]),
    ("opencode", &[ClientId::OpenCode]),
    ("pi", &[ClientId::Pi]),
    ("zcode", &[ClientId::Zcode]),
    ("muse", &[ClientId::Muse]),
    ("lmstudio", &[ClientId::LmStudio]),
    ("hermes", &[ClientId::Hermes]),
    ("grok", &[ClientId::Grok]),
];

type ScanGroup = (&'static str, &'static [ClientId]);

fn scan_group(name: &str) -> Option<ScanGroup> {
    SCAN_GROUPS.into_iter().find(|(group, _)| *group == name)
}

/// The `client` values a group's rows carry; a trailing `*` matches any rest.
fn row_clients(clients: &[ClientId]) -> Vec<&'static str> {
    let mut names: Vec<_> = clients.iter().map(|client| client.as_str()).collect();
    if clients.contains(&ClientId::Claude) {
        // Claude Code variants, told apart by name.
        names.push("cc-mirror/*");
    }
    names
}

/// Exit status of a grouped scan whose shared inputs moved.
const SHARED_INPUTS_CHANGED: i32 = 3;

/// The files every tool's rows come from, split by scan group.
struct Sources {
    /// In `SCAN_GROUPS` order.
    groups: Vec<Vec<PathBuf>>,
    /// Belonging to no group: a change here needs a full scan.
    other: Vec<PathBuf>,
}

fn sources() -> Result<Sources, String> {
    let home = tokscale_core::get_home_dir_string(&None)?;
    let settings = load_scanner_settings();
    // Exhaustive on purpose (no `..`): a pin bump that adds a source kind must
    // fail to compile here, or that source's edits would never refresh rows.
    let ScanResult {
        files,
        opencode_dbs,
        copilot_desktop_db,
        copilot_session_store_db,
        synthetic_db,
        kilo_db,
        hermes_db,
        goose_db,
        zed_db,
        kiro_db,
        crush_dbs,
        zcode_db,
        cherrystudio_db,
        openclaw_dbs,
        micode_dbs,
        opencode_json_dir,
        devin_dbs,
        copilot_vscode_sessions,
    } = scan_all_clients_with_scanner_settings(&home, &[], true, &settings);

    let mut sources = Sources {
        groups: vec![Vec::new(); SCAN_GROUPS.len()],
        other: Vec::new(),
    };
    for (client, files) in ClientId::iter().zip(files) {
        sources.of(client).extend(files);
    }
    sources.of(ClientId::OpenCode).extend(opencode_dbs);
    sources.of(ClientId::OpenCode).extend(opencode_json_dir);
    sources.of(ClientId::Hermes).extend(hermes_db);
    sources.of(ClientId::Zcode).extend(zcode_db);
    sources.of(ClientId::OpenClaw).extend(openclaw_dbs);
    let other = &mut sources.other;
    other.extend(copilot_desktop_db);
    other.extend(copilot_session_store_db);
    other.extend(synthetic_db);
    other.extend(kilo_db);
    other.extend(goose_db);
    other.extend(zed_db);
    other.extend(kiro_db);
    other.extend(crush_dbs.into_iter().map(|source| source.db_path));
    other.extend(cherrystudio_db);
    other.extend(micode_dbs);
    other.extend(devin_dbs);
    other.extend(copilot_vscode_sessions);
    Ok(sources)
}

impl Sources {
    fn of(&mut self, client: ClientId) -> &mut Vec<PathBuf> {
        match SCAN_GROUPS
            .iter()
            .position(|(_, clients)| clients.contains(&client))
        {
            Some(group) => &mut self.groups[group],
            None => &mut self.other,
        }
    }
}

/// Cheap change detector for `--fingerprint`: hashes the metadata (size,
/// mtime) of every source tokscale would scan plus the settings and pricing
/// files, so the reporter can reuse a snapshot without re-parsing.
fn source_fingerprint() -> Result<String, String> {
    let Sources { groups, other } = sources()?;
    let mut paths: Vec<PathBuf> = groups.into_iter().flatten().collect();
    paths.extend(other);
    // Scanner behavior and pricing affect normalized rows even when transcript
    // files are unchanged. Their cache/config files are therefore sources too.
    paths.extend(config_sources(&paths::get_config_dir(), &paths::get_cache_dir()));
    fingerprint_paths(&paths)
}

/// What every group's rows share: parser version, timezone, settings, prices.
fn common_fingerprint() -> Result<String, String> {
    fingerprint_paths(&config_sources(
        &paths::get_config_dir(),
        &paths::get_cache_dir(),
    ))
}

#[derive(Serialize)]
struct GroupFingerprint {
    name: &'static str,
    clients: Vec<&'static str>,
    fingerprint: String,
}

/// `--fingerprints`: the same detector, told apart by what has to be read again.
fn group_fingerprints() -> Result<String, String> {
    #[derive(Serialize)]
    struct Fingerprints {
        common: String,
        other: String,
        groups: Vec<GroupFingerprint>,
    }
    // Before the sources, so a list replaced meanwhile shows as a change.
    let common = common_fingerprint()?;
    let sources = sources()?;
    let groups = SCAN_GROUPS
        .iter()
        .zip(&sources.groups)
        .map(|((name, clients), paths)| {
            Ok(GroupFingerprint {
                name,
                clients: row_clients(clients),
                fingerprint: fingerprint_paths(paths)?,
            })
        })
        .collect::<Result<_, String>>()?;
    let fingerprints = Fingerprints {
        common,
        other: fingerprint_paths(&sources.other)?,
        groups,
    };
    serde_json::to_string(&fingerprints).map_err(|err| err.to_string())
}

/// Files outside the transcripts that change priced output: scanner settings,
/// the user's own price overrides, and the three price lists tokscale keeps in
/// its cache directory (not beside the settings, where an earlier version of
/// this probe looked and so never saw a price refresh).
fn config_sources(config_dir: &std::path::Path, cache_dir: &std::path::Path) -> Vec<PathBuf> {
    let mut sources = vec![
        config_dir.join("settings.json"),
        config_dir.join("custom-pricing.json"),
    ];
    for name in PRICE_LISTS {
        sources.push(cache_dir.join(name));
    }
    sources
}

fn fingerprint_paths(paths: &[PathBuf]) -> Result<String, String> {
    let mut expanded = Vec::with_capacity(paths.len() * 2);
    for path in paths {
        expanded.push(path.clone());
        // Active SQLite changes can live only in the WAL; hashing the main DB
        // metadata alone would incorrectly classify those rows as unchanged.
        let wal = PathBuf::from(format!("{}-wal", path.to_string_lossy()));
        if wal.exists() {
            expanded.push(wal);
        }
    }
    expanded.sort_unstable();
    expanded.dedup();

    let mut hash = Sha256::new();
    // The version is bumped when the export itself gains or changes a field.
    // A parser pin or timezone change can alter normalized output with no
    // transcript metadata change. Keep those inputs in the generation so a
    // phone never suppresses the required correction scan.
    hash.update(b"burn-source-fingerprint-v2");
    hash.update(env!("CARGO_PKG_VERSION").as_bytes());
    hash.update(
        iana_time_zone::get_timezone()
            .unwrap_or_default()
            .as_bytes(),
    );
    for path in expanded {
        let Ok(metadata) = std::fs::metadata(&path) else {
            continue;
        };
        let modified_ns = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        hash.update(path.to_string_lossy().as_bytes());
        hash.update([0]);
        hash.update(metadata.len().to_le_bytes());
        hash.update(modified_ns.to_le_bytes());
        hash.update([u8::from(metadata.is_dir())]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// Scanner settings live on the `scanner` key of tokscale's settings.json;
/// unreadable or absent config degrades to defaults, exactly like the CLI.
fn load_scanner_settings() -> ScannerSettings {
    let path = paths::get_config_dir().join("settings.json");
    let Ok(text) = std::fs::read_to_string(&path) else {
        return ScannerSettings::default();
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(&text) else {
        return ScannerSettings::default();
    };
    value
        .get("scanner")
        .cloned()
        .map(serde_json::from_value::<ScannerSettings>)
        .unwrap_or_else(|| Ok(ScannerSettings::default()))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{
        cache_savings, cache_suffices, capabilities, config_sources, fingerprint_paths,
        keep_mtime_if_unchanged, list_age_secs,
    };
    use std::collections::HashMap;
    use tokscale_core::pricing::{ModelPricing, PricingService};
    use tokscale_core::{TokenBreakdown, UnifiedMessage};
    use std::io::Write;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn fingerprint_changes_when_a_source_grows() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("burn-events-fingerprint-{nonce}"));
        std::fs::write(&path, b"one").unwrap();
        let first = fingerprint_paths(std::slice::from_ref(&path)).unwrap();
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        file.write_all(b"-two").unwrap();
        file.sync_all().unwrap();
        let second = fingerprint_paths(std::slice::from_ref(&path)).unwrap();
        std::fs::remove_file(path).unwrap();
        assert_ne!(first, second);
    }

    #[test]
    fn fingerprint_sees_price_lists_and_custom_pricing() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let config = std::env::temp_dir().join(format!("burn-events-config-{nonce}"));
        let cache = config.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        let sources = config_sources(&config, &cache);
        let empty = fingerprint_paths(&sources).unwrap();
        // Each file tokscale prices from must move the fingerprint, where
        // tokscale actually keeps it.
        let mut seen = vec![empty];
        for path in [
            cache.join("pricing-litellm.json"),
            cache.join("pricing-openrouter.json"),
            cache.join("pricing-models-dev.json"),
            config.join("custom-pricing.json"),
            config.join("settings.json"),
        ] {
            std::fs::write(&path, b"{}").unwrap();
            let next = fingerprint_paths(&sources).unwrap();
            assert!(!seen.contains(&next), "{} did not change the fingerprint", path.display());
            seen.push(next);
        }
        std::fs::remove_dir_all(config).unwrap();
    }

    #[test]
    fn advertises_the_fingerprint_fast_path() {
        let value = serde_json::to_value(capabilities()).unwrap();
        assert_eq!(value["protocol"], 2);
        assert_eq!(value["capabilities"][0], "fingerprint-v1");
        assert_eq!(value["capabilities"][1], "cache-savings-v1");
        assert_eq!(value["capabilities"][2], "pricing-refresh-v1");
        assert_eq!(value["capabilities"][3], "scan-groups-v1");
    }

    fn temp_file(name: &str) -> std::path::PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("burn-events-{name}-{nonce}"))
    }

    #[test]
    fn scans_wait_for_prices_only_without_a_usable_cache() {
        const DAY: u64 = 86_400;
        let (hour, week) = (Some(3_700), Some(7 * DAY));
        // Something refreshes prices beside the scan: never wait for a newer list.
        assert!(cache_suffices(&[week, week, week], true));
        assert!(cache_suffices(&[None, None, week], true));
        assert!(!cache_suffices(&[None, None, None], true));
        // Nobody does (an older reporter): a day of grace, then download.
        assert!(cache_suffices(&[hour, hour, Some(DAY)], false));
        assert!(!cache_suffices(&[hour, hour, Some(DAY + 1)], false));
        assert!(!cache_suffices(&[hour, None, hour], false));
    }

    #[test]
    fn list_age_comes_from_the_file_tokscale_writes() {
        let path = temp_file("age");
        assert_eq!(list_age_secs(&path, 5_000), None);
        let list = tokscale_core::pricing::cache::CachedData {
            timestamp: 1_000,
            data: HashMap::from([("acme/m", rates(4.0, None, None))]),
        };
        std::fs::write(&path, serde_json::to_string(&list).unwrap()).unwrap();
        assert_eq!(list_age_secs(&path, 5_000), Some(4_000));
        // Clock set back behind the download: tokscale will not load it.
        assert_eq!(list_age_secs(&path, 999), None);
        std::fs::write(&path, "{\"timestamp\":1").unwrap();
        assert_eq!(list_age_secs(&path, 5_000), None);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn a_refresh_with_the_same_prices_does_not_move_the_fingerprint() {
        let path = temp_file("same-prices");
        let old = HashMap::from([
            ("acme/a".to_string(), rates(4.0, Some(0.4), None)),
            ("acme/b".to_string(), rates(2.0, None, None)),
        ]);
        let mut changed = old.clone();
        changed.insert("acme/b".to_string(), rates(3.0, None, None));
        std::fs::write(&path, b"list 1").unwrap();
        let before = UNIX_EPOCH + std::time::Duration::from_secs(1_790_000_000);
        let set_old = || {
            let file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
            file.set_modified(before).unwrap();
        };
        set_old();
        let print = || fingerprint_paths(std::slice::from_ref(&path)).unwrap();
        let first = print();
        std::fs::write(&path, b"list 2").unwrap();
        keep_mtime_if_unchanged(&path, before, &old, || Some(old.clone()));
        assert_eq!(print(), first);
        std::fs::write(&path, b"list 3").unwrap();
        keep_mtime_if_unchanged(&path, before, &old, || Some(changed));
        assert_ne!(print(), first);
        std::fs::remove_file(path).unwrap();
    }

    /// USD per million tokens; None is a rate the catalog does not publish.
    fn rates(input: f64, read: Option<f64>, write: Option<f64>) -> ModelPricing {
        ModelPricing {
            input_cost_per_token: Some(input / 1e6),
            output_cost_per_token: Some(10.0 / 1e6),
            cache_read_input_token_cost: read.map(|rate| rate / 1e6),
            cache_creation_input_token_cost: write.map(|rate| rate / 1e6),
            ..Default::default()
        }
    }

    fn savings(model: &str, cache_read: i64, cache_write: i64) -> Option<f64> {
        let service = PricingService::new(
            HashMap::from([
                ("acme/cached".to_string(), rates(4.0, Some(0.4), Some(5.0))),
                ("acme/free".to_string(), rates(0.0, Some(0.0), Some(0.0))),
                ("acme/no-cache-rate".to_string(), rates(4.0, None, None)),
            ]),
            HashMap::new(),
        );
        let msg = UnifiedMessage::new(
            "opencode",
            model,
            "acme",
            "session",
            1_790_000_000_000,
            TokenBreakdown {
                input: 1_000,
                output: 500,
                cache_read,
                cache_write,
                cache_write_1h: 0,
                reasoning: 0,
            },
            0.0,
        );
        cache_savings(&service, &msg)
    }

    fn close(actual: Option<f64>, expected: f64) {
        let actual = actual.expect("priced");
        assert!((actual - expected).abs() < 1e-9, "{actual} != {expected}");
    }

    #[test]
    fn cache_savings_compare_cached_tokens_with_the_full_input_rate() {
        // 100k reads at $0.40/M instead of $4/M.
        close(savings("cached", 100_000, 0), 0.36);
        // Writing costs a premium over plain input, so a fill alone is a loss.
        close(savings("cached", 0, 100_000), -0.1);
        close(savings("cached", 100_000, 100_000), 0.26);
        close(savings("cached", 0, 0), 0.0);
    }

    #[test]
    fn cache_savings_are_unpriced_rather_than_zero_without_a_rate() {
        assert_eq!(savings("free", 100_000, 0), None);
        assert_eq!(savings("no-cache-rate", 100_000, 0), None);
        assert_eq!(savings("my-local-finetune", 100_000, 0), None);
        // Nothing was cached, so nothing needs a rate.
        close(savings("my-local-finetune", 0, 0), 0.0);
    }
}
