/* ------------------
   node:sqlite（DatabaseSync）の薄いラッパー。

   呼び出し形（db.query(sql).get/all/run、db.exec、db.run、
   db.transaction(fn)()、db.close）を Store 側と server/scripts 側で
   共通に使えるようにする薄い層。DBファイルは通常の SQLite
   ファイルであり、既存ファイルはそのまま開ける。同期APIであり、
   呼び出し側の非同期化は不要である。
   ------------------ */
import {existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

/**
 * ------------------
 * SQLiteへ束縛できる値。undefined/真偽値は束縛時に正規化する。
 * ------------------
 */
export type SqliteValue =
  string | number | bigint | boolean | Uint8Array | null | undefined;

/**
 * ------------------
 * run() の結果。lastInsertRowid は number へ正規化する。
 * ------------------
 */
export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number;
}

/**
 * ------------------
 * 準備済み文。get() は該当行がなければ null（undefinedではない）。
 * ------------------
 */
export interface SqliteStatement {
  get(...params: SqliteValue[]): Record<string, unknown> | null;
  all(...params: SqliteValue[]): Record<string, unknown>[];
  run(...params: SqliteValue[]): SqliteRunResult;
}

/**
 * ------------------
 * SqliteDatabase の生成オプション。
 * ------------------
 */
export interface SqliteDatabaseOptions {
  /**
   * ------------------
   * ファイルがなければ作成する（既定 true）。
   * ------------------
   */
  create?: boolean;
  /**
   * ------------------
   * 読み取り専用で開く（既定 false）。
   * ------------------
   */
  readOnly?: boolean;
}

const MAX_CACHED_STATEMENTS = 256;

/* ------------------
   束縛値の正規化。node:sqlite は undefined を束縛できないため null
   にし、真偽値は 1/0 にする。
   ------------------ */
function bindValue(
  value: SqliteValue,
): string | number | bigint | Uint8Array | null {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function bindAll(
  params: SqliteValue[],
): (string | number | bigint | Uint8Array | null)[] {
  return params.map(bindValue);
}

/* ------------------
   node:sqlite の行は null プロトタイプのオブジェクトで返る。
   呼び出し側の通常オブジェクト前提（展開・比較・JSON化）に合わせ、
   プレーンオブジェクトへ写す。
   ------------------ */
function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  return {...row};
}

/**
 * ------------------------------------------------------------------
 * SQLite データベース接続。Store の永続化基盤であり、server/scripts
 * からも同じ形で使えるよう core から公開する。
 *
 * - query(sql): 準備済み文を返す（同一SQLはキャッシュする）
 * - exec(sql): 結果を返さないSQL（PRAGMA・DDL・複数文）を実行する
 * - run(sql, ...params): 1文を実行し変更件数を返す
 * - transaction(fn): fn を包む関数を返す。呼び出すと
 *   BEGIN IMMEDIATE で開始し、成功で COMMIT、例外で ROLLBACK する。
 *   入れ子呼び出しは SAVEPOINT で対応し、内側の失敗は内側だけを
 *   巻き戻す（外側で捕捉すれば外側は継続できる）。
 * - close(): 冪等。複数回呼んでも例外にしない。
 * ------------------------------------------------------------------
 */
export class SqliteDatabase {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, SqliteStatement>();
  private transactionDepth = 0;
  private closed = false;

  constructor(path: string, options: SqliteDatabaseOptions = {}) {
    /* ------------------
       node:sqlite には「なければ失敗」の直接指定がないため、
       create:false の場合は開く前に存在を確認し、空ファイルを
       勝手に作らない。:memory: と file: URI は確認対象外である。
       ------------------ */
    if (
      options.create === false &&
      path !== ':memory:' &&
      !path.startsWith('file:') &&
      !existsSync(path)
    ) {
      throw new Error(
        `データベースファイルがありません: ${path}` +
          '（パスを確認するか、create を有効にして開いてください）',
      );
    }
    this.db = new DatabaseSync(path, {
      open: true,
      readOnly: options.readOnly ?? false,
      enableForeignKeyConstraints: true,
    });
  }

