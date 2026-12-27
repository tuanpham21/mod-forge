fn main() {
    println!("cargo:rerun-if-changed=../assets/modforge.ico");
    let mut res = tauri_winres::WindowsResource::new();
    res.set_icon("../assets/modforge.ico");
    res.set("ProductName", "ModForge");
    res.set("FileDescription", "ModForge — PC Offline Game Mod Manager");
    res.set("CompanyName", "ModForge Local");
    res.set_manifest(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
      <dpiAwareness xmlns="http://schemas.microsoft.com/SMI/2016/WindowsSettings">PerMonitorV2, PerMonitor</dpiAwareness>
    </windowsSettings>
  </application>
</assembly>"#,
    );
    if let Err(err) = res.compile() {
        panic!("Failed to compile Windows icon/manifest resource: {err}");
    }
}
