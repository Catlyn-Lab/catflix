//! Catflix's native side: the window, plus two small network helpers the webview can't do itself.
//!
//! * `native_get` reads a page, JSON document, subtitle or media file the way a browser would.
//!   Some catalogues sit behind bot checks that refuse proxies, and a webview cannot set
//!   `User-Agent`, `Referer` or the client hints a media element sends.
//! * The `stream` scheme relays a video file with the referer its host insists on, passing the
//!   player's `Range` requests through so seeking works.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};


use serde::Serialize;
use tauri::http::{header, Request, Response, StatusCode};

/// Safari's own user agent: the hosts involved accept it and refuse imitations of Chrome.
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/// Hosts the helpers may reach. Anything else is refused, so the webview can't be used to fetch
/// arbitrary URLs.
/// The hosts from `.env` (see `build.rs`), fixed when the app is built.
const ALLOWED: &str = env!("CATFLIX_NATIVE_HOSTS");

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(std::time::Duration::from_secs(60))
            .build()
            .expect("HTTP client")
    })
}

fn allowed(url: &str) -> Result<reqwest::Url, String> {
    let parsed = reqwest::Url::parse(url).map_err(|_| "that address is not valid".to_string())?;
    let host = parsed.host_str().unwrap_or_default();
    let ok = parsed.scheme() == "https"
        && ALLOWED
            .split(',')
            .filter(|domain| !domain.is_empty())
            .any(|domain| host == domain || host.ends_with(&format!(".{domain}")));
    if ok {
        Ok(parsed)
    } else {
        Err(format!("{host} is not a Catflix source"))
    }
}

#[derive(Serialize)]
struct Page {
    status: u16,
    body: String,
    /// WordPress puts the result count in a header; it is passed on when present.
    total: Option<u64>,
}

/// Headers a browser sends for a subresource (a track or a media file) but not for a page.
/// Some drama hosts only hand out the real subtitle when all of them are there: without them
/// they answer a 30-second notice cue repeated for three hours.
fn subresource(request: reqwest::RequestBuilder, dest: &str) -> reqwest::RequestBuilder {
    request
        .header(header::ACCEPT_LANGUAGE, "en-US,en;q=0.9")
        .header("sec-ch-ua", "\"Chromium\";v=\"131\", \"Not_A Brand\";v=\"24\"")
        .header("sec-ch-ua-mobile", "?0")
        .header("sec-ch-ua-platform", "\"macOS\"")
        .header("sec-fetch-dest", dest)
        .header("sec-fetch-mode", "cors")
        .header("sec-fetch-site", "cross-site")
}

/// `kind`: `page` (default), `subtitle` or `media`; the last two are asked for like a player.
#[tauri::command]
async fn native_get(url: String, referer: Option<String>, kind: Option<String>) -> Result<Page, String> {
    let target = allowed(&url)?;
    let request = client().get(target);
    let mut request = match kind.as_deref() {
        Some("subtitle") => subresource(request, "track").header(header::ACCEPT, "*/*"),
        Some("media") => subresource(request, "video").header(header::ACCEPT, "*/*"),
        _ => request
            .header(header::ACCEPT, "text/html,application/json;q=0.9,*/*;q=0.8")
            .header(header::ACCEPT_LANGUAGE, "en-US,en;q=0.9"),
    };
    if let Some(referer) = referer {
        request = request.header(header::REFERER, referer);
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    let status = response.status().as_u16();
    let total = response
        .headers()
        .get("x-wp-total")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok());
    let body = response.text().await.map_err(|error| error.to_string())?;
    #[cfg(debug_assertions)]
    eprintln!(
        "[native_get] {status} {} ({} bytes)",
        url.chars().take(110).collect::<String>(),
        body.len()
    );
    Ok(Page {
        status,
        body,
        total,
    })
}

