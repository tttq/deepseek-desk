// DeepSeek 桌面客户端：以原生窗口加载 https://chat.deepseek.com/
// 「工作台」能力（本地 Agent）：AI 通过页面注入的指令块（function call），
// 对用户选定的工作目录做文件增删改查/搜索（沙箱限制在该目录内），
// 并可执行命令（cmd，cwd=工作目录，带超时与输出上限）

use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::State;

/// 注入到网页的脚本：
/// 1. 把 target="_blank" 链接和 window.open 交给系统默认浏览器打开，避免点击外部链接无响应
/// 2. 调用失败时回退为在当前窗口内跳转
const LINK_SCRIPT: &str = r#"
(function () {
  'use strict';
  function openExternal(url) {
    if (!/^https?:/i.test(url)) return false;
    var t = window.__TAURI__;
    var invoke = t && t.core && t.core.invoke ? t.core.invoke : null;
    if (invoke) {
      invoke('plugin:opener|open_url', { url: url }).catch(function () {
        window.location.href = url;
      });
      return true;
    }
    return false;
  }
  var nativeOpen = window.open;
  window.open = function (url) {
    if (url && openExternal(url)) return null;
    return nativeOpen ? nativeOpen.apply(window, arguments) : null;
  };
  document.addEventListener(
    'click',
    function (e) {
      var el = e.target && e.target.closest ? e.target.closest('a[target="_blank"]') : null;
      if (el && el.href && openExternal(el.href)) e.preventDefault();
    },
    true
  );
})();
"#;

/// 工作台 UI 注入脚本（悬浮面板 + 指令块扫描执行 + 结果自动回传）
const WORKSPACE_UI_JS: &str = include_str!("workspace_ui.js");

/* ---------------- IPC 安全令牌 ----------------
 * 远程页面（chat.deepseek.com）自身也持有 Tauri invoke 权限，
 * 若其 JS 被 XSS 注入可直接调用 fs_exec 任意执行命令。
 * 启动时生成随机 token，仅通过初始化脚本交给注入的workspace_ui.js
 * （读取后立即删除全局属性），所有敏感命令校验 token 才放行。
 */

static IPC_TOKEN: OnceLock<String> = OnceLock::new();

fn gen_token() -> &'static str {
    IPC_TOKEN.get_or_init(|| {
        // RandomState 每进程随机种子（SipHash），无需额外依赖即可得到随机串
        use std::hash::{BuildHasher, Hasher};
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        h.write_u64(now);
        h.write(&std::process::id().to_le_bytes());
        format!("{:016x}", h.finish())
    })
}

fn verify_token(token: &str) -> Result<(), String> {
    match IPC_TOKEN.get() {
        Some(t) if t == token => Ok(()),
        _ => Err("无效调用来源（token 校验失败）".to_string()),
    }
}

/* ---------------- 工作区状态 ---------------- */

#[derive(Default)]
struct WorkspaceState {
    root: Mutex<Option<PathBuf>>,
    /// 正在执行的命令 pid（供「中止」用）
    running_pid: Mutex<Option<u32>>,
    /// 环境信息缓存（10 分钟）
    env_cache: Mutex<Option<(std::time::Instant, EnvInfo)>>,
}

fn get_root(state: &WorkspaceState) -> Result<PathBuf, String> {
    state
        .root
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "尚未选择工作目录".to_string())
}

/// 展示用路径（去掉 Windows canonicalize 产生的 \\?\ 前缀）
fn display(p: &Path) -> String {
    p.to_string_lossy().trim_start_matches(r"\\?\").to_string()
}

/// 把相对路径安全地拼接到工作目录内：
/// 拒绝绝对路径、.. 越界；存在时做 canonicalize 前缀校验
fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let rel = rel.trim().replace('\\', "/");
    if rel.is_empty() || rel == "." {
        return Ok(root.to_path_buf());
    }
    if rel.starts_with('/') {
        return Err(format!("禁止使用绝对路径：{rel}"));
    }
    let mut segs = Vec::new();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err("路径中不允许出现 ..".to_string());
        }
        segs.push(seg);
    }
    if segs.is_empty() {
        return Ok(root.to_path_buf());
    }
    let mut full = root.to_path_buf();
    for seg in segs {
        full.push(seg);
    }
    // 存在的路径做一次前缀校验，进一步防御符号链接等绕过
    if let Ok(c) = full.canonicalize() {
        if !c.starts_with(root) {
            return Err("路径越界（超出工作目录）".to_string());
        }
        return Ok(c);
    }
    Ok(full)
}

