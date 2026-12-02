import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

export interface AuditEntry {
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: unknown;
  after?: unknown;
  ipAddress?: string | null;
  deviceId?: string | null;
}

export interface AuditQuery {
  action?: string;
  actorUserId?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

const MAX_LIMIT = 500;

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly db: DatabaseService) {}

  // Auditing must never break the business action it records: a missing table
  // or bad payload only produces a warning in the server log.
  async record(entry: AuditEntry): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO audit_logs
           (actor_user_id, action, entity_type, entity_id, before, after, ip_address, device_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          entry.actorUserId ?? null,
          entry.action,
          entry.entityType,
          entry.entityId ?? null,
          entry.before === undefined ? null : JSON.stringify(entry.before),
          entry.after === undefined ? null : JSON.stringify(entry.after),
          entry.ipAddress ?? null,
          entry.deviceId ?? null,
        ],
      );
    } catch (err: any) {
      this.logger.warn(`Audit write failed (${entry.action}): ${err?.message ?? err}`);
    }
  }

  async list(query: AuditQuery) {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), MAX_LIMIT);
    const offset = Math.max(query.offset ?? 0, 0);

    const where: string[] = [];
    const params: any[] = [];
    let i = 1;

    if (query.action) {
      where.push(`a.action = $${i++}`);
      params.push(query.action);
    }
    if (query.actorUserId) {
      where.push(`a.actor_user_id = $${i++}`);
      params.push(query.actorUserId);
    }
    if (query.since) {
      where.push(`a.created_at >= $${i++}::timestamptz`);
      params.push(query.since);
    }
    if (query.until) {
      where.push(`a.created_at <= $${i++}::timestamptz`);
      params.push(query.until);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    params.push(limit, offset);
    const r = await this.db.query(
      `SELECT a.id, a.actor_user_id, u.username AS actor_username,
              u.full_name AS actor_full_name,
              a.action, a.entity_type, a.entity_id, a.before, a.after,
              a.ip_address, a.created_at
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.actor_user_id
         ${whereSql}
        ORDER BY a.created_at DESC
        LIMIT $${i++} OFFSET $${i++}`,
      params,
    );

    return {
      logs: r.rows.map((row: any) => ({
        id: row.id,
        actorUserId: row.actor_user_id,
        actorUsername: row.actor_username,
        actorFullName: row.actor_full_name,
        action: row.action,
        entityType: row.entity_type,
        entityId: row.entity_id,
        before: row.before,
        after: row.after,
        ipAddress: row.ip_address,
        createdAt: row.created_at,
      })),
    };
  }

  async actions() {
    const r = await this.db.query<{ action: string }>(
      `SELECT DISTINCT action FROM audit_logs ORDER BY action ASC`,
    );
    return { actions: r.rows.map((x) => x.action) };
  }
}
