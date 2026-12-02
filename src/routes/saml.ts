import express, { Request, Response } from "express";

import { AuthenticationError } from "../error";
import Permission from "../models/Permission.model";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import {
  buildLoginRequest,
  getSamlConfig,
  getTenantConfig,
  parseAssertion,
} from "../lib/saml";

interface SamlContext {
  appId?: string;
  projectId?: string;
  tenantKey?: string;
  requestId?: string;
}

interface SamlProfile {
  email?: string;
  displayName?: string;
}

const router = express.Router();

const LOGIN_CODE_TTL_MS = 60 * 1000;
const ASSERTION_ID_TTL_MS = 5 * 60 * 1000;
const REQUEST_ID_TTL_MS = 5 * 60 * 1000;

const pendingLogins = new Map<
  string,
  { accessToken: string; refreshToken: string; expiresAt: number }
>();
const seenAssertionIds = new Map<string, number>();
const pendingRequests = new Map<
  string,
  { expiresAt: number; bindingToken: string }
>();

const BINDING_COOKIE_NAME = "saml_binding";

function cleanupExpired(): void {
  const now = Date.now();

  for (const [code, entry] of pendingLogins) {
    if (entry.expiresAt <= now) {
      pendingLogins.delete(code);
    }
  }

  for (const [id, expiresAt] of seenAssertionIds) {
    if (expiresAt <= now) {
      seenAssertionIds.delete(id);
    }
  }

  for (const [id, entry] of pendingRequests) {
    if (entry.expiresAt <= now) {
      pendingRequests.delete(id);
    }
  }
}

async function signSamlAccessToken(
  userId: string,
  context: SamlContext,
): Promise<string> {
  const { appId, projectId, tenantKey } = context;

  if (!appId || !projectId) {
    return jwt.sign(
      {
        sub: userId,
        iss: "nuc",
        identityProvider: "SAML",
        tenant: tenantKey,
        iat: Math.floor(Date.now() / 1000),
      },
      process.env.JWT_SECRET as string,
      { expiresIn: "12h" },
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
      identityProvider: "SAML",
      tenant: tenantKey,
      iat: Math.floor(Date.now() / 1000),
    },
    process.env.JWT_SECRET as string,
    { expiresIn: "12h" },
  );
}

function signSamlRefreshToken(
  userId: string,
  context: SamlContext,
  profile: SamlProfile,
): string {
  return jwt.sign(
    {
      sub: userId,
      type: "refresh",
      identityProvider: "SAML",
      ...context,
      ...profile,
      iat: Math.floor(Date.now() / 1000),
    },
    process.env.JWT_SECRET as string,
    { expiresIn: "30d" },
  );
}

router.get("/login", async (req: Request, res: Response): Promise<void> => {
  const { appId, projectId, tenant } = req.query as {
    appId?: string;
    projectId?: string;
    tenant?: string;
  };

  if (!tenant) {
    res.redirect(
      `${getSamlConfig().frontendRedirectUrl}?error=${encodeURIComponent(
        "Missing SAML tenant",
      )}`,
    );
    return;
  }

  try {
    getTenantConfig(tenant);
  } catch {
    res.redirect(
      `${getSamlConfig().frontendRedirectUrl}?error=${encodeURIComponent(
        "Unknown SAML tenant",
      )}`,
    );
    return;
  }

  const { id, context } = await buildLoginRequest(tenant);
  cleanupExpired();

  const bindingToken = crypto.randomBytes(32).toString("hex");

  pendingRequests.set(id, {
    expiresAt: Date.now() + REQUEST_ID_TTL_MS,
    bindingToken,
  });

  res.cookie(BINDING_COOKIE_NAME, bindingToken, {
    httpOnly: true,
    secure: true,
    sameSite: "none",
    maxAge: REQUEST_ID_TTL_MS,
    path: "/saml/acs",
  });

  const relayState = JSON.stringify({
    tenantKey: tenant.toLowerCase(),
    requestId: id,
    ...(appId && projectId ? { appId, projectId } : {}),
  });

  const contextUrl = new URL(context);
  contextUrl.searchParams.set("RelayState", relayState);

  res.redirect(contextUrl.toString());
});

