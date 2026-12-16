const test = require("node:test");
const assert = require("node:assert/strict");
const { RecentCache } = require("../out/cache");

test("recent draft IDs stay bounded and repeated frames refresh their position", () => {
    const cache = new RecentCache(2);
    cache.set("a", true);
    cache.set("b", true);
    assert.equal(cache.get("a"), true);
    cache.set("c", true);
    assert.equal(cache.get("b"), undefined);
    assert.equal(cache.get("a"), true);
});

test("large snapshots evict only what is needed and oversized ones bypass the cache", () => {
    const cache = new RecentCache(32, 10);
    cache.set("a", 1, 4);
    cache.set("b", 2, 5);
    cache.set("b", 3, 2);
    cache.set("c", 4, 5);
    cache.set("d", 5, 11);
    assert.equal(cache.get("a"), undefined);
    assert.equal(cache.get("b"), 3);
    assert.equal(cache.get("c"), 4);
    assert.equal(cache.get("d"), undefined);
});
