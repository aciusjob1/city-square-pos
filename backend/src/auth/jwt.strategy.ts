import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { UsersService } from '../users/users.service';
import { getJwtSecret } from '../common/config';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly users: UsersService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: getJwtSecret(),
    });
  }

  async validate(payload: { sub: string; username: string; role: string; tv?: number }) {
    // Re-verify against DB on every request so deactivation, role changes and
    // session revocation take effect immediately — not at next token refresh.
    const user = await this.users.findById(payload.sub);
    if (!user || !user.is_active) {
      throw new UnauthorizedException('Account is inactive or no longer exists');
    }
    // Tokens issued before token_version existed carry no tv claim; they are
    // accepted (version 0) until they expire, but any reset bumps the column.
    if ((payload.tv ?? 0) !== (user.token_version ?? 0)) {
      throw new UnauthorizedException('Session ended. Please sign in again.');
    }
    return { userId: user.id, username: user.username, role: user.role_name };
  }
}
