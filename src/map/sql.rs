//! Replays SQL schema files and migrations, in path order, into tables,
//! enums and relations, and records every column rename as evidence for diffs.

use super::model::{Column, Relation, Rename, Table};
use std::collections::BTreeMap;

#[derive(Default)]
pub struct Replay {
    pub tables: BTreeMap<String, Table>,
    pub enums: BTreeMap<String, Vec<String>>,
    pub relations: Vec<Relation>,
    pub renames: Vec<Rename>,
}

/// Whether a `.sql` file describes the schema: a migration or a schema dump.
pub fn is_schema_file(file: &str) -> bool {
    let name = file.rsplit('/').next().unwrap_or(file);
    name == "schema.sql"
        || file
            .split('/')
            .any(|segment| matches!(segment, "migrations" | "migration" | "migrate"))
}

#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Word,
    Quoted,
    Text,
    Punct,
}

#[derive(Debug, Clone)]
struct Token {
    text: String,
    kind: Kind,
}

impl Token {
    fn is(&self, keyword: &str) -> bool {
        self.kind == Kind::Word && self.text.eq_ignore_ascii_case(keyword)
    }

    fn is_punct(&self, punct: &str) -> bool {
        self.kind == Kind::Punct && self.text == punct
    }
}

fn tokenize(sql: &str) -> Vec<Token> {
    let without_comments: String =
        sql.lines().map(|line| line.split("--").next().unwrap_or("")).collect::<Vec<_>>().join("\n");
    let chars: Vec<char> = without_comments.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if matches!(c, '"' | '`' | '\'') || (c == '[' && chars.get(i + 1) != Some(&']')) {
            let close = if c == '[' { ']' } else { c };
            let start = i + 1;
            i = start;
            while i < chars.len() && chars[i] != close {
                i += 1;
            }
            let kind = if c == '\'' { Kind::Text } else { Kind::Quoted };
            tokens.push(Token { text: chars[start..i.min(chars.len())].iter().collect(), kind });
            i += 1;
        } else if c.is_alphanumeric() || c == '_' || c == '$' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_' || chars[i] == '$') {
                i += 1;
            }
            tokens.push(Token { text: chars[start..i].iter().collect(), kind: Kind::Word });
        } else {
            tokens.push(Token { text: c.to_string(), kind: Kind::Punct });
            i += 1;
        }
    }
    tokens
}

impl Replay {
    pub fn apply(&mut self, file: &str, sql: &str) {
        for statement in tokenize(sql).split(|t| t.is_punct(";")) {
            self.statement(file, statement);
        }
    }

    fn statement(&mut self, file: &str, t: &[Token]) {
        let mut cursor = Cursor { t, i: 0 };
        if cursor.eat("CREATE") {
            cursor.eat("OR");
            cursor.eat("REPLACE");
            cursor.eat("TEMPORARY");
            cursor.eat("TEMP");
            cursor.eat("UNLOGGED");
            if cursor.eat("TABLE") {
                cursor.eat_all(&["IF", "NOT", "EXISTS"]);
                let Some(name) = cursor.name() else { return };
                if cursor.peek_punct("(") {
                    let body = cursor.group();
                    let mut table = Table { columns: Vec::new(), source: "sql".to_string(), file: file.to_string() };
                    for definition in split_top_level(body) {
                        self.definition(&name, definition, &mut table);
                    }
                    self.tables.insert(name, table);
                }
            } else if cursor.eat("TYPE") {
                let Some(name) = cursor.name() else { return };
                if cursor.eat("AS") && cursor.eat("ENUM") {
                    let values = t[cursor.i..].iter().filter(|t| t.kind == Kind::Text).map(|t| t.text.clone()).collect();
                    self.enums.insert(name, values);
                }
            }
        } else if cursor.eat("ALTER") {
            if cursor.eat("TABLE") {
                cursor.eat_all(&["IF", "EXISTS"]);
                cursor.eat("ONLY");
                let Some(name) = cursor.name() else { return };
                for action in split_top_level(&t[cursor.i..]) {
                    self.alter(file, &name, action);
                }
            } else if cursor.eat("TYPE") {
                let Some(name) = cursor.name() else { return };
                if cursor.eat("ADD") && cursor.eat("VALUE") {
                    cursor.eat_all(&["IF", "NOT", "EXISTS"]);
                    if let Some(value) = t.get(cursor.i).filter(|t| t.kind == Kind::Text) {
                        self.enums.entry(name).or_default().push(value.text.clone());
                    }
                }
            }
        } else if cursor.eat("DROP") {
            if cursor.eat("TABLE") {
                cursor.eat_all(&["IF", "EXISTS"]);
                while let Some(name) = cursor.name() {
                    self.tables.remove(&name);
                    self.relations.retain(|r| !r.from.starts_with(&format!("{name}.")) && !r.to.starts_with(&format!("{name}.")));
                    if !cursor.eat_punct(",") {
                        break;
                    }
                }
            } else if cursor.eat("TYPE") {
                cursor.eat_all(&["IF", "EXISTS"]);
                if let Some(name) = cursor.name() {
                    self.enums.remove(&name);
                }
            }
        }
    }