/* ---------------- 操作协议 ---------------- */

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Op {
    List { path: Option<String> },
    Read { path: String },
    Write { path: String, content: String },
    Append { path: String, content: String },
    Mkdir { path: String },
    Delete { path: String },
    Rename { path: String, to: String },
    Search { path: Option<String>, query: String, glob: Option<String> },
    Copy { path: String, to: String },
    Edit { path: String, find: String, replace: String, all: Option<bool> },
    Info { path: String },
    Exec { cmd: String, timeout_ms: Option<u64> },
    Tree { path: Option<String>, max_entries: Option<usize> },
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum OpOutcome {
    List { entries: Vec<FileEntry> },
    Read { text: String, truncated: bool, size: u64 },
    Done { detail: String },
    Search { hits: Vec<SearchHit>, truncated: bool },
    Info { is_dir: bool, size: u64, modified: i64, created: i64, readonly: bool },
    Exec { stdout: String, stderr: String, code: Option<i32>, timed_out: bool, truncated: bool },
    Tree { lines: Vec<String>, truncated: bool },
}

#[derive(Serialize)]
struct FileEntry {
    name: String,
    path: String,
    is_dir: bool,
    size: u64,
}

#[derive(Serialize)]
struct SearchHit {
    path: String,
    line: usize,
    text: String,
}

/* ---------------- 环境信息 / 审计日志 ---------------- */

#[derive(Serialize, Clone)]
struct ToolFound {
    name: String,
    found: bool,
}

#[derive(Serialize, Clone)]
struct EnvInfo {
    os: String,
    arch: String,
    tools: Vec<ToolFound>,
}

/// 审计日志行（JSON Lines，落盘到 app_data_dir/logs/agent.log）
#[derive(Serialize, Deserialize)]
struct LogLine {
    t: u64, // 毫秒时间戳
    op: String,
    ok: bool,
    detail: String,
}

/// 审计日志路径（目录不存在则创建）
fn audit_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("logs");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("agent.log"))
}

/// 追加一条审计日志（超过 2MB 轮转为 agent.old.log 保留一份）
fn audit(app: &tauri::AppHandle, op: &str, ok: bool, detail: &str) {
    let t = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let line = serde_json::json!({ "t": t, "op": op, "ok": ok, "detail": detail });
    let Ok(p) = audit_path(app) else { return };
    if let Ok(md) = fs::metadata(&p) {
        if md.len() > 2_000_000 {
            let _ = fs::rename(&p, p.with_extension("old.log"));
        }
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&p) {
        let _ = writeln!(f, "{line}");
    }
}

/// 审计用操作描述（不含文件内容）
fn op_desc(op: &Op) -> String {
    match op {
        Op::List { path } => format!("list {}", path.clone().unwrap_or_else(|| ".".into())),
        Op::Read { path } => format!("read {path}"),
        Op::Write { path, .. } => format!("write {path}"),
        Op::Append { path, .. } => format!("append {path}"),
        Op::Mkdir { path } => format!("mkdir {path}"),
        Op::Delete { path } => format!("delete {path}"),
        Op::Rename { path, to } => format!("rename {path} -> {to}"),
        Op::Search { path, query, .. } => {
            format!("search \"{query}\" in {}", path.clone().unwrap_or_else(|| ".".into()))
        }
        Op::Copy { path, to } => format!("copy {path} -> {to}"),
        Op::Edit { path, .. } => format!("edit {path}"),
        Op::Info { path } => format!("info {path}"),
        Op::Exec { cmd, .. } => format!("exec {cmd}"),
        Op::Tree { path, .. } => format!("tree {}", path.clone().unwrap_or_else(|| ".".into())),
    }
}

/// 审计用结果摘要
fn outcome_detail(o: &OpOutcome) -> String {
    match o {
        OpOutcome::Done { detail } => detail.clone(),
        OpOutcome::Read { size, .. } => format!("已读取 {size} 字节"),
        OpOutcome::List { entries } => format!("{} 项", entries.len()),
        OpOutcome::Search { hits, .. } => format!("{} 处匹配", hits.len()),
        OpOutcome::Info { is_dir, size, .. } => {
            format!("{} {} 字节", if *is_dir { "目录" } else { "文件" }, size)
        }
        OpOutcome::Exec { code, stdout, timed_out, .. } => {
            let s: String = stdout.chars().take(200).collect();
            format!("exit={code:?} timed_out={timed_out} out={s}")
        }
        OpOutcome::Tree { lines, .. } => format!("{} 行", lines.len()),
    }
}

