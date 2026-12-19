import {reviewStatusOf} from './types.ts';
import type {AtlasEvent, EventInput, Lifecycle} from './types.ts';

/**
 * ------------------------------------------------------------------
 * 到着イベントのライフサイクル遷移を判定する。
 * - 前回記録なし                  -> new
 * - 前回アクティブ、今回解決      -> recovered
 * - 内容が変化                    -> updated
 * - 精査ステータス変化（速報 -> 精査/最終報、または逆）-> updated。
 *   値自体が同一でも同様: 速報を見た読者は精査されたことを知るべき
 *   である。ステータスが初めて現れる場合（項目追加のアップグレード後
 *   など、ステータスの無い古い記録）は更新ではない。メタデータ補完で
 *   続報配信を氾濫させないためである。
 *
 * - それ以外                      -> unchanged（配信なし）
 * 解決済みイベントが再びアクティブになれば新規として扱う。
 * ------------------------------------------------------------------
 */
export function decideTransition(
  previous:
    | (Pick<AtlasEvent, 'status' | 'contentHash'> &
        Partial<Pick<AtlasEvent, 'metadata'>>)
    | null,
  input: EventInput,
  nextContentHash: string,
): Lifecycle {
  if (!previous) return 'new';
  const nextState = input.state ?? 'active';
  if (previous.status === 'active' && nextState === 'resolved')
    return 'recovered';
  if (previous.status !== 'active' && nextState === 'active') return 'new';
  if (previous.contentHash !== nextContentHash) return 'updated';
  const prevReview = reviewStatusOf(previous.metadata);
  const nextReview = reviewStatusOf(input.metadata);
  if (prevReview && nextReview && prevReview !== nextReview) return 'updated';
  return 'unchanged';
}

/**
 * ------------------
 * 有効期限切れ、または陳腐化上限を超えたアクティブイベントか判定する。
 * ------------------
 */
export function isExpired(
  event: Pick<AtlasEvent, 'status' | 'expiresAt' | 'lastSeenAt'>,
  now: Date,
  staleAfterSec: number | null,
): boolean {
  if (event.status !== 'active') return false;
  if (!Number.isFinite(now.getTime())) return false;
  if (event.expiresAt) {
    const expires = Date.parse(event.expiresAt);
    if (Number.isFinite(expires) && expires <= now.getTime()) return true;
  }
  /*
   * ------------------
   * 0以下/NaNの陳腐化上限で全件失効させない。
   * ------------------
   */
  if (
    staleAfterSec !== null &&
    Number.isFinite(staleAfterSec) &&
    staleAfterSec > 0
  ) {
    const last = Date.parse(event.lastSeenAt);
    if (!Number.isNaN(last) && now.getTime() - last > staleAfterSec * 1000)
      return true;
  }
  return false;
}