    /// One entry of a `CREATE TABLE` body: a column or a table constraint.
    fn definition(&mut self, table_name: &str, t: &[Token], table: &mut Table) {
        let Some(first) = t.first() else { return };
        if ["CONSTRAINT", "PRIMARY", "UNIQUE", "FOREIGN", "CHECK", "INDEX", "KEY", "EXCLUDE"]
            .iter()
            .any(|k| first.is(k))
        {
            self.foreign_key(table_name, t);
            return;
        }
        if let Some(column) = column(t) {
            self.inline_reference(table_name, &column.name, t);
            table.columns.push(column);
        }
    }

    fn alter(&mut self, file: &str, table: &str, t: &[Token]) {
        let mut cursor = Cursor { t, i: 0 };
        if cursor.eat("ADD") {
            if cursor.peek_any(&["CONSTRAINT", "PRIMARY", "FOREIGN", "UNIQUE", "CHECK", "EXCLUDE"]) {
                self.foreign_key(table, &t[cursor.i..]);
                return;
            }
            cursor.eat("COLUMN");
            cursor.eat_all(&["IF", "NOT", "EXISTS"]);
            if let Some(column) = column(&t[cursor.i..]) {
                self.inline_reference(table, &column.name, &t[cursor.i..]);
                let columns = &mut self.tables.entry(table.to_string()).or_default().columns;
                columns.retain(|c| c.name != column.name);
                columns.push(column);
            }
        } else if cursor.eat("DROP") {
            if cursor.peek_any(&["CONSTRAINT"]) {
                return;
            }
            cursor.eat("COLUMN");
            cursor.eat_all(&["IF", "EXISTS"]);
            if let Some(name) = cursor.name()
                && let Some(entry) = self.tables.get_mut(table)
            {
                entry.columns.retain(|c| c.name != name);
                let key = format!("{table}.{name}");
                self.relations.retain(|r| r.from != key);
            }
        } else if cursor.eat("RENAME") {
            if cursor.eat("TO") {
                if let Some(new_name) = cursor.name()
                    && let Some(entry) = self.tables.remove(table)
                {
                    self.tables.insert(new_name, entry);
                }
                return;
            }
            if cursor.peek_any(&["CONSTRAINT"]) {
                return;
            }
            cursor.eat("COLUMN");
            let (Some(from), true, Some(to)) = (cursor.name(), cursor.eat("TO"), cursor.name()) else { return };
            if let Some(entry) = self.tables.get_mut(table) {
                for column in entry.columns.iter_mut().filter(|c| c.name == from) {
                    column.name.clone_from(&to);
                }
            }
            let (old, new) = (format!("{table}.{from}"), format!("{table}.{to}"));
            for relation in &mut self.relations {
                if relation.from == old {
                    relation.from.clone_from(&new);
                }
                if relation.to == old {
                    relation.to.clone_from(&new);
                }
            }
            self.renames.push(Rename { table: table.to_string(), from, to, evidence: file.to_string() });
        } else if cursor.eat("ALTER") {
            cursor.eat("COLUMN");
            let Some(name) = cursor.name() else { return };
            let Some(column) = self.tables.get_mut(table).and_then(|e| e.columns.iter_mut().find(|c| c.name == name)) else {
                return;
            };
            let set = cursor.eat("SET");
            let drop = !set && cursor.eat("DROP");
            let retyped = if set { cursor.eat("DATA") && cursor.eat("TYPE") } else { !drop && cursor.eat("TYPE") };
            if retyped {
                column.ty = type_text(&t[cursor.i..]);
            } else if (set || drop) && cursor.eat("NOT") && cursor.eat("NULL") {
                column.optional = drop;
            }
        }
    }

