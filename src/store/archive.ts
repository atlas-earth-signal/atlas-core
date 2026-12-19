/* ------------------
   アーカイブ検索と互換API向け現在集合の照会。
   ------------------ */
import {SEVERITIES, severityRank} from '../types.ts';
import type {AtlasEvent} from '../types.ts';
import {decodeArchiveCursor, encodeArchiveCursor, toEvent} from './rows.ts';
import type {ArchiveFilter, Row} from './rows.ts';
import {clampLimit, clampOffset, placeholders, StoreBase} from './base.ts';

/* ------------------
   発生時刻の比較キー。既存行には +09:00 表記の occurred_at が
   残っており、文字列のまま比較すると Z 表記の検索範囲から
   漏れたり範囲外に混入したりする。SQLite の strftime で
   UTC 正規形へ寄せてから比較・並べる。
   ------------------ */
const OCCURRED_KEY =
  "strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(occurred_at, last_seen_at))";

function canonicalIso(v: string): string {
  const ms = Date.parse(v);
  // ------------------
  // OCCURRED_KEY（strftime %f）と同じミリ秒付き表記に揃える。
  // 桁が違うと境界ちょうどの行が文字列比較で漏れる。
  // ------------------
  return Number.isFinite(ms) ? new Date(ms).toISOString() : v;
}

