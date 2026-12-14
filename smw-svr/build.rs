use std::fs;
use std::path::Path;

fn main() {
    let project_root = env!("CARGO_MANIFEST_DIR");
    let out_dir = std::env::var("OUT_DIR").unwrap();
    let dest_dir_path = Path::new(&out_dir)
        .ancestors()
        .nth(3)
        .expect("Failed to get target parent directory");

    const CONFIG_EXTS: &[&str] = &["toml", "json", "json5", "yml", "yaml", "ini", "ron"];
    let pkg_name = env!("CARGO_PKG_NAME");

    for suffix in ["", "-dev", "-test", "-prod"] {
        let file_name = format!("{pkg_name}{suffix}");
        for ext in CONFIG_EXTS {
            copy_file(project_root, &file_name, ext, dest_dir_path);
        }
    }
    for ext in CONFIG_EXTS {
        copy_file(project_root, "log", ext, dest_dir_path);
    }
    copy_dir(project_root, "migrations", dest_dir_path);
}

fn copy_dir(project_root: &str, src_dir: &str, dest_dir_path: &Path) {
    let src = Path::new(project_root).join(src_dir);
    if !src.is_dir() {
        return;
    }
    copy_dir_recursive(&src, &dest_dir_path.join(src_dir));
}

fn copy_dir_recursive(src: &Path, dest: &Path) {
    fs::create_dir_all(dest).ok();
    if let Ok(entries) = fs::read_dir(src) {
        for entry in entries.flatten() {
            let source = entry.path();
            let target = dest.join(entry.file_name());
            if source.is_dir() {
                copy_dir_recursive(&source, &target);
            } else {
                println!("cargo:rerun-if-changed={}", source.display());
                fs::copy(&source, &target).ok();
            }
        }
    }
}

fn copy_file(project_root: &str, file_name: &str, ext: &str, dest: &Path) {
    let source = Path::new(project_root).join(format!("{file_name}.{ext}"));
    if source.exists() {
        println!("cargo:rerun-if-changed={file_name}.{ext}");
        fs::copy(&source, dest.join(format!("{file_name}.{ext}"))).ok();
    }
}