/// 探测命令是否存在于 PATH（CREATE_NO_WINDOW 防黑框）
fn which_tool(name: &str) -> bool {
    let mut c = std::process::Command::new("cmd");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.raw_arg(format!("/C where {name} >nul 2>nul"));
        c.creation_flags(0x0800_0000);
    }
    #[cfg(not(windows))]
    {
        c.args(["-c", &format!("command -v {name}")]);
    }
    matches!(c.output(), Ok(o) if o.status.success())
}

fn is_ignored_name(name: &str) -> bool {
    matches!(
        name,
        ".git" | "node_modules" | "target" | "__pycache__" | ".venv" | ".DS_Store"
    )
}

fn exec_list(p: &Path, root: &Path) -> Result<OpOutcome, String> {
    if !p.is_dir() {
        return Err("不是目录（或不存在）".to_string());
    }
    let mut entries = Vec::new();
    for e in fs::read_dir(p).map_err(|e| e.to_string())? {
        let e = match e {
            Ok(e) => e,
            Err(_) => continue,
        };
        let name = e.file_name().to_string_lossy().to_string();
        let (is_dir, size) = match e.metadata() {
            Ok(md) => (md.is_dir(), if md.is_dir() { 0 } else { md.len() }),
            Err(_) => (e.path().is_dir(), 0),
        };
        let full = e.path();
        let rel = match full.strip_prefix(root) {
            Ok(r) => r,
            Err(_) => full.as_path(),
        };
        let rel = rel.to_string_lossy().replace('\\', "/");
        entries.push(FileEntry { name, path: rel, is_dir, size });
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(OpOutcome::List { entries })
}

fn exec_read(p: &Path) -> Result<OpOutcome, String> {
    let md = fs::metadata(p).map_err(|e| format!("读取失败：{e}"))?;
    if md.is_dir() {
        return Err("这是一个目录，请用 list".to_string());
    }
    if md.len() > 4_000_000 {
        return Err("文件过大（>4MB），已拒绝读取".to_string());
    }
    let bytes = fs::read(p).map_err(|e| format!("读取失败：{e}"))?;
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return Err("二进制文件，无法按文本读取".to_string());
    }
    let limit = 512 * 1024;
    let truncated = bytes.len() > limit;
    let slice = if truncated { &bytes[..limit] } else { &bytes[..] };
    let text = String::from_utf8_lossy(slice).to_string();
    Ok(OpOutcome::Read { text, truncated, size: md.len() })
}

fn exec_search(root: &Path, base: &Path, query: &str, glob_pat: Option<&str>) -> Result<OpOutcome, String> {
    let pattern = match glob_pat {
        Some(g) => Some(glob::Pattern::new(g).map_err(|e| format!("glob 表达式无效：{e}"))?),
        None => None,
    };
    let q = query.to_lowercase();
    if q.is_empty() {
        return Err("search 的 query 不能为空".to_string());
    }
    let mut hits: Vec<SearchHit> = Vec::new();
    let mut truncated = false;
    for entry in walkdir::WalkDir::new(base)
        .into_iter()
        .filter_entry(|e| e.file_name().to_str().map(|n| !is_ignored_name(n)).unwrap_or(true))
    {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if let Some(p) = &pattern {
            let fname = entry.file_name().to_string_lossy();
            if !p.matches_path(rel) && !p.matches(&fname) {
                continue;
            }
        }
        if entry.metadata().map(|m| m.len()).unwrap_or(0) > 1_000_000 {
            continue; // 跳过超大文件
        }
        let bytes = match fs::read(entry.path()) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.iter().take(4096).any(|&b| b == 0) {
            continue; // 跳过二进制
        }
        let text = String::from_utf8_lossy(&bytes);
        for (i, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&q) {
                if hits.len() >= 200 {
                    truncated = true;
                    break;
                }
                hits.push(SearchHit {
                    path: rel_str.clone(),
                    line: i + 1,
                    text: line.chars().take(200).collect(),
                });
            }
        }
        if truncated {
            break;
        }
    }
    Ok(OpOutcome::Search { hits, truncated })
}

