//! The structure model: what `melopita map` knows about a project, independent of
//! the extractor or graph tool each fact came from. Every collection is kept
//! sorted so that two snapshots of the same tree serialize identically.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const VERSION: u32 = 1;

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    pub version: u32,
    /// Name of the project folder, never its absolute path.
    pub root: String,
    /// Extractors and graph tools that contributed, e.g. `codegraph`, `prisma`.
    pub sources: BTreeSet<String>,
    /// Files the graph tool indexed before their last change. Facts about
    /// them come from melopita's own scanners instead.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stale: Vec<String>,
    /// Module → modules (or `database`, `<package> (HTTP)`) it depends on.
    pub modules: BTreeMap<String, BTreeSet<String>>,
    pub pages: Vec<Page>,
    pub navigation: Vec<Navigation>,
    pub routes: Vec<Route>,
    pub client_calls: Vec<ClientCall>,
    pub tables: BTreeMap<String, Table>,
    pub enums: BTreeMap<String, Vec<String>>,
    pub relations: Vec<Relation>,
    /// Column renames recorded by migrations, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub renames: Vec<Rename>,
    pub findings: Vec<Finding>,
    /// Code file → module, so that an edit can be placed on the map.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub files: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Page {
    pub path: String,
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Navigation {
    /// A page path, or `layout` for links rendered by a layout.
    pub from: String,
    pub to: String,
    /// The file containing the link.
    pub via: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Route {
    pub method: String,
    pub path: String,
    pub handler: String,
    pub file: String,
    pub source: String,
}

impl Route {
    pub fn key(&self) -> String {
        format!("{} {}", self.method, self.path)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ClientCall {
    pub file: String,
    pub line: usize,
    pub method: String,
    /// The requested path, with interpolated segments written `*`.
    pub path: String,
    /// The matching route as `METHOD /path`, when one exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Table {
    pub columns: Vec<Column>,
    pub source: String,
    /// The schema file or migration that defines the table.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Column {
    pub name: String,
    #[serde(rename = "type")]
    pub ty: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub optional: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Relation {
    /// `Table.column`
    pub from: String,
    /// `Table.column`
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_delete: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Rename {
    pub table: String,
    pub from: String,
    pub to: String,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Finding {
    pub kind: String,
    pub severity: String,
    pub subject: String,
    pub detail: String,
}

fn is_false(value: &bool) -> bool {
    !*value
}