/// `stream://localhost/?url=<file>&referer=<site>` relays one media request.
///
/// The webview's media loader asks for many tiny ranges (often under 1 KB). Sending each one to
/// the host would mean a round trip per read, so the file is fetched in 2 MB blocks, kept in a
/// small cache, and every read is answered from there. The next block is fetched ahead.
async fn relay(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let failure = |status: StatusCode, text: &str| {
        Response::builder()
            .status(status)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(text.as_bytes().to_vec())
            .unwrap()
    };

    let query = request.uri().query().unwrap_or_default();
    let pairs: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes())
        .into_owned()
        .collect();
    let find = |name: &str| {
        pairs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let Some(url) = find("url") else {
        return failure(StatusCode::BAD_REQUEST, "missing url");
    };
    if let Err(error) = allowed(&url) {
        return failure(StatusCode::FORBIDDEN, &error);
    }
    let referer = find("referer");

    let (start, end) = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_range)
        .unwrap_or((0, None));
    let index = start / BLOCK;

    let first = match block(&url, referer.as_deref(), index).await {
        Ok(block) => block,
        Err(error) => {
            #[cfg(debug_assertions)]
            eprintln!("[stream] block {index} of {url} failed: {error}");
            return failure(StatusCode::BAD_GATEWAY, &error);
        }
    };
    let total = first.total;
    if start >= total {
        return Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::CONTENT_RANGE, format!("bytes */{total}"))
            .body(Vec::new())
            .unwrap();
    }

    // Answer exactly the bytes asked for, joining blocks where the range crosses an edge: the
    // macOS media loader does not ask again for a short answer, and audio goes missing if it gets
    // one. An open-ended request (`bytes=N-`) gets the rest of this block and the next.
    let last = match end {
        Some(end) => end.min(total - 1).min(start + MAX_ANSWER - 1),
        None => ((index + 2) * BLOCK - 1).min(total - 1),
    };
    let mut body = Vec::with_capacity((last - start + 1) as usize);
    let mut current = first;
    let mut position = start;
    let mut at = index;
    loop {
        let block_start = at * BLOCK;
        let block_last = block_start + current.bytes.len() as u64 - 1;
        let to = last.min(block_last);
        body.extend_from_slice(
            &current.bytes[(position - block_start) as usize..=(to - block_start) as usize],
        );
        if to >= last {
            break;
        }
        position = to + 1;
        at += 1;
        current = match block(&url, referer.as_deref(), at).await {
            Ok(block) => block,
            Err(error) => return failure(StatusCode::BAD_GATEWAY, &error),
        };
    }
    let last = start + body.len() as u64 - 1;

    // Read ahead: the block after this answer is usually wanted a moment later.
    let next = last / BLOCK + 1;
    if next * BLOCK < total {
        let (url, referer) = (url.clone(), referer.clone());
        tauri::async_runtime::spawn(async move {
            let _ = self::block(&url, referer.as_deref(), next).await;
        });
    }

    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Content-Length, Content-Range, Accept-Ranges",
        )
        .header(header::CONTENT_TYPE, current.content_type.as_str())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::CONTENT_RANGE,
            format!("bytes {start}-{last}/{total}"),
        )
        .body(body)
        .unwrap()
}

/// The longest single answer: a bounded request larger than this is answered in part.
const MAX_ANSWER: u64 = 16 * 1024 * 1024;
const BLOCK: u64 = 2 * 1024 * 1024;
/// About 96 MB: a few minutes of video either side of where the viewer is.
const KEEP: usize = 48;

#[derive(Clone)]
struct Block {
    bytes: Arc<Vec<u8>>,
    total: u64,
    content_type: Arc<String>,
}

type Slot = Arc<tokio::sync::OnceCell<Block>>;

/// Cached blocks by (file, index), oldest first, so the cache stays bounded.
fn cache() -> &'static Mutex<(HashMap<(String, u64), Slot>, VecDeque<(String, u64)>)> {
    static CACHE: OnceLock<Mutex<(HashMap<(String, u64), Slot>, VecDeque<(String, u64)>)>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new((HashMap::new(), VecDeque::new())))
}

/// One block of a file, fetched once even when several reads want it at the same time.
async fn block(url: &str, referer: Option<&str>, index: u64) -> Result<Block, String> {
    let key = (url.to_string(), index);
    let slot = {
        let mut guard = cache().lock().unwrap();
        let (slots, order) = &mut *guard;
        if let Some(slot) = slots.get(&key) {
            slot.clone()
        } else {
            let slot: Slot = Arc::new(tokio::sync::OnceCell::new());
            slots.insert(key.clone(), slot.clone());
            order.push_back(key.clone());
            while order.len() > KEEP {
                if let Some(old) = order.pop_front() {
                    slots.remove(&old);
                }
            }
            slot
        }
    };
    let result = slot
        .get_or_try_init(|| fetch_block(url, referer, index))
        .await
        .cloned();
    if result.is_err() {
        // Let the next read try again rather than remembering the failure.
        let mut guard = cache().lock().unwrap();
        guard.0.remove(&key);
    }
    result
}

