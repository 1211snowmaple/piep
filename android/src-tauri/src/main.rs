// リリース版の Windows でコンソール窓が追加で開かないようにする。消さないこと!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    piep_android_lib::run()
}