router.post("/acs", async (req: Request, res: Response): Promise<void> => {
  cleanupExpired();

  const rawRelayState = req.body?.RelayState as string | undefined;
  let tenantKey: string | undefined;
  let requestId: string | undefined;

  if (rawRelayState) {
    try {
      const relayPayload = JSON.parse(rawRelayState) as SamlContext;

      if (typeof relayPayload.tenantKey === "string") {
        tenantKey = relayPayload.tenantKey;
      }
      if (typeof relayPayload.requestId === "string") {
        requestId = relayPayload.requestId;
      }
    } catch {
      // malformed RelayState — tenantKey stays undefined, handled below
    }
  }

  if (!tenantKey) {
    res.redirect(
      `${getSamlConfig().frontendRedirectUrl}?error=${encodeURIComponent(
        "Unknown SAML tenant",
      )}`,
    );
    return;
  }

  const pendingRequest = requestId
    ? pendingRequests.get(requestId)
    : undefined;
  const bindingCookie = req.cookies?.[BINDING_COOKIE_NAME] as
    | string
    | undefined;

  if (requestId) {
    pendingRequests.delete(requestId);
  }
  res.clearCookie(BINDING_COOKIE_NAME, { path: "/saml/acs" });

  const isBoundToThisBrowser =
    !!pendingRequest &&
    !!bindingCookie &&
    bindingCookie === pendingRequest.bindingToken;

  const expectedRequestId =
    requestId && isBoundToThisBrowser ? requestId : null;

  let userId: string;
  let assertionId: string | undefined;
  let context: SamlContext = { tenantKey };
  let profile: SamlProfile = {};

  try {
    const parsed = await parseAssertion(req, tenantKey, expectedRequestId);

    userId = parsed.userId;
    assertionId = parsed.assertionId;
    profile = { email: parsed.email, displayName: parsed.displayName };

    if (!assertionId) {
      throw new AuthenticationError("SAML assertion is missing an ID");
    }

    if (seenAssertionIds.has(assertionId)) {
      throw new AuthenticationError("SAML assertion already used");
    }

    seenAssertionIds.set(assertionId, Date.now() + ASSERTION_ID_TTL_MS);

    if (parsed.relayState) {
      try {
        const relayPayload = JSON.parse(parsed.relayState) as SamlContext;

        if (
          typeof relayPayload.appId === "string" &&
          typeof relayPayload.projectId === "string"
        ) {
          context = {
            appId: relayPayload.appId,
            projectId: relayPayload.projectId,
            tenantKey,
          };
        }
      } catch {
        // ignore malformed RelayState, fall back to contextless token
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "SAML login failed";

    res.redirect(
      `${getSamlConfig().frontendRedirectUrl}?error=${encodeURIComponent(
        message,
      )}`,
    );
    return;
  }

  const accessToken = await signSamlAccessToken(userId, context);
  const refreshToken = signSamlRefreshToken(userId, context, profile);

  const code = crypto.randomBytes(32).toString("hex");

  pendingLogins.set(code, {
    accessToken,
    refreshToken,
    expiresAt: Date.now() + LOGIN_CODE_TTL_MS,
  });

  res.redirect(
    `${getSamlConfig().frontendRedirectUrl}?code=${encodeURIComponent(code)}`,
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
      tenantKey?: string;
      email?: string;
      displayName?: string;
    };

    try {
      verified = jwt.verify(refreshToken, process.env.JWT_SECRET as string) as {
        sub: string;
        type: string;
        identityProvider: string;
        appId?: string;
        projectId?: string;
        tenantKey?: string;
        email?: string;
        displayName?: string;
      };
    } catch (_err) {
      throw new AuthenticationError("Invalid refresh token");
    }

    if (
      verified.type !== "refresh" ||
      (verified.identityProvider || "").toUpperCase() !== "SAML"
    ) {
      throw new AuthenticationError("Invalid refresh token");
    }

    const context: SamlContext = {
      appId: verified.appId,
      projectId: verified.projectId,
      tenantKey: verified.tenantKey,
    };

    const accessToken = await signSamlAccessToken(verified.sub, context);
    const newRefreshToken = signSamlRefreshToken(verified.sub, context, {
      email: verified.email,
      displayName: verified.displayName,
    });

    return res.status(200).json({
      accessToken,
      refreshToken: newRefreshToken,
    });
  },
);

export default router;
