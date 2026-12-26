import { SignJWT, jwtVerify } from "jose";
import type { Role } from "@krikbuzz/shared";

export interface TokenPayload {
  sub: string;
  email: string;
  name: string;
  role: Role;
  exp?: number;
  iat?: number;
}

export class JwtService {
  private readonly secretKey: Uint8Array;

  constructor(
    secret: string,
    private readonly ttlSeconds: number,
  ) {
    this.secretKey = new TextEncoder().encode(secret);
  }

  async sign(
    user: { id: string; email: string; name: string; role: Role },
    overrideTtlSeconds?: number,
  ): Promise<string> {
    const ttl = overrideTtlSeconds ?? this.ttlSeconds;
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      email: user.email,
      name: user.name,
      role: user.role,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(user.id)
      .setIssuedAt(now)
      .setExpirationTime(now + ttl)
      .sign(this.secretKey);
  }

  async verify(token: string): Promise<TokenPayload> {
    const { payload } = await jwtVerify(token, this.secretKey, {
      algorithms: ["HS256"],
    });
    if (
      typeof payload.sub !== "string" ||
      typeof payload.email !== "string" ||
      typeof payload.name !== "string" ||
      (payload.role !== "fan" && payload.role !== "admin")
    ) {
      throw new Error("Invalid token claims");
    }
    return {
      sub: payload.sub,
      email: payload.email,
      name: payload.name,
      role: payload.role,
      exp: payload.exp,
      iat: payload.iat,
    };
  }
}
