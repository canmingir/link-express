import * as samlify from "samlify";
import * as samlifyXmllintValidator from "@authenio/samlify-node-xmllint";

import config from "../config";

samlify.setSchemaValidator(samlifyXmllintValidator);

function getSamlConfig() {
  const { project } = config();

  if (!project?.saml) {
    throw new Error("SAML configuration is required");
  }

  return project.saml;
}

function getTenantConfig(tenantKey: string) {
  const samlConfig = getSamlConfig();
  const tenant = samlConfig.tenants[tenantKey.toLowerCase()];

  if (!tenant) {
    throw new Error(`Unknown SAML tenant "${tenantKey}"`);
  }

  return tenant;
}

const serviceProviders = new Map<
  string,
  ReturnType<typeof samlify.ServiceProvider>
>();
const identityProviders = new Map<
  string,
  ReturnType<typeof samlify.IdentityProvider>
>();

function getServiceProvider(tenantKey: string) {
  const key = tenantKey.toLowerCase();

  if (!serviceProviders.has(key)) {
    const samlConfig = getSamlConfig();
    const tenant = getTenantConfig(tenantKey);

    serviceProviders.set(
      key,
      samlify.ServiceProvider({
        entityID: tenant.entityId || samlConfig.entityId,
        assertionConsumerService: [
          {
            Binding: samlify.Constants.namespace.binding.post,
            Location: samlConfig.acsUrl,
          },
        ],
        wantAssertionsSigned: true,
        wantMessageSigned: false,
        allowUnsolicitedResponse: false,
      }),
    );
  }

  return serviceProviders.get(key)!;
}

function getIdentityProvider(tenantKey: string) {
  const key = tenantKey.toLowerCase();

  if (!identityProviders.has(key)) {
    const tenant = getTenantConfig(tenantKey);

    identityProviders.set(
      key,
      samlify.IdentityProvider({
        entityID: tenant.idp.entityId,
        singleSignOnService: [
          {
            Binding: samlify.Constants.namespace.binding.redirect,
            Location: tenant.idp.ssoUrl,
          },
        ],
        signingCert: tenant.idp.certificate,
        isAssertionEncrypted: false,
      }),
    );
  }

  return identityProviders.get(key)!;
}

async function buildLoginRequest(
  tenantKey: string,
  relayState?: string,
): Promise<{
  context: string;
  id: string;
}> {
  const { id, context } = getServiceProvider(tenantKey).createLoginRequest(
    getIdentityProvider(tenantKey),
    "redirect",
    relayState ? { relayState } : undefined,
  );

  return { id, context };
}

function extractAttribute(
  attributes: Record<string, unknown>,
  field?: string,
): string | undefined {
  if (!field) return undefined;
  const value = attributes[field];
  return value === undefined || value === null ? undefined : String(value);
}

async function parseAssertion(
  req: {
    body: Record<string, unknown>;
  },
  tenantKey: string,
  expectedRequestId: string | null,
): Promise<{
  userId: string;
  email?: string;
  displayName?: string;
  assertionId?: string;
  relayState?: string;
}> {
  const { extract, relayState } = await getServiceProvider(
    tenantKey,
  ).parseLoginResponse(getIdentityProvider(tenantKey), "post", req, {
    inResponseTo: expectedRequestId,
  });

  const attributes = (extract.attributes || {}) as Record<string, unknown>;
  const nameID = extract.nameID as string | undefined;
  const mapping = getTenantConfig(tenantKey).attributeMapping;

  const rawUserId = extractAttribute(attributes, mapping?.userId) || nameID;

  if (!rawUserId) {
    throw new Error("Cannot find user identifier in SAML assertion");
  }

  const userId = `${tenantKey.toLowerCase()}:${rawUserId}`;

  return {
    userId,
    email: extractAttribute(attributes, mapping?.email),
    displayName: extractAttribute(attributes, mapping?.displayName),
    assertionId: extract.assertionID as string | undefined,
    relayState: relayState || (req.body.RelayState as string | undefined),
  };
}

export {
  getSamlConfig,
  getTenantConfig,
  getServiceProvider,
  getIdentityProvider,
  buildLoginRequest,
  parseAssertion,
};
