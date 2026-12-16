use std::{collections::BTreeMap, sync::LazyLock};

use regex_lite::Regex;

use super::{HTTP_METHODS, Route, join};

const MAX_INCLUDED_ROUTES: usize = 16_384;

static IMPORT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?m)^from[ \t]+fastapi[ \t]+import[ \t]+([^\r\n#]+)").unwrap());
static ASSIGNMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z_]\w*)[ \t]*=[ \t]*([^=].*)$").unwrap());
static CONSTRUCTOR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z_]\w*)[ \t]*\((.*)\)[ \t]*$").unwrap());
static INCLUDE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^([A-Za-z_]\w*)\.include_router[ \t]*\((.*)\)[ \t]*$").unwrap());
static LITERAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')$"#).unwrap());
static DECORATOR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^@([A-Za-z_]\w*)\.([a-z]+)[ \t]*\([ \t]*(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')[ \t]*(?:,|\))"#,
    )
    .unwrap()
});
static FUNCTION: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(").unwrap());

/// A router can declare endpoints without exposing them at a known URL.
#[derive(Default)]
pub struct Scan {
    pub mounted: Vec<Route>,
    pub unmounted: Vec<Route>,
}

struct Instance {
    router: bool,
    prefix: Option<String>,
    routes: Vec<(usize, Route)>,
}

/// Scan top-level statements in source order. Includes and declarations
/// from other modules are intentionally not evaluated.
pub fn scan(file: &str, text: &str) -> Scan {
    if !text.contains("fastapi") {
        return Scan::default();
    }

    let mut constructors = BTreeMap::new();
    let mut instances = BTreeMap::<String, Instance>::new();
    let mut declarations = Vec::new();
    let mut decorators = Vec::new();
    let mut included_routes = 0;
    for statement in statements(text) {
        let line = statement.as_str();
        if let Some(import) = IMPORT.captures(line) {
            for entry in import[1]
                .trim()
                .trim_start_matches('(')
                .trim_end_matches(')')
                .split(',')
            {
                let words: Vec<_> = entry.split_whitespace().collect();
                match words.as_slice() {
                    [name @ ("FastAPI" | "APIRouter")] => {
                        constructors.insert((*name).to_owned(), *name == "APIRouter");
                    }
                    [name @ ("FastAPI" | "APIRouter"), "as", alias] => {
                        constructors.insert((*alias).to_owned(), *name == "APIRouter");
                    }
                    _ => {}
                }
            }
        }
        if let Some(binding) = ASSIGNMENT.captures(line) {
            instances.remove(&binding[1]);
            if let Some(call) = CONSTRUCTOR.captures(&binding[2])
                && let Some(&router) = constructors.get(&call[1])
            {
                let prefix = if router {
                    arguments(&call[2]).and_then(|args| prefix(&args))
                } else {
                    Some(String::new())
                };
                instances.insert(
                    binding[1].to_owned(),
                    Instance {
                        router,
                        prefix,
                        routes: Vec::new(),
                    },
                );
            }
        }
        if let Some(call) = INCLUDE.captures(line)
            && let Some(args) = arguments(&call[2])
            && let Some(include_prefix) = prefix(&args)
            && let Some(child_name) = include_child(&args)
            && &call[1] != child_name
            && let Some(child) = instances.get(child_name).filter(|c| c.router)
            && child.routes.len() <= MAX_INCLUDED_ROUTES - included_routes
        {
            // Before FastAPI 0.137, includes copied current routes; newer
            // releases also see later registrations. Without a project
            // runtime version, only link paths that work on both.
            let snapshot = child.routes.clone();
            if let Some(parent) = instances.get_mut(&call[1])
                && let Some(parent_prefix) = &parent.prefix
            {
                included_routes += snapshot.len();
                parent
                    .routes
                    .extend(snapshot.into_iter().map(|(id, mut route)| {
                        route.path = join(parent_prefix, &join(&include_prefix, &route.path));
                        (id, route)
                    }));
            }
        }

        if let Some(matches) = DECORATOR.captures(line) {
            let method = matches[2].to_ascii_uppercase();
            if HTTP_METHODS.contains(&method.as_str())
                && instances.contains_key(&matches[1])
                && let Some(path) =
                    static_path(matches.get(3).or_else(|| matches.get(4)).unwrap().as_str())
            {
                decorators.push((matches[1].to_owned(), method, path));
            }
        } else if let Some(function) = FUNCTION.captures(line) {
            for (receiver, method, path) in decorators.drain(..) {
                let instance = instances.get_mut(&receiver).unwrap();
                let route = Route {
                    method,
                    path: instance
                        .prefix
                        .as_ref()
                        .map_or_else(|| path.clone(), |base| join(base, &path)),
                    handler: format!("{file}#{}", &function[1]),
                    file: file.into(),
                    source: "scan".into(),
                };
                let id = declarations.len();
                declarations.push(route.clone());
                if instance.prefix.is_some() {
                    instance.routes.push((id, route));
                }
            }
        } else if !line.starts_with('@') {
            decorators.clear();
        }
    }
    let mut exposed = std::collections::BTreeSet::new();
    let mounted = instances
        .into_values()
        .filter(|instance| !instance.router)
        .flat_map(|instance| instance.routes)
        .map(|(id, route)| {
            exposed.insert(id);
            route
        })
        .collect();
    let unmounted = declarations
        .into_iter()
        .enumerate()
        .filter_map(|(id, route)| (!exposed.contains(&id)).then_some(route))
        .collect();
    Scan { mounted, unmounted }
}

/// Assemble parenthesized statements such as multiline include_router
/// calls without interpreting blocks, backslash continuations or strings.
fn statements(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut depth = 0;
    let mut triple = None;
    for line in text.lines() {
        let in_multiline = triple.is_some();
        advance_string_state(line, &mut triple);
        if in_multiline || triple.is_some() {
            if !current.is_empty() {
                current.clear();
                depth = 0;
            }
            continue;
        }
        if current.is_empty() && line.starts_with([' ', '\t']) {
            continue;
        }
        let end = syntax(line, |_, ch| match ch {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            _ => {}
        });
        let line = line[..end].trim_end();
        if line.is_empty() {
            continue;
        }
        if !current.is_empty() {
            current.push(' ');
        }
        current.push_str(line.trim_start());
        if depth <= 0 {
            depth = 0;
            out.push(std::mem::take(&mut current));
        }
    }
    out
}

/// Visit characters outside quoted strings; return the start of a comment.
fn syntax(text: &str, mut visit: impl FnMut(usize, char)) -> usize {
    let mut quote = None;
    let mut escaped = false;
    for (i, ch) in text.char_indices() {
        if let Some(q) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == q {
                quote = None;
            }
        } else if ch == '#' {
            return i;
        } else if matches!(ch, '"' | '\'') {
            quote = Some(ch);
        } else {
            visit(i, ch);
        }
    }
    text.len()
}

