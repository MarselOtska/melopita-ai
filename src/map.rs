//! `melopita map`: a structural view of a project (modules, database, pages,
//! routes) built deterministically from the code, reusing a graph tool's
//! index when one is present, and the structural difference between two
//! snapshots.

mod codegraph;
mod diff;
mod mermaid;
pub mod model;
mod pages;
mod prisma;
mod routes;
mod scan;
mod sql;

use model::{Finding, Model};
use scan::{DATABASE_CLIENTS, Project};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

const DATABASE: &str = "database";

const USAGE: &str = "Usage: melopita map [ROOT] [--format json|mermaid] [--view all|architecture|data|pages] [--out FILE]
       melopita map diff OLD.json NEW.json [--format text|json]

map prints the structure of ROOT (default: the current folder) as JSON, or as
Mermaid diagrams. diff compares two JSON snapshots written by map.";

/// Import graph between project files.
#[derive(Default)]
pub struct Imports {
    /// File → project files it imports.
    pub forward: BTreeMap<String, BTreeSet<String>>,
    /// File → project files that import it.
    pub reverse: BTreeMap<String, BTreeSet<String>>,
    /// File → external packages it imports.
    pub external: BTreeMap<String, BTreeSet<String>>,
}

impl Imports {
    fn build(project: &Project) -> Self {
        let mut imports = Self::default();
        for (file, text) in project.code_files() {
            for specifier in scan::import_specifiers(text) {
                if let Some(target) = project.resolve(file, specifier) {
                    imports.forward.entry(file.clone()).or_default().insert(target.clone());
                    imports.reverse.entry(target).or_default().insert(file.clone());
                } else if let Some(package) = scan::package_name(specifier) {
                    imports.external.entry(file.clone()).or_default().insert(package);
                }
            }
        }
        imports
    }

    pub fn importers(&self, file: &str) -> impl Iterator<Item = &String> {
        self.reverse.get(file).into_iter().flatten()
    }
}

pub fn build(root: &Path) -> Result<Model, String> {
    let project = Project::load(root).map_err(|e| format!("{}: {e}", root.display()))?;
    let mut model = Model {
        version: model::VERSION,
        root: root
            .canonicalize()
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().into_owned()))
            .unwrap_or_default(),
        ..Model::default()
    };

    database(&project, &mut model);
    let imports = Imports::build(&project);

    // Routes: the graph tool's index for files it saw as they are now, melopita's
    // scanners for the rest and for whatever the index does not model.
    let mut routes = Vec::new();
    let mut indexed_files = BTreeSet::new();
    if let Some(index) = codegraph::load(root, &project)? {
        model.sources.insert("codegraph".to_string());
        model.stale = index.stale.into_iter().collect();
        indexed_files.extend(index.routes.iter().map(|r| r.file.clone()));
        routes = index.routes;
    }
    for (file, text) in project.code_files() {
        model.client_calls.extend(routes::client_calls(file, text));
        if indexed_files.contains(file) {
            continue;
        }
        let found = routes::scan(&project, file, text);
        if !found.is_empty() {
            model.sources.insert("route-scan".to_string());
        }
        routes.extend(found);
    }
    let mut unmounted = Vec::new();
    for (file, text) in project.python_files() {
        if !indexed_files.contains(file) {
            let found = routes::scan_fastapi(file, text);
            if !found.mounted.is_empty() || !found.unmounted.is_empty() {
                model.sources.insert("route-scan".to_string());
            }
            routes.extend(found.mounted);
            unmounted.extend(found.unmounted);
        }
    }
    routes.sort();
    routes.dedup_by(|a, b| a.method == b.method && a.path == b.path);
    routes::resolve_calls(&mut model.client_calls, &routes);
    // Prefer an application endpoint over a declaration at the same path.
    let mounted = routes.iter().map(model::Route::key).collect::<BTreeSet<_>>();
    routes.extend(unmounted.into_iter().filter(|route| !mounted.contains(&route.key())));
    routes.sort();
    routes.dedup_by(|a, b| a.method == b.method && a.path == b.path);
    model.routes = routes;

    let site = pages::pages(&project);
    if !site.pages.is_empty() {
        model.sources.insert("next".to_string());
    }
    model.navigation = pages::navigation(&project, &imports, &site);
    model.pages = site.pages;

    modules(&project, &imports, &mut model);
    findings(&project, &imports, &mut model);
    Ok(model)
}

fn database(project: &Project, model: &mut Model) {
    let mut schema = prisma::Schema::default();
    for (file, text) in &project.texts {
        if file.ends_with(".prisma") {
            prisma::parse(file, text, &mut schema);
        }
    }
    let mut replay = sql::Replay::default();
    for (file, text) in project.texts.iter().filter(|(f, _)| f.ends_with(".sql")) {
        replay.apply(file, text);
    }
    if !replay.tables.is_empty() || !replay.renames.is_empty() {
        model.sources.insert("sql".to_string());
    }
    model.renames = replay.renames;
    if schema.tables.is_empty() {
        model.tables = replay.tables;
        model.enums = replay.enums;
        model.relations = replay.relations;
    } else {
        // The schema is the source of truth; migrations only add evidence.
        model.sources.insert("prisma".to_string());
        model.tables = schema.tables;
        model.enums = schema.enums;
        model.relations = schema.relations;
    }
}

