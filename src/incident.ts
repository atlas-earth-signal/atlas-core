import {reviewStatusOf, severityRank} from './types.ts';
import type {AtlasEvent, Kind, Severity} from './types.ts';

/**
 * -----------------------------------------------------------------
 * 経路横断のインシデント同一性: 複数経路が報告する同一の物理現象
 * （地震/EEW/津波）を複数イベントとして配信・表示してはならない。
 * 照合は意図的に保守的である — 重複が残るのは回復可能だが、別の
 * 地震を統合して消すのは回復不能 — ため、確認可能な全基準が一致し、
 * データ欠落は照合を広げず狭める:
 *
 *
 *
 * - 種別は跨がない（同一発生に対するEEWと後の地震報告は別
 *   プロダクトであり両方配信される）。例外はGDACSの地震警報
 *   （global-alert、eventType EQ）と地震報で、同一地震の
 *   影響推定と震源報告として合流させる。
 * - 同一ソースの報告は決して統合しない（一機関の別報告はその機関の
 *   領分。電文バリアントの重複排除はアダプタにある）。
 * - 正確に共有されるイベントid（wolfx-ws/wolfx-http/dmdataを跨ぐ
 *   JMA EEW EventID）は、時刻の妥当性上限付きで即一致する。
 * - それ以外は発生/発表時刻、震央距離、マグニチュードの全てが
 *   近くなければならない。座標が無ければ近似照合は一切しない。
 *
 *
 * 種別ごとの閾値（時刻/距離/マグニチュード）:
 * - quake:   60s / 100km / 0.5 — 1つの地震に対する各機関の発生時刻は
 *   数秒・数十km以内で一致する。数分離れた余震や同規模の近隣地震は
 *   別々に残る。
 * - eew:     30s / 100km / 1.0 — EEW推定は続報や中継で動くが、
 *   発生推定は共有される。
 * - tsunami: 600s / 200km / 0.7 — occurredAtの意味が経路で異なる
 *   （発生時刻か発表時刻か）ため窓は広く、代わりに座標と
 *   マグニチュードを必須として補う。
 * 片方にマグニチュードが無い場合、時刻と距離は通常上限の半分
 * 以内でなければならない。
 *
 * 気象・火山・定時電文（warning/volcano/forecast等）は物理現象の
 * 近似照合ではなく電文同一性で照合する: 同一種別・他経路で、
 * 電文コード（metadata.code）・発表官署（metadata.author）・地域が
 * 全て一致し、発表時刻（metadata.sourceUpdatedAt、無ければ
 * occurredAt）が15分以内なら同一電文の別経路コピーとする。
 * jma-xml（Atomフィード）とdmdss（dmdata WebSocket）が同じ気象庁
 * 電文を二重に配信しないための規則で、どれか1つでも欠ければ
 * 照合しない（重複が残る側に倒す）。
 *
 * 地震・EEW・津波でも、気象庁電文の別経路コピー同士は電文
 * 同一性で照合する。jma-xml経路の震度速報・震源情報は見出し
 * だけで震源・規模・震度を持たず、座標必須の近似照合では
 * dmdata経路の本報と一生合流できず、空の報が medium で
 * 並行して残っていた。電文コード・発表官署が一致し、発表
 * 時刻が3分以内で、地域が矛盾しない場合だけ同一電文とする
 * （地域が電文種別名のままの旧行も矛盾とはみなさない）。
 * -----------------------------------------------------------------
 */
export const INCIDENT_KINDS: readonly Kind[] = Object.freeze([
  'quake',
  'eew',
  'tsunami',
  'warning',
  'volcano',
  'forecast',
  'outlook',
  'marine-warning',
  'marine-forecast',
  'weather-info',
  'sediment',
  'flood',
  'tornado',
  'record-rain',
  'linear-rain',
  'typhoon',
  'heat',
  'tide-info',
  'quake-advisory',
  'global-alert',
]);

/*
 * ------------------
 * 電文同一性で照合する種別（近似照合の閾値を持たない）。
 * ------------------
 */
