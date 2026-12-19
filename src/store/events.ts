/* ------------------
   イベントの保存・検索・失効とインシデントグループ化。
   Store の基底クラス群の一部であり、単体では使わない。
   ------------------ */
import {randomUUID} from 'node:crypto';
import {contentHash, fingerprint} from '../fingerprint.ts';
import {decideTransition, isExpired} from '../lifecycle.ts';
import {
  INCIDENT_KINDS,
  incidentSourcePriority,
  isMaterialIncidentUpdate,
  matchIncident,
} from '../incident.ts';
import {inferSeverity} from '../severity.ts';
import {isKind, isSeverity} from '../types.ts';
import type {AtlasEvent, EventInput, Lifecycle} from '../types.ts';
import {toEvent} from './rows.ts';
import type {ListEventsFilter, Row} from './rows.ts';
import {clampLimit, clampOffset, placeholders} from './base.ts';
import {ArchiveStore} from './archive.ts';

/* ------------------
   アダプタ入力の無害化。型は静的に保証されるが、外部フィード由来の
   値がキャストで紛れ込む経路があるため、保存前に実値で検証する:
   - sourceId/title/kind の破損はプログラミングエラーとして投げる
   - 非有限の数値・範囲外座標・解析不能な日時は null へ倒す
     （NaN を保存すると比較・並び順・カーソルが静かに壊れる）
   - metadata はJSON化可能なプレーンオブジェクトだけ受け付ける
   ------------------ */
function sanitizeEventInput(input: EventInput): EventInput {
  if (!input || typeof input.sourceId !== 'string' || !input.sourceId.trim()) {
    throw new TypeError(
      'イベントの sourceId は空でない文字列でなければなりません',
    );
  }
  if (typeof input.title !== 'string' || !input.title.trim()) {
    throw new TypeError(
      'イベントの title は空でない文字列でなければなりません',
    );
  }
  if (!isKind(input.kind)) {
    throw new TypeError(
      `未知のイベント種別です: ${String(input.kind)}（種別を確認してください）`,
    );
  }
  const num = (v: number | null | undefined): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const latitude = num(input.latitude);
  const longitude = num(input.longitude);
  const inEarth =
    latitude !== null &&
    longitude !== null &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180;
  // ------------------
  // 時刻は UTC の正規形へ寄せて保存する。+09:00 表記のまま
  // Z 表記の行と混在すると、アーカイブ検索・並び順の文字列
  // 比較が実時刻と食い違う（P2P震度速報が日時検索から
  // 漏れた実測）。アダプタ側でも正規化するが、保存境界でも
  // 保証する。
  // ------------------
  const date = (v: string | null | undefined): string | null =>
    typeof v === 'string' && Number.isFinite(Date.parse(v))
      ? new Date(Date.parse(v)).toISOString().replace(/\.000Z$/, 'Z')
      : null;
  const metadata = input.metadata ?? {};
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new TypeError(
      'イベントの metadata はプレーンオブジェクトでなければなりません',
    );
  }
  /*
   * ------------------
   * 循環参照/BigIntはここで落とし、保存途中で失敗させない。
   * ------------------
   */
  JSON.stringify(metadata);
  const sourceUpdatedAt = date(
    typeof metadata.sourceUpdatedAt === 'string'
      ? metadata.sourceUpdatedAt
      : null,
  );
  return {
    ...input,
    severity: isSeverity(input.severity) ? input.severity : undefined,
    // ------------------
    // 取消EEWは終端であり、アクティブな警報として残さない。
    // ------------------
    state:
      input.state === 'resolved' ||
      (input.kind === 'eew' && metadata.isCancel === true)
        ? 'resolved'
        : 'active',
    magnitude: num(input.magnitude),
    depthKm: num(input.depthKm),
    latitude: inEarth ? latitude : null,
    longitude: inEarth ? longitude : null,
    occurredAt: date(input.occurredAt),
    expiresAt: date(input.expiresAt),
    externalId:
      typeof input.externalId === 'string' && input.externalId
        ? input.externalId
        : null,
    body: typeof input.body === 'string' ? input.body : null,
    region: typeof input.region === 'string' ? input.region : null,
    metadata:
      sourceUpdatedAt !== null ? {...metadata, sourceUpdatedAt} : metadata,
  };
}