fn modules(project: &Project, imports: &Imports, model: &mut Model) {
    let mut modules: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for (file, _) in project.code_files() {
        let module = project.module_of(file);
        model.files.insert(file.clone(), module.clone());
        let dependencies = modules.entry(module.clone()).or_default();
        for target in imports.forward.get(file).into_iter().flatten() {
            let other = project.module_of(target);
            if other != module {
                dependencies.insert(other);
            }
        }
        for package in imports.external.get(file).into_iter().flatten() {
            if DATABASE_CLIENTS.contains(&package.as_str()) {
                dependencies.insert(DATABASE.to_string());
            }
        }
    }
    let route_files: BTreeMap<String, &str> = model.routes.iter().map(|r| (r.key(), r.file.as_str())).collect();
    for call in &model.client_calls {
        let Some(file) = call.route.as_ref().and_then(|key| route_files.get(key)) else { continue };
        let server = project.package_of(file).map(|p| p.name.clone()).unwrap_or_default();
        let client = project.module_of(&call.file);
        if project.package_of(&call.file).map(|p| &p.name) != Some(&server) {
            modules.entry(client).or_default().insert(format!("{server} (HTTP)"));
        }
    }
    model.modules = modules;
}

fn findings(project: &Project, imports: &Imports, model: &mut Model) {
    // A package that serves pages and opens a database connection itself
    // bypasses its API.
    let page_packages: BTreeSet<String> =
        model.pages.iter().filter_map(|p| project.package_of(&p.file)).map(|p| p.dir.clone()).collect();
    for (file, packages) in &imports.external {
        let Some(client) = packages.iter().find(|p| DATABASE_CLIENTS.contains(&p.as_str())) else { continue };
        let in_page_package = project.package_of(file).is_some_and(|p| page_packages.contains(&p.dir));
        let has_api = !model.routes.is_empty();
        if in_page_package && has_api {
            model.findings.push(Finding {
                kind: "layer-violation".to_string(),
                severity: "high".to_string(),
                subject: file.clone(),
                detail: format!("{} reaches the database through {client}, bypassing the API", project.module_of(file)),
            });
        }
    }
    let reached: BTreeSet<&str> = model.navigation.iter().map(|n| n.to.as_str()).collect();
    for page in &model.pages {
        if page.path != "/" && !reached.contains(page.path.as_str()) {
            model.findings.push(Finding {
                kind: "orphan-page".to_string(),
                severity: "low".to_string(),
                subject: page.path.clone(),
                detail: format!("No link or navigation reaches {}", page.file),
            });
        }
    }
    model.findings.sort();
}

pub fn run(args: &[&str]) -> Result<(), String> {
    if let ["diff", rest @ ..] = args {
        return run_diff(rest);
    }
    let mut root = ".";
    let mut format = "json";
    let mut view = "all";
    let mut out = None;
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        match *arg {
            "--format" => format = rest.next().copied().ok_or(USAGE)?,
            "--view" => view = rest.next().copied().ok_or(USAGE)?,
            "--out" => out = Some(rest.next().copied().ok_or(USAGE)?),
            "--help" | "-h" => {
                println!("{USAGE}");
                return Ok(());
            }
            value if !value.starts_with('-') => root = value,
            _ => return Err(USAGE.to_string()),
        }
    }
    let model = build(Path::new(root))?;
    let text = match format {
        "json" => serde_json::to_string_pretty(&model).map_err(|e| e.to_string())? + "\n",
        "mermaid" => mermaid::render(&model, view)?,
        _ => return Err(USAGE.to_string()),
    };
    write(out, &text)
}

fn run_diff(args: &[&str]) -> Result<(), String> {
    let (old, new, format) = match args {
        [old, new] => (old, new, "text"),
        [old, new, "--format", format] => (old, new, *format),
        _ => return Err(USAGE.to_string()),
    };
    let read = |file: &str| -> Result<Model, String> {
        let text = fs::read_to_string(file).map_err(|e| format!("{file}: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("{file}: {e}"))
    };
    let difference = diff::compare(&read(old)?, &read(new)?);
    let text = match format {
        "json" => serde_json::to_string_pretty(&difference).map_err(|e| e.to_string())? + "\n",
        "text" => diff::text(&difference),
        _ => return Err(USAGE.to_string()),
    };
    write(None, &text)
}

fn write(out: Option<&str>, text: &str) -> Result<(), String> {
    match out {
        Some(file) => fs::write(file, text).map_err(|e| format!("{file}: {e}")),
        None => {
            print!("{text}");
            Ok(())
        }
    }
}
