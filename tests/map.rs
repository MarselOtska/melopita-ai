use serde_json::{Value, json};
use std::{fs, path::Path, process::Command};

fn map(dir: &Path, args: &[&str]) -> Vec<u8> {
    let output = Command::new(env!("CARGO_BIN_EXE_melopita"))
        .current_dir(dir)
        .arg("map")
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "melopita map {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

#[test]
fn maps_pages_navigation_and_api_calls() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    fs::write(
        root.join("package.json"),
        r#"{"dependencies":{"next":"*"}}"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("app/items")).unwrap();
    fs::create_dir_all(root.join("app/api/items/[id]")).unwrap();
    fs::write(
        root.join("app/page.tsx"),
        r#"export default () => <a href="/items">Items</a>;"#,
    )
    .unwrap();
    fs::write(
        root.join("app/items/page.tsx"),
        "export default async function Items() { return fetch('/api/items/42'); }",
    )
    .unwrap();
    fs::write(
        root.join("app/api/items/[id]/route.ts"),
        "export function GET() { return new Response(); }",
    )
    .unwrap();

    let model: Value = serde_json::from_slice(&map(root, &["."])).unwrap();
    assert_eq!(
        model["pages"],
        json!([
            {"path": "/", "file": "app/page.tsx"},
            {"path": "/items", "file": "app/items/page.tsx"}
        ])
    );
    assert_eq!(
        model["navigation"],
        json!([{"from": "/", "to": "/items", "via": "app/page.tsx"}])
    );
    assert_eq!(model["routes"][0]["path"], "/api/items/:id");
    assert_eq!(model["clientCalls"][0]["route"], "GET /api/items/:id");
    assert_eq!(model["findings"], json!([]));
}

#[test]
fn pages_differing_only_in_punctuation_get_distinct_mermaid_ids() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    fs::write(
        root.join("package.json"),
        r#"{"dependencies":{"next":"*"}}"#,
    )
    .unwrap();
    fs::create_dir_all(root.join("app/user-settings")).unwrap();
    fs::create_dir_all(root.join("app/user_settings")).unwrap();
    fs::write(
        root.join("app/page.tsx"),
        r#"export default () => <a href="/user-settings">Settings</a>;"#,
    )
    .unwrap();
    fs::write(
        root.join("app/user-settings/page.tsx"),
        "export default () => <p>dash</p>;",
    )
    .unwrap();
    fs::write(
        root.join("app/user_settings/page.tsx"),
        "export default () => <p>under</p>;",
    )
    .unwrap();

    let model: Value = serde_json::from_slice(&map(root, &["."])).unwrap();
    assert_eq!(
        model["navigation"],
        json!([{"from": "/", "to": "/user-settings", "via": "app/page.tsx"}])
    );

    let export = || {
        String::from_utf8(map(root, &[".", "--format", "mermaid", "--view", "pages"])).unwrap()
    };
    let first = export();
    assert_eq!(first, export(), "output must be stable");

    let dash = "n__2fuser_2dsettings";
    let under = "n__2fuser_5fsettings";
    assert!(first.contains(&format!("  {dash}[\"/user-settings\"]")), "{first}");
    assert!(first.contains(&format!("  {under}[\"/user_settings\"]")), "{first}");
    assert!(first.contains(&format!("  n__2f --> {dash}\n")), "{first}");
    assert!(!first.contains(&format!("--> {under}")), "{first}");
    // Orphan styling targets the same ids as the node declarations.
    assert!(first.contains(&format!("  style {under} stroke-dasharray")), "{first}");
    assert!(!first.contains(&format!("style {dash} ")), "{first}");

    let all = String::from_utf8(map(root, &[".", "--format", "mermaid"])).unwrap();
    assert!(all.contains(&first), "combined export embeds the pages view");
}

