#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;

use tauri::{Url, WebviewUrl, WebviewWindowBuilder, webview::NewWindowResponse};

fn deployment_url(setting: &str, default: &str) -> Result<Url, Box<dyn std::error::Error>> {
    let url = Url::parse(&env::var(setting).unwrap_or_else(|_| default.to_owned()))?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            format!("{setting} must be an HTTPS origin without credentials or a path").into(),
        );
    }
    Ok(url)
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let app_url = deployment_url(
        "WODGE_APP_URL",
        option_env!("WODGE_APP_URL").unwrap_or("https://app.wodge.localhost"),
    )?;
    let forge_url = deployment_url(
        "WODGE_FORGE_URL",
        option_env!("WODGE_FORGE_URL").unwrap_or("https://forge.wodge.localhost"),
    )?;
    if app_url.host_str() == forge_url.host_str() {
        return Err("Wodge and Forgejo require separate hostnames".into());
    }
    let app_origin = app_url.origin();
    let forge_origin = forge_url.origin();

    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(app_url))
                .title("Wodge")
                .inner_size(1280.0, 860.0)
                .min_inner_size(360.0, 500.0)
                .incognito(true)
                .on_navigation(move |url| {
                    let origin = url.origin();
                    origin == app_origin || origin == forge_origin
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())?;
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Wodge could not start: {error}");
        std::process::exit(1);
    }
}