/* ---------------- 新增操作实现 ---------------- */

/// 命令输出解码：优先 UTF-8，失败则按 GBK（中文 Windows 控制台默认代码页）
fn decode_text(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (cow, _, _) = encoding_rs::GBK.decode(bytes);
            cow.into_owned()
        }
    }
}

/// 执行 shell 命令（cmd /C，cwd=工作目录）：
/// - 超时默认 60s（timeout_ms 可调，上限 600s），超时强制终止
/// - stdout/stderr 各截断至 64KB
/// - 子进程管道由独立线程读取，避免输出量大时管道阻塞卡死
/// - 运行期间把 pid 记入 state，供「中止」命令杀进程树
/// - CREATE_NO_WINDOW：GUI 子系统下 spawn 控制台程序不闪黑框
fn exec_cmd(cwd: &Path, cmd: &str, timeout_ms: Option<u64>, st: &WorkspaceState) -> Result<OpOutcome, String> {
    use std::io::Read as _;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    if cmd.trim().is_empty() {
        return Err("exec 的 cmd 不能为空".to_string());
    }
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(60_000).min(600_000));

    let mut prog = Command::new("cmd");
    #[cfg(windows)]
    {
        // raw_arg 避免 Rust 自动加引号破坏 cmd 的重定向/管道等语法
        use std::os::windows::process::CommandExt;
        prog.raw_arg(format!("/C {cmd}"));
        prog.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    {
        prog.args(["-c", cmd]);
    }
    let mut child = prog
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动命令失败：{e}"))?;
    *st.running_pid.lock().unwrap() = Some(child.id());

    let out_pipe = child.stdout.take();
    let err_pipe = child.stderr.take();
    let (tx_out, rx_out) = mpsc::channel::<Vec<u8>>();
    let (tx_err, rx_err) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = out_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        let _ = tx_out.send(buf);
    });
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = err_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        let _ = tx_err.send(buf);
    });

    // 轮询等待退出；超时则终止进程
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut code: Option<i32> = None;
    let wait_err = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                code = status.code();
                break None;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    if let Ok(status) = child.wait() {
                        code = status.code();
                    }
                    break None;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => break Some(format!("等待命令失败：{e}")),
        }
    };
    *st.running_pid.lock().unwrap() = None;
    if let Some(e) = wait_err {
        return Err(e);
    }

    // 收集输出（给 3 秒冲刷时间，避免被终止进程的孤儿子进程占住管道导致卡死）
    let out_raw = rx_out.recv_timeout(Duration::from_secs(3)).unwrap_or_default();
    let err_raw = rx_err.recv_timeout(Duration::from_secs(3)).unwrap_or_default();

    let cap = 64 * 1024;
    let truncated = out_raw.len() > cap || err_raw.len() > cap;
    let stdout = decode_text(&out_raw[..out_raw.len().min(cap)]);
    let stderr = decode_text(&err_raw[..err_raw.len().min(cap)]);
    Ok(OpOutcome::Exec { stdout, stderr, code, timed_out, truncated })
}

/// 递归复制（文件或目录）
fn copy_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    if dst.starts_with(src) {
        return Err("目标不能位于源目录内部（会造成无限递归）".to_string());
    }
    if src.is_dir() {
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        for entry in walkdir::WalkDir::new(src).into_iter() {
            let entry = entry.map_err(|e| e.to_string())?;
            let rel = entry.path().strip_prefix(src).map_err(|e| e.to_string())?;
            let target = dst.join(rel);
            if entry.file_type().is_dir() {
                fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            } else if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                fs::copy(entry.path(), &target).map_err(|e| format!("复制失败：{e}"))?;
            }
        }
        Ok(())
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::copy(src, dst).map_err(|e| format!("复制失败：{e}"))?;
        Ok(())
    }
}