const TELEGRAM_INCIDENT_KINDS = new Set<Kind>([
  'warning',
  'volcano',
  'forecast',
  'outlook',
  'marine-warning',
  'marine-forecast',
  'weather-info',
  'sediment',
  'flood',
  'tornado',
  'record-rain',
  'linear-rain',
  'typhoon',
  'heat',
  'tide-info',
  'quake-advisory',
]);

interface IncidentThresholds {
  timeSec: number;
  distanceKm: number;
  magnitudeDelta: number;
}

/*
 * ------------------
 * 閾値は凍結する。利用側の変更で照合規則を変えさせない。
 * ------------------
 */
export const INCIDENT_THRESHOLDS: Readonly<
  Record<string, Readonly<IncidentThresholds>>
> = Object.freeze({
  quake: Object.freeze({timeSec: 60, distanceKm: 100, magnitudeDelta: 0.5}),
  eew: Object.freeze({timeSec: 30, distanceKm: 100, magnitudeDelta: 1.0}),
  tsunami: Object.freeze({timeSec: 600, distanceKm: 200, magnitudeDelta: 0.7}),
});

/**
 * ----------------------------------------------------------------
 * 経路ごとの表示代表優先度（小さいほど優先）: 国内公式中継が先、
 * 次に地域機関、次に世界機関。
 * 配信のプライマリは別（速度のため先着優先）。これは重複排除後の
 * 一覧が表示するメンバーを選ぶだけである。
 * ----------------------------------------------------------------
 */
const SOURCE_PRIORITY: Record<string, number> = {
  dmdss: 10,
  'jma-xml': 20,
  p2p: 30,
  'wolfx-ws': 40,
  'wolfx-http': 50,
  cwa: 60,
  usgs: 70,
  emsc: 80,
  // --------------------------------------------------------------
  // bmkgは既定で内部専用（再配布条件）のため公開経路より下位に置く:
  // 代表が内部専用のインシデントは公開面から完全に消えてしまうため
  // である。
  // --------------------------------------------------------------
  bmkg: 90,
  ptwc: 100,
  // ------------------
  // GDACSは自動推定のため、震源報告より代表にしない。
  // ------------------
  gdacs: 110,
};

/**
 * ------------------
 * 表示代表の優先度（小さいほど優先）。未知の経路は最下位の500。
 * ------------------
 */
export function incidentSourcePriority(sourceId: string): number {
  return SOURCE_PRIORITY[sourceId] ?? 500;
}

/**
 * ------------------
 * インシデント照合に使う報告の最小項目。時刻・座標は欠けてもよい。
 * ------------------
 */
export interface IncidentCandidate {
  sourceId: string;
  externalId: string | null;
  kind: Kind;
  magnitude: number | null;
  latitude: number | null;
  longitude: number | null;
  occurredAt: string | null;
  metadata: Record<string, unknown>;
  /**
   * ------------------
   * 地域（電文同一性照合用。地震系の近似照合では使わない）。
   * ------------------
   */
  region?: string | null;
}

/**
 * ----------------------------------------------------------------
 * 他経路も持つ上流イベントidを経路が公開している場合の共有id:
 * JMA EEW EventID（wolfxのexternalId、dmdataメタデータの
 * head.eventId）。経路ローカルなidは共有されず、ここに列挙しては
 * ならない。
 * ----------------------------------------------------------------
 */
export function sharedEventIds(c: IncidentCandidate): string[] {
  /* ------------------
     共有idはEEWのJMA EventIDだけである。他種別や他経路の
     metadata.eventId（経路ローカルなid）を共有idとして扱うと、
     無関係な報告同士を統合してしまうため対象を限定する。
     ------------------ */
  if (c.kind !== 'eew') return [];
  const ids: string[] = [];
  if (
    (c.sourceId === 'wolfx-ws' || c.sourceId === 'wolfx-http') &&
    c.externalId?.trim() &&
    c.externalId !== 'wolfx-eew'
  ) {
    ids.push(`jma-eew:${c.externalId.trim()}`);
  }
  const metaEventId = c.metadata?.eventId;
  if (
    c.sourceId === 'dmdss' &&
    typeof metaEventId === 'string' &&
    metaEventId.trim()
  ) {
    ids.push(`jma-eew:${metaEventId.trim()}`);
  }
  return ids;
}