#[test]
fn diffs_migrations_and_ignores_unrelated_sql() {
    let work = tempfile::tempdir().unwrap();
    let root = work.path();
    let migrations = root.join("project/migrations");
    fs::create_dir_all(&migrations).unwrap();
    fs::write(
        migrations.join("001.sql"),
        "CREATE TABLE items (id INTEGER PRIMARY KEY, title TEXT);",
    )
    .unwrap();
    map(root, &["project", "--out", "before.json"]);

    fs::write(
        migrations.join("002.sql"),
        "ALTER TABLE items RENAME COLUMN title TO name;
         CREATE TABLE orders (item_id INTEGER REFERENCES items(id));",
    )
    .unwrap();
    fs::write(
        root.join("project/example.sql"),
        "CREATE TABLE example (id INTEGER);",
    )
    .unwrap();
    map(root, &["project", "--out", "after.json"]);

    let output = map(
        root,
        &["diff", "before.json", "after.json", "--format", "json"],
    );
    let diff: Value = serde_json::from_slice(&output).unwrap();
    assert_eq!(
        diff["added"],
        json!({
            "tables": {"orders": ["item_id"]},
            "relations": [{"from": "orders.item_id", "to": "items.id"}]
        })
    );
    assert_eq!(diff["removed"], json!({}));
    assert_eq!(
        diff["changed"]["renamedColumns"],
        json!([{
            "table": "items", "from": "title", "to": "name",
            "evidence": "migrations/002.sql"
        }])
    );
}

#[test]
fn maps_express_and_hono_routes_and_links_client_calls() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    fs::write(
        root.join("express.js"),
        r#"
const express = require('express');
const app = express();
const users = express.Router();
app.use('/api', users);
app.use('/legacy', users);
users.get('/users/:id', byId);
users.get('/users/me', currentUser);
users.post('/users', auth, createUser);
users.get('/dynamic' + suffix, byId);
users.get('/unsupported/:id?', byId);
const fake = new Map();
fake.get('/bogus', handler);
// users.get('/comment', handler);
const message = "users.get('/string', handler)";
"#,
    )
    .unwrap();
    fs::write(
        root.join("hono.ts"),
        r#"
import { Hono as Server } from 'hono';
const api = new Server<{ Bindings: Record<string, string> }>().basePath('/v2');
const items = new Server().basePath('/items');
items
    .delete(
        '/:id',
        (c) => c.json({})
    );
api.route('/shop', items);
items.get('/late', ping);
api.all('/ping', ping);
const cyclicLeft = new Server();
const cyclicRight = new Server();
cyclicLeft.route('/left', cyclicRight);
cyclicRight.route('/right', cyclicLeft);
cyclicRight.get('/cycle', ping);
const unknown = new Server().basePath(config.prefix);
unknown.get('/unknown', ping);
"#,
    )
    .unwrap();
    fs::write(
        root.join("client.ts"),
        r#"
fetch('/api/users/me');
fetch('/legacy/users/42');
fetch('/api/users', { method: 'POST' });
fetch('/v2/shop/items/11', { method: 'DELETE' });
fetch('/v2/shop/items/late');
fetch('/v2/ping', { method: 'HEAD' });
fetch('/v2/shop/items/11');
"#,
    )
    .unwrap();

    let model: Value = serde_json::from_slice(&map(root, &["."])).unwrap();
    let routes = model["routes"].as_array().unwrap();
    assert_eq!(routes.len(), 8, "{routes:?}");
    let linked: Vec<_> = model["clientCalls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|call| call["route"].as_str())
        .collect();
    assert_eq!(
        linked,
        [
            Some("GET /api/users/me"),
            Some("GET /legacy/users/:id"),
            Some("POST /api/users"),
            Some("DELETE /v2/shop/items/:id"),
            None,
            Some("ALL /v2/ping"),
            None,
        ]
    );
}