    /// `[CONSTRAINT x] FOREIGN KEY (a) REFERENCES t (b) [ON DELETE …]`
    fn foreign_key(&mut self, table: &str, t: &[Token]) {
        let Some(at) = t.windows(2).position(|w| w[0].is("FOREIGN") && w[1].is("KEY")) else { return };
        let mut cursor = Cursor { t, i: at + 2 };
        let columns = names(cursor.group());
        if !cursor.eat("REFERENCES") {
            return;
        }
        let Some(target) = cursor.name() else { return };
        let references = if cursor.peek_punct("(") { names(cursor.group()) } else { vec!["id".to_string()] };
        let on_delete = on_delete(&t[cursor.i..]);
        for (column, reference) in columns.iter().zip(&references) {
            self.add_relation(format!("{table}.{column}"), format!("{target}.{reference}"), on_delete.clone());
        }
    }

    /// `column type REFERENCES t (b)` inside a column definition.
    fn inline_reference(&mut self, table: &str, column: &str, t: &[Token]) {
        let Some(at) = t.iter().position(|t| t.is("REFERENCES")) else { return };
        let mut cursor = Cursor { t, i: at + 1 };
        let Some(target) = cursor.name() else { return };
        let reference = if cursor.peek_punct("(") { names(cursor.group()).into_iter().next() } else { None };
        let on_delete = on_delete(&t[cursor.i..]);
        self.add_relation(
            format!("{table}.{column}"),
            format!("{target}.{}", reference.unwrap_or_else(|| "id".to_string())),
            on_delete,
        );
    }

    fn add_relation(&mut self, from: String, to: String, on_delete: Option<String>) {
        self.relations.retain(|r| r.from != from);
        self.relations.push(Relation { from, to, on_delete });
        self.relations.sort();
    }
}

fn column(t: &[Token]) -> Option<Column> {
    let name = t.first().filter(|t| t.kind != Kind::Punct)?.text.clone();
    let rest = &t[1..];
    let primary = rest.windows(2).any(|w| w[0].is("PRIMARY") && w[1].is("KEY"));
    let not_null = rest.windows(2).any(|w| w[0].is("NOT") && w[1].is("NULL"));
    Some(Column { name, ty: type_text(rest), optional: !(primary || not_null) })
}

/// The column type: every token up to the first constraint keyword.
fn type_text(t: &[Token]) -> String {
    const STOP: &[&str] = &[
        "NOT", "NULL", "DEFAULT", "PRIMARY", "REFERENCES", "UNIQUE", "CHECK", "CONSTRAINT", "COLLATE", "GENERATED", "USING",
    ];
    let mut text = String::new();
    let mut depth = 0usize;
    for token in t {
        if depth == 0 && (STOP.iter().any(|k| token.is(k)) || token.is_punct(",")) {
            break;
        }
        if token.is_punct("(") {
            depth += 1;
        } else if token.is_punct(")") {
            depth = depth.saturating_sub(1);
        }
        if token.kind != Kind::Punct && !text.is_empty() && !text.ends_with(['(', ',']) {
            text.push(' ');
        }
        text.push_str(&token.text);
    }
    text
}

fn on_delete(t: &[Token]) -> Option<String> {
    let at = t.windows(2).position(|w| w[0].is("ON") && w[1].is("DELETE"))?;
    let words: Vec<String> = t[at + 2..].iter().take(2).map(|t| t.text.to_ascii_uppercase()).collect();
    // RESTRICT and NO ACTION are the default: leave them out, as Prisma does.
    match words.first().map(String::as_str) {
        Some("CASCADE") => Some("Cascade".to_string()),
        Some("SET") if words.get(1).map(String::as_str) == Some("NULL") => Some("SetNull".to_string()),
        Some("SET") => Some("SetDefault".to_string()),
        _ => None,
    }
}

fn names(t: &[Token]) -> Vec<String> {
    t.iter().filter(|t| t.kind != Kind::Punct).map(|t| t.text.clone()).collect()
}

/// Splits on commas outside parentheses.
fn split_top_level(t: &[Token]) -> Vec<&[Token]> {
    let mut parts = Vec::new();
    let (mut depth, mut start) = (0usize, 0);
    for (i, token) in t.iter().enumerate() {
        if token.is_punct("(") {
            depth += 1;
        } else if token.is_punct(")") {
            depth = depth.saturating_sub(1);
        } else if token.is_punct(",") && depth == 0 {
            parts.push(&t[start..i]);
            start = i + 1;
        }
    }
    parts.push(&t[start..]);
    parts.into_iter().filter(|p| !p.is_empty()).collect()
}

struct Cursor<'a> {
    t: &'a [Token],
    i: usize,
}