/// Split top-level arguments; ignore keywords in nested expressions.
fn arguments(text: &str) -> Option<Vec<&str>> {
    let mut depth = 0;
    let mut start = 0;
    let mut result = Vec::new();
    syntax(text, |i, ch| match ch {
        '(' | '[' | '{' => depth += 1,
        ')' | ']' | '}' => depth -= 1,
        ',' if depth == 0 => {
            result.push(text[start..i].trim());
            start = i + 1;
        }
        _ => {}
    });
    if depth != 0 {
        return None;
    }
    let last = text[start..].trim();
    if !last.is_empty() {
        result.push(last);
    }
    Some(result)
}

fn keyword(arg: &str) -> Option<(&str, &str)> {
    let (key, value) = arg.split_once('=')?;
    Some((key.trim(), value.trim()))
}

fn include_child<'a>(args: &[&'a str]) -> Option<&'a str> {
    let mut named = args.iter().filter_map(|arg| match keyword(arg) {
        Some(("router", name)) => Some(name),
        _ => None,
    });
    let positional = args.first().copied().filter(|arg| keyword(arg).is_none());
    match (positional, named.next(), named.next()) {
        (Some(name), None, None) | (None, Some(name), None) => Some(name),
        _ => None,
    }
}

fn prefix(args: &[&str]) -> Option<String> {
    let mut result = None;
    for arg in args {
        if arg.starts_with('*') {
            return None;
        }
        if let Some(("prefix", value)) = keyword(arg) {
            if result.is_some() {
                return None;
            }
            let captures = LITERAL.captures(value)?;
            let raw = captures.get(1).or_else(|| captures.get(2))?.as_str();
            result = Some(if raw.is_empty() {
                String::new()
            } else {
                if raw.ends_with('/') {
                    return None;
                }
                static_path(raw)?
            });
        }
    }
    Some(result.unwrap_or_default())
}

/// Ignore Python docstrings and other multiline string bodies. Normal quoted
/// strings and comments are skipped so they cannot open a multiline string.
fn advance_string_state(mut line: &str, triple: &mut Option<&'static str>) {
    while !line.is_empty() {
        if let Some(delimiter) = *triple {
            let Some((_, rest)) = line.split_once(delimiter) else {
                return;
            };
            *triple = None;
            line = rest;
        } else if line.starts_with('#') {
            return;
        } else if line.starts_with("\"\"\"") || line.starts_with("'''") {
            *triple = Some(if line.starts_with('"') {
                "\"\"\""
            } else {
                "'''"
            });
            line = &line[3..];
        } else {
            let first = line.chars().next().unwrap();
            line = &line[first.len_utf8()..];
            if matches!(first, '\'' | '"') {
                let mut escaped = false;
                let Some((end, _)) = line.char_indices().find(|(_, c)| {
                    if escaped {
                        escaped = false;
                        false
                    } else if *c == '\\' {
                        escaped = true;
                        false
                    } else {
                        *c == first
                    }
                }) else {
                    return;
                };
                line = &line[end + 1..];
            }
        }
    }
}

fn static_path(path: &str) -> Option<String> {
    if !path.starts_with('/') || path.contains(['?', '#', '*', '\r', '\n']) {
        return None;
    }
    path.split('/')
        .map(|segment| {
            if let Some(param) = segment.strip_prefix('{').and_then(|s| s.strip_suffix('}')) {
                let (name, kind) = param.split_once(':').unwrap_or((param, "str"));
                if name.is_empty()
                    || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    || !matches!(kind, "str" | "int" | "float" | "uuid")
                {
                    return None;
                }
                Some(format!(":{name}"))
            } else if segment.contains(['{', '}']) {
                None
            } else {
                Some(segment.to_owned())
            }
        })
        .collect::<Option<Vec<_>>>()
        .map(|segments| segments.join("/"))
}
