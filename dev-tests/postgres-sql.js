'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { rewriteSql, translateSql } = require('../postgres-sql');

test('rewrites positional SQLite placeholders outside SQL literals and comments', () => {
  const sql = `
    SELECT ?, '?', "?", $$?$$, $note$?$note$, /* ? /* nested ? */ ? */ ?
    -- ?
    WHERE value = ?
  `;
  const translated = translateSql(sql, [11, 22, 33]);
  assert.ok(translated.text.includes(`SELECT $1, '?', "?", $$?$$, $note$?$note$`));
  assert.ok(translated.text.includes('/* ? /* nested ? */ ? */ $2'));
  assert.match(translated.text, /WHERE value = \$3/);
  assert.deepEqual(translated.values, [11, 22, 33]);
});

test('converts SQLite insert-ignore and IFNULL syntax for PostgreSQL', () => {
  const result = translateSql(
    "INSERT OR IGNORE INTO users(name, active) VALUES (?, IFNULL(?, 1));",
    ['Ari', null]
  );
  assert.equal(
    result.text,
    'INSERT INTO users(name, active) VALUES ($1, COALESCE($2, 1)) ON CONFLICT DO NOTHING;'
  );
  assert.deepEqual(result.values, ['Ari', null]);
});

test('preserves PostgreSQL numbered parameters and validates argument count', () => {
  const translated = translateSql('SELECT $1::integer, $2::text', [7, 'x']);
  assert.deepEqual(translated, { text: 'SELECT $1::integer, $2::text', values: [7, 'x'] });
  assert.throws(() => translateSql('SELECT ?', []), /Jumlah parameter SQL tidak cocok/);
  assert.throws(() => translateSql('SELECT $1', []), /Jumlah parameter SQL tidak cocok/);
  assert.throws(() => translateSql('SELECT ?, $2', [1, 2]), /Jangan campur placeholder/);
});

test('rejects SQLite UPSERT and JSON constructs that require explicit semantics', () => {
  assert.throws(
    () => rewriteSql('INSERT OR REPLACE INTO users(id) VALUES (1)'),
    /UPSERT PostgreSQL secara eksplisit/
  );
  assert.throws(
    () => rewriteSql('REPLACE INTO users(id) VALUES (1)'),
    /UPSERT PostgreSQL secara eksplisit/
  );
  assert.throws(
    () => rewriteSql('SELECT * FROM json_each(data)'),
    /json_each SQLite perlu dikonversi/
  );
  assert.throws(
    () => rewriteSql('INSERT OR IGNORE INTO users(id) VALUES (1) ON CONFLICT(id) DO UPDATE SET id=2'),
    /ON CONFLICT eksplisit/
  );
});
