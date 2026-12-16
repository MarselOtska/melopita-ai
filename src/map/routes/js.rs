use std::collections::{BTreeMap, BTreeSet};

use super::{HTTP_METHODS, Route, join};

#[derive(Clone, Copy, PartialEq, Debug)]
enum Token<'a> {
    Name(&'a str),
    String(&'a str),
    Punct(char),
    Opaque,
}

use Token::{Name as N, Punct as P, String as S};

/// The subset of JS tokens needed for static registrations. Comments, templates,
/// and escaped strings cannot contribute route declarations or static paths.
fn tokens(mut input: &str) -> Vec<Token<'_>> {
    let mut out = Vec::new();
    loop {
        input = input.trim_start();
        if let Some(rest) = input.strip_prefix("//") {
            input = rest.split_once('\n').map_or("", |(_, tail)| tail);
        } else if let Some(rest) = input.strip_prefix("/*") {
            input = rest.split_once("*/").map_or("", |(_, tail)| tail);
        } else if let Some(c) = input.chars().next() {
            if matches!(c, '\'' | '"' | '`') {
                let mut escaped = false;
                let mut static_string = c != '`';
                let mut end = None;
                for (i, d) in input.char_indices().skip(1) {
                    if escaped {
                        escaped = false;
                    } else if d == c {
                        end = Some(i);
                        break;
                    } else if d == '\\' {
                        escaped = true;
                        static_string = false;
                    }
                }
                let Some(end) = end else { break };
                out.push(if static_string {
                    S(&input[1..end])
                } else {
                    Token::Opaque
                });
                input = &input[end + 1..];
            } else if c.is_alphanumeric() || matches!(c, '_' | '$') {
                let end = input
                    .find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '$')))
                    .unwrap_or(input.len());
                out.push(N(&input[..end]));
                input = &input[end..];
            } else {
                out.push(P(c));
                input = &input[c.len_utf8()..];
            }
        } else {
            break;
        }
    }
    out
}

#[derive(Clone, Copy, PartialEq)]
enum Framework {
    Express,
    Hono,
}

struct Mount<'a> {
    parent: &'a str,
    path: &'a str,
    at: usize,
}

