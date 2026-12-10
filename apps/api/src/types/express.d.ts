import type { UserDto } from '@docuchat/shared';

export interface AuthContext {
  user: UserDto;
  sessionId: string;
  rawToken: string;
}

declare global {
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}