/* ------------------
   メタデータの安定比較用正規化。キー順の違いだけで updated_at が
   進まないよう、再帰的にキーを並べ替えて文字列化する。
   ------------------ */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * ------------------------------------------------------------------
 * 系列行（同一fingerprint）の更新で、続報が持たない項目を前報から
 * 引き継ぐ。EEW・地震情報は段階ごとに持つ項目が違う（震度速報は
 * 震度点だけ、震源情報は震源だけ、VXSE44は長周期階級を持たない
 * 等）ため、素朴に上書きすると表示が後退する。欠落（null・空配列）
 * は「不明になった」ではなく「この電文に無い」と解釈し、判明済み
 * の値を残す。逆に古い報・古い段階が遅れて届いた場合は系列を
 * 逆行させず、前報の内容をそのまま保つ。
 * ------------------------------------------------------------------
 */
function carryOverSeriesFields(
  input: EventInput,
  prev: AtlasEvent | null,
): {input: EventInput; stale: boolean} {
  if (!prev || (input.kind !== 'eew' && input.kind !== 'quake')) {
    return {input, stale: false};
  }
  const prevMeta = prev.metadata ?? {};
  const meta = input.metadata ?? {};
  const numMeta = (m: Record<string, unknown>, key: string): number | null =>
    typeof m[key] === 'number' && Number.isFinite(m[key] as number)
      ? (m[key] as number)
      : null;
  /*
   * ------------------
   * 古い報・最終報後の非最終報・古い段階は逆行させない。
   * ------------------
   */
  let stale = false;
  if (input.kind === 'eew') {
    const prevSerial = numMeta(prevMeta, 'serial');
    const serial = numMeta(meta, 'serial');
    if (prevSerial !== null && serial !== null && serial < prevSerial) {
      stale = true;
    }
    if (
      prevMeta.isFinal === true &&
      meta.isFinal !== true &&
      meta.isCancel !== true
    ) {
      stale = true;
    }
  } else {
    const stageRank: Record<string, number> = {
      ScalePrompt: 1,
      Destination: 2,
      ScaleAndDestination: 3,
      DetailScale: 3,
    };
    const prevRank =
      typeof prevMeta.issueType === 'string'
        ? (stageRank[prevMeta.issueType] ?? 0)
        : 0;
    const rank =
      typeof meta.issueType === 'string' ? (stageRank[meta.issueType] ?? 0) : 0;
    if (prevRank > 0 && rank > 0 && rank < prevRank) stale = true;
  }
  if (stale) {
    /* ------------------
       内容だけでなく状態・期限・深刻度も前報を保つ。古い報の
       state（active）で解決済み系列を再活性化し、新規として
       再配信してはならない。
       ------------------ */
    return {
      stale: true,
      input: {
        ...input,
        title: prev.title,
        body: prev.body,
        region: prev.region,
        magnitude: prev.magnitude,
        depthKm: prev.depthKm,
        latitude: prev.latitude,
        longitude: prev.longitude,
        occurredAt: prev.occurredAt,
        expiresAt: prev.expiresAt,
        severity: prev.severity,
        state: prev.status === 'active' ? 'active' : 'resolved',
        metadata: prevMeta,
      },
    };
  }
  /* ------------------
     引き継ぐのは系列の判明済み項目だけに限る。それ以外の
     メタデータは続報の値で素直に置き換える（古い電文URL等を
     残さない）。
     ------------------ */
  const carryKeys = [
    'maxScale',
    'maxIntensity',
    'estScale',
    'intensityPoints',
    'areaScales',
    'areaArrivals',
    'warnAreas',
    'tsunamiStatus',
    'tsunamiComment',
    'eventId',
    'serial',
  ];
  const mergedMeta: Record<string, unknown> = {...meta};
  for (const key of carryKeys) {
    const value = mergedMeta[key];
    if (
      (value === null ||
        value === undefined ||
        (Array.isArray(value) && value.length === 0)) &&
      prevMeta[key] !== undefined
    ) {
      mergedMeta[key] = prevMeta[key];
    }
  }
  return {
    stale: false,
    input: {
      ...input,
      region: input.region ?? prev.region,
      magnitude: input.magnitude ?? prev.magnitude,
      depthKm: input.depthKm ?? prev.depthKm,
      latitude: input.latitude ?? prev.latitude,
      longitude: input.longitude ?? prev.longitude,
      metadata: mergedMeta,
    },
  };
}

