import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import { Pool } from 'pg';

export interface DecisionRow {
  id: string;
  reference_type: string;
  reference_id: string;
  user_id: string | null;
  outcome: string;
  triggered_rules: unknown[];
  evaluation_context: Record<string, unknown>;
  notes: string | null;
  decided_at: string;
}

/**
 * DecisionsService — read-only access to the risk_decisions audit log.
 *
 * risk_decisions is append-only (written by RiskEngineService.persistDecision).
 * This service only exposes queries — no inserts or updates via API.
 *
 * Supports:
 *  - Look up a decision by ID
 *  - List decisions for a user (paginated, newest-first)
 *  - List decisions for a specific reference (rfqId or withdrawalId)
 *  - Aggregate stats: approval rate, rejection rate per time window
 */
@Injectable()
export class DecisionsService {
  constructor(@Inject('DATABASE_POOL') private db: Pool) {}

  // ─── Find by ID ───────────────────────────────────────────────

  async findById(decisionId: string): Promise<DecisionRow> {
    const result = await this.db.query<DecisionRow>(
      `SELECT * FROM risk_decisions WHERE id = $1`,
      [decisionId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`Risk decision ${decisionId} not found`);
    }
    return result.rows[0];
  }

  // ─── Find by Reference ────────────────────────────────────────

  async findByReference(
    referenceType: string,
    referenceId: string,
  ): Promise<DecisionRow[]> {
    const result = await this.db.query<DecisionRow>(
      `SELECT * FROM risk_decisions
       WHERE reference_type = $1 AND reference_id = $2
       ORDER BY decided_at DESC`,
      [referenceType.toUpperCase(), referenceId],
    );
    return result.rows;
  }

  // ─── Find by User ─────────────────────────────────────────────

  async findByUser(
    userId: string,
    limit = 50,
    before?: Date,
  ): Promise<DecisionRow[]> {
    const params: unknown[] = [userId, limit];
    let dateClause = '';
    if (before) {
      params.push(before.toISOString());
      dateClause = `AND decided_at < $${params.length}`;
    }
    const result = await this.db.query<DecisionRow>(
      `SELECT * FROM risk_decisions
       WHERE user_id = $1 ${dateClause}
       ORDER BY decided_at DESC
       LIMIT $2`,
      params,
    );
    return result.rows;
  }

  // ─── Stats ────────────────────────────────────────────────────

  /**
   * Aggregate approval / rejection / manual-review counts for a time window.
   * Used by the admin dashboard and for alert thresholds.
   */
  async getStats(sinceHours = 24): Promise<{
    approved: number;
    rejected: number;
    manualReview: number;
    total: number;
    rejectionRatePct: number;
  }> {
    const since = new Date(Date.now() - sinceHours * 3_600_000).toISOString();
    const result = await this.db.query<{ outcome: string; count: string }>(
      `SELECT outcome, COUNT(*) as count
       FROM risk_decisions
       WHERE decided_at >= $1
       GROUP BY outcome`,
      [since],
    );

    const counts: Record<string, number> = { APPROVED: 0, REJECTED: 0, MANUAL_REVIEW: 0 };
    for (const row of result.rows) {
      counts[row.outcome] = parseInt(row.count, 10);
    }

    const total = counts['APPROVED'] + counts['REJECTED'] + counts['MANUAL_REVIEW'];
    const rejectionRatePct =
      total > 0 ? Math.round((counts['REJECTED'] / total) * 10000) / 100 : 0;

    return {
      approved: counts['APPROVED'],
      rejected: counts['REJECTED'],
      manualReview: counts['MANUAL_REVIEW'],
      total,
      rejectionRatePct,
    };
  }

  // ─── List Rejected Decisions for Review Queue ─────────────────

  async findPendingManualReview(limit = 100): Promise<DecisionRow[]> {
    const result = await this.db.query<DecisionRow>(
      `SELECT d.*
       FROM risk_decisions d
       WHERE d.outcome = 'MANUAL_REVIEW'
         -- Only show recent ones — older ones should be actioned by workflow tools
         AND d.decided_at >= NOW() - INTERVAL '7 days'
       ORDER BY d.decided_at DESC
       LIMIT $1`,
      [limit],
    );
    return result.rows;
  }
}