#[test]
fn hono_mounts_copy_only_routes_registered_at_each_mount() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    fs::write(
        root.join("server.ts"),
        r#"
import { Hono } from 'hono';
const app = new Hono().basePath('/api');
const middle = new Hono();
const leaf = new Hono();
leaf.get('/early', handler);
app.route('/before-inner', middle);
middle.route('/child', leaf);
leaf.get('/late', handler);
app.route('/first', middle);
middle.route('/child', leaf);
app.route('/second', middle);
"#,
    )
    .unwrap();
    fs::write(
        root.join("client.ts"),
        r#"
fetch('/api/before-inner/child/early');
fetch('/api/first/child/early');
fetch('/api/first/child/late');
fetch('/api/second/child/early');
fetch('/api/second/child/late');
"#,
    )
    .unwrap();

    let model: Value = serde_json::from_slice(&map(root, &["."])).unwrap();
    let linked: Vec<_> = model["clientCalls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|call| call["route"].as_str())
        .collect();
    assert_eq!(
        linked,
        [
            None,
            Some("GET /api/first/child/early"),
            None,
            Some("GET /api/second/child/early"),
            Some("GET /api/second/child/late"),
        ]
    );
}

#[test]
fn maps_fastapi_declarations_but_links_only_known_application_paths() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    fs::write(
        root.join("server.py"),
        r#"
from fastapi import FastAPI, APIRouter as Router
app = FastAPI()
router = Router(prefix="/api")
unmounted = Router(prefix="/unmounted")
dynamic = Router(prefix="/dynamic")
opaque = Router(prefix="/opaque")
parent = Router(prefix="/parent")
child = Router(prefix="/child")

"""
@app.get('/ghost')
def fake(): ...
"""
# @app.get("/comment")
@app.get("/health")
def health(): return True

@router.get('/items/{item_id:int}')
@router.delete('/items/{item_id}')
async def item(item_id: int): return item_id

@router.get('/unsupported/{remaining:path}')
def fallback(remaining: str): return remaining

@unmounted.get('/item')
def unmounted_item(): return True

@dynamic.get('/item')
def dynamic_item(): return True

@opaque.get('/item')
def opaque_item(): return True

@child.get('/detail')
def detail(): return True

app.include_router(
    router, # Compose the application's prefix with the router's prefix.
    prefix="/v1",
)
app.include_router(prefix="/v2", router=router)
parent.include_router(child, prefix="/mount")
app.include_router(parent, prefix="/outer")
app.include_router(dynamic, prefix="/computed".upper())
app.include_router(opaque, **{"prefix": "/opaque-mount"})

@router.get('/late')
def late(): return True
"#,
    )
    .unwrap();
    fs::create_dir(root.join("venv")).unwrap();
    fs::write(
        root.join("venv").join("dependency.py"),
        "from fastapi import FastAPI\napp = FastAPI()\n@app.get('/dependency')\ndef dependency(): ...\n",
    )
    .unwrap();
    fs::write(
        root.join("client.js"),
        "
fetch('/health');
fetch('/v1/api/items/4');
fetch('/v1/api/items/4', { method: 'DELETE' });
fetch('/v2/api/items/4');
fetch('/outer/parent/mount/child/detail');
fetch('/api/items/4');
fetch('/unmounted/item');
fetch('/dynamic/item');
fetch('/COMPUTED/dynamic/item');
fetch('/opaque/item');
fetch('/opaque-mount/opaque/item');
fetch('/v1/api/late');
fetch('/ghost');
fetch('/dependency');
",
    )
    .unwrap();
    let model: Value = serde_json::from_slice(&map(root, &["."])).unwrap();
    let routes = model["routes"].as_array().unwrap();
    assert_eq!(routes.len(), 10, "{routes:?}");
    assert!(routes.iter().all(|route| route["file"] == "server.py"));
    for path in [
        "/unmounted/item",
        "/dynamic/item",
        "/opaque/item",
        "/api/late",
    ] {
        assert!(routes.iter().any(|route| route["path"] == path), "{path}");
    }
    let linked: Vec<_> = model["clientCalls"]
        .as_array()
        .unwrap()
        .iter()
        .map(|call| call["route"].as_str())
        .collect();
    assert_eq!(
        linked,
        [
            Some("GET /health"),
            Some("GET /v1/api/items/:item_id"),
            Some("DELETE /v1/api/items/:item_id"),
            Some("GET /v2/api/items/:item_id"),
            Some("GET /outer/parent/mount/child/detail"),
            None,
            None,
            None,
            None,
            None,
            None,
            None, // Registration after include is version-dependent in FastAPI.
            None,
            None,
        ]
    );
}
