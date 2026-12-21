import assert from "assert";
import axios from "axios";
import MockAdapter from "axios-mock-adapter";
import jwt from "jsonwebtoken";
import request from "supertest";
import type { Application } from "express";
import * as configModule from "../../config";
import { surfaceOf } from "../../kernel/overridable";
import type { GoogleGrant } from "../../lib/google";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const FRONTEND = "http://localhost:3000/google/callback";

process.env.JWT_SECRET = "google-test-secret";
process.env.GOOGLE_CLIENT_SECRET = "client-secret";

configModule.init({
  project: {
    name: "test",
    version: "1.0.0",
    google: {
      clientId: "client-id",
      redirectUri: "http://localhost:3000/api/google/callback",
      frontendRedirectUrl: FRONTEND,
      domains: ["example.com"],
      scopes: ["https://www.googleapis.com/auth/calendar.events"],
      offline: true,
    },
  },
});

const app: Application = require("../../express").default;
app.use(require("../../error").handle);
const { google } =
  require("../../lib/google") as typeof import("../../lib/google");
const mock = new MockAdapter(axios);

function idToken(claims: Record<string, unknown>) {
  return jwt.sign(claims, "google-signs-this");
}

function mockGoogle(
  claims: Record<string, unknown>,
  extra: Record<string, unknown> = {}
) {
  mock.onPost(TOKEN_URL).reply(200, {
    access_token: "google-access",
    expires_in: 3599,
    refresh_token: "google-refresh",
    scope:
      "openid email profile https://www.googleapis.com/auth/calendar.events",
    id_token: idToken(claims),
    ...extra,
  });
  mock.onGet(USERINFO_URL).reply(200, {
    sub: claims.sub,
    name: "Ayşe Yılmaz",
    picture: "https://lh3.googleusercontent.com/a/photo",
  });
}

async function start(query = "") {
  const res = await request(app).get(`/google/login${query}`).expect(302);
  const location = new URL(res.headers.location);
  const cookie = (res.headers["set-cookie"] as unknown as string[])[0].split(
    ";"
  )[0];
  return { location, cookie, state: location.searchParams.get("state")! };
}

async function finish(state: string, cookie: string) {
  const res = await request(app)
    .get(`/google/callback?code=auth-code&state=${state}`)
    .set("Cookie", cookie)
    .expect(302);
  return new URL(res.headers.location);
}

const verified = {
  sub: "123",
  email: "Ayse@example.com",
  email_verified: true,
  hd: "example.com",
};