async fn fetch_block(url: &str, referer: Option<&str>, index: u64) -> Result<Block, String> {
    let target = allowed(url)?;
    let mut upstream = subresource(client().get(target), "video").header(header::ACCEPT, "*/*").header(
        header::RANGE,
        format!("bytes={}-{}", index * BLOCK, (index + 1) * BLOCK - 1),
    );
    if let Some(referer) = referer {
        upstream = upstream.header(header::REFERER, referer);
        // With the client hints, the video hosts also want the page's origin, as a browser sends.
        if let Ok(parsed) = reqwest::Url::parse(referer) {
            upstream = upstream.header(header::ORIGIN, parsed.origin().ascii_serialization());
        }
    }
    let response = upstream.send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("the host answered {status}"));
    }
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("video/mp4")
        .to_string();
    // `bytes a-b/total` on a 206; a 200 means the host sent the whole file.
    let total_from_range = response
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.rsplit('/').next())
        .and_then(|value| value.parse::<u64>().ok());
    let bytes = response.bytes().await.map_err(|error| error.to_string())?;
    let (bytes, total) = if status == StatusCode::PARTIAL_CONTENT {
        (
            bytes.to_vec(),
            total_from_range.unwrap_or(index * BLOCK + bytes.len() as u64),
        )
    } else {
        // No range support: keep only the wanted block of the whole file.
        let total = bytes.len() as u64;
        let from = (index * BLOCK).min(total) as usize;
        let to = ((index + 1) * BLOCK).min(total) as usize;
        (bytes[from..to].to_vec(), total)
    };
    if bytes.is_empty() {
        return Err("the host sent nothing".to_string());
    }
    #[cfg(debug_assertions)]
    eprintln!(
        "[stream] block {index} ({} bytes of {total}) {url}",
        bytes.len()
    );
    Ok(Block {
        bytes: Arc::new(bytes),
        total,
        content_type: Arc::new(content_type),
    })
}

/// `bytes=a-b` or `bytes=a-` as (a, Some(b) / None).
fn parse_range(value: &str) -> Option<(u64, Option<u64>)> {
    let spec = value.strip_prefix("bytes=")?;
    let (start, end) = spec.split_once('-')?;
    let start = start.trim().parse().ok()?;
    let end = end.trim().parse().ok();
    Some((start, end))
}

/// Catflix's own server (`VITE_BACKEND_URL`), fixed when the app is built.
const BACKEND: &str = env!("CATFLIX_BACKEND");

/// What the player needs from an unlock: the signed playlist, its subtitles and duration.
#[derive(Serialize)]
pub struct Playable {
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    subtitles: Option<Vec<Subtitle>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    duration_secs: Option<u64>,
}

#[derive(Serialize)]
struct Subtitle {
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    lang: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
}

