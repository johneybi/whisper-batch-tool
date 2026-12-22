use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Output, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

pub fn command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command
}

pub struct ManagedChild {
    pub child: Child,
    #[cfg(windows)]
    job: windows_sys::Win32::Foundation::HANDLE,
}

// A process handle and job object are safe to use across the capture control thread.
#[cfg(windows)]
unsafe impl Send for ManagedChild {}

impl ManagedChild {
    pub fn spawn(command: &mut Command) -> Result<Self> {
        let mut child = command
            .spawn()
            .with_context(|| format!("Could not launch {:?}", command.get_program()))?;
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::{Foundation::CloseHandle, System::JobObjects::*};
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(std::io::Error::last_os_error().into());
                }
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &limits as *const _ as _,
                    std::mem::size_of_val(&limits) as u32,
                ) == 0
                    || AssignProcessToJobObject(job, child.as_raw_handle().cast()) == 0
                {
                    let error = std::io::Error::last_os_error();
                    CloseHandle(job);
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(error.into());
                }
                return Ok(Self { child, job });
            }
        }
        #[cfg(not(windows))]
        Ok(Self { child })
    }

    pub fn finish(&mut self, input: Option<&[u8]>, timeout: Duration) -> Result<ExitStatus> {
        if let Some(mut stdin) = self.child.stdin.take() {
            if let Some(input) = input {
                let _ = stdin.write_all(input);
                let _ = stdin.flush();
            }
        }
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.child.try_wait()? {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                self.child.kill()?;
                return Ok(self.child.wait()?);
            }
            thread::sleep(Duration::from_millis(30));
        }
    }
}

impl Drop for ManagedChild {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.job);
        }
    }
}

pub fn output(command: &mut Command, stop: &AtomicBool, timeout: Duration) -> Result<Output> {
    output_with_progress(command, stop, timeout, None)
}