describe("Google login", () => {
  afterEach(() => {
    mock.reset();
    surfaceOf(google).restore();
  });

  it("redirects to Google with PKCE, offline access and the domain hint", async () => {
    const { location, cookie } = await start("?appId=app-1");

    assert.strictEqual(
      location.origin + location.pathname,
      "https://accounts.google.com/o/oauth2/v2/auth"
    );
    assert.strictEqual(location.searchParams.get("client_id"), "client-id");
    assert.strictEqual(location.searchParams.get("access_type"), "offline");
    assert.strictEqual(
      location.searchParams.get("code_challenge_method"),
      "S256"
    );
    assert.strictEqual(location.searchParams.get("hd"), "example.com");
    assert.strictEqual(location.searchParams.get("prompt"), "select_account");
    assert.strictEqual(
      location.searchParams.get("scope"),
      "openid email profile https://www.googleapis.com/auth/calendar.events"
    );
    assert.strictEqual(cookie.startsWith("google_binding="), true);
  });

  it("signs the user in and hands Google tokens to the grant surface", async () => {
    const grants: GoogleGrant[] = [];
    surfaceOf(google).compose([
      {
        grant: () => async (grant: GoogleGrant) => {
          grants.push(grant);
          return true;
        },
      },
    ]);
    mockGoogle(verified);

    const { state, cookie } = await start("?appId=app-1");
    const back = await finish(state, cookie);
    assert.strictEqual(back.origin + back.pathname, FRONTEND);

    const { body } = await request(app)
      .post("/google/token")
      .send({ code: back.searchParams.get("code") })
      .expect(200);

    const access = jwt.verify(
      body.accessToken,
      "google-test-secret"
    ) as jwt.JwtPayload;
    assert.strictEqual(access.sub, "google:123");
    assert.strictEqual(access.aid, "app-1");
    assert.strictEqual(access.identityProvider, "GOOGLE");

    assert.strictEqual(grants.length, 1);
    assert.strictEqual(grants[0].userId, "google:123");
    assert.strictEqual(grants[0].refreshToken, "google-refresh");
    assert.deepStrictEqual(grants[0].profile, {
      sub: "123",
      email: "ayse@example.com",
      domain: "example.com",
      name: "Ayşe Yılmaz",
      picture: "https://lh3.googleusercontent.com/a/photo",
    });

    await request(app)
      .post("/google/token")
      .send({ code: back.searchParams.get("code") })
      .expect(400);

    const user = await request(app)
      .get("/oauth/user")
      .set("Authorization", `Bearer ${body.accessToken}`)
      .set("X-Refresh-Token", body.refreshToken)
      .expect(200);
    assert.deepStrictEqual(user.body.user, {
      id: "google:123",
      identityProvider: "GOOGLE",
      name: "ayse",
      displayName: "Ayşe Yılmaz",
      avatarUrl: "https://lh3.googleusercontent.com/a/photo",
      email: "ayse@example.com",
    });

    const refreshed = await request(app)
      .post("/google/refresh")
      .send({ refreshToken: body.refreshToken })
      .expect(200);
    const renewed = jwt.verify(
      refreshed.body.accessToken,
      "google-test-secret"
    ) as jwt.JwtPayload;
    assert.strictEqual(renewed.sub, "google:123");
    assert.strictEqual(renewed.aid, "app-1");
  });

  it("asks for consent again once when the grant surface is not ready", async () => {
    surfaceOf(google).compose([{ grant: () => async () => false }]);
    mockGoogle(verified, { refresh_token: undefined });

    const { state, cookie } = await start();
    const again = await finish(state, cookie);

    assert.strictEqual(again.hostname, "accounts.google.com");
    assert.strictEqual(again.searchParams.get("prompt"), "consent");
    assert.strictEqual(
      again.searchParams.get("login_hint"),
      "ayse@example.com"
    );

    const res = await request(app)
      .get(
        `/google/callback?code=auth-code&state=${again.searchParams.get(
          "state"
        )}`
      )
      .set("Cookie", cookie)
      .expect(302);
    const binding = (res.headers["set-cookie"] as unknown as string[]).find(
      (c) => c.startsWith("google_binding=;")
    );
    assert.ok(binding);
  });

  it("rejects accounts outside the allowed domains", async () => {
    mockGoogle({ ...verified, email: "cem@other.com", hd: "other.com" });

    const { state, cookie } = await start();
    const back = await finish(state, cookie);

    assert.strictEqual(
      back.searchParams.get("error"),
      "This Google account is not allowed to sign in"
    );
  });

  it("rejects a personal account that uses a company address", async () => {
    mockGoogle({ ...verified, hd: undefined });

    const { state, cookie } = await start();
    const back = await finish(state, cookie);

    assert.strictEqual(
      back.searchParams.get("error"),
      "This Google account is not allowed to sign in"
    );
  });

  it("rejects a callback from another browser", async () => {
    mockGoogle(verified);

    const { state } = await start();
    const back = await finish(state, "google_binding=someone-else");

    assert.strictEqual(
      back.searchParams.get("error"),
      "Google login expired, please try again"
    );
  });

  it("refuses to refresh once the domain is no longer allowed", async () => {
    const refreshToken = jwt.sign(
      {
        sub: "google:9",
        type: "refresh",
        identityProvider: "GOOGLE",
        email: "cem@other.com",
        domain: "other.com",
      },
      "google-test-secret"
    );

    await request(app)
      .post("/google/refresh")
      .send({ refreshToken })
      .expect(403);
  });
});