/// The page code that runs inside the hidden window, before the site's own scripts. It is the
/// app side of the playback session: open the gate, answer its check, redeem the claim, and leave
/// the result in `window.__CATFLIX_RESULT` for the command to pick up. Nothing of the site's own
/// player is drawn.
const PLAYBACK_SCRIPT: &str = r#"
(() => {
  const kind = window.__CATFLIX_KIND, slug = window.__CATFLIX_ID;
  const season = window.__CATFLIX_SEASON || 1, episode = window.__CATFLIX_EPISODE || 1;
  // The site answers the same API on its own origin, which is what its own player calls: no
  // cross-origin request, so nothing for WebKit to refuse.
  const api = location.origin + new URL(window.__CATFLIX_API).pathname.replace(/\/+$/, "");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let step = "start";
  const fail = (error) =>
    (window.__CATFLIX_RESULT = {
      state: "error",
      error: String((error && error.message) || error),
      step,
      page: location.href + " | " + document.title,
    });
  const json = async (response) => {
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || "the source answered " + response.status);
    return body;
  };
  const turnstileReady = async () => {
    for (let i = 0; i < 60; i++) {
      if (window.turnstile) return;
      if (i === 0) {
        const script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        document.head.append(script);
      }
      await sleep(250);
    }
    throw new Error("the source's check did not load");
  };
  const token = (siteKey) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const done = (value, error) => {
        if (settled) return;
        settled = true;
        error ? reject(error) : resolve(value);
      };
      const box = document.createElement("div");
      box.style.cssText = "position:fixed;left:-9999px;top:0;width:300px";
      document.body.append(box);
      setTimeout(() => done(null, new Error("the check timed out")), 70000);
      turnstile.render(box, {
        sitekey: siteKey,
        action: "play",
        language: "en",
        callback: (value) => done(value),
        "error-callback": (code) => done(null, new Error("the check failed: " + code)),
      });
    });
  (async () => {
    // Initialisation scripts run before the page has a document to add to.
    if (document.readyState === "loading") {
      await new Promise((resolve) => document.addEventListener("DOMContentLoaded", resolve, { once: true }));
    }
    step = "check";
    await turnstileReady();
    // Playback is keyed by the copy's own id; the app knows titles by their slug.
    step = "lookup";
    let id;
    if (kind === "episode") {
      const listing = await json(await fetch(api + "/series/" + encodeURIComponent(slug) + "/season/" + season, { credentials: "include" }));
      const found = ((listing.season && listing.season.episodes) || []).find((entry) => entry.episodeNumber === episode);
      if (!found) throw new Error("this episode is not listed");
      id = found.id;
    } else {
      id = (await json(await fetch(api + "/movies/" + encodeURIComponent(slug), { credentials: "include" }))).id;
    }
    step = "play-info";
    const info = await json(await fetch(api + "/watch/play-info/" + kind + "/" + id, { credentials: "include" }));
    if (info.kind !== "gate") throw new Error("the copy opened without a session");
    // A pre-roll: nothing can be claimed until it has run, so wait it out here.
    const wait = info.unlockAt - info.serverNow;
    if (wait > 0) await sleep(wait + 500);
    step = "check-token";
    // One check answer per claim; it stays good for a few minutes, so mint it once.
    const verificationToken = info.verification ? await token(info.verification.siteKey) : undefined;
    step = "claim";
    let claim = null;
    for (let attempt = 0; attempt < 20 && !claim; attempt++) {
      const answer = await json(await fetch(api + "/watch/session/claim", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ gateToken: info.gateToken, verificationToken }),
      }));
      if (answer.kind === "pending") {
        // The gate holds the claim back a little longer; ask again as it says to.
        await sleep(Math.min((answer.remainingMs || 2000) + 250, 6000));
        continue;
      }
      claim = answer.claim;
    }
    if (!claim) throw new Error("the copy would not open");
    step = "redeem";
    const opened = await json(await fetch(api + "/watch/session/redeem", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim, mode: "browser" }),
    }));
    if (!opened.url) throw new Error(opened.error || "the copy could not be opened");
    window.__CATFLIX_RESULT = {
      state: "opened",
      url: opened.url,
      subtitles: (opened.subtitles || []).map((entry) => ({ url: entry.path, lang: entry.lang, label: entry.label })),
      title: opened.title,
      durationSecs: opened.duration,
    };
  })().catch(fail);
})();
"#;