impl<'a> Cursor<'a> {
    fn eat(&mut self, keyword: &str) -> bool {
        let found = self.t.get(self.i).is_some_and(|t| t.is(keyword));
        if found {
            self.i += 1;
        }
        found
    }

    fn eat_all(&mut self, keywords: &[&str]) {
        let matches = keywords.iter().enumerate().all(|(k, word)| self.t.get(self.i + k).is_some_and(|t| t.is(word)));
        if matches {
            self.i += keywords.len();
        }
    }

    fn eat_punct(&mut self, punct: &str) -> bool {
        let found = self.peek_punct(punct);
        if found {
            self.i += 1;
        }
        found
    }

    fn peek_punct(&self, punct: &str) -> bool {
        self.t.get(self.i).is_some_and(|t| t.is_punct(punct))
    }

    fn peek_any(&self, keywords: &[&str]) -> bool {
        self.t.get(self.i).is_some_and(|t| keywords.iter().any(|k| t.is(k)))
    }

    /// A possibly schema-qualified name; returns its last part.
    fn name(&mut self) -> Option<String> {
        loop {
            let token = self.t.get(self.i).filter(|t| matches!(t.kind, Kind::Word | Kind::Quoted))?;
            self.i += 1;
            if !self.eat_punct(".") {
                return Some(token.text.clone());
            }
        }
    }

    /// The tokens inside the parenthesized group at the cursor.
    fn group(&mut self) -> &'a [Token] {
        if !self.peek_punct("(") {
            return &[];
        }
        let start = self.i + 1;
        let mut depth = 0;
        while let Some(token) = self.t.get(self.i) {
            if token.is_punct("(") {
                depth += 1;
            } else if token.is_punct(")") {
                depth -= 1;
                if depth == 0 {
                    self.i += 1;
                    return &self.t[start..self.i - 1];
                }
            }
            self.i += 1;
        }
        &self.t[start..]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn columns(replay: &Replay, table: &str) -> Vec<(String, String, bool)> {
        replay.tables[table].columns.iter().map(|c| (c.name.clone(), c.ty.clone(), c.optional)).collect()
    }

    #[test]
    fn replays_migrations() {
        let mut replay = Replay::default();
        replay.apply(
            "m/0001/migration.sql",
            r#"
-- CreateTable
CREATE TABLE "User" ("id" SERIAL NOT NULL, "name" TEXT, CONSTRAINT "User_pkey" PRIMARY KEY ("id"));
CREATE TABLE IF NOT EXISTS public."Post" (
    id integer PRIMARY KEY,
    author_id integer REFERENCES "User"(id) ON DELETE CASCADE,
    price numeric(10, 2) NOT NULL DEFAULT 0
);
CREATE TYPE "Role" AS ENUM ('A', 'B');
"#,
        );
        replay.apply(
            "m/0002/migration.sql",
            r#"ALTER TABLE "User" ADD COLUMN "role" "Role" NOT NULL DEFAULT 'A', ADD CONSTRAINT "u_fk" FOREIGN KEY ("id") REFERENCES "Post"("id");
ALTER TABLE "Post" RENAME COLUMN "price" TO "priceCents";
ALTER TABLE "User" ALTER COLUMN "name" SET NOT NULL;
ALTER TYPE "Role" ADD VALUE 'C';"#,
        );
        assert_eq!(
            columns(&replay, "User"),
            [("id".into(), "SERIAL".into(), false), ("name".into(), "TEXT".into(), false), ("role".into(), "Role".into(), false)]
        );
        assert_eq!(
            columns(&replay, "Post"),
            [
                ("id".into(), "integer".into(), false),
                ("author_id".into(), "integer".into(), true),
                ("priceCents".into(), "numeric(10,2)".into(), false)
            ]
        );
        assert_eq!(replay.enums["Role"], ["A", "B", "C"]);
        assert_eq!(
            replay.relations,
            [
                Relation { from: "Post.author_id".into(), to: "User.id".into(), on_delete: Some("Cascade".into()) },
                Relation { from: "User.id".into(), to: "Post.id".into(), on_delete: None },
            ]
        );
        assert_eq!(
            replay.renames,
            [Rename { table: "Post".into(), from: "price".into(), to: "priceCents".into(), evidence: "m/0002/migration.sql".into() }]
        );
    }

    #[test]
    fn recognizes_schema_files() {
        assert!(is_schema_file("apps/api/prisma/migrations/0001_init/migration.sql"));
        assert!(is_schema_file("db/schema.sql"));
        assert!(!is_schema_file("scripts/seed.sql"));
    }
}