/// 局部替换文件内容（大文件改代码片段时用，避免整体重写）
fn exec_edit(p: &Path, find: &str, replace: &str, all: bool) -> Result<OpOutcome, String> {
    let bytes = fs::read(p).map_err(|e| format!("读取失败：{e}"))?;
    if bytes.len() > 4_000_000 {
        return Err("文件过大（>4MB），已拒绝编辑".to_string());
    }
    if bytes.iter().take(8192).any(|&b| b == 0) {
        return Err("二进制文件，无法按文本编辑".to_string());
    }
    let text = String::from_utf8(bytes).map_err(|_| "文件不是 UTF-8 编码，无法编辑".to_string())?;
    if find.is_empty() {
        return Err("find 不能为空".to_string());
    }
    let count = if all { text.matches(find).count() } else { usize::from(text.contains(find)) };
    if count == 0 {
        return Err("未找到要替换的内容".to_string());
    }
    let new_text = if all { text.replace(find, replace) } else { text.replacen(find, replace, 1) };
    fs::write(p, new_text.as_bytes()).map_err(|e| format!("写回失败：{e}"))?;
    Ok(OpOutcome::Done { detail: format!("已替换 {count} 处") })
}

/// 查看文件/目录元信息（大小、是否目录、修改/创建时间、只读）
fn exec_info(p: &Path) -> Result<OpOutcome, String> {
    let md = fs::metadata(p).map_err(|e| format!("读取信息失败：{e}"))?;
    let unix = |t: std::io::Result<std::time::SystemTime>| {
        t.ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0)
    };
    Ok(OpOutcome::Info {
        is_dir: md.is_dir(),
        size: if md.is_dir() { 0 } else { md.len() },
        modified: unix(md.modified()),
        created: unix(md.created()),
        readonly: md.permissions().readonly(),
    })
}

/// 递归目录树（跳过 .git / node_modules / target 等重型目录），
/// 目录行以 / 结尾；行数超过上限时截断
fn exec_tree(root: &Path, base: &Path, max_entries: usize) -> Result<OpOutcome, String> {
    const SKIP: [&str; 5] = [".git", "node_modules", "target", "dist", ".venv"];
    let mut lines: Vec<String> = Vec::new();
    let mut truncated = false;

    // 先输出 base 自身（相对 root）
    let base_rel = base
        .strip_prefix(root)
        .map(|r| r.to_string_lossy().replace('\\', "/"))
        .unwrap_or_default();
    if !base_rel.is_empty() {
        lines.push(format!("{base_rel}/"));
    }

    for entry in walkdir::WalkDir::new(base)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            e.depth() == 0 || !SKIP.contains(&name.as_ref())
        })
    {
        let entry = match entry {
            Ok(en) => en,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        if lines.len() >= max_entries {
            truncated = true;
            break;
        }
        let rel = entry
            .path()
            .strip_prefix(root)
            .unwrap_or(entry.path())
            .to_string_lossy()
            .replace('\\', "/");
        if entry.file_type().is_dir() {
            lines.push(format!("{rel}/"));
        } else {
            lines.push(rel);
        }
    }
    // 字母序排列（base 自身保持在首行）
    lines[if base_rel.is_empty() { 0 } else { 1 }..].sort();
    Ok(OpOutcome::Tree { lines, truncated })
}

/* ---------------- Tauri 命令 ---------------- */

/// 打开系统目录选择框，并把它设为工作目录
#[tauri::command]
async fn pick_workspace(
    app: tauri::AppHandle,
    state: State<'_, WorkspaceState>,
    token: String,
) -> Result<Option<String>, String> {
    verify_token(&token)?;
    use tauri_plugin_dialog::DialogExt;
    let picked = app.dialog().file().blocking_pick_folder();
    match picked {
        Some(fp) => {
            let path = fp.into_path().map_err(|e| format!("路径无效：{e}"))?;
            if !path.is_dir() {
                return Err(format!("所选路径不是目录：{}", display(&path)));
            }
            let canon = path.canonicalize().map_err(|e| e.to_string())?;
            *state.root.lock().unwrap() = Some(canon.clone());
            Ok(Some(display(&canon)))
        }
        None => Ok(None),
    }
}

/// 直接设置工作目录（用于启动时从 localStorage 恢复）
#[tauri::command]
fn set_workspace(path: String, state: State<WorkspaceState>, token: String) -> Result<String, String> {
    verify_token(&token)?;
    let p = PathBuf::from(&path);
    if !p.is_dir() {
        return Err(format!("目录不存在：{path}"));
    }
    let canon = p.canonicalize().map_err(|e| e.to_string())?;
    *state.root.lock().unwrap() = Some(canon.clone());
    Ok(display(&canon))
}

