import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { validatePasswordStrength } from '../common/utils/password';
import { DatabaseService } from '../database/database.service';
import { AuditService } from '../audit/audit.service';
import { getPinPepper } from '../common/config';

export interface UserRow {
  id: string;
  username: string;
  email: string | null;
  password_hash: string;
  full_name: string;
  role_id: string;
  role_name: string;
  is_active: boolean;
  last_login_at: Date | null;
  token_version: number;
}

export interface AuthUser {
  userId: string;
  username: string;
  role: string;
}

@Injectable()
export class UsersService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async findByUsername(username: string): Promise<UserRow | null> {
    const r = await this.db.query<UserRow>(
      `SELECT u.id, u.username, u.email, u.password_hash, u.full_name,
              u.role_id, r.name AS role_name, u.is_active, u.last_login_at,
              u.token_version
         FROM users u
         JOIN roles r ON r.id = u.role_id
        WHERE u.username = $1
        LIMIT 1`,
      [username],
    );
    return r.rows[0] ?? null;
  }

  async findById(id: string): Promise<UserRow | null> {
    const r = await this.db.query<UserRow>(
      `SELECT u.id, u.username, u.email, u.password_hash, u.full_name,
              u.role_id, r.name AS role_name, u.is_active, u.last_login_at,
              u.token_version
         FROM users u
         JOIN roles r ON r.id = u.role_id
        WHERE u.id = $1
        LIMIT 1`,
      [id],
    );
    return r.rows[0] ?? null;
  }

  async touchLastLogin(id: string): Promise<void> {
    await this.db.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [id]);
  }


  // -------- Manager CRUD --------

  async listAll() {
    const r = await this.db.query(
      `SELECT u.id, u.username, u.email, u.full_name, u.is_active, u.last_login_at,
              r.name AS role_name
         FROM users u
         JOIN roles r ON r.id = u.role_id
        ORDER BY r.name ASC, u.username ASC`,
    );
    return {
      users: r.rows.map((u: any) => ({
        id: u.id,
        username: u.username,
        email: u.email,
        fullName: u.full_name,
        role: u.role_name,
        isActive: u.is_active,
        lastLoginAt: u.last_login_at,
      })),
    };
  }

  async listRoles() {
    const r = await this.db.query('SELECT name FROM roles ORDER BY name');
    return { roles: r.rows.map((x: any) => x.name) };
  }

  private assertCanActOn(actor: AuthUser, targetRole: string) {
    if (actor.role === 'ADMIN') return;
    if (targetRole === 'ADMIN' || targetRole === 'MANAGER') {
      throw new ForbiddenException('Managers cannot modify manager or admin accounts');
    }
  }

  private assertCanAssignRole(actor: AuthUser, newRole: string) {
    if (actor.role === 'ADMIN') return;
    if (newRole === 'ADMIN' || newRole === 'MANAGER') {
      throw new ForbiddenException('Managers cannot assign manager or admin roles');
    }
  }

  private async roleIdByName(name: string): Promise<string> {
    const r = await this.db.query('SELECT id FROM roles WHERE name = $1', [name]);
    if (!r.rows[0]) throw new BadRequestException('Unknown role');
    return r.rows[0].id;
  }

  async create(input: {
    username: string;
    fullName: string;
    email?: string;
    role: string;
    password?: string;
    pin?: string;
  }, actor: AuthUser) {
    this.assertCanAssignRole(actor, input.role);

    const isWaiter = input.role === 'WAITER';
    if (isWaiter) {
      if (!input.pin) throw new BadRequestException('PIN is required for waiters');
      if (!/^\d{4}$/.test(input.pin)) throw new BadRequestException('PIN must be exactly 4 digits');
    } else {
      if (input.pin !== undefined) throw new BadRequestException('PINs are only available for waiters');
      const pw = validatePasswordStrength(input.password ?? '');
      if (!pw.ok) {
        throw new BadRequestException({
          code: 'WEAK_PASSWORD',
          message: `Password too weak: ${pw.errors.join(', ')}`,
          errors: pw.errors,
        });
      }
    }

    const roleId = await this.roleIdByName(input.role);
    // Waiters authenticate with a PIN only, so the password column keeps an
    // unusable random value instead of a credential they do not need.
    const passwordHash = isWaiter
      ? await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10)
      : await bcrypt.hash(input.password!, 10);
    const pinHash = input.pin ? await bcrypt.hash(input.pin, 10) : null;
    const pinLookup = input.pin
      ? crypto.createHash('sha256').update(input.pin + ':' + getPinPepper()).digest('hex')
      : null;

    try {
      const r = await this.db.query(
        `INSERT INTO users (username, full_name, email, password_hash, role_id, is_active,
                            pin_hash, pin_lookup, pin_set_at)
         VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8)
         RETURNING id, username, full_name, email, is_active`,
        [
          input.username.trim(),
          input.fullName.trim(),
          input.email?.trim() || null,
          passwordHash,
          roleId,
          pinHash,
          pinLookup,
          input.pin ? new Date() : null,
        ],
      );
      const created = {
        id: r.rows[0].id,
        username: r.rows[0].username,
        fullName: r.rows[0].full_name,
        email: r.rows[0].email,
        role: input.role,
        isActive: r.rows[0].is_active,
      };
      await this.audit.record({
        actorUserId: actor.userId,
        action: 'user.create',
        entityType: 'user',
        entityId: created.id,
        after: { username: created.username, fullName: created.fullName, role: created.role },
      });
      return created;
    } catch (e: any) {      if (e.code === '23505') {
        const constraint = e.constraint || '';
        if (constraint.includes('username')) throw new ConflictException({ code: 'DUPLICATE_USERNAME', message: 'Username already exists' });
        if (constraint.includes('email')) throw new ConflictException({ code: 'DUPLICATE_EMAIL', message: 'Email already exists' });
        if (constraint.includes('pin_lookup')) throw new ConflictException({ code: 'DUPLICATE_PIN', message: 'PIN already in use by another waiter' });
      }
      throw e;
    }
  }

  async update(id: string, input: {
    fullName?: string;
    email?: string;
    role?: string;
    password?: string;
    pin?: string;
  }, actor: AuthUser) {
    const target = await this.findById(id);
    if (!target) throw new NotFoundException('User not found');
    if (actor.userId === id && input.role !== undefined && input.role !== target.role_name) {
      throw new BadRequestException('Cannot change your own role');
    }
    this.assertCanActOn(actor, target.role_name);
    if (input.role !== undefined) this.assertCanAssignRole(actor, input.role);

    const nextRole = input.role ?? target.role_name;
    const roleChanged = nextRole !== target.role_name;

    const sets: string[] = [];
    const params: any[] = [];
    let i = 1;

    if (input.fullName !== undefined) {
      sets.push(`full_name = $${i++}`); params.push(input.fullName.trim());
    }
    if (input.email !== undefined) {
      sets.push(`email = $${i++}`); params.push(input.email.trim() || null);
    }
    if (input.role !== undefined) {
      const roleId = await this.roleIdByName(input.role);
      sets.push(`role_id = $${i++}`); params.push(roleId);
    }

    if (input.pin !== undefined) {
      if (nextRole !== 'WAITER') throw new BadRequestException('PINs are only available for waiters');
      const pinHash = await bcrypt.hash(input.pin, 10);
      const pinLookup = crypto.createHash('sha256').update(input.pin + ':' + getPinPepper()).digest('hex');
      sets.push(`pin_hash = $${i++}`); params.push(pinHash);
      sets.push(`pin_lookup = $${i++}`); params.push(pinLookup);
      sets.push(`pin_set_at = $${i++}`); params.push(new Date());
    } else if (roleChanged && nextRole === 'WAITER') {
      const pin = await this.db.query('SELECT pin_lookup FROM users WHERE id = $1', [id]);
      if (!pin.rows[0]?.pin_lookup) {
        throw new BadRequestException('Set a 4-digit PIN when switching this user to waiter');
      }
    }

    if (input.password !== undefined) {
      if (nextRole === 'WAITER') {
        throw new BadRequestException('Waiters sign in with a PIN; a password is not used');
      }
      const pw = validatePasswordStrength(input.password);
      if (!pw.ok) {
        throw new BadRequestException({
          code: 'WEAK_PASSWORD',
          message: `Password too weak: ${pw.errors.join(', ')}`,
          errors: pw.errors,
        });
      }
      sets.push(`password_hash = $${i++}`);
      params.push(await bcrypt.hash(input.password, 10));
    } else if (roleChanged && target.role_name === 'WAITER') {
      throw new BadRequestException('Set a password when changing a waiter to another role');
    }

    if (sets.length === 0) throw new BadRequestException('No fields to update');
    // Credential or role changes end every session signed in with the old
    // token; the user re-authenticates with the new credentials.
    if (input.password !== undefined || input.pin !== undefined || roleChanged) {
      sets.push('token_version = token_version + 1');
    }
    sets.push(`updated_at = now()`);
    params.push(id);

    try {
      const r = await this.db.query(
        `UPDATE users SET ${sets.join(', ')} WHERE id = $${i}
         RETURNING id, username, full_name, email, is_active`,
        params,
      );
      const u = r.rows[0];
      const updated = {
        id: u.id,
        username: u.username,
        fullName: u.full_name,
        email: u.email,
        role: nextRole,
        isActive: u.is_active,
      };
      const changedFields = Object.keys(input).filter((k) => input[k as keyof typeof input] !== undefined);
      await this.audit.record({
        actorUserId: actor.userId,
        action: 'user.update',
        entityType: 'user',
        entityId: id,
        before: {
          fullName: target.full_name,
          email: target.email,
          role: target.role_name,
          isActive: target.is_active,
        },
        after: {
          fullName: updated.fullName,
          email: updated.email,
          role: updated.role,
          isActive: updated.isActive,
          changedFields,
        },
      });
      return updated;
    } catch (e: any) {
      if (e.code === '23505' && (e.constraint || '').includes('email')) {
        throw new ConflictException({ code: 'DUPLICATE_EMAIL', message: 'Email already exists' });
      }
      if (e.code === '23505' && (e.constraint || '').includes('pin_lookup')) {
        throw new ConflictException({ code: 'DUPLICATE_PIN', message: 'PIN already in use by another waiter' });
      }
      throw e;
    }
  }

  async resetPassword(id: string, newPassword: string, actor: AuthUser) {
    const target = await this.findById(id);
    if (!target) throw new NotFoundException('User not found');
    this.assertCanActOn(actor, target.role_name);
    if (target.role_name === 'WAITER') {
      throw new BadRequestException('Waiters sign in with a PIN. Use the PIN action instead.');
    }

    const pw = validatePasswordStrength(newPassword);
    if (!pw.ok) {
      throw new BadRequestException({
        code: 'WEAK_PASSWORD',
        message: `Password too weak: ${pw.errors.join(', ')}`,
        errors: pw.errors,
      });
    }

    const hash = await bcrypt.hash(newPassword, 10);
    await this.db.query(
      `UPDATE users
          SET password_hash = $1, token_version = token_version + 1, updated_at = now()
        WHERE id = $2`,
      [hash, id],
    );
    await this.audit.record({
      actorUserId: actor.userId,
      action: 'user.password_reset',
      entityType: 'user',
      entityId: id,
      after: { username: target.username, sessionsRevoked: true },
    });
    return { ok: true };
  }

  async setPin(id: string, pin: string, actor: AuthUser) {
    const target = await this.findById(id);
    if (!target) throw new NotFoundException('User not found');
    if (target.role_name !== 'WAITER') throw new BadRequestException('PINs are only available for waiters');
    this.assertCanActOn(actor, target.role_name);
    if (!/^\d{4}$/.test(pin)) throw new BadRequestException('PIN must be exactly 4 digits');

    const pinHash = await bcrypt.hash(pin, 10);
    const pinLookup = crypto.createHash('sha256').update(pin + ':' + getPinPepper()).digest('hex');

    try {
      await this.db.query(
        `UPDATE users
            SET pin_hash = $1, pin_lookup = $2, pin_set_at = now(),
                token_version = token_version + 1, updated_at = now()
          WHERE id = $3`,
        [pinHash, pinLookup, id],
      );
      await this.audit.record({
        actorUserId: actor.userId,
        action: 'user.pin_set',
        entityType: 'user',
        entityId: id,
        after: { username: target.username, sessionsRevoked: true },
      });
      return { ok: true };
    } catch (e: any) {
      if (e.code === '23505' && (e.constraint || '').includes('pin_lookup')) {
        throw new ConflictException({ code: 'DUPLICATE_PIN', message: 'PIN already in use by another waiter' });
      }
      throw e;
    }
  }

  async activate(id: string, actor: AuthUser) {
    const target = await this.findById(id);
    if (!target) throw new NotFoundException('User not found');
    this.assertCanActOn(actor, target.role_name);

    await this.db.query(
      'UPDATE users SET is_active = true, updated_at = now() WHERE id = $1',
      [id],
    );
    await this.audit.record({
      actorUserId: actor.userId,
      action: 'user.activate',
      entityType: 'user',
      entityId: id,
      after: { username: target.username },
    });
    return { id, isActive: true };
  }

  async deactivate(id: string, actor: AuthUser) {
    const target = await this.findById(id);
    if (!target) throw new NotFoundException('User not found');
    if (actor.userId === id) throw new BadRequestException('Cannot deactivate your own account');
    this.assertCanActOn(actor, target.role_name);

    if (target.role_name === 'ADMIN') {
      const count = await this.db.query<{ n: string }>(
        'SELECT COUNT(*)::text AS n FROM users u JOIN roles r ON r.id = u.role_id WHERE r.name = \'ADMIN\' AND u.is_active = true AND u.id <> $1',
        [id],
      );
      if (parseInt(count.rows[0].n, 10) === 0) {
        throw new ConflictException({ code: 'LAST_ADMIN', message: 'Cannot deactivate the last active admin' });
      }
    }

    await this.db.query(
      'UPDATE users SET is_active = false, updated_at = now() WHERE id = $1',
      [id],
    );
    await this.audit.record({
      actorUserId: actor.userId,
      action: 'user.deactivate',
      entityType: 'user',
      entityId: id,
      after: { username: target.username },
    });
    return { id, isActive: false };
  }

  async revokeSessions(id: string, actor: AuthUser) {
    const target = await this.findById(id);
    if (!target) throw new NotFoundException('User not found');
    if (actor.userId === id) {
      throw new BadRequestException('Use Sign out on this terminal to end your own session');
    }
    this.assertCanActOn(actor, target.role_name);

    await this.db.query(
      'UPDATE users SET token_version = token_version + 1, updated_at = now() WHERE id = $1',
      [id],
    );
    await this.audit.record({
      actorUserId: actor.userId,
      action: 'user.sessions_revoked',
      entityType: 'user',
      entityId: id,
      after: { username: target.username },
    });
    return { id, ok: true };
  }
}
