/* ------------------
   永続化層の入口。実装は責務ごとに store/ 配下へ分割されている:
   - store/events.ts    イベント保存・検索・失効・インシデント
   - store/delivery.ts  配信キュー・ダイジェスト・判断監査
   - store/approvals.ts 承認キュー
   - store/misc.ts      生ペイロード・ソース状態・購読・掃除
   - store/rows.ts      行変換とカーソル
   - store/migrations.ts スキーマ履歴
   公開API（Store と各型・カーソル関数）は従来どおりここから出す。
   ------------------ */
import {SqliteDatabase} from './sqlite.ts';
import {MIGRATIONS} from './store/migrations.ts';
import type {Row} from './store/rows.ts';
import {MiscStore} from './store/misc.ts';

/**
 * ------------------
 * アーカイブカーソルの再export。公開APIは store.ts から出す。
 * ------------------
 */
export {decodeArchiveCursor, encodeArchiveCursor} from './store/rows.ts';
/**
 * ------------------
 * 検索フィルタ型の再export。公開APIは store.ts から出す。
 * ------------------
 */
export type {ArchiveFilter, ListEventsFilter} from './store/rows.ts';

/**
 * ------------------
 * 永続化層の入口。開く時点でマイグレーションを適用し、close は冪等。
 * ------------------
 */
export class Store extends MiscStore {
  private closed = false;

  constructor(path: string, opts: {incidentDedup?: boolean} = {}) {
    const db = new SqliteDatabase(path, {create: true});
    try {
      /* ------------------
         busy_timeout: 別プロセス（再処理スクリプト等）と同時に
         開いても即座に SQLITE_BUSY で落ちないようにする。
         ------------------ */
      db.exec(
        'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; ' +
          'PRAGMA busy_timeout = 5000;',
      );
      migrate(db);
    } catch (err) {
      /*
       * ------------------
       * 初期化失敗時は接続を漏らさず閉じてから投げる。
       * ------------------
       */
      try {
        db.close();
      } catch {
        /*
         * ------------------
         * 二重クローズは無視する。
         * ------------------
         */
      }
      throw err;
    }
    super(db, opts.incidentDedup !== false);
  }

  /*
   * ------------------
   * 冪等。複数回呼んでも例外にしない。
   * ------------------
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/* ------------------
   マイグレーションは BEGIN IMMEDIATE で直列化し、バージョン確認を
   ロックの内側で行う。2プロセスが同時に新規DBを開いても
   二重適用（列追加の重複等）にならないためである。
   ------------------ */
function migrate(db: SqliteDatabase): void {
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations ' +
      '(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db
      .query('SELECT MAX(version) AS v FROM schema_migrations')
      .get() as Row | null;
    const current = (row?.v as number | null) ?? 0;
    if (current > MIGRATIONS.length) {
      throw new Error(
        `データベースのスキーマ版数 ${current} がこのビルドの対応版数 ` +
          `${MIGRATIONS.length} より新しいため開けません` +
          '（新しいビルドを使うか、対応するDBファイルを指定してください）',
      );
    }
    for (let i = current; i < MIGRATIONS.length; i++) {
      db.exec(MIGRATIONS[i]!);
      db.query(
        'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
      ).run(i + 1, new Date().toISOString());
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /*
       * ------------------
       * 既に終了していれば無視する。
       * ------------------
       */
    }
    throw err;
  }
}
