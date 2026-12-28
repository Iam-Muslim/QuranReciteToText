//! Downloads one file, with retries and time limits.

use super::*;

// ── Download helper ───────────────────────────────────────────────────────────

async fn download_binary_file_once<F>(
    client: &reqwest::Client,
    url: &str,
    destination_path: &Path,
    on_progress: &mut F,
) -> Result<(), String>
where
    F: FnMut(u64, Option<u64>),
{
    let response = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, client.get(url).send())
        .await
        .map_err(|_| format!("Timed out connecting to '{}'", url))?
        .map_err(|e| format!("Failed to download '{}': {}", url, e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Failed to download '{}': HTTP {}",
            url,
            response.status()
        ));
    }

    let total = response.content_length();
    let mut downloaded = 0u64;
    on_progress(0, total);

    let temp_path = destination_path.with_extension("download");
    let _ = tokio::fs::remove_file(&temp_path).await;

    let mut file = tokio::fs::File::create(&temp_path)
        .await
        .map_err(|e| format!("Failed to create file: {}", e))?;

    let mut response = response;
    let mut last_emit = Instant::now();
    use tokio::io::AsyncWriteExt;

    loop {
        let chunk_res = tokio::time::timeout(DOWNLOAD_CHUNK_TIMEOUT, response.chunk())
            .await
            .map_err(|_| {
                let _ = std::fs::remove_file(&temp_path);
                format!("Timed out reading data from '{}'", url)
            })?;

        let maybe_chunk = chunk_res.map_err(|e| {
            let _ = std::fs::remove_file(&temp_path);
            format!("Failed to read chunk from '{}': {}", url, e)
        })?;

        let Some(chunk) = maybe_chunk else {
            break;
        };

        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Failed to write chunk: {}", e))?;
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(150) {
            on_progress(downloaded, total);
            last_emit = Instant::now();
        }
    }

    file.flush()
        .await
        .map_err(|e| format!("Failed to flush: {}", e))?;
    drop(file);

    if downloaded == 0 {
        let _ = tokio::fs::remove_file(&temp_path).await;
        return Err(format!("Downloaded file from '{}' is empty", url));
    }

    if let Some(expected_total) = total {
        if downloaded < expected_total {
            let _ = tokio::fs::remove_file(&temp_path).await;
            return Err(format!(
                "Incomplete download from '{}' ({} of {} bytes)",
                url, downloaded, expected_total
            ));
        }
    }

    on_progress(downloaded, total.or(Some(downloaded)));

    if destination_path.exists() {
        let _ = tokio::fs::remove_file(destination_path).await;
    }

    tokio::fs::rename(&temp_path, destination_path)
        .await
        .map_err(|e| format!("Failed to rename temp download: {}", e))?;

    Ok(())
}

pub(super) async fn download_binary_file<F>(
    url: &str,
    destination_path: &Path,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, Option<u64>),
{
    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .user_agent("QuranRecite2Text/1.0")
        .build()
        .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

    let mut last_err = String::new();
    for attempt in 1..=DOWNLOAD_MAX_ATTEMPTS {
        match download_binary_file_once(&client, url, destination_path, &mut on_progress).await {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = err;
                if attempt < DOWNLOAD_MAX_ATTEMPTS {
                    tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                }
            }
        }
    }

    Err(last_err)
}