export abstract class ArchiveStore extends StoreBase {
  /**
   * --------------------------------------------------------------
   * 全イベント（全ステータス）に対するアーカイブ検索。新しい順。
   * この後に別ページが存在する場合nextCursorは非nullである
   * （互換性のためoffsetページングも引き続き対応）。
   * --------------------------------------------------------------
   */
  searchArchive(filter: ArchiveFilter = {}): {
    items: AtlasEvent[];
    total: number;
    nextCursor: string | null;
  } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.from) {
      where.push(`${OCCURRED_KEY} >= ?`);
      params.push(canonicalIso(filter.from));
    }
    if (filter.to) {
      where.push(`${OCCURRED_KEY} <= ?`);
      params.push(canonicalIso(filter.to));
    }
    if (filter.updatedSince) {
      where.push('last_seen_at >= ?');
      params.push(canonicalIso(filter.updatedSince));
    }
    if (filter.sourceId) {
      where.push('source_id = ?');
      params.push(filter.sourceId);
    }
    if (filter.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.kinds?.length) {
      where.push(
        `kind IN (${placeholders(Math.min(filter.kinds.length, 64))})`,
      );
      params.push(...filter.kinds.slice(0, 64));
    }
    if (filter.excludeKinds?.length) {
      where.push(
        `kind NOT IN (${placeholders(Math.min(filter.excludeKinds.length, 64))})`,
      );
      params.push(...filter.excludeKinds.slice(0, 64));
    }
    if (filter.severity) {
      where.push('severity = ?');
      params.push(filter.severity);
    }
    if (filter.minSeverity) {
      const allowed = SEVERITIES.slice(severityRank(filter.minSeverity));
      where.push(`severity IN (${allowed.map(() => '?').join(',')})`);
      params.push(...allowed);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.excludeSourceIds?.length) {
      where.push(
        `source_id NOT IN (${filter.excludeSourceIds.map(() => '?').join(',')})`,
      );
      params.push(...filter.excludeSourceIds);
    }
    if (!filter.includeDuplicates) {
      where.push('(incident_id IS NULL OR incident_representative = 1)');
    }
    if (filter.q) {
      const q = filter.q.slice(0, 200);
      const pattern = `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%`;
      where.push(
        "(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR region LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }
    const limit = clampLimit(filter.limit, 100, 500);
    const offset = clampOffset(filter.offset);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM events ${whereSql}`)
        .get(...params) as Row
    ).c as number;
    // ------------------
    // カーソル条件はページクエリにのみ適用し、総数には適用しない。
    // ------------------
    const pageWhere = [...where];
    const pageParams: (string | number)[] = [...params];
    const cursor = filter.cursor ? decodeArchiveCursor(filter.cursor) : null;
    if (cursor) {
      pageWhere.push(
        `(${OCCURRED_KEY} < ? OR ` + `(${OCCURRED_KEY} = ? AND rowid < ?))`,
      );
      const cursorTime = canonicalIso(cursor.time);
      pageParams.push(cursorTime, cursorTime, cursor.rowid);
    }
    const pageWhereSql = pageWhere.length
      ? `WHERE ${pageWhere.join(' AND ')}`
      : '';
    // ------------------
    // 次ページの有無を知るため1行余分に取得する。
    // ------------------
    const rows = this.db
      .query(
        `SELECT *, rowid AS _rowid FROM events ${pageWhereSql}
       ORDER BY ${OCCURRED_KEY} DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...pageParams, limit + 1, offset) as Row[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeArchiveCursor(
            canonicalIso(
              (last.occurred_at as string | null) ??
                (last.last_seen_at as string),
            ),
            last._rowid as number,
          )
        : null;
    return {items: this.withSources(page.map(toEvent)), total, nextCursor};
  }

  /*
   * ------------------
   * 互換API向け照会
   * ------------------
   */
  /* ------------------
     a2s互換面向けの現在集合一覧。内容変更の新しい順。呼び出し側が、
     どの種別が解決済み行を保持するか（list種別）、どの種別が
     アクティブのみか（effective-set/snapshot種別）、list種別の保持下限、
     クライアントが見られるソースを決める。全てSQLで適用するため、
     後段フィルタでページが不足することは決してない。カーソルは
     (updated_at, rowid)に対するアーカイブカーソル形式である。


     ------------------ */
  listCurrentEvents(filter: {
    kinds?: string[];
    excludeKinds?: string[];
    sourceId?: string;
    excludeSourceIds?: string[];
    resolvedKinds: string[];
    listSinceIso: string;
    updatedSinceIso?: string;
    cursor?: string;
    limit: number;
  }): {
    items: (AtlasEvent & {rowid: number})[];
    nextCursor: string | null;
  } {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.kinds?.length) {
      where.push(
        `kind IN (${placeholders(Math.min(filter.kinds.length, 64))})`,
      );
      params.push(...filter.kinds.slice(0, 64));
    }
    if (filter.excludeKinds?.length) {
      where.push(
        `kind NOT IN (${placeholders(Math.min(filter.excludeKinds.length, 64))})`,
      );
      params.push(...filter.excludeKinds.slice(0, 64));
    }
    if (filter.sourceId) {
      where.push('source_id = ?');
      params.push(filter.sourceId);
    }
    if (filter.excludeSourceIds?.length) {
      where.push(
        `source_id NOT IN (${filter.excludeSourceIds.map(() => '?').join(',')})`,
      );
      params.push(...filter.excludeSourceIds);
    }
    /* ------------------
       アクティブ行は常に対象に数える（数か月の道路閉鎖も現在有効）。
       解決済み行は保持ウィンドウ内のlist種別のみ。失効行は決して
       現在有効ではない。

       ------------------ */
    if (filter.resolvedKinds.length) {
      where.push(
        "(status = 'active' OR (status = 'resolved' AND " +
          `kind IN (${placeholders(Math.min(filter.resolvedKinds.length, 64))}) AND ` +
          'COALESCE(updated_at, last_seen_at) >= ?))',
      );
      params.push(
        ...filter.resolvedKinds.slice(0, 64),
        canonicalIso(filter.listSinceIso),
      );
    } else {
      where.push("status = 'active'");
    }
    where.push('(incident_id IS NULL OR incident_representative = 1)');
    if (filter.updatedSinceIso) {
      where.push('COALESCE(updated_at, last_seen_at) >= ?');
      params.push(canonicalIso(filter.updatedSinceIso));
    }
    const cursor = filter.cursor ? decodeArchiveCursor(filter.cursor) : null;
    if (cursor) {
      where.push(
        '(COALESCE(updated_at, last_seen_at) < ? OR ' +
          '(COALESCE(updated_at, last_seen_at) = ? AND rowid < ?))',
      );
      params.push(
        canonicalIso(cursor.time),
        canonicalIso(cursor.time),
        cursor.rowid,
      );
    }
    const limit = clampLimit(filter.limit, 1, 25_000);
    const rows = this.db
      .query(
        `SELECT *, rowid AS _rowid FROM events WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(updated_at, last_seen_at) DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as Row[];
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const events = this.withSources(page.map(toEvent));
    return {
      items: events.map((event, i) =>
        Object.assign(event, {
          rowid: page[i]!._rowid as number,
        }),
      ),
      nextCursor:
        hasMore && last
          ? encodeArchiveCursor(
              (last.updated_at as string | null) ??
                (last.last_seen_at as string),
              last._rowid as number,
            )
          : null,
    };
  }

  /*
   * ------------------
   * 経路ごとの最終イベント時刻
   * ------------------
   */
  sourceLastEventAt(): Record<string, string> {
    const rows = this.db
      .query(
        `SELECT source_id, MAX(COALESCE(updated_at, last_seen_at)) AS t
       FROM events GROUP BY source_id`,
      )
      .all() as Row[];
    const out: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row.t === 'string') out[row.source_id as string] = row.t;
    }
    return out;
  }

  /*
   * ------------------
   * 種別ごとの現在件数
   * ------------------
   */
  countCurrentEvents(filter: {
    kinds?: string[];
    excludeKinds?: string[];
    excludeSourceIds?: string[];
    resolvedKinds: string[];
    listSinceIso: string;
  }): Record<string, number> {
    const where: string[] = [
      '(incident_id IS NULL OR incident_representative = 1)',
    ];
    const params: (string | number)[] = [];
    if (filter.kinds?.length) {
      where.push(
        `kind IN (${placeholders(Math.min(filter.kinds.length, 64))})`,
      );
      params.push(...filter.kinds.slice(0, 64));
    }
    if (filter.excludeKinds?.length) {
      where.push(
        `kind NOT IN (${placeholders(Math.min(filter.excludeKinds.length, 64))})`,
      );
      params.push(...filter.excludeKinds.slice(0, 64));
    }
    if (filter.excludeSourceIds?.length) {
      where.push(
        `source_id NOT IN (${filter.excludeSourceIds.map(() => '?').join(',')})`,
      );
      params.push(...filter.excludeSourceIds);
    }
    if (filter.resolvedKinds.length) {
      where.push(
        "(status = 'active' OR (status = 'resolved' AND " +
          `kind IN (${placeholders(Math.min(filter.resolvedKinds.length, 64))}) AND ` +
          'COALESCE(updated_at, last_seen_at) >= ?))',
      );
      params.push(
        ...filter.resolvedKinds.slice(0, 64),
        canonicalIso(filter.listSinceIso),
      );
    } else {
      where.push("status = 'active'");
    }
    const rows = this.db
      .query(
        `SELECT kind, COUNT(*) AS c FROM events WHERE ${where.join(' AND ')}
       GROUP BY kind`,
      )
      .all(...params) as Row[];
    const out: Record<string, number> = {};
    for (const row of rows) out[row.kind as string] = row.c as number;
    return out;
  }
}
