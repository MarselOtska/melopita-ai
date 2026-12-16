//! HTTP routes declared in code and the client requests that reach them.
//! These scanners cover a file when no graph tool has indexed it.

use super::{
    model::{ClientCall, Route},
    pages::app_path,
    scan::{Project, is_identifier, normalize_target, path_matches, string_at},
};

mod fastapi;
mod js;

pub use fastapi::scan as scan_fastapi;

const NEST_METHODS: &[(&str, &str)] = &[
    ("@Get(", "GET"),
    ("@Post(", "POST"),
    ("@Put(", "PUT"),
    ("@Patch(", "PATCH"),
    ("@Delete(", "DELETE"),
    ("@Head(", "HEAD"),
    ("@Options(", "OPTIONS"),
    ("@All(", "ALL"),
];
const HTTP_METHODS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

/// Routes a file declares, by any framework melopita recognizes.
pub fn scan(project: &Project, file: &str, text: &str) -> Vec<Route> {
    let mut routes = nest(file, text);
    routes.extend(next_handlers(project, file, text));
    routes.extend(js::scan(file, text));
    routes
}

/// NestJS controllers: `@Controller('prefix')` and method decorators.
fn nest(file: &str, text: &str) -> Vec<Route> {
    let mut routes = Vec::new();
    if !text.contains("@Controller(") { return routes; }
    let mut prefix: Option<String> = None;
    let mut class = String::new();
    let mut pending: Vec<(String, String)> = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(rest) = line.strip_prefix("@Controller(") {
            prefix = Some(first_string(rest).unwrap_or_default());
            continue;
        }
        let declaration = line.strip_prefix("export ").unwrap_or(line);
        let declaration = declaration.strip_prefix("default ").unwrap_or(declaration);
        if prefix.is_some()
            && let Some(rest) = declaration.strip_prefix("class ")
        {
            class = rest.chars().take_while(|c| is_identifier(*c)).collect();
            continue;
        }
        let Some(controller) = &prefix else { continue };
        if let Some((decorator, method)) = NEST_METHODS.iter().find(|(d, _)| line.starts_with(d)) {
            let path = first_string(&line[decorator.len()..]).unwrap_or_default();
            pending.push((method.to_string(), join(controller, &path)));
            continue;
        }
        if pending.is_empty() || line.starts_with('@') || line.is_empty() {
            continue;
        }
        let name = line
            .trim_start_matches("public ")
            .trim_start_matches("async ")
            .chars()
            .take_while(|c| is_identifier(*c))
            .collect::<String>();
        for (method, path) in pending.drain(..) {
            routes.push(Route {
                method,
                path,
                handler: format!("{class}.{name}"),
                file: file.to_string(),
                source: "scan".to_string(),
            });
        }
    }
    routes
}

/// Next.js App Router handlers: `app/**/route.ts` exporting `GET`, `POST`, …
fn next_handlers(project: &Project, file: &str, text: &str) -> Vec<Route> {
    let Some(rest) = project.package_of(file).filter(|p| p.next).and_then(|p| p.relative(file)) else { return Vec::new() };
    let rest = rest.strip_prefix("src/").unwrap_or(rest);
    let Some(inside) = rest.strip_prefix("app/") else { return Vec::new() };
    let (dir, name) = inside.rsplit_once('/').unwrap_or(("", inside));
    if name.split('.').next() != Some("route") {
        return Vec::new();
    }
    let path = app_path(dir)
        .split('/')
        .map(|s| match s.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
            Some(param) => format!(":{}", param.trim_start_matches("...")),
            None => s.to_string(),
        })
        .collect::<Vec<_>>()
        .join("/");
    let path = if path.is_empty() { "/".to_string() } else { path };
    HTTP_METHODS
        .iter()
        .filter(|m| {
            ["export async function ", "export function ", "export const "]
                .iter()
                .any(|k| text.contains(&format!("{k}{m}")))
        })
        .map(|m| Route {
            method: m.to_string(),
            path: path.clone(),
            handler: format!("{file}#{m}"),
            file: file.to_string(),
            source: "scan".to_string(),
        })
        .collect()
}

