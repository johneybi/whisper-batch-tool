mod automation;
mod capture;
mod config;
mod file_worker;
mod nano;
mod personalization;
mod quality;
mod server;
mod session;
mod store;
mod vocabulary;
mod whisper;
use native_common::native;

fn main() {
    if let Err(error) = run() {
        eprintln!("{error:#}");
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    let config = config::Config::load()?;
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|v| v == "nano-smoke") {
        let mut nano = nano::Nano::load(&config)?;
        let stop = std::sync::atomic::AtomicBool::new(false);
        let segments = nano.transcribe(
            std::path::Path::new(
                args.get(1)
                    .ok_or_else(|| anyhow::anyhow!("WAV path required"))?,
            ),
            args.get(2).map(String::as_str).unwrap_or("ko"),
            &stop,
        )?;
        println!("{}", serde_json::to_string(&segments)?);
        return Ok(());
    }
    if args
        .first()
        .is_some_and(|v| v == "serve" || v == "serve-websub")
    {
        let port = args
            .iter()
            .position(|v| v == "--port")
            .and_then(|i| args.get(i + 1))
            .map(String::as_str)
            .unwrap_or(if args[0] == "serve-websub" {
                "8766"
            } else {
                "8765"
            })
            .parse::<u16>()?;
        if args[0] == "serve-websub" {
            return server::serve_websub(config, port);
        }
        return server::serve(config, port);
    }
    if let Some(command) = args.first() {
        return file_worker::run(&config, command);
    }
    anyhow::bail!("Command required")
}
