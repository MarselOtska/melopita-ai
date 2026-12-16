//! File discovery shared by the extractors: project files, packages, module
//! keys and JS/TS imports.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::Path,
};

/// Folders that never hold project source.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "coverage",
    "vendor",
    "__pycache__",
    "venv",
];
const CODE_EXTENSIONS: &[&str] = &["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"];
const MAX_TEXT: u64 = 1 << 20;

/// Packages whose import means "this module talks to the database".
pub const DATABASE_CLIENTS: &[&str] = &[
    "@prisma/client",
    "typeorm",
    "drizzle-orm",
    "mongoose",
    "mongodb",
    "sequelize",
    "knex",
    "pg",
    "mysql2",
    "better-sqlite3",
    "@mikro-orm/core",
];

pub struct Project {
    /// Every file, relative to the root, with `/` separators, sorted.
    pub files: BTreeSet<String>,
    /// Contents of code and schema files up to 1 MiB.
    pub texts: BTreeMap<String, String>,
    pub packages: Vec<Package>,
}

pub struct Package {
    /// Folder name, or empty for a project with a single root package.
    pub name: String,
    /// Folder relative to the root, empty for the root itself.
    pub dir: String,
    pub next: bool,
}

impl Package {
    pub fn relative<'a>(&self, file: &'a str) -> Option<&'a str> {
        if self.dir.is_empty() { Some(file) } else { file.strip_prefix(&self.dir)?.strip_prefix('/') }
    }
}

impl Project {
    pub fn load(root: &Path) -> io::Result<Self> {
        let mut files = BTreeSet::new();
        walk(root, "", &mut files)?;
        let mut texts = BTreeMap::new();
        let mut packages = Vec::new();
        for file in &files {
            let manifest = file == "package.json" || file.ends_with("/package.json");
            let schema = file.ends_with(".prisma") || (file.ends_with(".sql") && super::sql::is_schema_file(file));
            if !(manifest || schema || is_code(file) || file.ends_with(".py")) {
                continue;
            }
            let path = root.join(file);
            let text = if fs::metadata(&path)?.len() <= MAX_TEXT { fs::read_to_string(path).ok() } else { None };
            if manifest {
                let dir = file.rsplit_once('/').map_or("", |(dir, _)| dir);
                packages.push(Package {
                    name: dir.rsplit('/').next().unwrap_or_default().to_string(),
                    dir: dir.to_string(),
                    next: text.is_some_and(|s| s.contains("\"next\"")),
                });
            } else if let Some(text) = text {
                texts.insert(file.clone(), text);
            }
        }
        // A root manifest next to nested packages describes a workspace, not code.
        if packages.len() > 1 {
            packages.retain(|package| !package.dir.is_empty());
        }
        // Deepest first, so the first match is the package that owns a file.
        packages.sort_by(|a, b| b.dir.len().cmp(&a.dir.len()).then(a.dir.cmp(&b.dir)));
        Ok(Self { files, texts, packages })
    }

    pub fn package_of(&self, file: &str) -> Option<&Package> {
        self.packages
            .iter()
            .find(|package| package.relative(file).is_some())
    }

    /// The architectural unit a file belongs to: its package name followed by
    /// the first folder below the package (`src/` is skipped), for example
    /// `api/products` or `web/app`. Files at the top of a package belong to
    /// the package itself.
    pub fn module_of(&self, file: &str) -> String {
        let (name, rest) = match self.package_of(file) {
            Some(package) if !package.dir.is_empty() => {
                (package.name.as_str(), &file[package.dir.len() + 1..])
            }
            _ => ("", file),
        };
        let rest = rest.strip_prefix("src/").unwrap_or(rest);
        match (rest.split_once('/').map(|(folder, _)| folder), name.is_empty()) {
            (Some(folder), true) => folder.to_string(),
            (Some(folder), false) => format!("{name}/{folder}"),
            (None, true) => "(root)".to_string(),
            (None, false) => name.to_string(),
        }
    }

    pub fn code_files(&self) -> impl Iterator<Item = (&String, &String)> {
        self.texts.iter().filter(|(file, _)| is_code(file))
    }

    pub fn python_files(&self) -> impl Iterator<Item = (&String, &String)> {
        self.texts.iter().filter(|(file, _)| file.ends_with(".py"))
    }

    /// Resolves a relative import to a project file.
    pub fn resolve(&self, from: &str, specifier: &str) -> Option<String> {
        if !specifier.starts_with('.') {
            return None;
        }
        let mut parts: Vec<&str> = from.split('/').collect();
        parts.pop();
        for segment in specifier.split('/') {
            match segment {
                "" | "." => {}
                ".." => {
                    parts.pop()?;
                }
                segment => parts.push(segment),
            }
        }
        let base = parts.join("/");
        ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", "/index.ts", "/index.tsx", "/index.js"]
            .iter()
            .map(|suffix| format!("{base}{suffix}"))
            .find(|candidate| self.files.contains(candidate))
    }
}

fn walk(root: &Path, relative: &str, files: &mut BTreeSet<String>) -> io::Result<()> {
    for entry in fs::read_dir(root.join(relative))? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let path = if relative.is_empty() { name.to_string() } else { format!("{relative}/{name}") };
        let kind = entry.file_type()?;
        if kind.is_dir() {
            if !name.starts_with('.') && !SKIP_DIRS.contains(&name) {
                walk(root, &path, files)?;
            }
        } else if kind.is_file() {
            files.insert(path);
        }
    }
    Ok(())
}

pub fn has_extension(file: &str, extensions: &[&str]) -> bool {
    file.rsplit_once('.').is_some_and(|(_, extension)| extensions.contains(&extension))
}

