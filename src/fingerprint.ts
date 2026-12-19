import {createHash} from 'node:crypto';
import type {EventInput} from './types.ts';

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * ------------------------------------------------------------------
 * ポーリングを跨いだイベントの安定した同一性。ソース自身のexternal idを
 * 優先し、無ければ種別+地域+発生分へフォールバックして、同一報告の
 * 再ポーリングを重複排除する。
 * ------------------------------------------------------------------
 */
/* ------------------
   時刻の正規形（UTC）。+09:00 表記と Z 表記で同一性・
   内容ハッシュが変わると、表記統一の反映時に既存行が
   別イベント化・更新扱いになって再配信を誘発する。
   ------------------ */
function canonicalTime(v: string | null | undefined): string | null {
  if (!v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms)
    ? new Date(ms).toISOString().replace(/\.000Z$/, 'Z')
    : v;
}

export function fingerprint(input: EventInput): string {
  if (input.externalId) return sha256(`${input.sourceId}|${input.externalId}`);
  const minute = (canonicalTime(input.occurredAt) ?? '').slice(0, 16);
  return sha256(
    `${input.sourceId}|${input.kind}|${input.region ?? ''}|${minute}|${input.title}`,
  );
}

/**
 * ------------------------------------------------------------------
 * 現在状態を表す集合型種別。occurredAt は事象の発生時刻ではなく
 * 最新電文の発表時刻なので、内容が同じまま再発表されても更新には
 * しない（発表時刻自体は保存側で最新へ進める）。
 * ------------------------------------------------------------------
 */
const STATE_SNAPSHOT_KINDS = new Set([
  'warning',
  'forecast',
  'outlook',
  'marine-warning',
  'marine-forecast',
  'weather-info',
  'sediment',
  'flood',
]);

/**
 * ------------------
 * ユーザー可視コンテンツのハッシュ。変化は「新規」ではなく「更新」を意味する。
 * ------------------
 */
export function contentHash(input: EventInput): string {
  // -----------------------------------------------------------------
  // 警報現象の一覧は本文に現れない場合でも実変更として数える。
  // 順序だけの違いは変更ではないため並べ替えてから含める。
  // -----------------------------------------------------------------
  const phenomena = Array.isArray(input.metadata?.phenomena)
    ? [...input.metadata.phenomena].map(String).sort()
    : null;
  /* ------------------
     非有限の数値はJSON化で null に化けて欠落と衝突するため、
     明示的な文字列マーカーとして区別する。
     ------------------ */
  const num = (v: number | null | undefined): number | string | null =>
    v === null || v === undefined ? null : Number.isFinite(v) ? v : String(v);
  return sha256(
    JSON.stringify([
      input.kind,
      input.title,
      input.body ?? null,
      input.region ?? null,
      input.severity ?? null,
      input.state ?? 'active',
      num(input.magnitude),
      num(input.depthKm),
      num(input.latitude),
      num(input.longitude),
      STATE_SNAPSHOT_KINDS.has(input.kind)
        ? null
        : canonicalTime(input.occurredAt),
      canonicalTime(input.expiresAt),
      phenomena,
      /*
       * ------------------
       * 配信対象のメタデータ（最大震度・観測点・津波区分・
       * 停電戸数等）の変更も「更新」として数える。
       * 電文URL等の揮発キーは含めない。
       * ------------------
       */
      [
        'maxScale',
        'maxIntensity',
        'tsunamiStatus',
        'households',
        'intensityPoints',
      ].map(key => input.metadata?.[key] ?? null),
    ]),
  );
}
