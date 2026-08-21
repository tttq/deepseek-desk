fn main() {
    // 为应用自定义命令生成 ACL 权限（allow-<command>），
    // 使远程页面（chat.deepseek.com）可以在 capabilities 中被授权调用
    tauri_build::try_build(
        tauri_build::Attributes::new().app_manifest(
            tauri_build::AppManifest::new().commands(&[
                "pick_workspace",
                "set_workspace",
                "workspace_info",
                "fs_exec",
                "abort_exec",
                "env_info",
                "read_agent_log",
                "clear_agent_log",
            ]),
        ),
    )
    .expect("failed to run tauri-build");
}
