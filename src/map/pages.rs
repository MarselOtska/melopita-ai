//! Next.js pages (App Router and Pages Router) and the links between them.

use super::{
    Imports,
    model::{Navigation, Page},
    scan::{Project, is_identifier, normalize_target, path_matches, string_at},
};
use std::collections::{BTreeMap, BTreeSet};

const PAGE_EXTENSIONS: &[&str] = &["tsx", "jsx", "ts", "js"];

pub struct Site {
    pub pages: Vec<Page>,
    /// Layout file → name shown as the source of its links (`layout`, `layout /shop`).
    pub layouts: BTreeMap<String, String>,
}

/// Finds the pages of every package that depends on `next`.
pub fn pages(project: &Project) -> Site {
    let mut site = Site { pages: Vec::new(), layouts: BTreeMap::new() };
    for package in project.packages.iter().filter(|p| p.next) {
        for file in &project.files {
            let Some(rest) = package.relative(file) else { continue };
            let rest = rest.strip_prefix("src/").unwrap_or(rest);
            if let Some(inside) = rest.strip_prefix("app/") {
                let (dir, name) = inside.rsplit_once('/').unwrap_or(("", inside));
                let Some((stem, extension)) = name.rsplit_once('.') else { continue };
                if !PAGE_EXTENSIONS.contains(&extension) {
                    continue;
                }
                let path = app_path(dir);
                match stem {
                    "page" => site.pages.push(Page { path, file: file.clone() }),
                    "layout" => {
                        let name = if path == "/" { "layout".to_string() } else { format!("layout {path}") };
                        site.layouts.insert(file.clone(), name);
                    }
                    _ => {}
                }
            } else if let Some(inside) = rest.strip_prefix("pages/") {
                let Some((stem, extension)) = inside.rsplit_once('.') else { continue };
                if !PAGE_EXTENSIONS.contains(&extension) || stem.starts_with("api/") || stem == "api" {
                    continue;
                }
                let name = stem.rsplit('/').next().unwrap_or(stem);
                if name == "_app" || name == "_document" {
                    site.layouts.insert(file.clone(), "layout".to_string());
                    continue;
                }
                if name.starts_with('_') {
                    continue;
                }
                let stem = stem.strip_suffix("/index").unwrap_or(if stem == "index" { "" } else { stem });
                site.pages.push(Page { path: format!("/{stem}"), file: file.clone() });
            }
        }
    }
    site.pages.sort();
    site
}

/// The URL of an App Router folder: route groups `(x)` and slots `@x` are not
/// part of it.
pub fn app_path(dir: &str) -> String {
    let segments: Vec<&str> = dir
        .split('/')
        .filter(|s| !s.is_empty() && !(s.starts_with('(') && s.ends_with(')')) && !s.starts_with('@'))
        .collect();
    format!("/{}", segments.join("/"))
}

/// Links (`href`, `router.push`, `redirect`) and the pages they lead to,
/// attributed to the pages or layouts that render them.
pub fn navigation(project: &Project, imports: &Imports, site: &Site) -> Vec<Navigation> {
    if site.pages.is_empty() { return Vec::new(); }
    let page_of: BTreeMap<&str, &str> = site.pages.iter().map(|p| (p.file.as_str(), p.path.as_str())).collect();
    let mut by_specificity: Vec<&Page> = site.pages.iter().collect();
    by_specificity.sort_by_key(|p| p.path.matches('[').count());
    let mut edges = BTreeMap::new();
    for (file, text) in project.code_files() {
        for (offset, raw) in links(text) {
            let Some(target) = normalize_target(raw) else { continue };
            let Some(to) = by_specificity.iter().find(|p| path_matches(&p.path, &target)) else { continue };
            let symbol = enclosing_symbol(text, offset);
            let mut froms = BTreeSet::new();
            sources(project, imports, &page_of, &site.layouts, file, symbol, 0, &mut BTreeSet::new(), &mut froms);
            for from in froms {
                edges.entry((from, to.path.clone())).or_insert_with(|| file.clone());
            }
        }
    }
    edges.into_iter().map(|((from, to), via)| Navigation { from, to, via }).collect()
}