/*
 * ------------------
 * 有限かつ地球上の範囲内にある座標だけを照合に使う。
 * ------------------
 */
function validCoord(lat: number | null, lon: number | null): boolean {
  return (
    lat !== null &&
    lon !== null &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

function validMagnitude(mag: number | null): mag is number {
  return mag !== null && Number.isFinite(mag);
}

function distanceKm(
  aLat: number,
  aLon: number,
  bLat: number,
  bLon: number,
): number {
  const rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad;
  const dLon = (bLon - aLon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * ------------------
 * matchIncident の判定結果。reason は機械可読な理由コード。
 * ------------------
 */
export interface IncidentMatch {
  matched: boolean;
  reason: string;
  /**
   * ------------------
   * ソートキー: 正確なidが先、次に時刻が最も近いもの。小さいほど優先。
   * ------------------
   */
  score: number;
}

const NO_MATCH: IncidentMatch = {
  matched: false,
  reason: 'no-match',
  score: Infinity,
};

/*
 * ------------------
 * 震度点集合（都道府県・地点・震度・区域別）が完全一致するか。
 * ------------------
 */
function sameIntensityPoints(
  a: IncidentCandidate,
  b: IncidentCandidate,
): boolean {
  const pointsOf = (c: IncidentCandidate): Set<string> | null => {
    const raw = c.metadata?.intensityPoints;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2000) {
      return null;
    }
    const set = new Set<string>();
    for (const p of raw) {
      if (!p || typeof p !== 'object') return null;
      const point = p as Record<string, unknown>;
      const pref = typeof point.pref === 'string' ? point.pref : '';
      const addr =
        typeof point.addr === 'string'
          ? point.addr
          : typeof point.name === 'string'
            ? point.name
            : '';
      const scale =
        typeof point.scale === 'number' && Number.isFinite(point.scale)
          ? point.scale
          : null;
      if (!pref || !addr || scale === null || scale <= 0) return null;
      set.add(`${pref}\n${addr}\n${scale}\n${point.isArea === true ? 1 : 0}`);
    }
    return set;
  };
  const aPoints = pointsOf(a);
  const bPoints = pointsOf(b);
  if (!aPoints || !bPoints || aPoints.size !== bPoints.size) return false;
  for (const key of aPoints) if (!bPoints.has(key)) return false;
  /*
   * ------------------
   * 最大震度も一致すること（両方判明している場合）。
   * ------------------
   */
  const maxScaleOf = (c: IncidentCandidate): number | null => {
    const v = c.metadata?.maxScale;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  };
  const aMax = maxScaleOf(a);
  const bMax = maxScaleOf(b);
  return aMax === null || bMax === null || aMax === bMax;
}

/* ------------------
   地域として保存されてしまった電文種別名（旧行）。地域の
   矛盾判定では「地域なし」と同じに扱う。発表官署名が地域に
   入った旧行も同様に扱う（regionOf）。
   ------------------ */
const GENERIC_TELEGRAM_REGIONS = new Set([
  '地震情報',
  '震度速報',
  '震源に関する情報',
  '震源・震度情報',
  '震源・震度に関する情報',
  '長周期地震動に関する観測情報',
  '顕著な地震の震源要素更新のお知らせ',
  '地震回数に関する情報',
  '津波予報',
  '津波警報・注意報・予報',
  '竜巻注意情報',
  '記録的短時間大雨情報',
  '土砂災害警戒情報',
  '潮位情報',
  '台風情報',
  '噴火警報・予報',
  '熱中症警戒アラート',
  '熱中症特別警戒アラート',
  '南海トラフ地震臨時情報',
]);

function telegramAuthorOf(c: IncidentCandidate): string | null {
  const author =
    typeof c.metadata?.author === 'string' && c.metadata.author.trim()
      ? c.metadata.author.trim()
      : null;
  if (!author) return null;
  // ------------------
  // 官署名の表記ゆれ（気象庁本庁など）で同一電文照合が
  // 外れないよう寄せる。
  // ------------------
  return author.replace(/（本庁）$/, '').replace(/本庁$/, '');
}

function telegramRegionOf(c: IncidentCandidate): string | null {
  const region =
    typeof c.region === 'string' && c.region.trim() ? c.region.trim() : null;
  if (!region || GENERIC_TELEGRAM_REGIONS.has(region)) return null;
  const author = telegramAuthorOf(c);
  const rawAuthor =
    typeof c.metadata?.author === 'string' ? c.metadata.author.trim() : null;
  return (author && region === author) || (rawAuthor && region === rawAuthor)
    ? null
    : region;
}

/**
 * ----------------------------------------------------------------
 * 気象・火山・定時電文の同一性照合。電文コード・発表官署・地域が
 * 全て一致し、発表時刻が15分以内の場合だけ同一電文とする。
 * Atomフィードの更新時刻と電文のReportDateTimeは同一発表では
 * 一致するが、経路の丸め差を吸収するため窓を持つ。集合型系列の
 * 再発行（数時間後）は窓の外であり、既にグループ化済みの系列は
 * incident割当の継続で重複抑制が効き続ける。
 * ----------------------------------------------------------------
 */
function matchTelegramIncident(
  a: IncidentCandidate,
  b: IncidentCandidate,
): IncidentMatch {
  const text = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  const aCode = text(a.metadata?.code) ?? text(a.metadata?.headType);
  const bCode = text(b.metadata?.code) ?? text(b.metadata?.headType);
  const aAuthor = telegramAuthorOf(a);
  const bAuthor = telegramAuthorOf(b);
  const aRegion = telegramRegionOf(a);
  const bRegion = telegramRegionOf(b);
  if (
    !aCode ||
    aCode !== bCode ||
    !aAuthor ||
    aAuthor !== bAuthor ||
    (aRegion && bRegion && aRegion !== bRegion)
  ) {
    return NO_MATCH;
  }
  const announcedMs = (c: IncidentCandidate): number => {
    const raw = text(c.metadata?.sourceUpdatedAt) ?? c.occurredAt;
    return raw ? Date.parse(raw) : NaN;
  };
  const aMs = announcedMs(a);
  const bMs = announcedMs(b);
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return NO_MATCH;
  const deltaSec = Math.abs(aMs - bMs) / 1000;
  if (deltaSec > 900) return NO_MATCH;
  // ------------------
  // 地域が片方でも不明な場合は、別地域の同種電文を束ねない
  // よう発表時刻の近さ（3分以内）で代替する。
  // ------------------
  if ((!aRegion || !bRegion) && deltaSec > 180) return NO_MATCH;
  return {
    matched: true,
    reason: `telegram code=${aCode} time=${Math.round(deltaSec)}s`,
    score: 1 + deltaSec,
  };
}

/**
 * ----------------------------------------------------------------
 * 地震・EEW・津波の気象庁電文同一性照合。jma-xml と dmdss は
 * 同じ電文を別経路で運ぶため、電文コード・発表官署・発表時刻
 * （3分以内）が一致すれば同一電文である。近似照合と違い
 * 座標・規模は要求しない（見出しだけの報を本報へ合流させる
 * ため）が、地域が両方判明していて食い違う場合は照合しない。
 * ----------------------------------------------------------------
 */
function matchQuakeTelegramIncident(
  a: IncidentCandidate,
  b: IncidentCandidate,
): IncidentMatch {
  const text = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  const aCode = text(a.metadata?.code) ?? text(a.metadata?.headType);
  const bCode = text(b.metadata?.code) ?? text(b.metadata?.headType);
  const aAuthor = telegramAuthorOf(a);
  const bAuthor = telegramAuthorOf(b);
  if (!aCode || aCode !== bCode || !aAuthor || aAuthor !== bAuthor) {
    return NO_MATCH;
  }
  const aRegion = telegramRegionOf(a);
  const bRegion = telegramRegionOf(b);
  if (aRegion && bRegion && aRegion !== bRegion) return NO_MATCH;
  const announcedMs = (c: IncidentCandidate): number => {
    const raw = text(c.metadata?.sourceUpdatedAt) ?? c.occurredAt;
    return raw ? Date.parse(raw) : NaN;
  };
  const aMs = announcedMs(a);
  const bMs = announcedMs(b);
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return NO_MATCH;
  const deltaSec = Math.abs(aMs - bMs) / 1000;
  if (deltaSec > 180) return NO_MATCH;
  return {
    matched: true,
    reason: `quake-telegram code=${aCode} time=${Math.round(deltaSec)}s`,
    score: 1 + deltaSec,
  };
}

/**
 * ------------------
 * 2つの報告が同一現象か判定する。純粋関数。
 * ------------------
 */
export function matchIncident(
  a: IncidentCandidate,
  b: IncidentCandidate,
): IncidentMatch {
  if (!INCIDENT_KINDS.includes(a.kind)) return NO_MATCH;
  // ------------------
  // 種別を跨ぐのはGDACS地震警報と地震報の組だけである。
  // ------------------
  const crossQuakeAlert =
    (a.kind === 'quake' && b.kind === 'global-alert') ||
    (a.kind === 'global-alert' && b.kind === 'quake');
  if (a.kind !== b.kind && !crossQuakeAlert) return NO_MATCH;
  if (crossQuakeAlert) {
    const alert = a.kind === 'global-alert' ? a : b;
    if (alert.metadata?.eventType !== 'EQ') return NO_MATCH;
  }
  if (a.sourceId === b.sourceId) return NO_MATCH;
  // ------------------
  // 気象・火山・定時電文は電文同一性で照合する（近似照合しない）。
  // ------------------
  if (TELEGRAM_INCIDENT_KINDS.has(a.kind)) {
    return matchTelegramIncident(a, b);
  }
  const aTime = a.occurredAt ? Date.parse(a.occurredAt) : NaN;
  const bTime = b.occurredAt ? Date.parse(b.occurredAt) : NaN;
  const timeDeltaSec =
    Number.isFinite(aTime) && Number.isFinite(bTime)
      ? Math.abs(aTime - bTime) / 1000
      : null;

  const bIds = new Set(sharedEventIds(b));
  if (sharedEventIds(a).some(id => bIds.has(id))) {
    // ---------------------------------------------------------
    // 同一の上流イベントid: 時刻が大きく離れていない限り一致する
    // （id再利用/解析事故の場合は、同じラベルを付けた別現象である）。
    //
    // ---------------------------------------------------------
    if (timeDeltaSec !== null && timeDeltaSec > 3600) return NO_MATCH;
    return {matched: true, reason: 'shared-event-id', score: 0};
  }

  // ------------------
  // 気象庁電文の別経路コピーは電文同一性で照合する。
  // 見出しだけの報は発生時刻欄に発表時刻が入っており、
  // 近似照合の時刻窓にも座標条件にも合わないためである。
  // ------------------
  const telegram = matchQuakeTelegramIncident(a, b);
  if (telegram.matched) return telegram;

  // ------------------
  // GDACSの発生時刻・震央は自動推定で粗いため、地震報同士
  // より広い窓で照合する（代わりに座標と規模を要求する）。
  // ------------------
  const t = crossQuakeAlert
    ? {timeSec: 900, distanceKm: 300, magnitudeDelta: 1.0}
    : INCIDENT_THRESHOLDS[a.kind]!;
  if (timeDeltaSec === null || timeDeltaSec > t.timeSec) return NO_MATCH;
  /* ------------------
     震度速報段階（VXSE51 / p2p ScalePrompt）は震源座標も
     マグニチュードも持たないため、座標必須の近似照合では同一
     地震と判定できず、経路ごとに別投稿になっていた
     （2026-12-14実測: dmdss分とp2p分が順序逆転で2投稿）。
     両経路とも同じJMA電文の再配信で震度点集合が完全一致する
     場合に限り、発生時刻の近さ（上限内）と最大震度の一致を
     条件に同一現象とする。点集合が少しでも違えば照合しない。
     ------------------ */
  if (!crossQuakeAlert && a.kind === 'quake' && sameIntensityPoints(a, b)) {
    return {
      matched: true,
      reason: `intensity-points time=${Math.round(timeDeltaSec)}s`,
      score: 1 + timeDeltaSec,
    };
  }
  /* ------------------
     座標なし/NaN/範囲外: 決して推測しない。NaNは比較が全て
     false になるため、明示的に弾かないと素通りで一致してしまう。
     ------------------ */
  if (
    !validCoord(a.latitude, a.longitude) ||
    !validCoord(b.latitude, b.longitude)
  ) {
    return NO_MATCH;
  }
  const dist = distanceKm(a.latitude!, a.longitude!, b.latitude!, b.longitude!);
  if (!Number.isFinite(dist)) return NO_MATCH;
  if (validMagnitude(a.magnitude) && validMagnitude(b.magnitude)) {
    if (dist > t.distanceKm) return NO_MATCH;
    if (Math.abs(a.magnitude - b.magnitude) > t.magnitudeDelta) return NO_MATCH;
  } else {
    // ------------------
    // 片方のマグニチュード不明: 時刻/場所のはるかに厳しい一致を要求する。
    // ------------------
    if (timeDeltaSec > t.timeSec / 2 || dist > t.distanceKm / 2)
      return NO_MATCH;
  }
  return {
    matched: true,
    reason: `approx time=${Math.round(timeDeltaSec)}s dist=${Math.round(dist)}km`,
    score: 1 + timeDeltaSec,
  };
}

/**
 * ------------------------------------------------------------------
 * 非プライマリメンバーの遷移が、インシデント重複排除にもかかわらず
 * 配信するほど実質的か: プライマリを超えて深刻度を上げる、値を
 * 確定させる（プライマリが速報/不明な所で精査/最終）、または
 * プライマリが閉じていないEEWを閉じる（最終/取消）場合。通常の
 * 重複続報は抑制されたままである。
 * ------------------------------------------------------------------
 */
export function isMaterialIncidentUpdate(
  member: Pick<AtlasEvent, 'kind' | 'severity' | 'metadata'>,
  primary: Pick<AtlasEvent, 'severity' | 'metadata'>,
): boolean {
  if (
    severityRank(member.severity as Severity) >
    severityRank(primary.severity as Severity)
  ) {
    return true;
  }
  const memberReview = reviewStatusOf(member.metadata);
  const primaryReview = reviewStatusOf(primary.metadata);
  if (
    (memberReview === 'reviewed' || memberReview === 'final') &&
    primaryReview !== 'reviewed' &&
    primaryReview !== 'final'
  ) {
    return true;
  }
  // ------------------
  // 震度点・最大震度・津波区分を新たに持つ続報は実質的更新。
  // ------------------
  const hasPoints = (m: Record<string, unknown>) =>
    Array.isArray(m.intensityPoints) && m.intensityPoints.length > 0;
  if (
    member.kind === 'quake' &&
    hasPoints(member.metadata) &&
    !hasPoints(primary.metadata)
  ) {
    return true;
  }
  const hasScale = (m: Record<string, unknown>) =>
    (typeof m.maxScale === 'number' &&
      Number.isFinite(m.maxScale) &&
      m.maxScale > 0) ||
    (typeof m.maxIntensity === 'string' && m.maxIntensity !== '');
  if (
    member.kind === 'quake' &&
    hasScale(member.metadata) &&
    !hasScale(primary.metadata)
  ) {
    return true;
  }
  if (member.kind === 'eew') {
    const closes = (m: Record<string, unknown>) =>
      m.isFinal === true || m.isCancel === true;
    if (closes(member.metadata) && !closes(primary.metadata)) return true;
  }
  return false;
}