/// Unlock one copy of a film or episode and hand back its signed playlist.
///
/// Playback is gated by a Cloudflare check bound to the site's own host, so it is done the way
/// the site's own app does it: in a WebView on that host. The window is hidden and thrown away
/// after each unlock; a signed playlist lasts one session, so nothing is worth keeping.
#[tauri::command]
async fn unlock_playback<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    site: String,
    api: String,
    content_type: Option<String>,
    content_id: String,
    season: Option<u32>,
    episode: Option<u32>,
    media: Option<Vec<String>>,
) -> Result<Playable, String> {
    if reqwest::Url::parse(&site).is_err() || reqwest::Url::parse(&api).is_err() {
        return Err("the film source is not set".into());
    }
    let media: Vec<String> = media.unwrap_or_default();
    let kind = if content_type.as_deref() == Some("episode") { "episode" } else { "movie" };
    let page = if kind == "episode" {
        format!(
            "{site}/series/{content_id}/season/{}/episode/{}",
            season.unwrap_or(1),
            episode.unwrap_or(1)
        )
    } else {
        format!("{site}/movie/{content_id}")
    };
    let url = tauri::Url::parse(&page).map_err(|error| error.to_string())?;
    let label = format!(
        "playback{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or_default()
    );

    let window = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::External(url))
        .title("Catflix playback")
        .visible(false)
        .skip_taskbar(true)
        .focused(false)
        .initialization_script(&format!(
            "window.__CATFLIX_API = {}; window.__CATFLIX_KIND = {}; window.__CATFLIX_ID = {}; window.__CATFLIX_SEASON = {}; window.__CATFLIX_EPISODE = {};",
            serde_json::to_string(&api).unwrap_or_default(),
            serde_json::to_string(kind).unwrap_or_default(),
            serde_json::to_string(&content_id).unwrap_or_default(),
            season.unwrap_or(1),
            episode.unwrap_or(1)
        ))
        .initialization_script(PLAYBACK_SCRIPT)
        .build()
        .map_err(|error| error.to_string())?;

    // Poll the answer: the page leaves it in a variable, and reading it needs no IPC permission
    // (which a remote page would not hold).
    let answer = Arc::new(Mutex::new(None));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(95);
    while answer.lock().unwrap().is_none() && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        let slot = answer.clone();
        let _ = window.eval_with_callback("JSON.stringify(window.__CATFLIX_RESULT || null)", move |value| {
            if value != "null" && !value.is_empty() {
                // The page's answer is a JSON string, handed over JSON-encoded once more.
                let parsed = serde_json::from_str::<serde_json::Value>(&value).ok().and_then(|outer| match outer {
                    serde_json::Value::String(inner) => serde_json::from_str(&inner).ok(),
                    other => Some(other),
                });
                if let Some(parsed) = parsed.filter(|value| !value.is_null()) {
                    *slot.lock().unwrap() = Some(parsed);
                }
            }
        });
    }
    let result = answer.lock().unwrap().take();

    let Some(message) = result else {
        let _ = window.destroy();
        return Err("the source was too slow to open this copy".into());
    };
    let _ = window.destroy();
    if message["state"] != "opened" {
        #[cfg(debug_assertions)]
        eprintln!("[unlock] {message}");
        return Err(message["error"].as_str().unwrap_or("the copy could not be opened").to_string());
    }
    let url = message["url"].as_str().unwrap_or_default().to_string();
    let trusted = reqwest::Url::parse(&url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_lowercase))
        .is_some_and(|host| media.iter().any(|domain| host == *domain || host.ends_with(&format!(".{domain}"))));
    if !trusted {
        #[cfg(debug_assertions)]
        eprintln!("[unlock] refused {} (media hosts: {media:?})", url.chars().take(60).collect::<String>());
        return Err("the copy came from an unexpected address".into());
    }
    Ok(Playable {
        url,
        subtitles: message["subtitles"].as_array().map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    Some(Subtitle {
                        url: entry["url"].as_str()?.to_string(),
                        lang: entry["lang"].as_str().map(str::to_string),
                        label: entry["label"].as_str().map(str::to_string),
                    })
                })
                .collect()
        }),
        title: message["title"].as_str().map(str::to_string),
        duration_secs: message["durationSecs"].as_u64(),
    })
}

/// Open a page of Catflix's server in the system browser: Google sign-in happens there. The
/// opener plugin does it on every platform, Android included (where `open`/`xdg-open` don't exist).
#[tauri::command]
fn open_external(app: tauri::AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let parsed = reqwest::Url::parse(&url).map_err(|_| "that address is not valid".to_string())?;
    let backend = reqwest::Url::parse(BACKEND).map_err(|_| "no Catflix server is set".to_string())?;
    if parsed.origin() != backend.origin() {
        return Err("only Catflix's own pages open in the browser".into());
    }
    app.opener()
        .open_url(parsed.as_str(), None::<&str>)
        .map_err(|error| error.to_string())
}