pub fn is_code(file: &str) -> bool {
    has_extension(file, CODE_EXTENSIONS)
}

/// Module specifiers of `import … from '…'`, `import '…'`, `export … from '…'`,
/// `import('…')` and `require('…')`.
pub fn import_specifiers(text: &str) -> Vec<&str> {
    let mut specifiers = Vec::new();
    for (index, quote) in text.char_indices() {
        if quote != '\'' && quote != '"' {
            continue;
        }
        let before = text[..index].trim_end();
        let is_import = ends_with_word(before, "from")
            || ends_with_word(before, "import")
            || before.ends_with("import(")
            || before.ends_with("require(");
        if !is_import {
            continue;
        }
        if let Some(end) = text[index + 1..].find(quote) {
            let specifier = &text[index + 1..index + 1 + end];
            if !specifier.contains('\n') {
                specifiers.push(specifier);
            }
        }
    }
    specifiers
}

/// The package an external specifier names: `@scope/name` or `name`.
pub fn package_name(specifier: &str) -> Option<String> {
    if specifier.starts_with('.') || specifier.starts_with('/') || specifier.contains(':') {
        return None;
    }
    let mut parts = specifier.split('/');
    let first = parts.next()?;
    Some(if first.starts_with('@') {
        format!("{first}/{}", parts.next()?)
    } else {
        first.to_string()
    })
}

pub fn ends_with_word(text: &str, word: &str) -> bool {
    text.strip_suffix(word)
        .is_some_and(|rest| rest.chars().last().is_none_or(|c| !is_identifier(c) && c != '.'))
}

pub fn is_identifier(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// Reads a string literal starting at `text[start]` (`'`, `"` or a backtick)
/// and returns its contents and the offset after the closing quote.
pub fn string_at(text: &str, start: usize) -> Option<(&str, usize)> {
    let quote = text[start..].chars().next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let end = text[start + 1..].find(quote)? + start + 1;
    Some((&text[start + 1..end], end + 1))
}

/// Splits a URL path into segments, treating `:id`, `[id]`, `[...all]` and
/// `*` as parameters.
pub fn path_matches(pattern: &str, path: &str) -> bool {
    let mut segments = pattern.split('/').filter(|s| !s.is_empty());
    let mut actual = path.split('/').filter(|s| !s.is_empty());
    let catch_all = segments.clone().next_back().is_some_and(|s| s.starts_with("[...") || s.starts_with("[[..."));
    if catch_all {
        segments.next_back();
    }
    for expected in segments {
        let Some(value) = actual.next() else { return false };
        if expected != value && expected != "*" && !expected.starts_with([':', '[']) && !(catch_all && value == "*") {
            return false;
        }
    }
    catch_all || actual.next().is_none()
}

/// Normalizes a link or request target written in code: keeps the path,
/// drops the query and fragment and writes interpolations as `*`.
pub fn normalize_target(raw: &str) -> Option<String> {
    let mut raw = raw.trim();
    // A leading interpolation is a base URL such as `${API}`.
    if raw.starts_with("${")
        && let Some(end) = raw.find('}')
    {
        raw = &raw[end + 1..];
    }
    for scheme in ["http://", "https://"] {
        if let Some(rest) = raw.strip_prefix(scheme) {
            raw = rest.find('/').map_or("/", |slash| &rest[slash..]);
        }
    }
    if !raw.starts_with('/') {
        return None;
    }
    let raw = raw.split(['?', '#']).next().unwrap_or(raw);
    let mut path = String::new();
    let mut rest = raw;
    while let Some(start) = rest.find("${") {
        path.push_str(&rest[..start]);
        path.push('*');
        rest = rest[start..].find('}').map_or("", |end| &rest[start + end + 1..]);
    }
    path.push_str(rest);
    path.truncate(path.trim_end_matches('/').len().max(1));
    Some(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_import_specifiers() {
        let text = "import { a,\n  b } from './x';\nimport './side';\nexport * from \"../y\";\nconst z = require('zz');\nconst from = 'not';";
        assert_eq!(import_specifiers(text), ["./x", "./side", "../y", "zz"]);
    }

    #[test]
    fn names_packages() {
        assert_eq!(package_name("@prisma/client").as_deref(), Some("@prisma/client"));
        assert_eq!(package_name("next/link").as_deref(), Some("next"));
        assert_eq!(package_name("./local"), None);
        assert_eq!(package_name("node:fs"), None);
    }

    #[test]
    fn normalizes_targets() {
        assert_eq!(normalize_target("${API}/products/${id}?x=1").as_deref(), Some("/products/*"));
        assert_eq!(normalize_target("http://localhost:3001/me").as_deref(), Some("/me"));
        assert_eq!(normalize_target("/cart/").as_deref(), Some("/cart"));
        assert_eq!(normalize_target("/").as_deref(), Some("/"));
        assert_eq!(normalize_target("mailto:x"), None);
    }

    #[test]
    fn matches_parameters() {
        assert!(path_matches("/products/:id", "/products/*"));
        assert!(path_matches("/products/[id]", "/products/*"));
        assert!(path_matches("/products/[id]", "/products/42"));
        assert!(!path_matches("/products", "/products/*"));
        assert!(!path_matches("/cart/items", "/cart/*"));
        assert!(path_matches("/docs/[...slug]", "/docs/a/b"));
        assert!(path_matches("//docs/[[...slug]]/", "/docs"));
        assert!(path_matches("/docs/[...slug]", "/*/intro"));
        assert!(!path_matches("/docs/[...slug]", "/"));
        assert!(!path_matches("/docs/[...slug]/end", "/docs/x/y/end"));
        assert!(path_matches("/", "///"));
    }
}