pub fn output_with_progress(
    command: &mut Command,
    stop: &AtomicBool,
    timeout: Duration,
    mut on_stderr: Option<Box<dyn FnMut(&str) + Send>>,
) -> Result<Output> {
    command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    let mut process = ManagedChild::spawn(command)?;
    let mut stdout = process
        .child
        .stdout
        .take()
        .context("Missing child stdout")?;
    let stderr = process
        .child
        .stderr
        .take()
        .context("Missing child stderr")?;
    let reader = thread::spawn(move || {
        let mut data = Vec::new();
        stdout.read_to_end(&mut data).map(|_| data)
    });
    let errors = thread::spawn(move || -> std::io::Result<Vec<u8>> {
        let mut data = Vec::new();
        let mut reader = BufReader::new(stderr);
        loop {
            let mut line = Vec::new();
            if reader.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            if let Some(callback) = &mut on_stderr {
                callback(&String::from_utf8_lossy(&line));
            }
            data.extend(line);
        }
        Ok(data)
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = process.child.try_wait()? {
            break status;
        }
        if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
            drop(process);
            let _ = reader.join();
            let _ = errors.join();
            bail!(if stop.load(Ordering::Acquire) {
                "Canceled"
            } else {
                "Native command timed out"
            });
        }
        thread::sleep(Duration::from_millis(30));
    };
    let stdout = reader
        .join()
        .map_err(|_| anyhow!("Output reader failed"))??;
    let stderr = errors
        .join()
        .map_err(|_| anyhow!("Error reader failed"))??;
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

pub fn checked_output(
    command: &mut Command,
    stop: &AtomicBool,
    timeout: Duration,
) -> Result<Output> {
    let out = output(command, stop, timeout)?;
    if !out.status.success() {
        bail!(
            "{}",
            String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(2000)
                .collect::<String>()
        );
    }
    Ok(out)
}

pub fn atomic_write(path: &Path, data: impl AsRef<[u8]>) -> Result<()> {
    let temporary = path.with_file_name(format!(
        ".{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    fs::write(&temporary, data)?;
    if let Err(error) = fs::rename(&temporary, path) {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    Ok(())
}

pub fn wav_duration(path: &Path) -> Result<f64> {
    let reader = hound::WavReader::open(path)?;
    Ok(reader.duration() as f64 / reader.spec().sample_rate as f64)
}

pub fn wav_pcm(path: &Path) -> Result<Vec<f32>> {
    let mut reader = hound::WavReader::open(path)?;
    let spec = reader.spec();
    if spec.channels != 1
        || spec.sample_rate != 16000
        || spec.bits_per_sample != 16
        || spec.sample_format != hound::SampleFormat::Int
    {
        bail!("Expected 16 kHz mono 16-bit PCM WAV");
    }
    reader
        .samples::<i16>()
        .map(|v| Ok(v? as f32 / 32768.0))
        .collect()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppInput {
    pub pid: u32,
    pub window_id: String,
    pub process_started: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppWindow {
    #[serde(flatten)]
    pub input: AppInput,
    pub app: String,
    pub title: String,
}

#[cfg(windows)]
fn identity(pid: u32) -> Option<(String, String)> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME},
        System::Threading::*,
    };
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut created: FILETIME = std::mem::zeroed();
        let mut exited = created;
        let mut kernel = created;
        let mut user = created;
        let mut name = vec![0u16; 32768];
        let mut size = name.len() as u32;
        let valid = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) != 0
            && QueryFullProcessImageNameW(handle, 0, name.as_mut_ptr(), &mut size) != 0;
        CloseHandle(handle);
        if !valid {
            return None;
        }
        let stamp = (created.dwHighDateTime as u64) << 32 | created.dwLowDateTime as u64;
        let name = PathBuf::from(String::from_utf16_lossy(&name[..size as usize]));
        Some((
            stamp.to_string(),
            name.file_name()?.to_string_lossy().into_owned(),
        ))
    }
}

#[cfg(windows)]
pub fn app_windows() -> Result<Vec<AppWindow>> {
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM},
        UI::WindowsAndMessaging::*,
    };
    unsafe extern "system" fn visit(hwnd: HWND, data: LPARAM) -> i32 {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let length = GetWindowTextLengthW(hwnd);
        if length <= 0 {
            return 1;
        }
        let mut text = vec![0u16; length as usize + 1];
        let read = GetWindowTextW(hwnd, text.as_mut_ptr(), text.len() as i32);
        if read <= 0 {
            return 1;
        }
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if let Some((process_started, app)) = identity(pid) {
            let title: String = String::from_utf16_lossy(&text[..read as usize])
                .chars()
                .take(200)
                .collect();
            if !title.trim().is_empty() {
                let result = &mut *(data as *mut Vec<AppWindow>);
                result.push(AppWindow {
                    input: AppInput {
                        pid,
                        window_id: (hwnd as usize).to_string(),
                        process_started,
                    },
                    app,
                    title,
                });
            }
        }
        1
    }
    let mut result: Vec<AppWindow> = Vec::new();
    if unsafe { EnumWindows(Some(visit), &mut result as *mut _ as LPARAM) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    result.sort_by_key(|window| (window.app.to_lowercase(), window.title.to_lowercase()));
    Ok(result)
}

#[cfg(not(windows))]
pub fn app_windows() -> Result<Vec<AppWindow>> {
    Ok(Vec::new())
}

pub fn resolve_window(input: &AppInput) -> Result<AppWindow> {
    app_windows()?
        .into_iter()
        .find(|w| {
            w.input.pid == input.pid
                && w.input.window_id == input.window_id
                && w.input.process_started == input.process_started
        })
        .context("선택한 앱 창이 닫혔거나 프로세스가 변경되었습니다. 새로고침하세요.")
}

#[cfg(windows)]
pub fn source_exists(input: &AppInput, video: bool) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    if !identity(input.pid).is_some_and(|(created, _)| created == input.process_started) {
        return false;
    }
    if video {
        let Ok(hwnd) = input.window_id.parse::<usize>() else {
            return false;
        };
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd as _, &mut pid);
        }
        return pid == input.pid;
    }
    true
}
#[cfg(not(windows))]
pub fn source_exists(_: &AppInput, _: bool) -> bool {
    false
}

pub fn ffmpeg() -> Command {
    command(if cfg!(windows) {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    })
}
