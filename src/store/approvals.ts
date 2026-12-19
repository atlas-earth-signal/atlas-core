/* ------------------
   承認キュー。決定と監査判断の記録は同一トランザクションで行う。
   ------------------ */
import {randomUUID} from 'node:crypto';
import type {
  ApprovalRequest,
  ApprovalStatus,
  AtlasEvent,
  Lifecycle,
  Role,
} from '../types.ts';
import {toApproval} from './rows.ts';
import type {Row} from './rows.ts';
import {DeliveryStore} from './delivery.ts';
import {clampLimit, clampOffset} from './base.ts';

export abstract class ApprovalStore extends DeliveryStore {
  /**
   * ------------------------------------------------------------------
   * 遷移を承認待ちにする。同一イベント+遷移の保留中要求があれば、
   * 重複を積まず最新のスナップショットで更新する（元の失効時刻は
   * 保持される）。
   * ------------------------------------------------------------------
   */
  createApprovalRequest(
    input: {
      event: AtlasEvent;
      transition: Lifecycle;
      initialSync: boolean;
      ttlSec: number;
    },
    now = new Date(),
  ): ApprovalRequest {
    /*
     * ------------------
     * 検索→挿入を直列化し、保留中要求の重複を作らない。
     * ------------------
     */
    return this.transaction(() => this.createApprovalInner(input, now));
  }

  private createApprovalInner(
    input: {
      event: AtlasEvent;
      transition: Lifecycle;
      initialSync: boolean;
      ttlSec: number;
    },
    now: Date,
  ): ApprovalRequest {
    const {event} = input;
    const pending = this.db
      .query(
        `SELECT * FROM approval_requests WHERE event_id = ? AND transition = ?
         AND status = 'pending' AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at LIMIT 1`,
      )
      .get(event.id, input.transition, now.toISOString()) as Row | null;
    if (pending) {
      this.db
        .query(
          `UPDATE approval_requests SET source_id=?, kind=?, severity=?, initial_sync=?,
           event_snapshot=? WHERE id=?`,
        )
        .run(
          event.sourceId,
          event.kind,
          event.severity,
          input.initialSync ? 1 : 0,
          JSON.stringify(event),
          pending.id as string,
        );
      return this.getApproval(pending.id as string)!;
    }
    const id = randomUUID();
    const expiresAt =
      Number.isFinite(input.ttlSec) && input.ttlSec > 0
        ? new Date(now.getTime() + input.ttlSec * 1000).toISOString()
        : null;
    this.db
      .query(
        `INSERT INTO approval_requests (id, event_id, source_id, kind, transition, severity,
         initial_sync, status, event_snapshot, created_at, expires_at,
         decided_at, decided_by_role, decision_note)
       VALUES (?,?,?,?,?,?,?,'pending',?,?,?,NULL,NULL,NULL)`,
      )
      .run(
        id,
        event.id,
        event.sourceId,
        event.kind,
        input.transition,
        event.severity,
        input.initialSync ? 1 : 0,
        JSON.stringify(event),
        now.toISOString(),
        expiresAt,
      );
    return this.getApproval(id)!;
  }

  getApproval(id: string): ApprovalRequest | null {
    const r = this.db
      .query('SELECT * FROM approval_requests WHERE id = ?')
      .get(id) as Row | null;
    return r ? toApproval(r) : null;
  }

  listApprovals(
    opts: {status?: ApprovalStatus; limit?: number; offset?: number} = {},
  ): {items: ApprovalRequest[]; total: number} {
    const where = opts.status ? 'WHERE status = ?' : '';
    const params: string[] = opts.status ? [opts.status] : [];
    const limit = clampLimit(opts.limit, 100, 500);
    const offset = clampOffset(opts.offset);
    const total = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM approval_requests ${where}`)
        .get(...params) as Row
    ).c as number;
    const rows = this.db
      .query(
        `SELECT * FROM approval_requests ${where}
       ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Row[];
    return {items: rows.map(toApproval), total};
  }

  /**
   * ------------------------------------------------------------------
   * 保留中・未失効の要求を原子的に承認/却下する。要求が無い、決定済み、
   * またはTTL経過の場合はnullを返す（呼び出し側はgetApprovalで区別する）。
   * 監査判断を記録する。
   * ------------------------------------------------------------------
   */
  decideApproval(
    id: string,
    status: 'approved' | 'rejected',
    role: Role,
    note: string | null,
    now = new Date(),
  ): ApprovalRequest | null {
    /*
     * ------------------
     * 決定と監査記録を原子的に行う。
     * ------------------
     */
    return this.transaction(() =>
      this.decideApprovalInner(id, status, role, note, now),
    );
  }

  private decideApprovalInner(
    id: string,
    status: 'approved' | 'rejected',
    role: Role,
    note: string | null,
    now: Date,
  ): ApprovalRequest | null {
    const cappedNote = note === null ? null : note.slice(0, 1000);
    const res = this.db
      .query(
        `UPDATE approval_requests SET status=?, decided_at=?, decided_by_role=?, decision_note=?
       WHERE id=? AND status='pending' AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .run(
        status,
        now.toISOString(),
        role,
        cappedNote,
        id,
        now.toISOString(),
      ) as {changes: number};
    if (!res.changes) return null;
    const approval = this.getApproval(id)!;
    this.recordDecision(
      {
        eventId: approval.eventId,
        sourceId: approval.sourceId,
        kind: approval.kind,
        transition: approval.transition,
        severity: approval.severity,
        decision:
          status === 'approved' ? 'approval-approved' : 'approval-rejected',
        detail: `approval ${approval.id} by ${role}${cappedNote ? `: ${cappedNote}` : ''}`,
      },
      now,
    );
    return approval;
  }

  /**
   * ------------------
   * TTLを過ぎた保留中要求を失効させる（自動却下相当）。
   * ------------------
   */
  expireApprovals(now = new Date()): ApprovalRequest[] {
    return this.transaction(() => this.expireApprovalsInner(now));
  }

  private expireApprovalsInner(now: Date): ApprovalRequest[] {
    const rows = this.db
      .query(
        `SELECT * FROM approval_requests
       WHERE status='pending' AND expires_at IS NOT NULL AND expires_at <= ?
       ORDER BY created_at`,
      )
      .all(now.toISOString()) as Row[];
    const expired: ApprovalRequest[] = [];
    for (const r of rows) {
      const res = this.db
        .query(
          `UPDATE approval_requests SET status='expired', decided_at=?, decided_by_role='system'
         WHERE id=? AND status='pending'`,
        )
        .run(now.toISOString(), r.id as string) as {changes: number};
      if (!res.changes) continue;
      const approval = this.getApproval(r.id as string)!;
      this.recordDecision(
        {
          eventId: approval.eventId,
          sourceId: approval.sourceId,
          kind: approval.kind,
          transition: approval.transition,
          severity: approval.severity,
          decision: 'approval-expired',
          detail: `approval ${approval.id} expired at ${approval.expiresAt}`,
        },
        now,
      );
      expired.push(approval);
    }
    return expired;
  }
}
