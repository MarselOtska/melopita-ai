//! Tables, enums and relations declared in a Prisma schema.

use super::model::{Column, Relation, Table};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
pub struct Schema {
    pub tables: BTreeMap<String, Table>,
    pub enums: BTreeMap<String, Vec<String>>,
    pub relations: Vec<Relation>,
}

struct Block {
    kind: String,
    name: String,
    lines: Vec<String>,
}

pub fn parse(file: &str, text: &str, schema: &mut Schema) {
    let blocks = blocks(text);
    let models: BTreeSet<&str> =
        blocks.iter().filter(|b| b.kind == "model").map(|b| b.name.as_str()).collect();
    for block in &blocks {
        if block.kind == "enum" {
            let values = block
                .lines
                .iter()
                .filter(|line| !line.starts_with("@@"))
                .filter_map(|line| line.split_whitespace().next())
                .map(str::to_string)
                .collect();
            schema.enums.insert(block.name.clone(), values);
            continue;
        }
        let mut columns = Vec::new();
        for line in block.lines.iter().filter(|line| !line.starts_with("@@")) {
            let mut tokens = line.split_whitespace();
            let (Some(name), Some(ty)) = (tokens.next(), tokens.next()) else { continue };
            let attributes = tokens.collect::<Vec<_>>().join(" ");
            let base = ty.trim_end_matches('?').trim_end_matches("[]");
            if models.contains(base) {
                relations(&block.name, base, &attributes, &mut schema.relations);
            } else {
                columns.push(Column {
                    name: name.to_string(),
                    ty: ty.trim_end_matches('?').to_string(),
                    optional: ty.ends_with('?'),
                });
            }
        }
        schema.tables.insert(block.name.clone(), Table { columns, source: "prisma".to_string(), file: file.to_string() });
    }
    schema.relations.sort();
    schema.relations.dedup();
}

fn blocks(text: &str) -> Vec<Block> {
    let mut blocks = Vec::new();
    let mut current: Option<Block> = None;
    for raw in text.lines() {
        let line = raw.split("//").next().unwrap_or("").trim();
        if let Some(block) = current.as_mut() {
            if line == "}" {
                blocks.extend(current.take());
            } else if !line.is_empty() {
                block.lines.push(line.to_string());
            }
            continue;
        }
        let mut tokens = line.split_whitespace();
        if let (Some(kind @ ("model" | "enum")), Some(name)) = (tokens.next(), tokens.next())
            && line.ends_with('{')
        {
            current = Some(Block { kind: kind.to_string(), name: name.to_string(), lines: Vec::new() });
        }
    }
    blocks
}

/// `@relation(fields: [a], references: [b], onDelete: Cascade)` on the side
/// that holds the foreign key.
fn relations(model: &str, target: &str, attributes: &str, out: &mut Vec<Relation>) {
    let Some(start) = attributes.find("@relation(") else { return };
    let arguments = &attributes[start + "@relation(".len()..];
    let fields = list(arguments, "fields:");
    let references = list(arguments, "references:");
    let on_delete = arguments.find("onDelete:").and_then(|at| {
        arguments[at + "onDelete:".len()..]
            .trim_start()
            .split(|c: char| !c.is_alphanumeric())
            .next()
            .map(str::to_string)
    });
    for (field, reference) in fields.iter().zip(&references) {
        out.push(Relation {
            from: format!("{model}.{field}"),
            to: format!("{target}.{reference}"),
            on_delete: on_delete.clone(),
        });
    }
}

fn list(arguments: &str, key: &str) -> Vec<String> {
    let Some(at) = arguments.find(key) else { return Vec::new() };
    let rest = &arguments[at + key.len()..];
    let (Some(open), Some(close)) = (rest.find('['), rest.find(']')) else { return Vec::new() };
    rest[open + 1..close].split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SCHEMA: &str = r#"
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL") // postgres://
}

/// A buyer.
model User {
  id    Int     @id @default(autoincrement())
  name  String?
  tags  String[]
  role  Role    @default(CUSTOMER)
  cart  Cart?
}

enum Role {
  CUSTOMER
  ADMIN
}

model Cart {
  id     Int  @id
  userId Int  @unique
  user   User @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@index([userId])
}
"#;

    #[test]
    fn reads_columns_enums_and_relations() {
        let mut schema = Schema::default();
        parse("schema.prisma", SCHEMA, &mut schema);
        assert_eq!(schema.tables["User"].file, "schema.prisma");
        let user: Vec<_> = schema.tables["User"].columns.iter().map(|c| (c.name.as_str(), c.ty.as_str(), c.optional)).collect();
        assert_eq!(user, [("id", "Int", false), ("name", "String", true), ("tags", "String[]", false), ("role", "Role", false)]);
        assert_eq!(schema.enums["Role"], ["CUSTOMER", "ADMIN"]);
        assert_eq!(
            schema.relations,
            [Relation { from: "Cart.userId".into(), to: "User.id".into(), on_delete: Some("Cascade".into()) }]
        );
        assert_eq!(schema.tables["Cart"].columns.len(), 2);
    }
}