/// The app's configuration and assets, generated once (the macro may appear only once per crate).
fn context() -> tauri::Context {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![native_get, open_external, unlock_playback])
        .setup(|app| {
            // Development: `CATFLIX_SELFTEST_ROUTE=/watch/movie/<slug>` opens that page in the main
            // window and prints what the player shows, and how many windows are open, every 5 s.
            #[cfg(debug_assertions)]
            if let Ok(route) = std::env::var("CATFLIX_SELFTEST_ROUTE") {
                use tauri::Manager;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(6)).await;
                    let Some(main) = handle.get_webview_window("main") else { return };
                    let _ = main.eval(format!("location.hash = {}", serde_json::to_string(&route).unwrap_or_default()));
                    for tick in 1..=24 {
                        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                        let windows = handle.webview_windows().len();
                        let _ = main.eval_with_callback(
                            "JSON.stringify(location.hash + ' | ' + (document.querySelector('.player, .opening, main') || document.body).innerText.replace(/\\s+/g, ' ').slice(0, 150) + ' | video t=' + ((document.querySelector('video') || {}).currentTime || 0))",
                            move |value| eprintln!("[route {:>3}s] windows={windows} {value}", tick * 5),
                        );
                    }
                    std::process::exit(0);
                });
            }
            // Development self-test: `CATFLIX_SELFTEST_MOVIE=<slug> npm run tauri dev` unlocks
            // that film once, prints the outcome and quits (macOS wants the real event loop).
            #[cfg(debug_assertions)]
            if let Ok(movie) = std::env::var("CATFLIX_SELFTEST_MOVIE") {
                let handle = app.handle().clone();
                let site = option_env!("VITE_MOVIE_SITE").unwrap_or_default().to_string();
                let api = option_env!("VITE_MOVIE_API").unwrap_or_default().to_string();
                let media = std::env::var("CATFLIX_SELFTEST_MEDIA").ok().map(|value| value.split(',').map(str::to_string).collect());
                tauri::async_runtime::spawn(async move {
                    let site = std::env::var("CATFLIX_SELFTEST_SITE").unwrap_or(site);
                    let api = std::env::var("CATFLIX_SELFTEST_API").unwrap_or(api);
                    let episode = std::env::var("CATFLIX_SELFTEST_EPISODE").ok().and_then(|value| value.parse().ok());
                    let kind = episode.map(|_| "episode".to_string());
                    match unlock_playback(handle, site, api, kind, movie, episode.map(|_| 1), episode, media).await {
                        Ok(playable) => eprintln!(
                            "[selftest] OPENED {} {} subtitles",
                            playable.url,
                            playable.subtitles.as_ref().map(Vec::len).unwrap_or(0)
                        ),
                        Err(error) => eprintln!("[selftest] FAILED {error}"),
                    }
                    std::process::exit(0);
                });
            }
            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("stream", |_context, request, responder| {
            tauri::async_runtime::spawn(async move {
                responder.respond(relay(request).await);
            });
        })
        .run(context())
        .expect("error while running Catflix");
}

#[cfg(test)]
mod live {
    use super::*;

    fn setting(name: &str) -> String {
        std::env::var(name).unwrap_or_else(|_| panic!("set {name} to run the live test"))
    }

    /// Hits the real sources. Run with the source settings exported, e.g.
    /// `CATFLIX_TEST_JSON=… CATFLIX_TEST_PAGE=… CATFLIX_TEST_VIDEO=… CATFLIX_TEST_REFERER=… cargo test -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn sources_answer() {
        let referer = setting("CATFLIX_TEST_REFERER");
        let json = native_get(setting("CATFLIX_TEST_JSON"), Some(referer.clone()), None).await.unwrap();
        println!("json {} total={:?}", json.status, json.total);
        assert_eq!(json.status, 200);

        let page = native_get(setting("CATFLIX_TEST_PAGE"), None, None).await.unwrap();
        println!("page {} {} bytes", page.status, page.body.len());
        assert_eq!(page.status, 200);

        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("url", &setting("CATFLIX_TEST_VIDEO"))
            .append_pair("referer", &referer)
            .finish();
        let uri = format!("stream://localhost/?{query}");
        let response = relay(Request::builder().uri(&uri).header(header::RANGE, "bytes=0-").body(Vec::new()).unwrap()).await;
        println!("relay {} {} bytes", response.status(), response.body().len());
        assert_eq!(response.status(), 206);
        assert_eq!(&response.body()[4..8], b"ftyp");

        // Tiny reads, as the webview makes them, come from the cached block, also across an edge.
        for offset in [1000u64, 900_000, 2 * 1024 * 1024 - 300] {
            let request = Request::builder()
                .uri(&uri)
                .header(header::RANGE, format!("bytes={offset}-{}", offset + 799))
                .body(Vec::new())
                .unwrap();
            assert_eq!(relay(request).await.body().len(), 800);
        }

        assert!(native_get("https://example.com/".into(), None, None).await.is_err());
    }
}
