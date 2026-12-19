/* ------------------
   Store の基底。DB接続と、イベント系・配信系で共有する
   インシデントメンバー集約を持つ。責務ごとのサブクラスが
   これを継承して Store（store.ts）へ合成される。
   ------------------ */
import type {SqliteDatabase} from '../sqlite.ts';
import {incidentSourcePriority} from '../incident.ts';
import type {AtlasEvent, DeliveryDecision, IncidentSource} from '../types.ts';
import {toEvent} from './rows.ts';
import type {Row} from './rows.ts';

/*
 * ------------------
 * limit の正規化。NaN/負数で無制限取得に化けさせない。
 * ------------------
 */
export function clampLimit(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  const n = Math.trunc(value ?? fallback);
  return Math.min(
    Math.max(Number.isFinite(n) && n !== 0 ? n : fallback, 1),
    max,
  );
}

/**
 * ------------------
 * 一覧取得の offset を正規化する。NaN・負数は0として扱う。
 * ------------------
 */
export function clampOffset(value: number | undefined): number {
  const n = Math.trunc(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* ------------------
   IN句のプレースホルダ列。要素数が多すぎるとSQLiteの変数上限に
   当たるため、呼び出し側で件数を制限すること。
   ------------------ */
export function placeholders(count: number): string {
  return Array.from({length: count}, () => '?').join(',');
}

export abstract class StoreBase {
  protected db: SqliteDatabase;
  protected incidentDedup: boolean;

  /**
   * --------------------------------------------------------------
   * 記録された全配信判断に対して呼ばれる任意のシンク
   * （サーバーはこれを公開安全なペイロードでSSEハブへ接続する）。
   * シンク内の例外が配信記録を壊すことは決してない。
   * --------------------------------------------------------------
   */
  onDecision: ((decision: DeliveryDecision) => void) | null = null;

  protected constructor(db: SqliteDatabase, incidentDedup: boolean) {
    this.db = db;
    this.incidentDedup = incidentDedup;
  }

  /* ------------------
     複数行更新を原子的に行う。途中で落ちても中途半端な
     インシデントフラグや承認状態を残さないためである。
     ------------------ */
  protected transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * ------------------
   * 配信側の複数行更新（ジョブ生成＋ダイジェスト消化）を
   * 原子的に行うための公開入口。途中で落ちても二重送信に
   * ならないよう、まとめてロールバックする。
   * ------------------
   */
  runInTransaction<T>(fn: () => T): T {
    return this.transaction(fn);
  }

  /**
   * ------------------
   * インシデントのメンバー経路。プライマリが先、次に優先度順。
   * ------------------
   */
  incidentSources(incidentId: string): IncidentSource[] {
    const rows = this.db
      .query(
        'SELECT * FROM events WHERE incident_id = ? ORDER BY first_seen_at, rowid',
      )
      .all(incidentId) as Row[];
    return sortIncidentSources(rows.map(toEvent));
  }

  /**
   * ------------------
   * インシデントメンバーのsources[]を埋める（一括、1クエリ）。
   * ------------------
   */
  protected withSources(events: AtlasEvent[]): AtlasEvent[] {
    const ids = [
      ...new Set(
        events.map(e => e.incidentId).filter((id): id is string => !!id),
      ),
    ];
    if (!ids.length) return events;
    /*
     * ------------------
     * SQLiteの変数上限を避けるため500件ずつ取得する。
     * ------------------
     */
    const rows: Row[] = [];
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      rows.push(
        ...(this.db
          .query(
            `SELECT * FROM events WHERE incident_id IN (${placeholders(chunk.length)})
         ORDER BY first_seen_at, rowid`,
          )
          .all(...chunk) as Row[]),
      );
    }
    const grouped = new Map<string, AtlasEvent[]>();
    for (const row of rows) {
      const event = toEvent(row);
      const list = grouped.get(event.incidentId!) ?? [];
      list.push(event);
      grouped.set(event.incidentId!, list);
    }
    const byIncident = new Map(
      [...grouped].map(([id, members]) => [id, sortIncidentSources(members)]),
    );
    return events.map(e =>
      e.incidentId ? {...e, sources: byIncident.get(e.incidentId) ?? []} : e,
    );
  }
}

function sortIncidentSources(members: AtlasEvent[]): IncidentSource[] {
  return [...members]
    .sort(
      (a, b) =>
        Number(b.incidentPrimary) - Number(a.incidentPrimary) ||
        incidentSourcePriority(a.sourceId) -
          incidentSourcePriority(b.sourceId) ||
        a.firstSeenAt.localeCompare(b.firstSeenAt) ||
        a.id.localeCompare(b.id),
    )
    .map(e => ({
      sourceId: e.sourceId,
      externalId: e.externalId,
      eventId: e.id,
      firstSeenAt: e.firstSeenAt,
      lastSeenAt: e.lastSeenAt,
      updatedAt: e.updatedAt,
      primary: e.incidentPrimary === true,
      representative: e.incidentRepresentative === true,
    }));
}