/// 查询当前工作目录
#[tauri::command]
fn workspace_info(state: State<WorkspaceState>, token: String) -> Result<Option<String>, String> {
    verify_token(&token)?;
    Ok(state.root.lock().unwrap().as_ref().map(|p| display(p)))
}

/// 执行一条工作台文件操作（沙箱限制在工作目录内），全量审计落盘
#[tauri::command]
async fn fs_exec(
    app: tauri::AppHandle,
    state: State<'_, WorkspaceState>,
    op: Op,
    token: String,
) -> Result<OpOutcome, String> {
    verify_token(&token)?;
    let root = get_root(&state)?;
    let desc = op_desc(&op);
    let result = match op {
        Op::List { path } => {
            let p = safe_join(&root, path.as_deref().unwrap_or("."))?;
            exec_list(&p, &root)
        }
        Op::Read { path } => {
            let p = safe_join(&root, &path)?;
            exec_read(&p)
        }
        Op::Write { path, content } => {
            let p = safe_join(&root, &path)?;
            if p == root {
                Err("不能覆写工作目录本身".to_string())
            } else {
                if let Some(parent) = p.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let n = content.len();
                fs::write(&p, content.as_bytes()).map_err(|e| format!("写入失败：{e}"))?;
                Ok(OpOutcome::Done { detail: format!("已写入 {n} 字节") })
            }
        }
        Op::Append { path, content } => {
            let p = safe_join(&root, &path)?;
            if p == root {
                Err("目标不能是工作目录本身".to_string())
            } else {
                if let Some(parent) = p.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                let n = content.len();
                let mut f = fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&p)
                    .map_err(|e| format!("打开失败：{e}"))?;
                f.write_all(content.as_bytes())
                    .map_err(|e| format!("追加失败：{e}"))?;
                Ok(OpOutcome::Done { detail: format!("已追加 {n} 字节") })
            }
        }
        Op::Mkdir { path } => {
            let p = safe_join(&root, &path)?;
            fs::create_dir_all(&p).map_err(|e| format!("创建目录失败：{e}"))?;
            Ok(OpOutcome::Done { detail: "目录已创建".to_string() })
        }
        Op::Delete { path } => {
            let p = safe_join(&root, &path)?;
            if p == root {
                Err("不能删除工作目录本身".to_string())
            } else if !p.exists() {
                Err("文件不存在".to_string())
            } else {
                if p.is_dir() {
                    fs::remove_dir_all(&p).map_err(|e| format!("删除目录失败：{e}"))?;
                } else {
                    fs::remove_file(&p).map_err(|e| format!("删除失败：{e}"))?;
                }
                Ok(OpOutcome::Done { detail: "已删除".to_string() })
            }
        }
        Op::Rename { path, to } => {
            let from = safe_join(&root, &path)?;
            let dest = safe_join(&root, &to)?;
            if dest == root {
                Err("目标不能是工作目录本身".to_string())
            } else if !from.exists() {
                Err("源文件不存在".to_string())
            } else {
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::rename(&from, &dest).map_err(|e| format!("重命名失败：{e}"))?;
                Ok(OpOutcome::Done { detail: format!("已重命名为 {to}") })
            }
        }
        Op::Search { path, query, glob } => {
            let base = safe_join(&root, path.as_deref().unwrap_or("."))?;
            exec_search(&root, &base, &query, glob.as_deref())
        }
        Op::Copy { path, to } => {
            let src = safe_join(&root, &path)?;
            let dst = safe_join(&root, &to)?;
            if !src.exists() {
                Err("源不存在".to_string())
            } else if dst == root {
                Err("目标不能是工作目录本身".to_string())
            } else {
                copy_recursive(&src, &dst)?;
                Ok(OpOutcome::Done { detail: "已复制".to_string() })
            }
        }
        Op::Edit { path, find, replace, all } => {
            let p = safe_join(&root, &path)?;
            if p == root {
                Err("目标不能是工作目录本身".to_string())
            } else {
                exec_edit(&p, &find, &replace, all.unwrap_or(false))
            }
        }
        Op::Info { path } => {
            let p = safe_join(&root, &path)?;
            exec_info(&p)
        }
        Op::Exec { cmd, timeout_ms } => {
            // 命令以工作目录为 cwd；canonicalize 产生的 \\?\ 前缀对 CreateProcess 不友好，去掉
            let cwd = PathBuf::from(display(&root));
            exec_cmd(&cwd, &cmd, timeout_ms, &state)
        }
        Op::Tree { path, max_entries } => {
            let base = safe_join(&root, path.as_deref().unwrap_or("."))?;
            if !base.is_dir() {
                Err("tree 的 path 必须是目录".to_string())
            } else {
                exec_tree(&root, &base, max_entries.unwrap_or(400).min(2000))
            }
        }
    };
    match &result {
        Ok(o) => audit(&app, &desc, true, &outcome_detail(o)),
        Err(e) => audit(&app, &desc, false, e),
    }
    result
}

