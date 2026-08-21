// DeepSeek 桌面客户端：以原生窗口加载 https://chat.deepseek.com/

/// 注入到网页的脚本：
/// 1. 把 target="_blank" 链接和 window.open 交给系统默认浏览器打开，避免点击外部链接无响应
/// 2. 调用失败时回退为在当前窗口内跳转
const INIT_SCRIPT: &str = r#"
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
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
            .initialization_script(INIT_SCRIPT)
            .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
