import express, { Request, Response } from "express";

import { AuthenticationError } from "../error";
import Permission from "../models/Permission.model";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import {
  authorizeUrl,
  exchangeCode,
  getGoogleConfig,
  google,
  isAllowed,
  profileOf,
  userIdOf,
  type GoogleProfile,
} from "../lib/google";

interface GoogleContext {
  appId?: string;
  projectId?: string;
}

interface PendingRequest {
  verifier: string;
  bindingToken: string;
  consent: boolean;
  context: GoogleContext;
  expiresAt: number;
}

const router = express.Router();

const LOGIN_CODE_TTL_MS = 60 * 1000;
const REQUEST_TTL_MS = 10 * 60 * 1000;

const BINDING_COOKIE_NAME = "google_binding";

const pendingRequests = new Map<string, PendingRequest>();
const pendingLogins = new Map<
  string,
  { accessToken: string; refreshToken: string; expiresAt: number }
>();

function cleanupExpired(): void {
  const now = Date.now();

  for (const [state, entry] of pendingRequests) {
    if (entry.expiresAt <= now) {
      pendingRequests.delete(state);
    }
  }

  for (const [code, entry] of pendingLogins) {
    if (entry.expiresAt <= now) {
      pendingLogins.delete(code);
    }
  }
}

function cookieOptions() {
  const { redirectUri } = getGoogleConfig();
  const url = new URL(redirectUri);

  return {
    httpOnly: true,
    secure: url.protocol === "https:",
    sameSite: "lax" as const,
    path: url.pathname,
  };
}

function fail(res: Response, message: string): void {
  res.redirect(
    `${getGoogleConfig().frontendRedirectUrl}?error=${encodeURIComponent(
      message
    )}`
  );
}

function begin(
  res: Response,
  context: GoogleContext,
  consent: boolean,
  hint?: string
): void {
  cleanupExpired();

  const state = crypto.randomBytes(24).toString("base64url");
  const verifier = crypto.randomBytes(32).toString("base64url");
  const bindingToken = crypto.randomBytes(32).toString("hex");

  pendingRequests.set(state, {
    verifier,
    bindingToken,
    consent,
    context,
    expiresAt: Date.now() + REQUEST_TTL_MS,
  });

  res.cookie(BINDING_COOKIE_NAME, bindingToken, {
    ...cookieOptions(),
    maxAge: REQUEST_TTL_MS,
  });

  res.redirect(authorizeUrl({ state, verifier, consent, hint }));
}

async function signGoogleAccessToken(
  userId: string,
  context: GoogleContext
): Promise<string> {
  const { appId, projectId } = context;

  if (!appId || !projectId) {
    return jwt.sign(
      {
        sub: userId,
        iss: "nuc",
        ...(appId ? { aid: appId } : {}),
        identityProvider: "GOOGLE",
        iat: Math.floor(Date.now() / 1000),
      },
      process.env.JWT_SECRET as string,
      { expiresIn: "12h" }
    );
  }

  const permissions = await Permission.findAll({
    where: { userId, projectId, appId },
  });

  if (!permissions.length) {
    throw new AuthenticationError("No permission for the requested project");
  }

  return jwt.sign(
    {
      sub: userId,
      iss: "nuc",
      aid: appId,
      aud: projectId,
      oid: permissions[0].organizationId,
      rls: permissions.map((p) => p.role),
      identityProvider: "GOOGLE",
      iat: Math.floor(Date.now() / 1000),
    },
    process.env.JWT_SECRET as string,
    { expiresIn: "12h" }
  );
}

function signGoogleRefreshToken(
  userId: string,
  context: GoogleContext,
  profile: {
    email: string;
    domain: string | null;
    displayName: string | null;
    avatarUrl: string | null;
  }
): string {
  return jwt.sign(
    {
      sub: userId,
      type: "refresh",
      identityProvider: "GOOGLE",
      ...context,
      ...profile,
      iat: Math.floor(Date.now() / 1000),
    },
    process.env.JWT_SECRET as string,
    { expiresIn: "30d" }
  );
}

function profileClaims(profile: GoogleProfile) {
  return {
    email: profile.email,
    domain: profile.domain,
    displayName: profile.name,
    avatarUrl: profile.picture,
  };
}

router.get("/login", (req: Request, res: Response): void => {
  const { appId, projectId } = req.query as {
    appId?: string;
    projectId?: string;
  };

  try {
    getGoogleConfig();
  } catch {
    res.status(404).end();
    return;
  }

  begin(
    res,
    {
      ...(typeof appId === "string" ? { appId } : {}),
      ...(typeof appId === "string" && typeof projectId === "string"
        ? { projectId }
        : {}),
    },
    false
  );
});

