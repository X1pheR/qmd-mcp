import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { loadSqliteVec, openDatabase } from "../node_modules/@tobilu/qmd/dist/db.js";
import { createPartitionedVecTable, createVectorMetadataTables, VEC_ROWS_TABLE, VEC_TABLE, vecInteger } from "../node_modules/@tobilu/qmd/dist/vec-layout.js";

const storeSource = readFileSync(new URL("../node_modules/@tobilu/qmd/dist/store.js", import.meta.url), "utf8");

test("AE-30: native sqlite-vec preserves top-k capacity while excluding incomplete checkpoints", () => {
  const start = storeSource.indexOf("function knnVecScanner(");
  const end = storeSource.indexOf("function metadataEligibleRowsSql(", start);
  assert.ok(start >= 0 && end > start);
  const scan = vm.runInNewContext(storeSource.slice(start, end) + "; knnVecScanner", {
    VEC_TABLE, VEC_ROWS_TABLE, vecInteger,
  });
  const db = openDatabase(":memory:");
  try {
    loadSqliteVec(db);
    createVectorMetadataTables(db);
    createPartitionedVecTable(db, 2);
    db.exec("CREATE TABLE content_vectors(hash TEXT, seq INTEGER, total_chunks INTEGER, model TEXT, embed_fingerprint TEXT, PRIMARY KEY(hash,seq))");
    const content = db.prepare("INSERT INTO content_vectors VALUES (?, ?, ?, 'model', 'fingerprint')");
    const row = db.prepare(`INSERT INTO ${VEC_ROWS_TABLE} VALUES (?, ?, ?, ?)`);
    const vector = db.prepare(`INSERT INTO ${VEC_TABLE}(rowid, collection_id, embedding) VALUES (?, ?, ?)`);
    db.transaction(() => {
      for (let seq = 0; seq < 4100; seq++) {
        content.run("partial", seq, 4101);
        row.run(seq + 1, "partial", seq, 1);
        vector.run(vecInteger(seq + 1), vecInteger(1), new Float32Array([1, 0]));
      }
      for (const [id, collection, coordinates] of [[4101, 1, [0.8, 0.6]], [4102, 1, [0.6, 0.8]], [4103, 2, [1, 0]]]) {
        const hash = `complete-${id}`;
        content.run(hash, 0, 1);
        row.run(id, hash, 0, collection);
        vector.run(vecInteger(id), vecInteger(collection), new Float32Array(coordinates));
      }
    })();
    const search = scan(db, true, undefined);
    const query = new Float32Array([1, 0]);
    assert.deepEqual(Array.from(search(query, 2, { collectionId: 1 }), hit => Number(hit.rowid)), [4101, 4102]);
    assert.deepEqual(Array.from(search(query, 2, { collectionId: 2 }), hit => Number(hit.rowid)), [4103]);

    content.run("partial", 4100, 4101);
    row.run(4104, "partial", 4100, 1);
    vector.run(vecInteger(4104), vecInteger(1), query);
    const completed = search(query, 1, { collectionId: 1 });
    assert.equal(completed.length, 1);
    assert.equal(db.prepare(`SELECT hash FROM ${VEC_ROWS_TABLE} WHERE id = ?`).get(completed[0].rowid).hash, "partial");
  } finally {
    db.close();
  }
});