/// The pages or layouts that render `symbol` (or, without a symbol, anything)
/// from `file`, following imports up to a few components deep.
#[allow(clippy::too_many_arguments)]
fn sources(
    project: &Project,
    imports: &Imports,
    page_of: &BTreeMap<&str, &str>,
    layouts: &BTreeMap<String, String>,
    file: &str,
    symbol: Option<Symbol>,
    depth: usize,
    seen: &mut BTreeSet<String>,
    out: &mut BTreeSet<String>,
) {
    if let Some(page) = page_of.get(file) {
        out.insert((*page).to_string());
        return;
    }
    if let Some(layout) = layouts.get(file) {
        out.insert(layout.clone());
        return;
    }
    if depth > 6 || !seen.insert(format!("{file}#{symbol:?}")) {
        return;
    }
    for importer in imports.importers(file) {
        let Some(text) = project.texts.get(importer) else { continue };
        let usage = match &symbol {
            // A default export can be imported under any name: accept the file.
            Some(Symbol { default: true, .. }) | None => None,
            Some(Symbol { name, .. }) => match jsx_usage(text, name) {
                Some(offset) => Some(offset),
                None => continue,
            },
        };
        let next = usage.and_then(|offset| enclosing_symbol(text, offset));
        sources(project, imports, page_of, layouts, importer, next, depth + 1, seen, out);
    }
}

#[derive(Debug, Clone)]
struct Symbol {
    name: String,
    default: bool,
}

/// Offset of the first `<Name` (as JSX, not `<NameOther`) in `text`.
fn jsx_usage(text: &str, name: &str) -> Option<usize> {
    let needle = format!("<{name}");
    text.match_indices(&needle)
        .find(|(at, _)| text[at + needle.len()..].chars().next().is_some_and(|c| !is_identifier(c)))
        .map(|(at, _)| at)
}

/// The function or constant declared at the top level before `offset`.
fn enclosing_symbol(text: &str, offset: usize) -> Option<Symbol> {
    let mut found = None;
    let mut position = 0;
    for line in text.split_inclusive('\n') {
        if position > offset {
            break;
        }
        position += line.len();
        let mut rest = line.trim_end();
        if rest.starts_with(char::is_whitespace) {
            continue;
        }
        let mut default = false;
        for prefix in ["export ", "default ", "async "] {
            if let Some(after) = rest.strip_prefix(prefix) {
                default |= prefix == "default ";
                rest = after;
            }
        }
        let rest = ["function ", "const ", "let ", "class "].iter().find_map(|k| rest.strip_prefix(k));
        if let Some(rest) = rest {
            let name: String = rest.trim_start().chars().take_while(|c| is_identifier(*c)).collect();
            if !name.is_empty() {
                found = Some(Symbol { name, default });
            }
        }
    }
    found
}

/// Raw targets of `href=`, `router.push(`, `router.replace(` and `redirect(`.
fn links(text: &str) -> Vec<(usize, &str)> {
    let mut links = Vec::new();
    for marker in ["href=", "router.push(", "router.replace(", "redirect(", "permanentRedirect("] {
        for (at, _) in text.match_indices(marker) {
            if marker == "redirect(" && text[..at].ends_with(|c: char| is_identifier(c) || c == '.') {
                continue;
            }
            let mut start = at + marker.len();
            let skip = text[start..].len() - text[start..].trim_start_matches([' ', '{']).len();
            start += skip;
            if let Some((target, _)) = string_at(text, start) {
                links.push((at, target));
            }
        }
    }
    links.sort();
    links
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_app_folders_to_urls() {
        assert_eq!(app_path(""), "/");
        assert_eq!(app_path("(shop)/products/[id]"), "/products/[id]");
        assert_eq!(app_path("dashboard/@team/settings"), "/dashboard/settings");
    }

    #[test]
    fn finds_links_and_their_component() {
        let text = "import Link from 'next/link';\n\nexport function Card() {\n  return <Link href={`/products/${id}`}>x</Link>;\n}\n\nexport default function Page() {\n  router.push('/orders');\n}\n";
        let links = links(text);
        assert_eq!(links.iter().map(|l| l.1).collect::<Vec<_>>(), ["/products/${id}", "/orders"]);
        assert_eq!(enclosing_symbol(text, links[0].0).unwrap().name, "Card");
        let page = enclosing_symbol(text, links[1].0).unwrap();
        assert!(page.default && page.name == "Page");
        assert_eq!(jsx_usage("<CardList/><Card x/>", "Card"), Some(11));
    }
}
