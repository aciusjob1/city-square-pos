import { Controller, Get } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

@Controller('health')
export class HealthController {
  private readonly startedAt = Date.now();
  constructor(private readonly db: DatabaseService) {}

  /**
   * Lightweight liveness probe for terminals. It never touches the database,
   * so a phone polling every couple of seconds costs almost nothing and can
   * notice a powered-off server (or a just-restarted one) within seconds.
   */
  @Get('live')
  live() {
    return {
      status: 'ok',
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      timestamp: new Date().toISOString(),
    };
  }

  @Get()
  async health() {
    const dbOk = await this.db.ping();
    return {
      status: dbOk ? 'ok' : 'degraded',
      db: dbOk ? 'ok' : 'unreachable',
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      timestamp: new Date().toISOString(),
      service: 'city-square-pos-backend',
      version: '0.1.0',
    };
  }
}