router.get("/callback", async (req: Request, res: Response): Promise<void> => {
  cleanupExpired();

  const { code, state, error } = req.query as {
    code?: string;
    state?: string;
    error?: string;
  };
  const bindingCookie = req.cookies?.[BINDING_COOKIE_NAME] as
    | string
    | undefined;
  const pending =
    typeof state === "string" ? pendingRequests.get(state) : undefined;

  if (typeof state === "string") {
    pendingRequests.delete(state);
  }
  res.clearCookie(BINDING_COOKIE_NAME, cookieOptions());

  if (error) {
    fail(res, "Google login was cancelled");
    return;
  }

  if (
    !pending ||
    !bindingCookie ||
    bindingCookie !== pending.bindingToken ||
    typeof code !== "string"
  ) {
    fail(res, "Google login expired, please try again");
    return;
  }

  let accessToken: string;
  let refreshToken: string;

  try {
    const tokens = await exchangeCode(code, pending.verifier);
    const profile = await profileOf(tokens);

    if (!isAllowed(profile.email, profile.domain)) {
      throw new AuthenticationError(
        "This Google account is not allowed to sign in"
      );
    }

    const userId = userIdOf(profile.sub);
    const ready = await google.grant({
      userId,
      profile,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      scopes: (tokens.scope ?? "").split(" ").filter(Boolean),
      expiresAt: Date.now() + Number(tokens.expires_in ?? 3600) * 1000,
    });

    if (!ready && !pending.consent) {
      begin(res, pending.context, true, profile.email);
      return;
    }

    accessToken = await signGoogleAccessToken(userId, pending.context);
    refreshToken = signGoogleRefreshToken(
      userId,
      pending.context,
      profileClaims(profile)
    );
  } catch (err) {
    fail(res, err instanceof Error ? err.message : "Google login failed");
    return;
  }

  const loginCode = crypto.randomBytes(32).toString("hex");

  pendingLogins.set(loginCode, {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + LOGIN_CODE_TTL_MS,
  });

  res.redirect(
    `${getGoogleConfig().frontendRedirectUrl}?code=${encodeURIComponent(
      loginCode
    )}`
  );
});

router.post("/token", (req: Request, res: Response): Response => {
  cleanupExpired();

  const { code } = req.body as { code?: string };

  if (!code) {
    return res.status(400).send("Missing code");
  }

  const entry = pendingLogins.get(code);

  if (!entry) {
    return res.status(400).send("Invalid or expired code");
  }

  pendingLogins.delete(code);

  return res.status(200).json({
    accessToken: entry.accessToken,
    refreshToken: entry.refreshToken,
  });
});

router.post(
  "/refresh",
  async (req: Request, res: Response): Promise<Response> => {
    const { refreshToken } = req.body as { refreshToken?: string };

    if (!refreshToken) {
      throw new AuthenticationError("Missing refresh token");
    }

    let verified: {
      sub: string;
      type: string;
      identityProvider: string;
      appId?: string;
      projectId?: string;
      email?: string;
      domain?: string | null;
      displayName?: string | null;
      avatarUrl?: string | null;
    };

    try {
      verified = jwt.verify(
        refreshToken,
        process.env.JWT_SECRET as string
      ) as typeof verified;
    } catch (_err) {
      throw new AuthenticationError("Invalid refresh token");
    }

    if (
      verified.type !== "refresh" ||
      (verified.identityProvider || "").toUpperCase() !== "GOOGLE" ||
      !verified.email
    ) {
      throw new AuthenticationError("Invalid refresh token");
    }

    if (!isAllowed(verified.email, verified.domain ?? null)) {
      throw new AuthenticationError(
        "This Google account is not allowed to sign in"
      );
    }

    const context: GoogleContext = {
      appId: verified.appId,
      projectId: verified.projectId,
    };

    const accessToken = await signGoogleAccessToken(verified.sub, context);
    const newRefreshToken = signGoogleRefreshToken(verified.sub, context, {
      email: verified.email,
      domain: verified.domain ?? null,
      displayName: verified.displayName ?? null,
      avatarUrl: verified.avatarUrl ?? null,
    });

    return res.status(200).json({
      accessToken,
      refreshToken: newRefreshToken,
    });
  }
);

export default router;
