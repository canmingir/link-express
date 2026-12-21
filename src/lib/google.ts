import axios from "axios";
import crypto from "crypto";
import jwt from "jsonwebtoken";

import config from "../config";
import { AuthenticationError } from "../error";
import { overridable } from "../kernel";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const BASE_SCOPES = ["openid", "email", "profile"];

interface GoogleProfile {
  sub: string;
  email: string;
  domain: string | null;
  name: string | null;
  picture: string | null;
}

interface GoogleGrant {
  userId: string;
  profile: GoogleProfile;
  accessToken: string;
  refreshToken?: string;
  scopes: string[];
  expiresAt: number;
}

interface GoogleTokens {
  access_token: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
}

interface GoogleClaims {
  sub?: string;
  email?: string;
  email_verified?: boolean;
  hd?: string;
  name?: string;
  picture?: string;
}

interface GoogleUser {
  id: string;
  identityProvider: "GOOGLE";
  name: string;
  displayName: string | null;
  avatarUrl: string | null;
  email: string;
}

const google = overridable("link.google", {
  grant: async (_grant: GoogleGrant): Promise<boolean> => true,
});

function getGoogleConfig() {
  const { project } = config();

  if (!project?.google) {
    throw new Error("Google configuration is required");
  }

  return project.google;
}

function clientSecret(): string {
  const secret = process.env.GOOGLE_CLIENT_SECRET;

  if (!secret) {
    throw new Error("GOOGLE_CLIENT_SECRET is required");
  }

  return secret;
}

function scopes(): string[] {
  return [...new Set([...BASE_SCOPES, ...(getGoogleConfig().scopes ?? [])])];
}

function domains(): string[] {
  return (getGoogleConfig().domains ?? []).map((d) =>
    d.trim().toLowerCase().replace(/^@/, "")
  );
}

function isAllowed(email: string, domain: string | null): boolean {
  const allowed = domains();

  if (!allowed.length) {
    return true;
  }

  const hd = (domain ?? "").toLowerCase();
  const own = email.slice(email.lastIndexOf("@") + 1).toLowerCase();

  return allowed.includes(hd) && own === hd;
}

function userIdOf(sub: string): string {
  return `google:${sub}`;
}

function challengeOf(verifier: string): string {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function authorizeUrl({
  state,
  verifier,
  consent,
  hint,
}: {
  state: string;
  verifier: string;
  consent: boolean;
  hint?: string;
}): string {
  const { clientId, redirectUri, offline } = getGoogleConfig();
  const allowed = domains();
  const url = new URL(AUTH_URL);

  url.search = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: scopes().join(" "),
    include_granted_scopes: "true",
    code_challenge: challengeOf(verifier),
    code_challenge_method: "S256",
    state,
    prompt: consent ? "consent" : "select_account",
    ...(offline ? { access_type: "offline" } : {}),
    ...(allowed.length === 1 ? { hd: allowed[0] } : {}),
    ...(hint ? { login_hint: hint } : {}),
  }).toString();

  return url.toString();
}

async function exchangeCode(
  code: string,
  verifier: string
): Promise<GoogleTokens> {
  const { clientId, redirectUri } = getGoogleConfig();

  const { data } = await axios.post<GoogleTokens & { error?: string }>(
    TOKEN_URL,
    new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret(),
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
    {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      timeout: 10000,
      validateStatus: () => true,
    }
  );

  if (!data?.access_token) {
    throw new AuthenticationError(
      `Google login was rejected${data?.error ? ` (${data.error})` : ""}`
    );
  }

  return data;
}

async function profileOf(tokens: GoogleTokens): Promise<GoogleProfile> {
  const claims = (
    tokens.id_token ? jwt.decode(tokens.id_token) : null
  ) as GoogleClaims | null;

  if (!claims?.sub || !claims.email || claims.email_verified !== true) {
    throw new AuthenticationError("Google account e-mail is not verified");
  }

  const info = await axios
    .get<GoogleClaims>(USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      timeout: 10000,
    })
    .then(({ data }) => (data?.sub === claims.sub ? data : {}))
    .catch((): GoogleClaims => ({}));

  return {
    sub: claims.sub,
    email: claims.email.toLowerCase(),
    domain: claims.hd?.toLowerCase() ?? null,
    name: info.name ?? claims.name ?? null,
    picture: info.picture ?? claims.picture ?? null,
  };
}

function googleUserOf(refreshToken: string, userId: string): GoogleUser | null {
  let payload: {
    sub?: string;
    type?: string;
    identityProvider?: string;
    email?: string;
    displayName?: string | null;
    avatarUrl?: string | null;
  };

  try {
    payload = jwt.verify(
      refreshToken,
      process.env.JWT_SECRET as string
    ) as typeof payload;
  } catch {
    return null;
  }

  if (
    payload.sub !== userId ||
    payload.type !== "refresh" ||
    (payload.identityProvider || "").toUpperCase() !== "GOOGLE" ||
    !payload.email
  ) {
    return null;
  }

  return {
    id: userId,
    identityProvider: "GOOGLE",
    name: payload.email.slice(0, payload.email.indexOf("@")),
    displayName: payload.displayName ?? null,
    avatarUrl: payload.avatarUrl ?? null,
    email: payload.email,
  };
}

export {
  authorizeUrl,
  exchangeCode,
  getGoogleConfig,
  google,
  googleUserOf,
  isAllowed,
  profileOf,
  userIdOf,
};
export type { GoogleGrant, GoogleProfile };
