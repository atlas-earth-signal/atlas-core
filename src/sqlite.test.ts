/* ------------------
   SqliteDatabase（node:sqliteラッパー）の回帰テスト。
   ラッパーの呼び出し形が期待どおり動くことを固定する。
   ------------------ */
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, test} from 'node:test';

import {expect} from 'expect';

import {SqliteDatabase} from './sqlite.ts';

describe('SqliteDatabase', () => {
  test('get returns null, run reports changes and rowid', () => {
    const db = new SqliteDatabase(':memory:');
    try {
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
      expect(db.query('SELECT * FROM t WHERE id = ?').get(1)).toBeNull();
      const inserted = db.run('INSERT INTO t (name) VALUES (?)', 'a');
      expect(inserted).toEqual({changes: 1, lastInsertRowid: 1});
      expect(db.query('SELECT name FROM t').all()).toEqual([{name: 'a'}]);
      /*
       * ------------------
       * undefined/真偽値は null/1 へ正規化して束縛する。
       * ------------------
       */
      db.run('INSERT INTO t (name) VALUES (?)', undefined);
      expect(db.query('SELECT name FROM t WHERE id = 2').get()).toEqual({
        name: null,
      });
    } finally {
      db.close();
    }
  });

  test('transaction commits, rolls back, and nests via savepoint', () => {
    const db = new SqliteDatabase(':memory:');
    try {
      db.exec('CREATE TABLE t (name TEXT)');
      const insert = db.transaction((name: string) => {
        db.run('INSERT INTO t (name) VALUES (?)', name);
      });
      insert('kept');
      expect(() =>
        db.transaction(() => {
          db.run('INSERT INTO t (name) VALUES (?)', 'rolled-back');
          throw new Error('fail');
        })(),
      ).toThrow('fail');
      /* ------------------
         内側の失敗は内側だけを巻き戻し、外側で捕捉すれば
         外側の変更は確定できる。
         ------------------ */
      db.transaction(() => {
        db.run('INSERT INTO t (name) VALUES (?)', 'outer');
        expect(() =>
          db.transaction(() => {
            db.run('INSERT INTO t (name) VALUES (?)', 'inner');
            throw new Error('inner fail');
          })(),
        ).toThrow('inner fail');
      })();
      expect(db.query('SELECT name FROM t ORDER BY rowid').all()).toEqual([
        {name: 'kept'},
        {name: 'outer'},
      ]);
      expect(db.inTransaction).toBe(false);
    } finally {
      db.close();
    }
  });

  test('existing database file reopens and close is idempotent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-sqlite-'));
    const path = join(dir, 'atlas.db');
    try {
      const first = new SqliteDatabase(path);
      first.exec('CREATE TABLE t (name TEXT)');
      first.run('INSERT INTO t (name) VALUES (?)', 'persisted');
      first.close();
      first.close();
      const second = new SqliteDatabase(path, {create: false});
      try {
        expect(second.query('SELECT name FROM t').get()).toEqual({
          name: 'persisted',
        });
      } finally {
        second.close();
      }
      expect(
        () =>
          new SqliteDatabase(join(dir, 'missing.db'), {
            create: false,
          }),
      ).toThrow(/データベースファイルがありません/);
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