/// Matches straightforward bindings and registrations in one module. It does not
/// guess the value of imports from user modules or dynamically built paths.
pub(super) fn scan(file: &str, text: &str) -> Vec<Route> {
    if !text.contains("express") && !text.contains("hono") {
        return Vec::new();
    }
    let ts = tokens(text);
    let mut express = BTreeSet::new();
    let mut routers = BTreeSet::new();
    let mut hono = BTreeSet::new();
    for i in 0..ts.len() {
        match &ts[i..] {
            [N("import"), N(factory), N("from"), S("express"), ..]
            | [
                N("const" | "let" | "var"),
                N(factory),
                P('='),
                N("require"),
                P('('),
                S("express"),
                P(')'),
                ..,
            ] => {
                express.insert(*factory);
            }
            [
                N("import"),
                P('{'),
                N("Router"),
                P('}'),
                N("from"),
                S("express"),
                ..,
            ] => {
                routers.insert("Router");
            }
            [
                N("import"),
                P('{'),
                N("Router"),
                N("as"),
                N(alias),
                P('}'),
                N("from"),
                S("express"),
                ..,
            ] => {
                routers.insert(*alias);
            }
            [
                N("import"),
                P('{'),
                N("Hono"),
                P('}'),
                N("from"),
                S("hono"),
                ..,
            ]
            | [
                N("const" | "let" | "var"),
                P('{'),
                N("Hono"),
                P('}'),
                P('='),
                N("require"),
                P('('),
                S("hono"),
                P(')'),
                ..,
            ] => {
                hono.insert("Hono");
            }
            [
                N("import"),
                P('{'),
                N("Hono"),
                N("as"),
                N(alias),
                P('}'),
                N("from"),
                S("hono"),
                ..,
            ] => {
                hono.insert(*alias);
            }
            _ => {}
        }
    }

    let mut apps = BTreeMap::new();
    let mut braces = 0usize;
    for i in 0..ts.len() {
        match ts[i] {
            P('{') => braces += 1,
            P('}') => braces = braces.saturating_sub(1),
            _ => {}
        }
        if braces != 0 {
            continue;
        }
        let [N("const" | "let" | "var"), N(name), P('='), init @ ..] = &ts[i..] else {
            continue;
        };
        let (framework, base) = match init {
            [N("new"), N(ctor), args @ ..] if hono.contains(ctor) => {
                let Some(args) = skip_type_arguments(args) else {
                    continue;
                };
                match args {
                    [
                        P('('),
                        P(')'),
                        P('.'),
                        N("basePath"),
                        P('('),
                        S(path),
                        P(')'),
                        ..,
                    ] if static_path(path) => (Framework::Hono, *path),
                    [P('('), P(')'), P('.'), ..] => continue,
                    [P('('), P(')'), ..] => (Framework::Hono, ""),
                    _ => continue,
                }
            }
            [N(factory), P('('), ..] if express.contains(factory) || routers.contains(factory) => {
                (Framework::Express, "")
            }
            [N(factory), P('.'), N("Router"), P('('), ..] if express.contains(factory) => {
                (Framework::Express, "")
            }
            _ => continue,
        };
        apps.insert(*name, (framework, base));
    }

    let mut mounts: BTreeMap<&str, Vec<Mount<'_>>> = BTreeMap::new();
    let mut declarations = Vec::new();
    let mut braces = 0usize;
    for i in 0..ts.len() {
        match ts[i] {
            P('{') => braces += 1,
            P('}') => braces = braces.saturating_sub(1),
            _ => {}
        }
        // Avoid shadowed values in nested blocks/functions and property chains.
        if braces != 0 || i.checked_sub(1).is_some_and(|p| ts[p] == P('.')) {
            continue;
        }
        let [
            N(app),
            P('.'),
            N(method),
            P('('),
            S(path),
            P(','),
            args @ ..,
        ] = &ts[i..]
        else {
            continue;
        };
        let Some((framework, _)) = apps.get(app) else {
            continue;
        };
        if !static_path(path) {
            continue;
        }
        if matches!(
            (framework, *method),
            (Framework::Express, "use") | (Framework::Hono, "route")
        ) {
            if let [N(child), P(')'), ..] = args
                && apps.get(child).is_some_and(|(f, _)| f == framework)
                && app != child
            {
                mounts.entry(child).or_default().push(Mount {
                    parent: app,
                    path,
                    at: i,
                });
            }
            continue;
        }
        let verb = method.to_ascii_uppercase();
        if (!HTTP_METHODS.contains(&verb.as_str()) && verb != "ALL")
            || args.first() == Some(&P(')'))
        {
            continue;
        }
        let handler = match args {
            [N(name), P(')'), ..] => format!("{file}#{name}"),
            _ => format!("{file}#{app}.{method}"),
        };
        declarations.push((*app, verb, *path, handler, i));
    }

    let mut routes = BTreeSet::new();
    let mut express_prefixes = BTreeMap::new();
    for (app, method, path, handler, at) in declarations {
        let hono_prefixes;
        let prefixes = match apps[app].0 {
            Framework::Express => express_prefixes.entry(app).or_insert_with(|| {
                prefixes(app, &apps, &mounts, None, &mut BTreeSet::new(), &mut 1024)
            }),
            Framework::Hono => {
                hono_prefixes = prefixes(
                    app,
                    &apps,
                    &mounts,
                    Some(at),
                    &mut BTreeSet::new(),
                    &mut 1024,
                );
                &hono_prefixes
            }
        };
        for prefix in prefixes.iter() {
            routes.insert(Route {
                method: method.clone(),
                path: join(prefix, path),
                handler: handler.clone(),
                file: file.into(),
                source: "scan".into(),
            });
        }
    }
    routes.into_iter().collect()
}

fn skip_type_arguments<'a>(tokens: &'a [Token<'a>]) -> Option<&'a [Token<'a>]> {
    if tokens.first() != Some(&P('<')) {
        return Some(tokens);
    }
    let mut depth = 0;
    for (i, token) in tokens.iter().enumerate() {
        match token {
            P('<') => depth += 1,
            P('>') if i == 0 || tokens[i - 1] != P('=') => {
                depth -= 1;
                if depth == 0 {
                    return Some(&tokens[i + 1..]);
                }
            }
            _ => {}
        }
    }
    None
}

fn static_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.contains([
            '?', '*', '(', ')', '[', ']', '{', '}', '#', '+', '$', '\n', '\r',
        ])
}

fn prefixes<'a>(
    app: &'a str,
    apps: &BTreeMap<&str, (Framework, &str)>,
    mounts: &BTreeMap<&'a str, Vec<Mount<'a>>>,
    registered_at: Option<usize>,
    seen: &mut BTreeSet<&'a str>,
    budget: &mut usize,
) -> BTreeSet<String> {
    // Never recurse indefinitely on cyclic mounts or unusually deep files.
    if *budget == 0 || seen.len() >= 32 || !seen.insert(app) {
        return BTreeSet::new();
    }
    *budget -= 1;
    let (_, base) = apps[app];
    let result = if let Some(parents) = mounts.get(app) {
        // Express mounts a live router. Hono instead copies the routes
        // already registered on its child; an ancestor mount also has to
        // come after the inner mount that copied this route. Mounts are
        // collected in source order.
        let start = registered_at.map_or(0, |at| parents.partition_point(|mount| mount.at <= at));
        parents[start..]
            .iter()
            .flat_map(|mount| {
                prefixes(
                    mount.parent,
                    apps,
                    mounts,
                    registered_at.map(|_| mount.at),
                    seen,
                    budget,
                )
                .into_iter()
                .map(move |p| join(&join(&p, mount.path), base))
            })
            .take(128)
            .collect()
    } else {
        BTreeSet::from([base.to_string()])
    };
    seen.remove(app);
    result
}