/// `fetch(url, { method })` calls whose URL is a path on some API.
pub fn client_calls(file: &str, text: &str) -> Vec<ClientCall> {
    let mut calls = Vec::new();
    let (mut previous, mut line) = (0, 1);
    for (at, _) in text.match_indices("fetch(") {
        if text[..at].ends_with(|c: char| is_identifier(c) || c == '.') && !text[..at].ends_with("window.") {
            continue;
        }
        let start = at + "fetch(".len();
        let start = start + text[start..].len() - text[start..].trim_start().len();
        let Some((raw, after)) = string_at(text, start) else { continue };
        let Some(path) = normalize_target(raw) else { continue };
        let end = call_end(text, after);
        let method = text[after..end]
            .find("method:")
            .and_then(|m| {
                let value = after + m + "method:".len();
                let value = value + text[value..].len() - text[value..].trim_start().len();
                string_at(text, value).map(|(s, _)| s.to_ascii_uppercase())
            })
            .unwrap_or_else(|| "GET".to_string());
        line += text[previous..at].matches('\n').count();
        previous = at;
        calls.push(ClientCall { file: file.to_string(), line, method, path, route: None });
    }
    calls
}

/// Links each call to the route it requests.
pub fn resolve_calls(calls: &mut [ClientCall], routes: &[Route]) {
    for call in calls {
        call.route = routes
            .iter()
            .filter(|r| (r.method == call.method || r.method == "ALL") && path_matches(&r.path, &call.path))
            .min_by_key(|r| r.path.matches(':').count())
            .map(Route::key);
    }
}

/// Offset of the parenthesis that closes the call whose arguments continue at `from`.
fn call_end(text: &str, from: usize) -> usize {
    let mut depth = 1;
    let mut chars = text[from..].char_indices();
    while let Some((i, c)) = chars.next() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return from + i;
                }
            }
            '\'' | '"' | '`' => {
                for (_, d) in chars.by_ref() {
                    if d == c {
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    text.len()
}

fn first_string(arguments: &str) -> Option<String> {
    let close = arguments.find(')').unwrap_or(arguments.len());
    let quote = arguments.find(['\'', '"', '`']).filter(|q| *q < close)?;
    string_at(arguments, quote).map(|(s, _)| s.to_string())
}

fn join(prefix: &str, path: &str) -> String {
    let segments: Vec<&str> = prefix.split('/').chain(path.split('/')).filter(|s| !s.is_empty()).collect();
    format!("/{}", segments.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_nest_controllers() {
        let text = "@Controller('cart')\nexport class CartController {\n  @Get()\n  get() {}\n\n  @Delete('items/:id')\n  @HttpCode(204)\n  async removeItem(@Param('id') id: number) {}\n}\n@Controller()\nexport class UsersController {\n  @Get('me')\n  me() {}\n}\n";
        let routes: Vec<_> = nest("c.ts", text).into_iter().map(|r| format!("{} {} {}", r.method, r.path, r.handler)).collect();
        assert_eq!(routes, ["GET /cart CartController.get", "DELETE /cart/items/:id CartController.removeItem", "GET /me UsersController.me"]);
    }

    #[test]
    fn resolves_the_first_most_specific_route() {
        let routes = nest("a.ts", "@Controller('users')\n@Get(':id')\nbyId() {}\n@All('me')\nme() {}\n@Get('me')\ngetMe() {}");
        let mut calls = client_calls("b.ts", "fetch('/users/me'); fetch('/users/1');\nfetch('other');\nfetch('/missing')");
        resolve_calls(&mut calls, &routes);
        assert_eq!(calls[0].route.as_deref(), Some("ALL /users/me"));
        assert_eq!(calls[1].route.as_deref(), Some("GET /users/:id"));
        assert_eq!(calls[2].line, 3);
        assert_eq!(calls[2].route, None);
    }

    #[test]
    fn reads_fetch_calls() {
        let text = "await fetch(`${API}/cart/items/${id}`, {\n  method: 'DELETE',\n  headers: h(),\n});\nconst r = await fetch(`${API}/products`, { cache: 'no-store' });\nprefetch('/x');";
        let calls: Vec<_> = client_calls("a.ts", text).into_iter().map(|c| format!("{} {} {}", c.line, c.method, c.path)).collect();
        assert_eq!(calls, ["1 DELETE /cart/items/*", "5 GET /products"]);
    }
}
