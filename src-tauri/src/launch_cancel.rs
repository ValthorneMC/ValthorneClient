use std::future::Future;
use tokio::sync::watch;

/// What a command answers when the user cancelled it. The frontend stays quiet about it.
pub(crate) const CANCELLED: &str = "LAUNCH_CANCELLED";

/// Newest cancelled launch. Launch ids only grow, so a cancel that arrives before
/// its download command has started is still honoured.
#[derive(Default)]
pub struct LaunchCancel(watch::Sender<u64>);

impl LaunchCancel {
    pub(crate) fn cancel(&self, launch_id: u64) {
        self.0.send_modify(|newest| *newest = (*newest).max(launch_id));
    }

    /// Runs `work`, dropping it (and every download it owns) if the launch is cancelled.
    pub(crate) async fn run<T>(
        &self,
        launch_id: Option<u64>,
        work: impl Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let Some(launch_id) = launch_id else {
            return work.await;
        };
        let mut newest = self.0.subscribe();
        tokio::select! {
            biased;
            _ = newest.wait_for(|cancelled| *cancelled >= launch_id) => Err(CANCELLED.to_string()),
            result = work => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[tokio::test]
    async fn cancel_drops_the_running_work_and_its_temp_file() {
        let path = std::env::temp_dir().join(format!("valthorne-cancel-{}", uuid::Uuid::new_v4()));
        let cancel = Arc::new(LaunchCancel::default());
        let worker = {
            let (cancel, path) = (cancel.clone(), path.clone());
            tokio::spawn(async move {
                cancel
                    .run(Some(5), async move {
                        std::fs::write(&path, b"partial").unwrap();
                        let _temp = crate::utils::Discard::new(path);
                        std::future::pending::<Result<(), String>>().await
                    })
                    .await
            })
        };
        while !path.exists() {
            tokio::task::yield_now().await;
        }
        cancel.cancel(5);
        assert_eq!(worker.await.unwrap(), Err(CANCELLED.to_string()));
        assert!(!path.exists());
    }

    #[tokio::test]
    async fn early_cancel_stops_that_launch_but_not_the_next_one() {
        let cancel = LaunchCancel::default();
        cancel.cancel(10);
        let early = cancel.run(Some(10), async { panic!("must not start") as Result<(), String> }).await;
        assert_eq!(early, Err(CANCELLED.to_string()));
        assert_eq!(cancel.run(Some(11), async { Ok(1) }).await, Ok(1));
        assert_eq!(cancel.run(None, async { Ok(2) }).await, Ok(2));
    }

    // The real downloader against a local server that stalls halfway through the file
    #[tokio::test]
    async fn cancelling_a_real_download_leaves_nothing_behind() {
        use std::io::{Read, Write};
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/file", server.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let _ = socket.read(&mut [0; 1024]);
            socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100000\r\n\r\n").unwrap();
            socket.write_all(&[7; 4096]).unwrap();
            // Returns once the client hangs up
            let _ = socket.read(&mut [0; 1]);
        });
        let dir = std::env::temp_dir().join(format!("valthorne-download-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("asset.bin");

        let cancel = Arc::new(LaunchCancel::default());
        let worker = {
            let (cancel, target) = (cancel.clone(), target.clone());
            tokio::spawn(async move {
                let client = reqwest::Client::new();
                cancel
                    .run(Some(1), crate::instances::download_file_checked(&client, &url, &target, None))
                    .await
            })
        };
        // Only that the temp file exists: Windows reports a stale size for a file still being written
        let started = |dir: &std::path::Path| std::fs::read_dir(dir).unwrap().count() > 0;
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !started(&dir) {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the download never started writing");
        cancel.cancel(1);
        assert_eq!(worker.await.unwrap(), Err(CANCELLED.to_string()));
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while std::fs::read_dir(&dir).unwrap().count() > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a partial file was left");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