/// 中止当前正在执行的命令（taskkill /T 杀整棵进程树）
#[tauri::command]
fn abort_exec(state: State<WorkspaceState>, token: String) -> Result<String, String> {
    verify_token(&token)?;
    let pid = state.running_pid.lock().unwrap().take();
    match pid {
        Some(p) => {
            let mut c = std::process::Command::new("taskkill");
            c.args(["/PID", &p.to_string(), "/T", "/F"]);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                c.creation_flags(0x0800_0000);
            }
            match c.output() {
                Ok(o) if o.status.success() => Ok(format!("已终止进程 {p} 及其子进程")),
                Ok(o) => Err(format!(
                    "终止失败：{}",
                    decode_text(&o.stderr).trim()
                )),
                Err(e) => Err(e.to_string()),
            }
        }
        None => Ok("当前没有正在执行的命令".to_string()),
    }
}

/// 环境信息（OS / 架构 / PATH 中可用工具），缓存 10 分钟
#[tauri::command]
async fn env_info(state: State<'_, WorkspaceState>, token: String) -> Result<EnvInfo, String> {
    verify_token(&token)?;
    if let Some((at, info)) = state.env_cache.lock().unwrap().clone() {
        if at.elapsed().as_secs() < 600 {
            return Ok(info);
        }
    }
    let names = [
        "python", "node", "pnpm", "npm", "git", "cargo", "rustc", "java", "go", "dotnet", "uv",
        "pip",
    ];
    let tools = names
        .iter()
        .map(|&n| ToolFound { name: n.into(), found: which_tool(n) })
        .collect();
    let info = EnvInfo {
        os: std::env::var("OS").unwrap_or_else(|_| "Windows".into()),
        arch: std::env::var("PROCESSOR_ARCHITECTURE").unwrap_or_default(),
        tools,
    };
    *state.env_cache.lock().unwrap() = Some((std::time::Instant::now(), info.clone()));
    Ok(info)
}

/// 读取审计日志尾部（最新在前，最多 200 条）
#[tauri::command]
fn read_agent_log(app: tauri::AppHandle, token: String) -> Result<Vec<LogLine>, String> {
    verify_token(&token)?;
    let p = audit_path(&app)?;
    if !p.exists() {
        return Ok(vec![]);
    }
    let content = fs::read_to_string(&p).map_err(|e| e.to_string())?;
    let mut lines = Vec::new();
    for l in content.lines().rev().take(200) {
        if let Ok(v) = serde_json::from_str::<LogLine>(l) {
            lines.push(v);
        }
    }
    Ok(lines)
}

/// 清空审计日志
#[tauri::command]
fn clear_agent_log(app: tauri::AppHandle, token: String) -> Result<(), String> {
    verify_token(&token)?;
    let p = audit_path(&app)?;
    let _ = fs::remove_file(&p);
    let _ = fs::remove_file(p.with_extension("old.log"));
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(WorkspaceState::default())
        .invoke_handler(tauri::generate_handler![
            pick_workspace,
            set_workspace,
            workspace_info,
            fs_exec,
            abort_exec,
            env_info,
            read_agent_log,
            clear_agent_log
        ])
        .setup(|app| {
            // IPC 安全令牌：先于工作台脚本注入，脚本启动后立即读取并删除全局属性
            let token_script = format!("window.__DS_T__={:?};", gen_token());
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(tauri::Url::parse("https://chat.deepseek.com/")?),
            )
            .title("DeepSeek")
            .inner_size(1280.0, 860.0)
            .min_inner_size(480.0, 400.0)
            .center()
            // 关闭 Tauri 默认的拖拽拦截，让网页自身的文件拖拽上传（如发送图片）正常工作
            .disable_drag_drop_handler()
            .initialization_script(LINK_SCRIPT)
            .initialization_script(token_script)
            .initialization_script(WORKSPACE_UI_JS)
            .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
