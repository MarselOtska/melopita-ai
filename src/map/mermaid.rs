//! Mermaid diagrams of a model: architecture, data (ER) and pages.

use super::model::Model;
use std::{collections::BTreeMap, fmt::Write as _};

const VIEWS: &[&str] = &["architecture", "data", "pages"];

pub fn render(model: &Model, view: &str) -> Result<String, String> {
    match view {
        "architecture" => Ok(architecture(model)),
        "data" => Ok(data(model)),
        "pages" => Ok(pages(model)),
        "all" => {
            let mut out = format!("# {}\n", if model.root.is_empty() { "Project map" } else { &model.root });
            for (title, view) in [("Architecture", "architecture"), ("Data", "data"), ("Pages", "pages")] {
                let _ = write!(out, "\n## {title}\n\n```mermaid\n{}```\n", render(model, view)?);
            }
            Ok(out)
        }
        _ => Err(format!("unknown view {view}: expected all, {}", VIEWS.join(", "))),
    }
}

/// Injective node id: ASCII alphanumerics stay as they are and every other
/// byte (including `_`) becomes `_` plus two lowercase hex digits, so texts
/// that differ only in punctuation never share a node.
fn id(text: &str) -> String {
    let mut id = String::from("n_");
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() {
            id.push(byte as char);
        } else {
            let _ = write!(id, "_{byte:02x}");
        }
    }
    id
}

fn label(text: &str) -> String {
    text.replace('"', "#quot;")
}

fn architecture(model: &Model) -> String {
    let mut out = String::from("flowchart LR\n");
    let mut groups: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for module in model.modules.keys() {
        let package = module.split_once('/').map_or(module.as_str(), |(p, _)| p);
        groups.entry(package).or_default().push(module);
    }
    for (package, modules) in &groups {
        let _ = writeln!(out, "  subgraph {}[\"{}\"]", id(&format!("pkg {package}")), label(package));
        for module in modules {
            let _ = writeln!(out, "    {}[\"{}\"]", id(module), label(module));
        }
        out.push_str("  end\n");
    }
    if model.modules.values().any(|d| d.contains("database")) {
        let _ = writeln!(out, "  {}[(\"database\")]", id("database"));
    }
    for (module, dependencies) in &model.modules {
        for dependency in dependencies {
            if dependency == "database" {
                let _ = writeln!(out, "  {} --> {}", id(module), id("database"));
            } else if let Some(server) = dependency.strip_suffix(" (HTTP)") {
                let _ = writeln!(out, "  {} -. HTTP .-> {}", id(module), id(&format!("pkg {server}")));
            } else {
                let _ = writeln!(out, "  {} --> {}", id(module), id(dependency));
            }
        }
    }
    out
}

fn data(model: &Model) -> String {
    // Table names are entity names when they are plain identifiers, as
    // schema names almost always are.
    let entity = |name: &str| -> String {
        if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') { name.to_string() } else { id(name) }
    };
    let mut out = String::from("erDiagram
");
    for (name, table) in &model.tables {
        let _ = writeln!(out, "  {} {{", entity(name));
        for column in &table.columns {
            let ty: String = column.ty.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            let _ = writeln!(out, "    {ty} {}{}", column.name, if column.optional { " \"optional\"" } else { "" });
        }
        out.push_str("  }
");
    }
    for relation in &model.relations {
        let (Some((from, column)), Some((to, _))) = (relation.from.split_once('.'), relation.to.split_once('.')) else {
            continue;
        };
        let _ = writeln!(out, "  {} }}o--|| {} : \"{}\"", entity(from), entity(to), label(column));
    }
    out
}

fn pages(model: &Model) -> String {
    let mut out = String::from("flowchart LR\n");
    let mut has_layout = false;
    for page in &model.pages {
        let _ = writeln!(out, "  {}[\"{}\"]", id(&page.path), label(&page.path));
    }
    for nav in &model.navigation {
        if nav.from.starts_with("layout") {
            has_layout = true;
        }
        let _ = writeln!(out, "  {} --> {}", id(&nav.from), id(&nav.to));
    }
    if has_layout {
        let _ = writeln!(out, "  {}{{{{\"layout (every page)\"}}}}", id("layout"));
    }
    for finding in model.findings.iter().filter(|f| f.kind == "orphan-page") {
        let _ = writeln!(out, "  style {} stroke-dasharray: 5 5", id(&finding.subject));
    }
    out
}
