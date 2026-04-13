import {
  Injectable,
  Logger,
  Inject,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { RiskEngineService } from '../engine/risk-engine.service';
import { CreateRuleDto, UpdateRuleDto } from './dto/rule.dto';
import { RuleRow } from '../engine/types';

/**
 * RulesService — CRUD and approval workflow for risk rules.
 *
 * Approval workflow:
 *   1. Creator calls POST /rules → rule inserted with approved_at = NULL (pending approval)
 *   2. A different admin calls POST /rules/:id/approve → approved_at set, rule becomes active
 *   3. Rules can be toggled on/off without going through approval again (PATCH /rules/:id/active)
 *   4. Any modification to parameters creates a new version of the rule (existing row updated
 *      with bumped version number and cleared approved_at to force re-approval).
 *
 * After every mutating operation, the Redis rule cache is invalidated so
 * RiskEngineService picks up the change within one evaluation cycle.
 */
@Injectable()
export class RulesService {
  private readonly logger = new Logger(RulesService.name);

  constructor(
    @Inject('DATABASE_POOL') private db: Pool,
    private riskEngine: RiskEngineService,
  ) {}

  // ─── Create ───────────────────────────────────────────────────

  async create(dto: CreateRuleDto, createdBy: string): Promise<RuleRow> {
    // Validate parameters shape matches rule type
    this.validateParameters(dto.ruleType, dto.parameters);

    const result = await this.db.query<RuleRow>(
      `INSERT INTO risk_rules
         (name, description, rule_type, parameters, scope, scope_target, action, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        dto.name,
        dto.description ?? null,
        dto.ruleType,
        JSON.stringify(dto.parameters),
        dto.scope ?? 'GLOBAL',
        dto.scopeTarget ?? null,
        dto.action ?? 'REJECT',
        createdBy,
      ],
    );

    const rule = result.rows[0];
    await this.riskEngine.invalidateRuleCache();
    this.logger.log(`Rule created: ${rule.id} "${rule.name}" type=${rule.rule_type} by=${createdBy}`);
    return rule;
  }

  // ─── Approve ──────────────────────────────────────────────────

  /**
   * Approves a pending rule. The approver must differ from the creator
   * (four-eyes principle). On approval the rule becomes is_active=TRUE.
   */
  async approve(ruleId: string, approverId: string, note?: string): Promise<RuleRow> {
    const rule = await this.findById(ruleId);

    if (rule.approved_at !== null) {
      throw new ConflictException(`Rule ${ruleId} has already been approved`);
    }

    if (rule.created_by === approverId) {
      throw new BadRequestException(
        'Four-eyes principle: approver must differ from creator',
      );
    }

    const result = await this.db.query<RuleRow>(
      `UPDATE risk_rules
       SET approved_by = $1, approved_at = NOW(), is_active = TRUE, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [approverId, ruleId],
    );

    await this.riskEngine.invalidateRuleCache();
    this.logger.log(
      `Rule approved: ${ruleId} "${rule.name}" by approver=${approverId}` +
        (note ? ` note="${note}"` : ''),
    );
    return result.rows[0];
  }

  // ─── Update ───────────────────────────────────────────────────

  /**
   * Update name, description, parameters, or action.
   * Any change to parameters bumps the version and clears approved_at
   * (forcing re-approval before the rule goes active again).
   */
  async update(ruleId: string, dto: UpdateRuleDto, updatedBy: string): Promise<RuleRow> {
    const rule = await this.findById(ruleId);
    const parametersChanged =
      dto.parameters !== undefined &&
      JSON.stringify(dto.parameters) !== JSON.stringify(rule.parameters);

    if (parametersChanged) {
      this.validateParameters(rule.rule_type, dto.parameters!);
    }

    const result = await this.db.query<RuleRow>(
      `UPDATE risk_rules
       SET
         name         = COALESCE($1, name),
         description  = COALESCE($2, description),
         parameters   = COALESCE($3, parameters),
         action       = COALESCE($4, action),
         -- Bump version and require re-approval if parameters changed
         version      = CASE WHEN $5 THEN version + 1 ELSE version END,
         approved_by  = CASE WHEN $5 THEN NULL ELSE approved_by END,
         approved_at  = CASE WHEN $5 THEN NULL ELSE approved_at END,
         is_active    = CASE WHEN $5 THEN FALSE ELSE is_active END,
         updated_at   = NOW()
       WHERE id = $6
       RETURNING *`,
      [
        dto.name ?? null,
        dto.description ?? null,
        dto.parameters ? JSON.stringify(dto.parameters) : null,
        dto.action ?? null,
        parametersChanged,
        ruleId,
      ],
    );

    await this.riskEngine.invalidateRuleCache();
    this.logger.log(
      `Rule updated: ${ruleId} parametersChanged=${parametersChanged} by=${updatedBy}`,
    );
    return result.rows[0];
  }

  // ─── Toggle Active ────────────────────────────────────────────

  async setActive(ruleId: string, isActive: boolean): Promise<RuleRow> {
    const rule = await this.findById(ruleId);

    if (isActive && rule.approved_at === null) {
      throw new BadRequestException(
        `Rule ${ruleId} cannot be activated — it has not been approved yet`,
      );
    }

    const result = await this.db.query<RuleRow>(
      `UPDATE risk_rules SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [isActive, ruleId],
    );

    await this.riskEngine.invalidateRuleCache();
    this.logger.log(`Rule ${ruleId} is_active set to ${isActive}`);
    return result.rows[0];
  }

  // ─── Queries ──────────────────────────────────────────────────

  async findAll(isActive?: boolean): Promise<RuleRow[]> {
    const params: unknown[] = [];
    let where = '';
    if (isActive !== undefined) {
      params.push(isActive);
      where = `WHERE is_active = $1`;
    }
    const result = await this.db.query<RuleRow>(
      `SELECT * FROM risk_rules ${where} ORDER BY created_at DESC`,
      params,
    );
    return result.rows;
  }

  async findById(ruleId: string): Promise<RuleRow> {
    const result = await this.db.query<RuleRow>(
      `SELECT * FROM risk_rules WHERE id = $1`,
      [ruleId],
    );
    if (result.rowCount === 0) {
      throw new NotFoundException(`Risk rule ${ruleId} not found`);
    }
    return result.rows[0];
  }

  // ─── Parameter Validation ─────────────────────────────────────

  private validateParameters(
    ruleType: string,
    params: Record<string, unknown>,
  ): void {
    switch (ruleType) {
      case 'VELOCITY_TRADE':
      case 'VELOCITY_WITHDRAWAL': {
        if (
          typeof params['maxCount'] !== 'number' ||
          typeof params['windowSeconds'] !== 'number' ||
          (params['maxCount'] as number) <= 0 ||
          (params['windowSeconds'] as number) <= 0
        ) {
          throw new BadRequestException(
            `${ruleType} requires parameters: { maxCount: number > 0, windowSeconds: number > 0 }`,
          );
        }
        break;
      }
      case 'AMOUNT_LIMIT_TRADE':
      case 'AMOUNT_LIMIT_WITHDRAWAL': {
        const usd = params['maxAmountUsd'];
        if (typeof usd !== 'string' || isNaN(parseFloat(usd as string))) {
          throw new BadRequestException(
            `${ruleType} requires parameters: { maxAmountUsd: string (numeric) }`,
          );
        }
        break;
      }
      case 'DAILY_LIMIT_TRADE':
      case 'DAILY_LIMIT_WITHDRAWAL': {
        const daily = params['maxDailyAmountUsd'];
        if (typeof daily !== 'string' || isNaN(parseFloat(daily as string))) {
          throw new BadRequestException(
            `${ruleType} requires parameters: { maxDailyAmountUsd: string (numeric) }`,
          );
        }
        break;
      }
      case 'ASSET_RESTRICTION': {
        const hasAtLeastOne =
          Array.isArray(params['blockedBaseAssets']) ||
          Array.isArray(params['blockedQuoteAssets']) ||
          Array.isArray(params['blockedPairs']);
        if (!hasAtLeastOne) {
          throw new BadRequestException(
            'ASSET_RESTRICTION requires at least one of: blockedBaseAssets, blockedQuoteAssets, blockedPairs',
          );
        }
        break;
      }
      case 'KYB_LEVEL_REQUIRED': {
        const level = params['minLevel'];
        if (typeof level !== 'number' || ![1, 2, 3].includes(level as number)) {
          throw new BadRequestException(
            'KYB_LEVEL_REQUIRED requires parameters: { minLevel: 1 | 2 | 3 }',
          );
        }
        break;
      }
      default:
        throw new BadRequestException(`Unknown rule_type: ${ruleType}`);
    }
  }
}