export abstract class EventStore extends ArchiveStore {
  /**
   * ---------------------------------------------------------------
   * イベントを挿入または更新し、保存済みイベント、その遷移、
   * インシデントグループ化情報を返す。incident.duplicateOfは、この遷移が
   * 配信済みインシデントの非実質的な重複で配信/表示を抑制すべき場合に
   * プライマリメンバーのイベントid、それ以外はnullである。
   *
   * ---------------------------------------------------------------
   */
  upsertEvent(
    input: EventInput,
    now = new Date(),
  ): {
    event: AtlasEvent;
    transition: Lifecycle;
    incident: {
      id: string | null;
      duplicateOf: string | null;
      reason: string | null;
    };
  } {
    const clean = sanitizeEventInput(input);
    if (!Number.isFinite(now.getTime())) {
      throw new TypeError('now は有効な Date でなければなりません');
    }
    return this.transaction(() => this.upsertEventInner(clean, now));
  }

  private upsertEventInner(
    rawInput: EventInput,
    now: Date,
  ): {
    event: AtlasEvent;
    transition: Lifecycle;
    incident: {
      id: string | null;
      duplicateOf: string | null;
      reason: string | null;
    };
  } {
    const fp = fingerprint(rawInput);
    const nowIso = now.toISOString();
    const existing = this.db
      .query('SELECT * FROM events WHERE fingerprint = ?')
      .get(fp) as Row | null;
    const prev = existing ? toEvent(existing) : null;
    const carried = carryOverSeriesFields(rawInput, prev);
    const input = carried.input;
    /* ------------------
       古い報は内容ハッシュも前報に固定し、遷移なしとする
       （severity/stateの表現差で更新扱いにしない）。
       ------------------ */
    const hash = carried.stale && prev ? prev.contentHash : contentHash(input);
    const transition =
      carried.stale && prev ? 'unchanged' : decideTransition(prev, input, hash);
    const severity = inferSeverity(input);
    /*
     * ------------------
     * 古い報では保存状態（expired含む）をそのまま保つ。
     * ------------------
     */
    const status =
      carried.stale && prev
        ? prev.status
        : (input.state ?? 'active') === 'resolved'
          ? 'resolved'
          : 'active';
    if (!prev) {
      const id = randomUUID();
      this.db
        .query(
          `INSERT INTO events (id, fingerprint, content_hash, source_id, external_id, kind, title, body, region,
             severity, status, magnitude, depth_km, latitude, longitude, occurred_at, expires_at, metadata,
             first_seen_at, last_seen_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          fp,
          hash,
          input.sourceId,
          input.externalId ?? null,
          input.kind,
          input.title,
          input.body ?? null,
          input.region ?? null,
          severity,
          status,
          input.magnitude ?? null,
          input.depthKm ?? null,
          input.latitude ?? null,
          input.longitude ?? null,
          input.occurredAt ?? null,
          input.expiresAt ?? null,
          JSON.stringify(input.metadata ?? {}),
          nowIso,
          nowIso,
          nowIso,
        );
    } else {
      /* ------------------
         停電は市区町村別差分（新たに／継続／増加／復旧）の判定材料と
         して、前回の戸数と状態をメタデータへ保持する。戸数・状態が
         変わった時だけ前回値を差し替え、変化のない再ポーリングでは
         直近の差分をそのまま持ち越す。previous*自体は内容変更では
         ないため、下のstableMetadataから除く。
         ------------------ */
      let effectiveInput = input;
      if (input.kind === 'power-outage' && !carried.stale) {
        const prevMeta = prev.metadata ?? {};
        const prevHouseholds =
          typeof prevMeta.households === 'number' ? prevMeta.households : null;
        const curMeta = input.metadata ?? {};
        const curHouseholds =
          typeof curMeta.households === 'number' ? curMeta.households : null;
        const diffChanged =
          prevHouseholds !== curHouseholds || prev.status !== status;
        effectiveInput = {
          ...input,
          metadata: {
            ...curMeta,
            previousHouseholds: diffChanged
              ? prevHouseholds
              : typeof prevMeta.previousHouseholds === 'number'
                ? prevMeta.previousHouseholds
                : null,
            previousStatus: diffChanged
              ? prev.status
              : typeof prevMeta.previousStatus === 'string'
                ? prevMeta.previousStatus
                : null,
          },
        };
      }
      /* ------------------
         updated_atは、コンテンツハッシュがカバーしないメタデータのみの
         変更（複数種別でスナップショット値がメタデータに入る）を含む、
         あらゆる可視変更で進む。変化のない再ポーリングは
         last_seen_atだけを進める。電文URL・発表時刻・取得フィード名は
         再発表のたびに変わる揮発値で、内容変更ではないため除く
         （値は保存側で最新へ更新するが updated_at は進めない）。
         ------------------ */
      const metadataJson = JSON.stringify(effectiveInput.metadata ?? {});
      const stableMetadata = (meta: Record<string, unknown>): string => {
        const {
          telegramUrl,
          sourceUpdatedAt,
          feed,
          previousHouseholds,
          previousStatus,
          ...rest
        } = meta;
        void telegramUrl;
        void sourceUpdatedAt;
        void feed;
        void previousHouseholds;
        void previousStatus;
        return canonicalJson(rest);
      };
      const changed =
        transition !== 'unchanged' ||
        prev.status !== status ||
        stableMetadata(prev.metadata ?? {}) !==
          stableMetadata(effectiveInput.metadata ?? {});
      this.db
        .query(
          `UPDATE events SET content_hash=?, kind=?, title=?, body=?, region=?, severity=?, status=?,
             magnitude=?, depth_km=?, latitude=?, longitude=?, occurred_at=?, expires_at=?,
             metadata=?, last_seen_at=?, updated_at=? WHERE id=?`,
        )
        .run(
          hash,
          input.kind,
          input.title,
          input.body ?? null,
          input.region ?? null,
          severity,
          status,
          input.magnitude ?? null,
          input.depthKm ?? null,
          input.latitude ?? null,
          input.longitude ?? null,
          input.occurredAt ?? prev.occurredAt,
          input.expiresAt ?? null,
          metadataJson,
          nowIso,
          changed ? nowIso : (prev.updatedAt ?? prev.lastSeenAt),
          prev.id,
        );
    }
    let event = toEvent(
      this.db
        .query('SELECT * FROM events WHERE fingerprint = ?')
        .get(fp) as Row,
    );
    let incident: {
      id: string | null;
      duplicateOf: string | null;
      reason: string | null;
    } = {id: event.incidentId ?? null, duplicateOf: null, reason: null};
    if (this.incidentDedup && INCIDENT_KINDS.includes(event.kind)) {
      incident = this.assignIncident(event, transition, now);
      event = toEvent(
        this.db.query('SELECT * FROM events WHERE id = ?').get(event.id) as Row,
      );
      if (event.incidentId) {
        event = {...event, sources: this.incidentSources(event.incidentId)};
      }
    }
    return {event, transition, incident};
  }
  /**
   * -------------------------------------------------------------
   * 地震/EEW/津波の報告を、他経路からの同一現象の先行報告と
   * グループ化する（保守的な照合規則はincident.ts参照）。先着が配信の
   * プライマリに留まり、表示代表は経路優先度に従う。既存インシデント
   * 同士は決して統合しない: 2つのインシデントに一致する報告は
   * 最良の一致先にだけ参加する。
   *
   * -------------------------------------------------------------
   */
  private assignIncident(
    event: AtlasEvent,
    transition: Lifecycle,
    now: Date,
  ): {id: string | null; duplicateOf: string | null; reason: string | null} {
    const membersOf = (incidentId: string): AtlasEvent[] =>
      (
        this.db
          .query('SELECT * FROM events WHERE incident_id = ?')
          .all(incidentId) as Row[]
      ).map(toEvent);
    const duplicateOfFor = (
      members: AtlasEvent[],
      reason: string | null,
    ): {
      id: string | null;
      duplicateOf: string | null;
      reason: string | null;
    } => {
      const primary = members.find(m => m.incidentPrimary) ?? members[0]!;
      /* ------------------
         プライマリが既に閉じている場合、その続報は来ないため
         アクティブな重複メンバーの更新を抑制しない。
         ------------------ */
      const suppressed =
        event.id !== primary.id &&
        transition !== 'unchanged' &&
        primary.status === 'active' &&
        !isMaterialIncidentUpdate(event, primary);
      return {
        id: event.incidentId ?? primary.incidentId ?? primary.id,
        duplicateOf: suppressed ? primary.id : null,
        reason,
      };
    };

    /* ------------------
       インシデント形成前に届いて孤立した行の後追い採用。先着行が
       単独では照合相手を持たずincident未割当のまま残り、後続の
       他経路報告が別の行を起点にインシデントを作ると、先着行だけ
       が別系列として残り続けた（2026-12-14実測: 最初のVXSE44）。
       メンバーのいずれかと照合基準で一致する孤立行は、同じ
       インシデントへ非プライマリとして取り込む。既存インシデント
       同士の統合はしない。
       ------------------ */
    const adoptOrphans = (incidentId: string, members: AtlasEvent[]): void => {
      const sinceOrphan = new Date(now.getTime() - 7 * 86400_000).toISOString();
      const orphanKinds =
        event.kind === 'quake' || event.kind === 'global-alert'
          ? ['quake', 'global-alert']
          : [event.kind];
      const orphanRows = this.db
        .query(
          `SELECT * FROM events WHERE kind IN (${orphanKinds
            .map(() => '?')
            .join(',')}) AND status = 'active'
           AND incident_id IS NULL AND last_seen_at >= ?
         ORDER BY last_seen_at DESC LIMIT 200`,
        )
        .all(...orphanKinds, sinceOrphan) as Row[];
      const memberIds = new Set(members.map(m => m.id));
      const stmt = this.db.query(
        `UPDATE events SET incident_id = ?, incident_primary = 0,
           incident_representative = 0 WHERE id = ? AND incident_id IS NULL`,
      );
      for (const row of orphanRows) {
        const orphan = toEvent(row);
        if (memberIds.has(orphan.id)) continue;
        if (members.some(m => matchIncident(orphan, m).matched)) {
          stmt.run(incidentId, orphan.id);
        }
      }
    };

    /* ------------------
       表示代表を現在のメンバー状態で選び直す。代表が解決した後に
       アクティブな他メンバーが重複排除フィルタの下に隠れて一覧
       から消えるのを防ぎ、後追い採用した高優先経路も代表にできる。
       プライマリ（配信基準）は変えない。
       ------------------ */
    const refreshRepresentative = (incidentId: string): AtlasEvent[] => {
      const members = membersOf(incidentId);
      if (!members.length) return members;
      const representative = [...members].sort(
        (a, b) =>
          Number(b.status === 'active') - Number(a.status === 'active') ||
          incidentSourcePriority(a.sourceId) -
            incidentSourcePriority(b.sourceId) ||
          a.firstSeenAt.localeCompare(b.firstSeenAt) ||
          a.id.localeCompare(b.id),
      )[0]!;
      const stmt = this.db.query(
        'UPDATE events SET incident_representative = ? WHERE id = ?',
      );
      for (const member of members) {
        const flag = member.id === representative.id ? 1 : 0;
        if (member.incidentRepresentative !== (flag === 1)) {
          stmt.run(flag, member.id);
        }
      }
      return members.map(member => ({
        ...member,
        incidentRepresentative: member.id === representative.id,
      }));
    };

    if (event.incidentId) {
      const members = membersOf(event.incidentId);
      if (transition !== 'unchanged') {
        adoptOrphans(event.incidentId, members);
      }
      return duplicateOfFor(
        refreshRepresentative(event.incidentId),
        'existing-incident',
      );
    }
    if (event.status !== 'active') {
      return {id: null, duplicateOf: null, reason: null};
    }
    // ------------------------------------------------------------
    // 候補: 同一種別、他経路、最近観測されたもの。実際の絞り込みは
    // 照合基準（時刻/距離/マグニチュード）が行う。
    // ------------------------------------------------------------
    const since = new Date(now.getTime() - 7 * 86400_000).toISOString();
    /* ------------------
       候補上限（200件）で本命が押し出されないよう、共有id照合に
       影響しない範囲でマグニチュード帯でもSQL側で絞る。
       共有id一致はマグニチュード差を問わないため、EEWでは絞らない。
       ------------------ */
    const magnitudeFilter =
      event.kind !== 'eew' && event.magnitude !== null
        ? ' AND (magnitude IS NULL OR ABS(magnitude - ?) <= 1.0)'
        : '';
    // ------------------
    // GDACSの地震警報（global-alert）と地震報は種別を跨いで
    // 候補にする。同一現象かどうかは matchIncident が決める。
    // ------------------
    const candidateKinds =
      event.kind === 'quake' || event.kind === 'global-alert'
        ? ['quake', 'global-alert']
        : [event.kind];
    const rows = this.db
      .query(
        `SELECT * FROM events WHERE kind IN (${candidateKinds
          .map(() => '?')
          .join(',')}) AND status = 'active'
         AND source_id != ? AND id != ? AND last_seen_at >= ?${magnitudeFilter}
       ORDER BY last_seen_at DESC LIMIT 200`,
      )
      .all(
        ...candidateKinds,
        event.sourceId,
        event.id,
        since,
        ...(magnitudeFilter ? [event.magnitude!] : []),
      ) as Row[];
    let best: {candidate: AtlasEvent; score: number; reason: string} | null =
      null;
    for (const row of rows) {
      const candidate = toEvent(row);
      const match = matchIncident(event, candidate);
      if (match.matched && (!best || match.score < best.score)) {
        best = {candidate, score: match.score, reason: match.reason};
      }
    }
    if (!best) return {id: null, duplicateOf: null, reason: null};

    const incidentId = best.candidate.incidentId ?? best.candidate.id;
    const existing = best.candidate.incidentId
      ? membersOf(incidentId)
      : [best.candidate];
    const primary = existing.find(m => m.incidentPrimary) ?? best.candidate;
    const all = [...existing.filter(m => m.id !== event.id), event];
    /* ------------------
       表示代表はアクティブなメンバーを優先する。解決済み代表の
       下にアクティブな重複が隠れて一覧から消えるのを防ぐ。
       ------------------ */
    const representative = [...all].sort(
      (a, b) =>
        Number(b.status === 'active') - Number(a.status === 'active') ||
        incidentSourcePriority(a.sourceId) -
          incidentSourcePriority(b.sourceId) ||
        a.firstSeenAt.localeCompare(b.firstSeenAt) ||
        a.id.localeCompare(b.id),
    )[0]!;
    const stmt = this.db.query(
      `UPDATE events SET incident_id = ?, incident_primary = ?,
         incident_representative = ? WHERE id = ?`,
    );
    for (const member of all) {
      stmt.run(
        incidentId,
        member.id === primary.id ? 1 : 0,
        member.id === representative.id ? 1 : 0,
        member.id,
      );
    }
    adoptOrphans(incidentId, all);
    /*
     * ------------------
     * 採用した孤立行を含めて代表を選び直す。
     * ------------------
     */
    refreshRepresentative(incidentId);
    const grouped = {...event, incidentId};
    const info = duplicateOfFor(
      all.map(m =>
        m.id === primary.id
          ? {...m, incidentPrimary: true, incidentId}
          : {...m, incidentId},
      ),
      best.reason,
    );
    return {
      ...info,
      id: incidentId,
      duplicateOf:
        info.duplicateOf && grouped.id !== primary.id ? info.duplicateOf : null,
    };
  }

  listEvents(filter: ListEventsFilter = {}): AtlasEvent[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    if (filter.sourceId) {
      where.push('source_id = ?');
      params.push(filter.sourceId);
    }
    if (filter.severity) {
      where.push('severity = ?');
      params.push(filter.severity);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (!filter.includeDuplicates) {
      where.push('(incident_id IS NULL OR incident_representative = 1)');
    }
    const limit = clampLimit(filter.limit, 100, 500);
    const offset = clampOffset(filter.offset);
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(occurred_at, last_seen_at)) DESC LIMIT ? OFFSET ?`;
    const rows = this.db.query(sql).all(...params, limit, offset) as Row[];
    return this.withSources(rows.map(toEvent));
  }

  /* ------------------
     種別のアクティブな全イベント。集約カードの状態判定（停電の
     電力会社×都道府県など）で、件数上限によるメンバー欠落から
     誤って復旧判定しないために使う。履歴全件（解決済み・失効）を
     読むと保持期間に比例して重くなり、古い行の戸数等も混ざるため、
     現在集合であるアクティブ行だけに限る。系列の出典展開
     （withSources）は集約判定に不要なため行わない。
     ------------------ */
  /**
   * ------------------
   * 指定種別のアクティブな全イベント。
   * ------------------
   */
  getActiveEventsByKind(kind: string): AtlasEvent[] {
    const rows = this.db
      .query("SELECT * FROM events WHERE kind = ? AND status = 'active'")
      .all(kind) as Row[];
    return rows.map(toEvent);
  }

  getEvent(id: string): AtlasEvent | null {
    const row = this.db
      .query('SELECT * FROM events WHERE id = ?')
      .get(id) as Row | null;
    if (!row) return null;
    const event = toEvent(row);
    return event.incidentId
      ? {...event, sources: this.incidentSources(event.incidentId)}
      : event;
  }

  /* ------------------
     系列（incident）の全メンバーを返す。互換DTOのidは系列idのため、
     画像取得口が代表報（震度点を持つ報など）を選ぶのに使う。
     ------------------ */
  /**
   * ------------------
   * 系列IDに属する全イベント。無い場合は空配列。
   * ------------------
   */
  getIncidentEvents(incidentId: string): AtlasEvent[] {
    const rows = this.db
      .query('SELECT * FROM events WHERE incident_id = ?')
      .all(incidentId) as Row[];
    return this.withSources(rows.map(toEvent));
  }

  getEventByFingerprint(fp: string): AtlasEvent | null {
    const row = this.db
      .query('SELECT * FROM events WHERE fingerprint = ?')
      .get(fp) as Row | null;
    return row ? toEvent(row) : null;
  }

  /**
   * ------------------
   * expiresAt/陳腐化によりアクティブイベントを失効と印付ける。それらを返す。
   * ------------------
   */
  expireEvents(
    now = new Date(),
    staleAfterSec: number | null = null,
  ): AtlasEvent[] {
    /* ------------------
       候補はSQL側で絞る（全アクティブ行の読み込み回避）。
       expires_at が過去のものと、陳腐化上限を超えたものだけが対象。
       ------------------ */
    const staleCutoff =
      staleAfterSec !== null &&
      Number.isFinite(staleAfterSec) &&
      staleAfterSec > 0
        ? new Date(now.getTime() - staleAfterSec * 1000).toISOString()
        : null;
    /* ------------------
       expires_at は +09:00 等のオフセット付きで保存されうるため、
       文字列比較は48時間先までを候補とする緩い上限に留め、
       正確な判定は isExpired（Date.parse）で行う。
       ------------------ */
    const expiresBound = new Date(now.getTime() + 48 * 3600_000).toISOString();
    const rows = this.db
      .query(
        `SELECT * FROM events WHERE status = 'active' AND (
         (expires_at IS NOT NULL AND expires_at <= ?)
         OR (? IS NOT NULL AND last_seen_at < ?))`,
      )
      .all(expiresBound, staleCutoff, staleCutoff) as Row[];
    const candidates = rows
      .map(toEvent)
      .filter(e => isExpired(e, now, staleAfterSec));
    const stmt = this.db.query(
      "UPDATE events SET status = 'expired', updated_at = ? " +
        "WHERE id = ? AND status = 'active'",
    );
    const at = now.toISOString();
    return this.transaction(() =>
      candidates.flatMap(e => {
        const res = stmt.run(at, e.id) as {changes: number};
        return res.changes
          ? [{...e, status: 'expired' as const, updatedAt: at}]
          : [];
      }),
    );
  }

  /**
   * ---------------------------------------------------------------
   * アクティブ集合の閉鎖: 正常に読み取れた一覧に無い、1ソースの
   * アクティブイベントを閉じる。閉じるのはカバーされたスコープ内の
   * イベントのみ: `scopes` はアダプタが今回のポーリングで実際に読んだ
   * スコープキーの一覧（イベントは自身のキーをmetadata.scopeKeyに持つ）。
   * scopeKeyが既知だがカバーされていないイベントは決して閉じない。
   * `complete` は閉鎖対象の全スコープを読んだことを意味し、scopeKeyの
   * 無いイベント（スコープキー導入前に保存）を閉じてよい唯一の場合でも
   * ある。切り詰められた読み取り（アダプタが一覧上限に到達）では
   * 何も閉じない。
   *
   * lastSeenAtは変更しない（イベントを最後に実際に見た時刻である）。
   * 閉鎖はmetadata.closureに記録される。
   * 閉じたイベントを新しいステータスとともに返す。
   * ---------------------------------------------------------------
   */
  closeMissingActiveSetEvents(opts: {
    sourceId: string;
    kinds: readonly string[];
    presentFingerprints: ReadonlySet<string>;
    scopes: readonly string[] | null;
    complete: boolean;
    truncated?: boolean;
    closure: 'resolved' | 'expired';
    now?: Date;
  }): AtlasEvent[] {
    return this.transaction(() => this.closeMissingInner(opts));
  }

  private closeMissingInner(opts: {
    sourceId: string;
    kinds: readonly string[];
    presentFingerprints: ReadonlySet<string>;
    scopes: readonly string[] | null;
    complete: boolean;
    truncated?: boolean;
    closure: 'resolved' | 'expired';
    now?: Date;
  }): AtlasEvent[] {
    if (opts.truncated || !opts.kinds.length) return [];
    if (!opts.complete && !opts.scopes?.length) return [];
    const now = opts.now ?? new Date();
    /* -------------------------------------------------------------
       スコープ指定時は対象スコープの行だけを読む。river 全観測所
       のような大きな active set を毎ポーリング全件走査しない。
       scopeKey の無い行は complete の場合のみ対象になる。
       ------------------------------------------------------------- */
    const scopes = opts.scopes?.slice(0, 500);
    const kinds = opts.kinds.slice(0, 64);
    const scopeFilter = scopes?.length
      ? ` AND (json_extract(metadata, '$.scopeKey') IN (${placeholders(
          scopes.length,
        )})` +
        (opts.complete
          ? " OR json_extract(metadata, '$.scopeKey') IS NULL"
          : '') +
        ')'
      : '';
    const rows = this.db
      .query(
        `SELECT * FROM events WHERE source_id = ? AND status = 'active'
         AND kind IN (${placeholders(kinds.length)})${scopeFilter}`,
      )
      .all(opts.sourceId, ...kinds, ...(scopes ?? [])) as Row[];
    const covered = scopes ? new Set(scopes) : null;
    const closed: AtlasEvent[] = [];
    const stmt = this.db.query(
      'UPDATE events SET status = ?, metadata = ?, updated_at = ? ' +
        "WHERE id = ? AND status = 'active'",
    );
    for (const row of rows) {
      const event = toEvent(row);
      if (opts.presentFingerprints.has(event.fingerprint)) continue;
      const scopeKey =
        typeof event.metadata.scopeKey === 'string'
          ? event.metadata.scopeKey
          : null;
      if (scopeKey !== null && covered !== null && !covered.has(scopeKey))
        continue;
      if (scopeKey === null && !opts.complete) continue;
      const metadata = {
        ...event.metadata,
        /* ------------------
           停電の復旧差分: 閉鎖直前の戸数と状態を前回値として残す。
           現在戸数はメタデータに残るが、DTO側は復旧として0戸で出す。
           ------------------ */
        ...(event.kind === 'power-outage'
          ? {
              previousHouseholds:
                typeof event.metadata.households === 'number'
                  ? event.metadata.households
                  : null,
              previousStatus: event.status,
            }
          : {}),
        closure: {
          reason: 'active-set-absent',
          at: now.toISOString(),
          scopeKey,
        },
      };
      const res = stmt.run(
        opts.closure,
        JSON.stringify(metadata),
        now.toISOString(),
        event.id,
      ) as {changes: number};
      if (!res.changes) continue;
      closed.push({
        ...event,
        updatedAt: now.toISOString(),
        status: opts.closure,
        state: opts.closure === 'resolved' ? 'resolved' : event.state,
        metadata,
      });
    }
    return closed;
  }

  /**
   * ----------------------------------------------------------------
   * 電文ストリーム種別（jma-xml警報等）の陳腐化失効セーフティネット:
   * `staleAfterSec` の間再発行も更新もされていないアクティブイベントは
   * 失効させる。決して解決にはしない — ローリングフィードからの不在は
   * 解除ではないため、これは置き換えられた電文が「アクティブ」として
   * 残る期間を制限するだけである。規則はingestカタログの
   * ソース+種別ごとである。
   * ----------------------------------------------------------------
   */
  expireStaleEvents(
    rules: readonly {
      sourceId: string;
      kinds: readonly string[];
      staleAfterSec: number;
    }[],
    now = new Date(),
  ): AtlasEvent[] {
    return this.transaction(() => this.expireStaleInner(rules, now));
  }

  private expireStaleInner(
    rules: readonly {
      sourceId: string;
      kinds: readonly string[];
      staleAfterSec: number;
    }[],
    now: Date,
  ): AtlasEvent[] {
    const expired: AtlasEvent[] = [];
    const stmt = this.db.query(
      "UPDATE events SET status = 'expired', updated_at = ? " +
        "WHERE id = ? AND status = 'active'",
    );
    for (const rule of rules) {
      if (
        !rule.kinds.length ||
        !Number.isFinite(rule.staleAfterSec) ||
        rule.staleAfterSec <= 0
      )
        continue;
      const cutoff = new Date(
        now.getTime() - rule.staleAfterSec * 1000,
      ).toISOString();
      const rows = this.db
        .query(
          `SELECT * FROM events WHERE source_id = ? AND status = 'active'
           AND kind IN (${placeholders(Math.min(rule.kinds.length, 64))})
           AND last_seen_at < ?`,
        )
        .all(rule.sourceId, ...rule.kinds.slice(0, 64), cutoff) as Row[];
      for (const row of rows) {
        const event = toEvent(row);
        const res = stmt.run(now.toISOString(), event.id) as {changes: number};
        if (res.changes) {
          expired.push({
            ...event,
            status: 'expired' as const,
            updatedAt: now.toISOString(),
          });
        }
      }
    }
    return expired;
  }
}