  /**
   * ------------------
   * 準備済み文を返す。同一SQLの文は接続内で再利用する。
   * ------------------
   */
  query(sql: string): SqliteStatement {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    const wrapped: SqliteStatement = {
      get: (...params: SqliteValue[]) => {
        const row = statement.get(...bindAll(params));
        return row === undefined ? null : plainRow(row);
      },
      all: (...params: SqliteValue[]) =>
        statement.all(...bindAll(params)).map(plainRow),
      run: (...params: SqliteValue[]) => {
        const result = statement.run(...bindAll(params));
        return {
          changes: Number(result.changes),
          lastInsertRowid: Number(result.lastInsertRowid),
        };
      },
    };
    /* ------------------
       IN句の要素数で変わるSQL等でキャッシュが際限なく増えないよう、
       上限到達時は全て捨ててから登録する（文の再準備は安価である）。
       ------------------ */
    if (this.statements.size >= MAX_CACHED_STATEMENTS) {
      this.statements.clear();
    }
    this.statements.set(sql, wrapped);
    return wrapped;
  }

  /**
   * ------------------
   * query() の別名。prepare 形式の呼び出し側向け。
   * ------------------
   */
  prepare(sql: string): SqliteStatement {
    return this.query(sql);
  }

  /**
   * ------------------
   * 結果を返さないSQLを実行する。複数文・PRAGMA・DDL用。
   * ------------------
   */
  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * ------------------
   * 1文を実行し、変更件数と最終挿入rowidを返す。
   * ------------------
   */
  run(sql: string, ...params: SqliteValue[]): SqliteRunResult {
    return this.query(sql).run(...params);
  }

  /**
   * ------------------
   * 現在トランザクション内かどうか（手動BEGIN含む）。
   * ------------------
   */
  get inTransaction(): boolean {
    return this.db.isTransaction;
  }

  /**
   * ------------------------------------------------------------------
   * fn をトランザクションで包む関数を返す。
   * 最外周は BEGIN IMMEDIATE で書き込みロックを先に取り、競合する
   * 別プロセスとは busy_timeout の範囲で直列化する。入れ子は
   * SAVEPOINT を使い、内側の例外は内側の変更だけを巻き戻して
   * 再送出する。手動BEGIN済みの接続で呼ばれた場合も SAVEPOINT
   * として扱い、外側の COMMIT/ROLLBACK には干渉しない。
   * ------------------------------------------------------------------
   */
  transaction<Args extends unknown[], Result>(
    fn: (...args: Args) => Result,
  ): (...args: Args) => Result {
    return (...args: Args): Result => {
      if (!this.db.isTransaction) {
        this.db.exec('BEGIN IMMEDIATE');
        this.transactionDepth = 1;
        try {
          const result = fn(...args);
          this.db.exec('COMMIT');
          return result;
        } catch (err) {
          /* ------------------
             COMMIT自体の失敗でも接続をトランザクション内に残さない
             よう、巻き戻しを試みてから元の例外を送出する。
             ------------------ */
          try {
            this.db.exec('ROLLBACK');
          } catch {
            /*
             * ------------------
             * 既に終了していれば巻き戻すものはない。
             * ------------------
             */
          }
          throw err;
        } finally {
          this.transactionDepth = 0;
        }
      }
      const depth = ++this.transactionDepth;
      const savepoint = `atlas_sp_${depth}`;
      this.db.exec(`SAVEPOINT ${savepoint}`);
      try {
        const result = fn(...args);
        this.db.exec(`RELEASE ${savepoint}`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO ${savepoint}`);
          this.db.exec(`RELEASE ${savepoint}`);
        } catch {
          /*
           * ------------------
           * 外側が既に巻き戻していれば何もしない。
           * ------------------
           */
        }
        throw err;
      } finally {
        this.transactionDepth--;
      }
    };
  }

  /**
   * ------------------
   * 接続を閉じる。冪等で、二重クローズは例外にしない。
   * ------------------
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.db.close();
  }
}
