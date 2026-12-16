//! The structural difference between two snapshots.

use super::model::{Finding, Model, Navigation, Page, Relation, Rename, Route};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Default, Serialize)]
pub struct Difference {
    pub added: Section,
    pub removed: Section,
    pub changed: Changed,
    pub summary: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Section {
    /// New or dropped tables with their columns.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub tables: BTreeMap<String, Vec<String>>,
    /// Columns of tables present in both snapshots.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub columns: BTreeMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub enums: BTreeMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub relations: Vec<Relation>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub routes: Vec<Route>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pages: Vec<Page>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub navigation: Vec<Navigation>,
    /// Module → dependencies that appeared or disappeared (a new module is
    /// listed with all its dependencies).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub modules: BTreeMap<String, Vec<String>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub findings: Vec<Finding>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub renamed_columns: Vec<Rename>,
    /// `Table.column`: `old type` → `new type`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub column_types: Vec<(String, String, String)>,
    /// Routes whose handler moved: key, old handler, new handler.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub handlers: Vec<(String, String, String)>,
}

pub fn compare(old: &Model, new: &Model) -> Difference {
    let mut d = Difference::default();
    tables(old, new, &mut d);
    for (name, values) in &new.enums {
        if !old.enums.contains_key(name) {
            d.added.enums.insert(name.clone(), values.clone());
        }
    }
    for (name, values) in &old.enums {
        if !new.enums.contains_key(name) {
            d.removed.enums.insert(name.clone(), values.clone());
        }
    }
    // A renamed column renames its relations too: compare them after the rename.
    let renamed = |relation: &Relation| {
        let mut relation = relation.clone();
        for rename in &d.changed.renamed_columns {
            let (from, to) = (format!("{}.{}", rename.table, rename.from), format!("{}.{}", rename.table, rename.to));
            if relation.from == from {
                relation.from.clone_from(&to);
            }
            if relation.to == from {
                relation.to.clone_from(&to);
            }
        }
        relation
    };
    let old_relations: Vec<Relation> = old.relations.iter().map(renamed).collect();
    (d.added.relations, d.removed.relations) = set_difference(&old_relations, &new.relations);

    let old_routes: BTreeMap<String, &Route> = old.routes.iter().map(|r| (r.key(), r)).collect();
    let new_routes: BTreeMap<String, &Route> = new.routes.iter().map(|r| (r.key(), r)).collect();
    for (key, route) in &new_routes {
        match old_routes.get(key) {
            None => d.added.routes.push((*route).clone()),
            Some(before) if before.handler != route.handler => {
                d.changed.handlers.push((key.clone(), before.handler.clone(), route.handler.clone()));
            }
            Some(_) => {}
        }
    }
    d.removed.routes = old_routes.iter().filter(|(k, _)| !new_routes.contains_key(*k)).map(|(_, r)| (*r).clone()).collect();

    let path = |p: &Page| p.path.clone();
    d.added.pages = new.pages.iter().filter(|p| !old.pages.iter().any(|o| o.path == p.path)).cloned().collect();
    d.removed.pages = old.pages.iter().filter(|p| !new.pages.iter().map(path).any(|n| n == p.path)).cloned().collect();
    let edge = |n: &Navigation| (n.from.clone(), n.to.clone());
    let old_edges: BTreeSet<_> = old.navigation.iter().map(edge).collect();
    let new_edges: BTreeSet<_> = new.navigation.iter().map(edge).collect();
    d.added.navigation = new.navigation.iter().filter(|n| !old_edges.contains(&edge(n))).cloned().collect();
    d.removed.navigation = old.navigation.iter().filter(|n| !new_edges.contains(&edge(n))).cloned().collect();

    d.added.modules = module_difference(&old.modules, &new.modules);
    d.removed.modules = module_difference(&new.modules, &old.modules);
    (d.added.findings, d.removed.findings) = set_difference(&old.findings, &new.findings);
    d.summary = summary(&d);
    d
}

fn tables(old: &Model, new: &Model, d: &mut Difference) {
    let names = |m: &Model, t: &str| -> Vec<String> { m.tables[t].columns.iter().map(|c| c.name.clone()).collect() };
    for table in new.tables.keys().filter(|t| !old.tables.contains_key(*t)) {
        d.added.tables.insert(table.clone(), names(new, table));
    }
    for table in old.tables.keys().filter(|t| !new.tables.contains_key(*t)) {
        d.removed.tables.insert(table.clone(), names(old, table));
    }
    let known: BTreeSet<&Rename> = old.renames.iter().collect();
    for (table, after) in new.tables.iter().filter(|(t, _)| old.tables.contains_key(*t)) {
        let before = &old.tables[table];
        let mut removed: Vec<&str> = before
            .columns
            .iter()
            .filter(|c| !after.columns.iter().any(|a| a.name == c.name))
            .map(|c| c.name.as_str())
            .collect();
        let mut added: Vec<&str> = after
            .columns
            .iter()
            .filter(|c| !before.columns.iter().any(|b| b.name == c.name))
            .map(|c| c.name.as_str())
            .collect();
        // A migration that renames the column is proof.
        for rename in new.renames.iter().filter(|r| &r.table == table && !known.contains(r)) {
            if removed.contains(&rename.from.as_str()) && added.contains(&rename.to.as_str()) {
                removed.retain(|c| *c != rename.from);
                added.retain(|c| *c != rename.to);
                d.changed.renamed_columns.push(rename.clone());
            }
        }
        // Without one, a single column swapped for another of the same type is
        // most likely a rename.
        if let ([from], [to]) = (removed.as_slice(), added.as_slice()) {
            let ty = |t: &super::model::Table, n: &str| t.columns.iter().find(|c| c.name == n).map(|c| c.ty.clone());
            if ty(before, from) == ty(after, to) {
                d.changed.renamed_columns.push(Rename {
                    table: table.clone(),
                    from: (*from).to_string(),
                    to: (*to).to_string(),
                    evidence: "same type, no migration found".to_string(),
                });
                removed.clear();
                added.clear();
            }
        }
        if !added.is_empty() {
            d.added.columns.insert(table.clone(), added.iter().map(|c| c.to_string()).collect());
        }
        if !removed.is_empty() {
            d.removed.columns.insert(table.clone(), removed.iter().map(|c| c.to_string()).collect());
        }
        for column in &after.columns {
            if let Some(previous) = before.columns.iter().find(|c| c.name == column.name)
                && previous.ty != column.ty
            {
                d.changed.column_types.push((format!("{table}.{}", column.name), previous.ty.clone(), column.ty.clone()));
            }
        }
    }
}

fn set_difference<T: Ord + Clone>(old: &[T], new: &[T]) -> (Vec<T>, Vec<T>) {
    let old_set: BTreeSet<&T> = old.iter().collect();
    let new_set: BTreeSet<&T> = new.iter().collect();
    (
        new_set.difference(&old_set).map(|t| (*t).clone()).collect(),
        old_set.difference(&new_set).map(|t| (*t).clone()).collect(),
    )
}

fn module_difference(
    base: &BTreeMap<String, BTreeSet<String>>,
    other: &BTreeMap<String, BTreeSet<String>>,
) -> BTreeMap<String, Vec<String>> {
    let empty = BTreeSet::new();
    other
        .iter()
        .filter_map(|(module, dependencies)| {
            let before = base.get(module);
            let new: Vec<String> = dependencies.difference(before.unwrap_or(&empty)).cloned().collect();
            (before.is_none() || !new.is_empty()).then(|| (module.clone(), new))
        })
        .collect()
}

fn summary(d: &Difference) -> String {
    let mut parts = Vec::new();
    let mut count = |n: usize, sign: &str, one: &str, many: &str| {
        if n > 0 {
            parts.push(format!("{sign}{n} {}", if n == 1 { one } else { many }));
        }
    };
    count(d.added.tables.len(), "+", "table", "tables");
    count(d.removed.tables.len(), "-", "table", "tables");
    count(d.added.columns.values().map(Vec::len).sum(), "+", "column", "columns");
    count(d.removed.columns.values().map(Vec::len).sum(), "-", "column", "columns");
    count(d.changed.renamed_columns.len(), "", "column renamed", "columns renamed");
    count(d.added.enums.len(), "+", "enum", "enums");
    count(d.removed.enums.len(), "-", "enum", "enums");
    count(d.added.routes.len(), "+", "route", "routes");
    count(d.removed.routes.len(), "-", "route", "routes");
    count(d.added.pages.len(), "+", "page", "pages");
    count(d.removed.pages.len(), "-", "page", "pages");
    let new_modules = d.added.modules.len();
    count(new_modules, "~", "module dependency changed", "module dependencies changed");
    for finding in &d.added.findings {
        parts.push(format!("new {}: {}", finding.kind, finding.subject));
    }
    if parts.is_empty() { "no structural change".to_string() } else { parts.join(", ") }
}

/// A readable report, one change per line.
pub fn text(d: &Difference) -> String {
    let mut out = String::new();
    let mut line = |s: String| {
        out.push_str(&s);
        out.push('\n');
    };
    for (sign, section) in [("+", &d.added), ("-", &d.removed)] {
        for (table, columns) in &section.tables {
            line(format!("{sign} table {table} ({})", columns.join(", ")));
        }
        for (table, columns) in &section.columns {
            for column in columns {
                line(format!("{sign} column {table}.{column}"));
            }
        }
        for (name, values) in &section.enums {
            line(format!("{sign} enum {name} ({})", values.join(", ")));
        }
        for relation in &section.relations {
            line(format!("{sign} relation {} → {}", relation.from, relation.to));
        }
        for route in &section.routes {
            line(format!("{sign} route {} → {}", route.key(), route.handler));
        }
        for page in &section.pages {
            line(format!("{sign} page {} ({})", page.path, page.file));
        }
        for nav in &section.navigation {
            line(format!("{sign} link {} → {}", nav.from, nav.to));
        }
        for (module, dependencies) in &section.modules {
            if dependencies.is_empty() {
                line(format!("{sign} module {module}"));
            }
            for dependency in dependencies {
                line(format!("{sign} dependency {module} → {dependency}"));
            }
        }
        for finding in &section.findings {
            line(format!("{sign} {} [{}] {}: {}", finding.kind, finding.severity, finding.subject, finding.detail));
        }
    }
    for rename in &d.changed.renamed_columns {
        line(format!("~ column {}.{} → {} ({})", rename.table, rename.from, rename.to, rename.evidence));
    }
    for (column, before, after) in &d.changed.column_types {
        line(format!("~ column {column}: {before} → {after}"));
    }
    for (route, before, after) in &d.changed.handlers {
        line(format!("~ route {route}: {before} → {after}"));
    }
    line(format!("Summary: {}", d.summary));
    out
}
